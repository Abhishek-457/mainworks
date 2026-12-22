import { readdirSync } from 'node:fs';
import type { RuntimeSession } from '../model/sessions.js';
// Concern: launched sessions — worker profile health, launch back-off and runtime canaries.
import type { Work } from '../model.js';
import type { CoordinationRounds } from '../server/work-view.js';
import { newestVersion, pinnedInstall, versionEntry, versionName, type AgentRegistry, type CanaryOffer, type FleetRuntime } from '../model/registry.js';
import { resumeExitWindowMs } from '../master/session-resume.js';
import { lastIdleStoppedAccount } from '../model/attempt-bound.js';
import { type WorkerProfile } from '../master/profiles.js';
import { liveProfileRun } from '../runner/registry.js';
import type { DaemonState } from './state.js';

export interface ProfileHealth { profile: WorkerProfile; healthy: boolean; busy: boolean; reason: string | null }
/**
 * A profile is dispatchable only when its credential still authenticates its principal and no
 * worker run holds its agent name (GY-3259: a headless run is listed under it while it lasts).
 * Everything else routes around it. A failed launch backs off its runtime for its item
 * (launchBackoff), not the profile. A profile that is merely working is `busy`: that is capacity,
 * not something to escalate.
 */
export function profileHealth(profiles: WorkerProfile[], credentials: Record<string, { available: boolean; reason: string | null }>, agents: RuntimeSession[], _state: DaemonState, _now: number, _work: readonly Work[] = []): ProfileHealth[] {
  return profiles.map(profile => {
    const credential = credentials[profile.name] ?? { available: true, reason: null };
    // GY-5295, GY-5432: a live run under the profile's agent name or principal is the same refusal dispatchWork makes, so the loop skips it.
    const run = liveProfileRun(profile);
    const agent = agents.find(candidate => candidate.name === profile.agentName) ?? run;
    const busy = profile.mode === 'launch' && credential.available && !!agent;
    const reason = profile.mode !== 'launch' ? 'Existing sessions are observed only; Mainworks will not inject new work into an unsupervised process'
      : !credential.available ? credential.reason ?? 'Worker credential is unavailable'
        : run && run.name !== profile.agentName ? `${profile.agentName} is running ${run.work} as ${run.name}${run.agent ? ` (${run.agent})` : ''}`
          : agent ? `${profile.agentName} is running a worker` : null;
    return { profile, healthy: !reason, busy, reason };
  });
}

/**
 * GY-3103: a worker launch failure backs off its runtime for that item — 1 minute, doubling with
 * each further failure to at most 30 minutes — however many profiles or accounts run the runtime.
 * A failure that names no runtime (it failed before one was chosen) backs off the item on every
 * runtime. A launch of the runtime for the item that does useful work (it outlives the
 * failed-launch window, commits or submits) clears that back-off.
 */
export const launchBackoffMs = (failures: number) => Math.min(60_000 * 2 ** Math.max(0, failures - 1), 1_800_000);
export const anyRuntime = 'any';
const backoffKey = (runtime: string, item: Pick<Work, 'id'>) => `${runtime}:${item.id}`;
/**
 * GY-3413: a failure repeating the item's last reason on any runtime (epochs and other numbers
 * aside) backs the item off on every runtime as well, so rotating runtimes cannot relaunch it.
 */
const sameReason = (a: string, b: string) => a.replace(/\d+/g, '#') === b.replace(/\d+/g, '#');
/**
 * GY-3475: a reason over its 500 characters keeps its end as well as its start. A failed child's
 * line opens with the command it ran and closes with the error itself, so a cut that kept only the
 * start left master status and the stall alarm quoting a command line with git's error gone.
 */
const boundReason = (reason: string) => reason.length <= 500 ? reason : `${reason.slice(0, 120)}…${reason.slice(-379)}`;
export function recordLaunchFailure(state: DaemonState, runtime: string | null, item: Pick<Work, 'id'>, failure: string, now: number) {
  const reason = boundReason(failure);
  const record = (key: string, failures: number) => { state.launchBackoff[key] = { failures, reason, until: new Date(now + launchBackoffMs(failures)).toISOString() }; };
  const all = backoffKey(anyRuntime, item), repeated = Object.entries(state.launchBackoff).some(([key, entry]) => key.endsWith(`:${item.id}`) && sameReason(entry.reason, reason));
  const key = backoffKey(runtime ?? anyRuntime, item);
  record(key, (state.launchBackoff[key]?.failures ?? 0) + 1);
  if (repeated && key !== all) record(all, (state.launchBackoff[all]?.failures ?? 1) + 1);
}
/** GY-3413: the items every runtime backs off after the same launch failure repeated, for master status. */
export const repeatedLaunchFailures = (state: Pick<DaemonState, 'launchBackoff'>, now: number) => Object.entries(state.launchBackoff)
  .filter(([key, entry]) => key.startsWith(`${anyRuntime}:`) && entry.failures >= 2 && Date.parse(entry.until) > now)
  .map(([key, entry]) => ({ id: key.slice(anyRuntime.length + 1), ...entry }));
export function clearLaunchFailures(state: DaemonState, runtime: string, item: Pick<Work, 'id'>) {
  delete state.launchBackoff[backoffKey(runtime, item)];
  delete state.launchBackoff[backoffKey(anyRuntime, item)];
}
/**
 * GY-5069: a Builder session that ended within two minutes of launch with no commit and no CLI call
 * is a launch failure of its account on its host, not of the item: the account is held off that host
 * for 15 minutes, and its third such failure within an hour marks it broken until its live check passes.
 */
export const quickExitMs = 120_000, launchCooldownMs = 15 * 60_000, brokenAfterLaunchFailures = 3;
/** How the reason of such a launch failure ends. The close step stores the reason as the session's outcome, so the ending is recognized and never counted again. */
export const quickExitEnding = 'with no commit and no Mainworks call';
/** Records one launch failure (once per attempt, so a retried cycle counts it once) and returns how many the account had on the host in the last hour. */
export function recordLaunchCooldown(state: DaemonState, failure: { account: string; host: string; attempt: string; reason: string }, now: number) {
  const key = `${failure.account}@${failure.host}`, previous = state.launchCooldowns[key];
  if (previous?.failures.some(entry => entry.attempt === failure.attempt)) return previous.failures.length;
  const failures = [...(previous?.failures ?? []).filter(entry => now - Date.parse(entry.at) < 3_600_000), { attempt: failure.attempt, at: new Date(now).toISOString() }].slice(-20);
  state.launchCooldowns[key] = { account: failure.account, host: failure.host, reason: boundReason(failure.reason), until: new Date(now + launchCooldownMs).toISOString(), failures };
  return failures.length;
}
/** The launch cooldowns in force at `now`, optionally on one host. */
export const liveCooldowns = (state: Pick<DaemonState, 'launchCooldowns'>, now: number, host?: string) => Object.values(state.launchCooldowns ?? {})
  .filter(entry => Date.parse(entry.until) > now && (!host || entry.host === host));
/** The back-off holding `runtime` off `item`, or null when it may launch. */
export function launchBackoff(state: DaemonState, runtime: string, item: Pick<Work, 'id'>, now: number) {
  const live = (key: string) => { const entry = state.launchBackoff[key]; return entry && Date.parse(entry.until) > now ? entry : null; };
  return live(backoffKey(runtime, item)) ?? live(backoffKey(anyRuntime, item));
}
/**
 * The worker accounts whose runtime backs off `item`, which its launch excludes from selection, and
 * whether that is every worker account — then the item waits. Without the registry, the profile's
 * own runtime decides.
 */
export function backedOffAccounts(state: DaemonState, registry: Pick<AgentRegistry, 'runtimes' | 'accounts' | 'roles'> | null, profile: WorkerProfile, item: Pick<Work, 'id'> & Partial<Pick<Work, 'epoch' | 'capacity' | 'pipeline'>>, now: number, host?: string) {
  if (!registry?.accounts.length) return { exclude: [], all: !!launchBackoff(state, profile.kind ?? profile.mode, item, now) };
  const kind = (runtime: string) => registry.runtimes.find(entry => entry.name === runtime)?.launch.kind ?? runtime;
  const workers = registry.roles.find(role => role.name === 'worker')?.accounts ?? registry.accounts.map(account => account.name);
  const cooled = new Set(host ? liveCooldowns(state, now, host).map(entry => entry.account) : []);
  const exclude = workers.filter(name => { const account = registry.accounts.find(entry => entry.name === name); return !!account && (cooled.has(name) || !!launchBackoff(state, kind(account.runtime), item, now)); });
  const idleAccount = item.epoch ? lastIdleStoppedAccount({ epoch: item.epoch, capacity: item.capacity, pipeline: item.pipeline }) : null;
  if (idleAccount && workers.includes(idleAccount) && !exclude.includes(idleAccount) && workers.some(name => name !== idleAccount && !exclude.includes(name))) exclude.push(idleAccount);
  return { exclude, all: exclude.length > 0 && exclude.length === workers.length };
}

/** The version directories installed under `root`. */
export function installedVersions(root: string): string[] {
  try { return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && versionName.test(entry.name)).map(entry => entry.name); }
  catch { return []; }
}
/**
 * GY-3103: the newer version of a registry runtime one canary session runs on: the newest version
 * installed beside the pinned one, when it is not the pinned one — a pinned directory that no
 * longer exists makes the newest the canary as well. Null when the runtime's PATH is not led by a
 * versioned install or the pinned version is the newest.
 */
export function canaryOffer(runtime: FleetRuntime, versions: (root: string) => string[] = installedVersions): CanaryOffer | null {
  const pin = pinnedInstall(runtime);
  const newest = pin && newestVersion(versions(pin.root));
  return pin && newest && newest !== pin.version ? { runtime: runtime.name, entry: versionEntry(pin, newest), version: newest } : null;
}
/**
 * Whether the canary session `item` epoch `epoch` proved its version (the master guide's
 * failed-launch rule): it submitted, committed, or ran longer than 60 s after its runtime started.
 * A session that ended sooner failed; null while it is still inside the window.
 */
export function canaryVerdict(item: Work, epoch: number, now: number): { passed: true; why: string } | { passed: false; why: string } | null {
  if (item.submission?.epoch === epoch) return { passed: true, why: 'submitted' };
  const session = (item.sessions ?? []).find(handle => handle.kind === 'implementation' && (handle.epoch ?? Number(/:(\d+)$/.exec(handle.id)?.[1])) === epoch);
  if (!session) return null;
  if (session.initialHead && session.workTree?.head && session.workTree.head !== session.initialHead) return { passed: true, why: 'committed' };
  const end = (item as Work & CoordinationRounds).attemptEnd ?? item.pipeline?.attempts.find(entry => entry.epoch === epoch);
  const attempt = end?.epoch === epoch ? end as { endedAt?: string | null; cause?: string } : null;
  const endedAt = attempt?.endedAt ?? (session.state !== 'running' ? session.endedAt ?? null : null);
  const age = (endedAt ? Date.parse(endedAt) : now) - Date.parse(session.runtimeStartedAt ?? session.startedAt);
  if (age >= resumeExitWindowMs) return { passed: true, why: `ran ${Math.round(age / 1000)} s` };
  return endedAt ? { passed: false, why: (attempt?.cause ?? session.outcome ?? 'the session ended').slice(0, 400) } : null;
}
