import { detectLoggedOut, detectLoginParseError, runtimeResetTime } from './master/runtime-prompt.js';
import { foldObservations } from './model/registry-sessions.js';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { launchRecipe } from './harness.js';
import { isMiseShim, onSearchPath, realRuntimeBinary } from './runtime-binary.js';
import { runtimeAdapter, runtimeAdapters, reportedModel, providerUsageErrors } from './master/runtimes.js';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { expandLoginHome, localLoginHome as accountHomeHere, runtimeDefaultHome } from './model/login-homes.js';
import { NoHealthyAccountError, defaultQuotaCeilingPercent, agentEnvironmentRoot, checkAgentEnvironment, discoverAgentEnvironments, type AccountSkip, type AccountSkipCause, type EnvironmentHealth, type EnvironmentProbe } from './master/environments.js';
import { environmentKinds, type AgentEnvironment, type EnvironmentKind, type MasterConfig } from './master/profiles.js';
import { readCredentialFile } from './private-file.js';
import { masterConfinementVariable } from './master/confinement.js';
import { planModelUnused, smokeRegistryAccount, accountZaiKey } from './runner/roles.js';
import { limitSignalReset, opencodeFreeUsageNotice, zaiRateLimitEnvelope, zaiRateLimitHold } from './model/capacity.js';
import { checkEnvironmentFault, exhaustionEvidence, parseProbeFailure, shellBroken, shellFailurePrefix, wrongModel } from './model/account-quota.js';
import { keyFingerprint } from './master/environment-quota.js';
import { fleetOrder, roleUnsupported } from './model/worker-preference.js';
import type { SmokeResult } from './runner/pi.js';
import { accountIneligibility, lastGoodUsage, windowHold, deriveAccountPlan, pinnedInstall, fleetRoles, liveSessions, roleLimit, workerCap, proposedConcurrency, proposedRuntimeRoles, proposedRuntimes, rolePolicy, roleRuntimeKinds, roleRuntimeRefusal, smokeFailureDue, smokeTestedKinds, type AccountKey, type AgentRegistry, type MachineLogin, type RolePolicy, type FleetAccount, type FleetAccountInput, type FleetModel, type FleetRole, type FleetRoleName, type FleetRuntime, type FleetSession, type LaunchContract, type QuotaObservation, type RunOutcome, type SessionSkip, type SmokeObservation } from './model/registry.js';
import { hostAccountCheck, hostAccountUsage, readMachineLogins, recordHostAccountCheck, recordHostAccountUsage, withHostAccountUsageLock, clearEndedHostAccountSessions, clearHostAccountSession, hostAccountSessions, registerHostAccountSession } from './host-accounts.js';
import { defaultLoginHomeTokenFile, defaultLoginHomeUrl, LoginUnavailableError, probeLoginHome, sessionsOutsideLease, type LoginHomeReachability } from './login-home.js';
import { setting } from './setting.js';

/** Executor-side agent registry client (GY-91): reads the registry, probes local logins, and asks the control plane to select a session. */
export type FleetConfig = Pick<MasterConfig, 'credentialFile'> & Partial<Pick<MasterConfig, 'url' | 'hostId' | 'run' | 'repository' | 'loginHome'>>;
export interface FleetProbe extends EnvironmentProbe { work?: string; prefer?: 'fast' | 'strong'; exclude?: string[]; only?: string; principal?: string; group?: string; registry?: FleetClient; runtime?: RuntimeInventory; smoke?: (account: FleetLaunchAccount, options?: { shell?: boolean }) => Promise<SmokeResult>; smokeTimeoutMs?: number; loginHomeProbe?: (target: string, host: string) => Promise<LoginHomeReachability>; /** GY-5656: the config and registry login home the Builder launch uses, so a live check borrows the same login. */ loginHome?: { url?: string; tokenFile?: string }; registryLoginHome?: { host: string; target?: string | null } | null; hostId?: string | null; /** GY-4785: what is logged in on this machine, in place of the real discovery (`machineLogins`). */ logins?: () => Promise<HostLogin[]>; /** GY-5186: the checkout a Muse account's live check is confined against, as its session will be; unset, the launcher's own; null, no confinement. */ coordinatorRoot?: string | null }
interface RuntimeInventory { agents: { name?: string | null }[]; available: boolean }
export interface FleetClient {
  document(): Promise<AgentRegistry>;
  select(request: { role: FleetRoleName; host: string; work: string | null; group: string | null; principal: string | null; prefer?: 'fast' | 'strong'; exclude?: string[]; observations: { account: string; quota: QuotaObservation; smoke?: SmokeObservation }[]; loginHomeReachable?: { host: string; reachable: boolean; error?: string | null; factory?: string; factories?: string[] }; factory?: string; hostSessions?: { account: string; install: string; at: string }[] }): Promise<FleetSelection>;
  end(session: string, reason: string, outcome?: RunOutcome): Promise<void>;
  observe?(request: { host: string; observations: { account: string; quota: QuotaObservation }[]; loginHomeReachable?: { host: string; reachable: boolean; error?: string | null; factory?: string; factories?: string[] }; factory?: string; logins?: MachineLogin[] }): Promise<unknown>;
}
export interface FleetSelection { selected: boolean; reason: string; skipped: SessionSkip[]; session: FleetSession | null; account: FleetAccount | null; runtime: FleetRuntime | null; model: FleetModel | null; policy?: RolePolicy | null; revision: number }
/** Session-owned handover details for an account whose login lives on a remote login home (GY-4086). */
export interface LoginHomeHandover { conversation?: string; url: string; host: string; account: string; home: string; tokenFile: string; sessionId: string; holder: string; factory?: string; homeVariable?: string | null }
export interface FleetLaunchAccount { name: string; kind: string; home: string | null; key?: AccountKey | null; loginHome?: LoginHomeHandover; fleet: { runtime: string; contract: LaunchContract; model: string; modelId: string | null; session: string; reason: string; role?: FleetRoleName; policy?: RolePolicy; revision?: number } }

class FleetUnreachableError extends Error {
  constructor(message: string, public status?: number, public body?: unknown) { super(message); }
}
const roleAtCapacity = (reason: string) => /^role \S+ (?:is at its concurrency limit|already reserved for)\b/.test(reason);
/** The refusal's reason when `error` is a launch refused for its role's capacity, else null. */
export const capacityRefusal = (error: unknown): string | null => { const tag = error instanceof Error ? (error as Error & { roleAtCapacity?: unknown }).roleAtCapacity : null; return typeof tag === 'string' ? tag : null; };

const atSessionLimit = (reason: string) => /^\S+ is at its (?:\S+ )?session limit \(/.test(reason);
/** GY-5082, GY-5125: a skip that is only queueing — at its session limit, exhausted until a known reset, or broken on record. */
export const accountCapacityWait = (reason: string) =>
  atSessionLimit(reason)
  || /^\S+ quota is exhausted until \d{4}-\d{2}-\d{2}T/.test(reason)
  || /^\S+ quota is exhausted: .+ back \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/.test(reason)
  || /^\S+ is broken: /.test(reason);
/** GY-5497: a worker refusal for want of any eligible account (busy, spent, signed out or broken) is a wait no agent can act on. */
const noEligibleWorker = (reason: string) => /^no eligible account for worker\b/.test(reason);
/** GY-5125: a review waits only on what clears by itself — a session limit or a known reset; a broken account still refuses, so master status names it. */
const reviewWaitOnly = (skipped: readonly { reason: string }[]) => skipped.length > 0 && skipped.every(entry => accountCapacityWait(entry.reason) && !/^\S+ is broken: /.test(entry.reason));
/** GY-5082: the earliest free slot or reset a capacity wait's reason names, for the loop's record and lead status. */
export function capacityWaitHint(reason: string): string {
  // A broken account held to a time names it (`checked again at 2026-12-09 18:00 UTC`, GY-5571), like a reset; any other is checked within the interval.
  const brokenHeld = [...reason.matchAll(/; checked again at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/g)].length;
  const resets = [...reason.matchAll(/until (\d{4}-\d{2}-\d{2}T[\d:.]+Z)|(?:back|checked again at) (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC/g)]
    .map(match => Date.parse(match[1] ?? `${match[2]!.replace(' ', 'T')}:00Z`)).filter(Number.isFinite);
  return [
    .../session limit|concurrency limit|already reserved for/.test(reason) ? ['free when a live session ends'] : [],
    ...resets.length ? [`earliest reset ${new Date(Math.min(...resets)).toISOString()}`] : [],
    ...[...reason.matchAll(/ is broken: /g)].length > brokenHeld ? ['broken accounts are checked again within 30 minutes'] : [],
    .../ is not logged in/.test(reason) ? ['signed-out accounts need a sign-in'] : [],
  ].join('; ') || 'when a slot frees';
}

const skipCause = (reason: string): AccountSkipCause =>
  /is not logged in/.test(reason) ? 'logged-out' : /quota is exhausted/.test(reason) ? 'exhausted' : 'unconfigured';

/** Registry requests queue behind the coordination lock; 30 s avoids abandoning selections in flight (GY-1027). */
export const fleetRequestTimeoutMs = 30_000;
export async function fleetRequest(config: Required<Pick<FleetConfig, 'url'>> & Pick<FleetConfig, 'credentialFile'>, path: string, init: { method?: 'GET' | 'POST'; body?: unknown; fetch?: typeof fetch; timeoutMs?: number; idempotencyKey?: string; headers?: Record<string, string> } = {}): Promise<any> {
  let token: string;
  try { token = await readCredentialFile(config.credentialFile); }
  catch (error) { throw new FleetUnreachableError(`The agent registry at ${config.url} cannot be asked: ${error instanceof Error ? error.message : 'the coordinator credential is unreadable'}`); }
  const body = init.body;
  let response: Response;
  try {
    const method = init.method ?? (body === undefined ? 'GET' : 'POST');
    response = await (init.fetch ?? fetch)(`${config.url}/api/${path}`, { method, signal: AbortSignal.timeout(init.timeoutMs ?? fleetRequestTimeoutMs),
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(method === 'POST' ? { 'Idempotency-Key': init.idempotencyKey ?? randomUUID() } : {}), ...init.headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  } catch (error) { throw new FleetUnreachableError(`The agent registry at ${config.url} is unreachable: ${error instanceof Error ? error.message : 'unknown reason'}`); }
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* a proxy page, not the control plane */ }
  if (!response.ok || parsed === null) throw new FleetUnreachableError(`The agent registry at ${config.url} answered ${response.status}${parsed?.error ? `: ${parsed.error}` : typeof parsed?.message === 'string' ? `: ${parsed.message}` : ''}`, response.status, parsed);
  return parsed;
}

export function httpFleetClient(config: Required<Pick<FleetConfig, 'url'>> & Pick<FleetConfig, 'credentialFile'>, fetcher: typeof fetch = fetch, timeoutMs = fleetRequestTimeoutMs): FleetClient {
  const call = (path: string, body?: unknown) => fleetRequest(config, path, { body, fetch: fetcher, timeoutMs });
  return { document: () => call('agent-registry/document'), select: request => call('agent-registry/select', request).catch(error => {
    // A control plane served before this coordinator rejects the fields it does not know (GY-1746, GY-3333); the selection is asked again in the older form.
    if (!(request.prefer || request.exclude?.length || request.hostSessions?.length) || !/answered 400/.test(error instanceof Error ? error.message : '')) throw error;
    const { prefer: _prefer, exclude: _exclude, hostSessions: _host, ...older } = request;
    return call('agent-registry/select', older);
  }), end: async (session, reason, outcome) => {
    // GY-3333: a registry session this executor ends frees the host-level record its launch took.
    clearHostAccountSession(session);
    await call(`agent-registry/sessions/${session}/end`, { reason, ...(outcome ? { outcome } : {}) });
  },
    observe: request => call('agent-registry/observe', request).catch(error => request.logins && /answered 400/.test(error instanceof Error ? error.message : '') ? call('agent-registry/observe', { ...request, logins: undefined }) : Promise.reject(error)) };
}

// One failed read is not repeated for every launch of the same cycle.
const unreachable = new Map<string, { at: number; error: FleetUnreachableError }>();
const unreachableRetryMs = 30_000;

export type FleetRead = { managed: true; registry: AgentRegistry; client: FleetClient } | { managed: false; reason: string; client?: FleetClient };
/** Whether the registry decides `role` for this executor, and the registry when it does. */
async function readFleet(config: FleetConfig, role: FleetRoleName, probe: FleetProbe = {}): Promise<FleetRead> {
  if (!probe.registry && (!config.url || !config.hostId)) return { managed: false, reason: 'this configuration names no control plane' };
  const client = probe.registry ?? httpFleetClient({ url: config.url!, credentialFile: config.credentialFile }, probe.fetch ?? fetch, probe.timeoutMs ?? fleetRequestTimeoutMs);
  const now = probe.now?.() ?? Date.now(), failed = probe.registry ? undefined : unreachable.get(config.url!);
  let registry: AgentRegistry;
  try {
    if (failed && now - failed.at >= 0 && now - failed.at < unreachableRetryMs) throw failed.error;
    registry = await client.document();
    if (!probe.registry) unreachable.delete(config.url!);
  } catch (error) {
    if (!(error instanceof FleetUnreachableError)) throw error;
    if (!probe.registry && error !== failed?.error) unreachable.set(config.url!, { at: now, error });
    throw error;
  }
  const roles = (registry.roles ?? []).map(entry => entry.name);
  if (!roles.includes(role)) return { managed: false, reason: registry.roles?.length ? `role ${role} is not configured in the agent registry` : 'the agent registry is empty', client };
  return { managed: true, registry, client };
}

const builtinProbe = (runtime: FleetRuntime): EnvironmentKind | null =>
  runtime.launch.kind === 'pi' ? 'opencode'
  : (environmentKinds as readonly string[]).includes(runtime.launch.kind) ? runtime.launch.kind as EnvironmentKind
  : null;
/** GY-5004: the one login home an account on this machine reads: its registered home, else its runtime's default under this user's home. */
const localLoginHome = (account: FleetAccount, runtime: FleetRuntime) => accountHomeHere(runtime.launch.kind, account.credential.home, homedir());
/** Read builtin login/quota probes, a custom runtime’s login file, or unknown when no home is named. */
async function readAccount(account: FleetAccount, runtime: FleetRuntime, probe: EnvironmentProbe = {}, allAccounts: readonly FleetAccount[] = [account], model = account.model): Promise<{ quota: QuotaObservation; health: EnvironmentHealth | null }> {
  const home = localLoginHome(account, runtime), kind = builtinProbe(runtime);
  const unknown = { quota: { loggedIn: null, state: 'unknown' as const, usage: [], resetsAt: null, reason: null }, health: null };
  if (!home) return unknown;
  if (kind) {
    const planInfo = deriveAccountPlan(account, allAccounts);
    // A Pi account is read through the OpenCode probe's files only: `opencode auth list` knows nothing of Pi's login.
    const health = await checkAgentEnvironment({ name: account.name, kind, home, plan: planInfo.planId, declaredPlan: account.plan ?? null, keyFile: account.credential.key?.file, keyVariable: account.credential.key?.variable, model }, runtime.launch.kind === 'pi' ? { ...probe, opencodeAuth: null, opencodeModels: null } : probe);
    const resets = health.usage.map(entry => entry.resetsAt).filter((value): value is string => !!value).sort();
    // No Z.AI credential found for a Pi account is not proof it is logged out: Pi may hold another provider's login,
    // so the smoke test it gets before first selection decides, with Pi's own error (GY-515, GY-1158).
    // GY-5004: likewise a runtime's default home holding no login file is not proof: the live check or the session's own refusal decides.
    if ((runtime.launch.kind === 'pi' || !account.credential.home) && !health.loggedIn) return { health, quota: { loggedIn: null, state: 'unknown', usage: [], resetsAt: null, reason: null } };
    // A logged-in account that is not ready (its model is unavailable) is held like a logged-out one, with its reason (GY-3414).
    return { health, quota: { loggedIn: health.loggedIn && health.quota !== 'exhausted' ? health.healthy : health.loggedIn, state: health.loggedIn ? health.quota : 'unknown', usage: health.usage.map(entry => ({ window: entry.window, percent: entry.percent, resetsAt: entry.resetsAt, ...entry.limitList ? { limitList: true } : {} })),
      resetsAt: health.quota === 'exhausted' ? resets.at(-1) ?? null : null, reason: (health.reason ?? (health.quota === 'unknown' && health.loggedIn ? health.note : null))?.slice(0, 500) ?? null, identity: health.identity, ...health.key ? { key: health.key } : {}, ...health.spend ? { spend: health.spend } : {} } };
  }
  if (!runtime.launch.loginFile) return unknown;
  const file = resolve(home, runtime.launch.loginFile), loggedIn = await access(file).then(() => true, () => false);
  return { health: null, quota: { loggedIn, state: 'unknown', usage: [], resetsAt: null, reason: loggedIn ? null : `${account.name} is not logged in: ${file} does not exist${runtime.launch.login ? `; log in with: ${runtime.launch.login.replaceAll('{home}', home)}` : ''}` } };
}

const liveLimitNotices = () => [...providerUsageErrors, ...runtimeAdapters().flatMap(adapter => adapter.limitNotices ?? [])];
/** One request per home in flight, shared across roles and registry revisions. */
const checksInFlight = new Map<string, Promise<QuotaObservation>>();
/** A held, broken or available account is checked live again within this interval, and a hold at its stated reset if sooner. */
export const accountCheckIntervalMs = 30 * 60_000;
/** When a live result is due to be checked again: within the interval, or at the hold's stated reset if sooner; a broken account held to a time (GY-5571) or a Z.AI 1302 hold (GY-5606), at that time. */
export const nextLiveCheck = (quota: Pick<QuotaObservation, 'state' | 'since' | 'resetsAt' | 'lastRateLimit'>) => {
  const held = quota.state === 'broken' && quota.resetsAt || zaiRateLimitHold(quota) ? quota.resetsAt : null;
  return held ? Date.parse(held) : Math.min(Date.parse(quota.since!) + accountCheckIntervalMs, quota.resetsAt ? Date.parse(quota.resetsAt) : Infinity);
};
export const needsSmoke = (account: FleetAccount, runtime: FleetRuntime, now = Date.now()) => account.enabled &&
  (account.quota.source === 'operator' || account.quota.state === 'exhausted' || account.quota.state === 'broken' || !!account.quota.session && !account.quota.since || account.quota.loggedIn === false || smokeTestedKinds.includes(runtime.launch.kind) && (!account.smoke || smokeFailureDue(account, now)));
/** GY-5186: a runtime whose shell tool keeps a sandbox of its own (Muse) is checked with a shell command under the session confinement, before any session is chosen on it and after its shell failed (GY-5055). */
const shellChecked = (kind: string) => runtimeAdapter(kind)?.ownShellSandbox === true;

/** GY-5656: the Builder launch's login-home handover for `account`, or undefined when this host's lease is not active. */
export function loginHomeHandover(sources: Pick<FleetProbe, 'loginHome' | 'registryLoginHome' | 'hostId'>, account: Pick<FleetAccount, 'name' | 'credential'>, runtime: Pick<FleetRuntime, 'launch'>, sessionId: string, holder: string, factory?: string): LoginHomeHandover | undefined {
  const path = account.credential.home ?? runtimeDefaultHome(runtime.launch.kind);
  if (!path) return undefined;
  const host = sources.hostId ?? account.credential.host, registry = sources.registryLoginHome ?? null;
  const isRemote = !!registry && account.credential.host === registry.host && account.credential.host !== host;
  const lhHost = isRemote ? registry!.host : host;
  const url = sources.loginHome?.url ?? (registry?.host === lhHost ? registry.target : null) ?? (!isRemote ? (setting('LOGIN_HOME_URL') ?? defaultLoginHomeUrl) : null);
  const tokenFile = sources.loginHome?.tokenFile ?? setting('LOGIN_HOME_TOKEN_FILE') ?? defaultLoginHomeTokenFile();
  const leaseActive = isRemote || Boolean(sources.loginHome?.url || sources.loginHome?.tokenFile || setting('LOGIN_HOME_URL') || setting('LOGIN_HOME_TOKEN_FILE')) || registry?.host === host || existsSync(tokenFile);
  if (!url || !leaseActive) return undefined;
  return { url, host: lhHost, account: account.name, home: path, tokenFile, sessionId, holder, ...(factory ? { factory } : {}), homeVariable: runtime.launch.homeVariable ?? null };
}

/**
 * GY-5435: the login-home handover a live account check must carry when this host's lease is active.
 * GY-5656: it is the Builder launch's own handover, so the check reads the same borrowed login.
 */
function liveCheckLoginHome(account: FleetAccount, runtime: FleetRuntime, home: string | null, probe: FleetProbe): LoginHomeHandover | undefined {
  if (!home) return undefined;
  const host = probe.hostId ?? account.credential.host;
  return loginHomeHandover({ ...probe, hostId: host }, account, runtime, `smoke-${process.pid}`, host);
}

/** GY-3592: why an OpenCode account whose plan model never ran is broken. */
export const planModelUnusedReason = (account: string, model: string | null) => `${account}'s plan model ${model} was not used: OpenCode answered on another model`;
/** Live requests alone set availability: pass, provider limit until reset, or broken (GY-3555). */
export async function checkAccountLive(account: FleetAccount, runtime: FleetRuntime, probe: FleetProbe = {}, model: string | null = null, usage: QuotaObservation['usage'] = [], ownKey?: string): Promise<QuotaObservation> {
  const home = localLoginHome(account, runtime), key = home ?? `${account.credential.host}/${account.name}`;
  const pending = checksInFlight.get(key);
  if (pending) return pending;
  const running = (async () => {
    const now = probe.now?.() ?? Date.now();
    // GY-5571: a broken account held to a time (OpenCode's free-usage notice) gets no live request before then, whoever asks — the loop or the caretaker's probe.
    // GY-5606: nor does a Z.AI 1302 hold, whose one-word request passes while a Builder still meets the limit.
    if ((account.quota.state === 'broken' || zaiRateLimitHold(account.quota)) && account.quota.resetsAt && Date.parse(account.quota.resetsAt) > now) {
      const { source: _source, observedAt: _at, observedBy: _by, ...held } = account.quota;
      return held;
    }
    const loginHome = liveCheckLoginHome(account, runtime, home, probe);
    // GY-5656: a codex home with no auth.json is signed out; its runtime's own 401 names no login command, so name the one to run.
    const loginFile = runtime.launch.loginFile, loginPath = home && loginFile ? resolve(expandLoginHome(home, homedir()), loginFile) : null;
    const target: FleetLaunchAccount = { name: account.name, kind: runtime.launch.kind, home, key: account.credential.key,
      ...(loginHome ? { loginHome } : {}),
      fleet: { runtime: runtime.name, contract: runtime.launch, model: account.model, modelId: model, session: 'smoke', reason: 'live account check' } };
    let result: SmokeResult;
    // GY-5055: a runtime whose shell failed returns only once a check on this host runs a shell command.
    // GY-5186: Muse's check always asks for one, under the session confinement a session runs in.
    const shell = shellBroken(account.quota) || shellChecked(runtime.launch.kind);
    try { result = await (probe.smoke ?? ((target, options) => smokeRegistryAccount(target, { timeoutMs: probe.smokeTimeoutMs, coordinatorRoot: probe.coordinatorRoot, ...options })))(target, shell ? { shell } : undefined); }
    catch (error) { result = { ok: false, error: String(error) }; }
    // A request that reported a model other than the account's own is broken, naming both, passing or
    // failing (GY-3596): a failing OpenCode smoke reports the banner as its error (`build · big-pickle`, GY-3592).
    const ran = reportedModel(runtime.launch.kind, result.output ?? result.error ?? '');
    const wrong = wrongModel(ran, model);
    if (wrong) result = { ok: false, error: wrong };
    // GY-5124: a passing request clears a dated hold before its reset only when it ran on the model the account
    // works with. OpenCode answers on another model when the one named is not its catalog's and its json run
    // names none, so its passing check cannot vouch: the hold stands until its reset, and is checked again within the interval.
    if (result.ok && exhaustionEvidence(account.quota, now) && account.quota.resetsAt && Date.parse(account.quota.resetsAt) > now && !ran && runtimeAdapter(runtime.launch.kind)?.substitutesModel) {
      const { source: _source, observedAt: _at, observedBy: _by, fault: _fault, ...held } = account.quota;
      const quota: QuotaObservation = { ...held, usage: usage.length ? usage : held.usage };
      if (home) recordHostAccountCheck(home, { key: account.credential.key ?? null, at: held.since ?? new Date(now).toISOString(), nextCheck: new Date(Math.min(now + accountCheckIntervalMs, Date.parse(held.resetsAt!))).toISOString(), quota });
      return quota;
    }
    const parsed = result.ok ? null : parseProbeFailure(result.error, now, (text, at) => runtimeResetTime(text, runtime.launch.kind, at));
    // GY-5656: the smoke keeps only the first 160 characters of the provider's sentence in its error; the runtime's
    // own output still carries the whole notice, so a reset beyond that cut (codex's long upgrade sentence) is read there.
    if (parsed && !parsed.resetsAt && result.output) parsed.resetsAt = parseProbeFailure(result.output, now, (text, at) => runtimeResetTime(text, runtime.launch.kind, at)).resetsAt;
    if (parsed && !loginHome && runtime.launch.kind === 'codex' && loginPath && !account.credential.key && !existsSync(loginPath)
      && /\bmissing bearer\b|\b401 unauthorized\b|\bnot logged in\b|\bnot authenticated\b/i.test(parsed.reason)) {
      const command = runtime.launch.login?.replaceAll('{home}', dirname(loginPath));
      parsed.reason = `${account.name} is not logged in: ${loginPath} does not exist${command ? `; log in with: ${command}` : ''}`;
    }
    // GY-5817: a login the runtime could not parse is reported in the runtime's own words, so the owner is not asked to sign in again.
    const unparsed = parsed && detectLoginParseError(`${result.error ?? ''}\n${result.output ?? ''}`);
    if (unparsed) parsed.reason = unparsed;
    // GY-3592: OpenCode answering on another model says the plan's model never ran, not that the plan is spent.
    const unused = !!parsed && planModelUnused(parsed.reason, model);
    // GY-5055: a shell-broken runtime stays so through any failure of its shell check, so the next check still asks for a shell command.
    const heldShell = shellBroken(account.quota);
    // The answer to a one-word prompt is the provider's alone, never an agent's prose, so any runtime's limit notice reads as one.
    const limited = !heldShell && !!parsed && !unused && (parsed.apiError === 'usage_limit_reached' || liveLimitNotices().some(notice => notice.test(parsed.reason)));
    // GY-5186: a check whose shell command did not start under the session confinement holds the runtime with that shell error, whole.
    const shellFailure = !result.ok && !limited && (heldShell || result.shellFailed === true);
    const reason = parsed ? result.shellFailed ? (result.error ?? parsed.reason).slice(0, 300) : unused ? planModelUnusedReason(account.name, model) : parsed.reason : null;
    // GY-5606: Z.AI's 1302 in a live request holds the account as a session's notice does: 15 minutes, or 5 hours when it repeats within an hour of the last hold ending.
    const zai = limited && zaiRateLimitEnvelope.test(result.error ?? '');
    // GY-5571: OpenCode's free-usage refusal holds the account broken until the notice's reset, or 6 hours.
    const reset = zai ? limitSignalReset(result.error!, null, now, account.quota.lastRateLimit) : limited ? parsed!.resetsAt : unused && opencodeFreeUsageNotice.test(parsed!.reason) ? limitSignalReset(parsed!.reason, parsed!.resetsAt, now) : null;
    const since = new Date(now).toISOString();
    // GY-3788: a failure from the check's own environment leaves the account's quota mark unchanged and records the fault.
    // GY-5055: a shell check tests the runtime's own sandbox, so failures keep the shell-broken mark with a fresh since.
    const fault = !result.ok && !limited && !unused && !shellFailure ? checkEnvironmentFault(reason) : null;
    if (fault) {
      const { source: _source, observedAt: _at, observedBy: _by, ...previous } = account.quota;
      const quota: QuotaObservation = { ...previous, usage: usage.length ? usage : previous.usage, fault, ...(ownKey ? { key: ownKey } : {}) };
      if (home) recordHostAccountCheck(home, { key: account.credential.key ?? null, at: since, nextCheck: new Date(now + accountCheckIntervalMs).toISOString(), quota });
      return quota;
    }
    // A refusal that names no reset is held for one check interval, shown as reset unknown.
    const quota: QuotaObservation = { loggedIn: result.ok || !detectLoggedOut(reason ?? ''), state: result.ok ? 'available' : limited ? 'exhausted' : 'broken', usage, since,
      resetsAt: limited ? reset ?? new Date(now + accountCheckIntervalMs).toISOString() : reset, reason: shellFailure ? `${shellFailurePrefix}${reason}` : reason, ...(limited ? { session: reset ? 'named' as const : 'guessed' as const } : {}), ...(zai && reset ? { lastRateLimit: { reason: parsed!.reason, resetsAt: reset } } : {}), ...ownKey ? { key: ownKey } : {} };
    if (home) recordHostAccountCheck(home, { key: account.credential.key ?? null, at: since, nextCheck: new Date(nextLiveCheck(quota)).toISOString(), quota });
    return quota;
  })().finally(() => checksInFlight.delete(key));
  checksInFlight.set(key, running);
  return running;
}

/** Shared live-probe path for scheduled checks, caretaker probe and master account check. */
export const probeRegistryAccount = (registry: Pick<AgentRegistry, 'models'>, account: FleetAccount, runtime: FleetRuntime, probe: FleetProbe = {}, usage: QuotaObservation['usage'] = [], ownKey?: string): Promise<QuotaObservation> =>
  checkAccountLive(account, runtime, probe, registry.models.find(model => model.name === account.model)?.id ?? null, usage, ownKey);

/** GY-5124: a digest of the key `account`'s credential resolves to on this host, or null when none reads: accounts alike spend one provider limit. */
export const accountKeyDigest = async (account: FleetAccount, runtime: FleetRuntime): Promise<string | null> => {
  const key = await accountZaiKey(account, runtime.launch.kind, localLoginHome(account, runtime));
  return key ? keyFingerprint(key) : null;
};

/** A provider usage read is shared by every install on the host and taken at most once in this interval per login home (GY-3500). */
const usageReadIntervalMs = 5 * 60_000;
/** The account's reading, from the host's record when one was taken within the interval on this login and key; otherwise one provider read, written back. */
async function readAccountShared(account: FleetAccount, runtime: FleetRuntime, probe: FleetProbe, allAccounts: readonly FleetAccount[], model: string | undefined, now: number): Promise<{ quota: QuotaObservation; health: EnvironmentHealth | null }> {
  const home = localLoginHome(account, runtime), key = account.credential.key ?? null;
  // A read with quota off, or one that must be fresh, never touches the shared record.
  if (!home || probe.quota === false || probe.cacheMs === 0) return readAccount(account, runtime, probe, allAccounts, model);
  const fresh = () => {
    const saved = hostAccountUsage(home), age = saved ? now - Date.parse(saved.at) : NaN;
    return saved && JSON.stringify(saved.key ?? null) === JSON.stringify(key) && age >= 0 && age < usageReadIntervalMs ? { quota: saved.quota, health: saved.health } : null;
  };
  return fresh() ?? withHostAccountUsageLock(home, async () => {
    const saved = fresh();
    if (saved) return saved;
    const reading = await readAccount(account, runtime, probe, allAccounts, model);
    try { recordHostAccountUsage(home, { key, at: new Date(now).toISOString(), ...reading }); } catch { /* the next read retries */ }
    return reading;
  });
}

export async function observeAccount(account: FleetAccount, runtime: FleetRuntime, probe: FleetProbe = {}, allAccounts: readonly FleetAccount[] = [account], model?: string): Promise<{ quota: QuotaObservation; health: EnvironmentHealth | null }> {
  const home = localLoginHome(account, runtime), now = probe.now?.() ?? Date.now(), saved = home ? hostAccountCheck(home) : null;
  const cached = saved && JSON.stringify(saved.key ?? null) === JSON.stringify(account.credential.key ?? null) ? saved : null;
  // Preserve the confined master's unreadable-home rule: only the host executor can test these logins.
  if (home && await readdir(home).then(entries => !entries.length && !!setting(masterConfinementVariable), (error: NodeJS.ErrnoException) => error.code === 'EACCES'))
    return { quota: cached?.quota ?? { loggedIn: null, state: 'unknown', usage: [], resetsAt: null, reason: null }, health: null };

  if (!home && account.quota.since && nextLiveCheck(account.quota) > now) {
    const { source: _source, observedAt: _at, observedBy: _by, ...quota } = account.quota;
    return { quota, health: null };
  }

  // An operator or session signal after the last request asks for another request immediately.
  const signalled = (account.quota.source === 'operator' || !!account.quota.session && !account.quota.since)
    && (!cached || Date.parse(account.quota.observedAt ?? '') > Date.parse(cached.at));
  const ceiling = probe.ceilingPercent ?? defaultQuotaCeilingPercent;
  const fresh = cached && !signalled && Date.parse(cached.nextCheck) > now;
  if (fresh && cached.quota.state !== 'available') return { quota: cached.quota, health: null };
  const reading = await readAccountShared(account, runtime, fresh ? probe : { ...probe, ...(account.quota.loggedIn === false ? { cacheMs: 0 } : {}) }, allAccounts, model, now);
  const usage = lastGoodUsage(account, reading.quota, now);
  let quota = fresh ? { ...cached.quota, usage, identity: reading.quota.identity } : { ...reading.quota, usage };
  // Metering only schedules a live check; the provider's own limit list still holds a passing account.
  const spent = reading.quota.state === 'exhausted' || usage.some(window => window.percent >= ceiling && !!window.resetsAt && Date.parse(window.resetsAt) > now);
  if (!fresh && (cached || signalled || spent || needsSmoke(account, runtime, now)) && !setting(masterConfinementVariable)) {
    const live = await checkAccountLive(account, runtime, probe, model ?? null, usage, reading.quota.key);
    quota = { ...live, ...(live.fault && live.loggedIn === null && reading.quota.loggedIn !== null ? { loggedIn: reading.quota.loggedIn } : {}) };
  }
  return { ...reading, quota: windowHold({ ...quota, ...reading.quota.spend ? { spend: reading.quota.spend } : {} }, ceiling, now) };
}

type LocalObservation = { account: string; quota: QuotaObservation; health: EnvironmentHealth | null; smoke?: SmokeObservation };

/** Observe enabled accounts hosted on `host`, optionally filtered to a subset (e.g. due checks). */
async function observeLocalAccounts(registry: AgentRegistry, host: string | null, probe: FleetProbe, include?: (account: FleetAccount, runtime: FleetRuntime) => boolean): Promise<LocalObservation[]> {
  if (!host) return [];
  return Promise.all(registry.accounts.filter(account => account.enabled && account.credential.host === host).flatMap(account => {
    const runtime = registry.runtimes.find(entry => entry.name === account.runtime);
    if (!runtime || include && !include(account, runtime)) return [];
    const modelId = registry.models.find(model => model.name === account.model)?.id ?? undefined;
    return [observeAccount(account, runtime, probe, registry.accounts, modelId).then(reading => ({ account: account.name, ...reading }))];
  }));
}

/** Probe a remote login home when the registry names one on another host and a target URL is configured. */
async function probeRemoteLoginHome(registry: AgentRegistry, config: FleetConfig, host: string | null, install: string | undefined, probe: FleetProbe) {
  const target = config.loginHome?.url ?? registry.loginHome?.target;
  if (!registry.loginHome || !host || registry.loginHome.host === host || !target) return undefined;
  const probed = await (probe.loginHomeProbe ?? ((url, lhHost) => probeLoginHome(url, lhHost, { fetch: probe.fetch, factory: install })))(target, registry.loginHome.host);
  return { ...probed, ...(install ? { factory: install } : {}) };
}

/** Choose a launch session from the control-plane registry, throwing NoHealthyAccountError on refusal. */
export async function selectFleetSession(config: FleetConfig, role: FleetRoleName, profile: { name: string; principal?: string }, probe: FleetProbe = {}) {
  const fleet = await readFleet(config, role, probe);
  if (!fleet.managed) throw new Error(`Role ${role} must be configured in the control-plane registry: ${fleet.reason}`);
  const host = config.hostId ?? 'unknown-host', { registry, client } = fleet;
  // Every enabled account on this host is observed, not only the role's own: any of them may serve a failover (GY-3092).
  const observations = await observeLocalAccounts(registry, host, { ...probe, ceilingPercent: probe.ceilingPercent ?? config.run?.quotaCeilingPercent, loginHome: probe.loginHome ?? config.loginHome, registryLoginHome: probe.registryLoginHome ?? registry.loginHome, hostId: probe.hostId ?? host }, probe.only ? account => account.name === probe.only : undefined);
  const now = probe.now?.() ?? Date.now();
  // Live sessions on a login home count across every install on this host.
  const install = config.repository ?? config.url ?? host;
  clearEndedHostAccountSessions(install, new Set(liveSessions(registry).map(session => session.id)));
  const hostSessions: { account: string; install: string; at: string }[] = [];
  for (const observation of observations) {
    const account = registry.accounts.find(entry => entry.name === observation.account), runtime = registry.runtimes.find(entry => entry.name === account?.runtime);
    const home = account && runtime ? localLoginHome(account, runtime) : null;
    if (!home) continue;
    try {
      for (const session of await hostAccountSessions(home)) if (session.install !== install) hostSessions.push({ account: observation.account, install: session.install, at: session.at });
    } catch { /* an unreadable record holds nothing */ }
  }
  const loginHomeReachable = await probeRemoteLoginHome(registry, config, host, install, probe);
  // A live request that passed is a passing smoke test too. GY-5133: not so for a pass from before a session's login refusal — the registry keeps that refusal over such a quota, and any passing smoke would lift the hold the refusal placed.
  const reported = observations.map(({ account, quota, smoke }) => {
    const held = registry.accounts.find(entry => entry.name === account);
    const passed = !!quota.since && quota.state === 'available' && held?.smoke?.result !== 'pass'
      && !(held?.quota.session === 'login' && held.quota.loggedIn === false && Date.parse(quota.since) <= Date.parse(held.quota.since ?? held.quota.observedAt ?? ''));
    return { account, quota, ...(passed ? { smoke: { result: 'pass' as const, reason: null } } : smoke ? { smoke } : {}) };
  });
  const chosen = await client.select({ role, host, work: probe.work ?? null, group: probe.group ?? null, principal: probe.principal ?? profile.principal ?? null, ...probe.prefer ? { prefer: probe.prefer } : {}, ...probe.exclude?.length || probe.only ? { exclude: [...probe.exclude ?? [], ...probe.only ? registry.accounts.filter(account => account.enabled && (account.credential.host === host || registry.loginHome?.host === account.credential.host)).map(account => account.name).filter(name => name !== probe.only) : []] } : {}, ...(loginHomeReachable ? { loginHomeReachable } : {}), ...(registry.loginHome ? { factory: install } : {}), hostSessions, observations: reported });
  const at = new Date(now).toISOString();
  const skipped: AccountSkip[] = chosen.skipped.map(entry => ({ at, role: role as AccountSkip['role'], profile: profile.name, environment: entry.account, reason: entry.reason, work: probe.work ?? null, cause: skipCause(entry.reason) }));
  if (!chosen.selected || !chosen.account || !chosen.runtime || !chosen.model || !chosen.session)
    // GY-5082, GY-5497: a worker dispatch refused for want of any eligible account (busy, spent, signed out or broken)
    // waits for a slot like a role at its concurrency limit — the loop retries itself and the master is not woken. GY-5125: a review waits the same way when every account is at its session limit or spent until a known
    // reset, its wait naming each account and why. Any other reviewer refusal, and a producer's, still refuses, so
    // master status names it and the Lead relaunches it.
    throw Object.assign(new NoHealthyAccountError(`No healthy agent account for ${role} profile ${profile.name}: ${chosen.reason}`, skipped), roleAtCapacity(chosen.reason) || (role === 'worker' && noEligibleWorker(chosen.reason)) || (role === 'reviewer' && reviewWaitOnly(chosen.skipped)) ? { roleAtCapacity: chosen.reason } : {});
  // GY-4086, GY-5056: every session (local Lead and build-machine alike) borrows and renews through the login home's one refresh lease per account.
  const isRemoteLoginHome = !!registry.loginHome && chosen.account.credential.host === registry.loginHome.host && chosen.account.credential.host !== host;
  let loginHomeInfo: LoginHomeHandover | undefined;
  // GY-5004: an account naming no home reads its runtime's one default login home, locally and remotely alike.
  const loginHomePath = chosen.account.credential.home ?? runtimeDefaultHome(chosen.runtime.launch.kind), home = localLoginHome(chosen.account, chosen.runtime);
  if (loginHomePath) {
    const lhTokenFile = config.loginHome?.tokenFile ?? setting('LOGIN_HOME_TOKEN_FILE') ?? defaultLoginHomeTokenFile();
    const lhUrl = config.loginHome?.url ?? (registry.loginHome?.host === chosen.account.credential.host ? registry.loginHome.target : null);
    const fail = async (reason: string, error = reason) => { await client.end(chosen.session!.id, reason).catch(() => {}); throw new LoginUnavailableError(error); };
    if (isRemoteLoginHome && !lhUrl) await fail(`login home ${registry.loginHome!.host} has no target URL configured`);
    if (isRemoteLoginHome && !existsSync(lhTokenFile)) await fail(`login home token file ${lhTokenFile} is missing`, `login home token file ${lhTokenFile} is missing; copy ~/.config/mainworks/login-home.token (mode 0600) from ${registry.loginHome!.host}`);
    loginHomeInfo = loginHomeHandover({ hostId: host, loginHome: config.loginHome, registryLoginHome: registry.loginHome }, chosen.account, chosen.runtime, chosen.session.id, host, install);
  }
  // GY-3333: register this install's session beside the login home (local accounts only).
  const record = !isRemoteLoginHome && home
    ? await registerHostAccountSession(chosen.session.id, home, { install, at, role, work: probe.work ?? null, account: chosen.account.name })
    : null;
  const policy = chosen.policy ?? rolePolicy(registry.roles.find(entry => entry.name === role));
  const account: FleetLaunchAccount = { name: chosen.account.name, kind: chosen.runtime.launch.kind, home: isRemoteLoginHome ? loginHomePath && expandLoginHome(loginHomePath, homedir()) : home, key: chosen.account.credential.key ?? null,
    ...(loginHomeInfo ? { loginHome: loginHomeInfo } : {}),
    fleet: { runtime: chosen.runtime.name, contract: chosen.runtime.launch, model: chosen.model.name, modelId: chosen.model.id, session: chosen.session.id, reason: chosen.reason, role, policy, revision: chosen.revision } };
  return { account, health: observations.find(entry => entry.account === chosen.account!.name)?.health ?? null, skipped, selection: chosen, release: (reason: string, outcome?: RunOutcome) => { record?.clear(); return client.end(chosen.session!.id, reason, outcome).then(() => true, () => false); } };
}

/** GY-5296: a login a person's own session reads directly (such as ~/.claude linked to it) is shared with that person's sign-in. */
const withOwnSignIn = <T extends { home: string }>(logins: T[] | null) => logins?.map(login => sessionsOutsideLease(login.home).length ? { ...login, ownSignIn: true as const } : login) ?? null;

/** Refresh due account checks before judging capacity. No session is created by this read. */
export async function fleetRoleHealth(config: FleetConfig, role: FleetRoleName, probe: FleetProbe = {}) {
  let fleet: FleetRead;
  try { fleet = await readFleet(config, role, probe); } catch (error) { return { available: false, reason: error instanceof Error ? error.message : 'The agent registry is unreachable', accounts: [], running: null, failover: null }; }
  const host = config.hostId ?? null, now = probe.now?.() ?? Date.now(), logins = host ? withOwnSignIn(await readMachineLogins(probe, () => discoverHostLogins())) : null;
  // GY-4785: a fresh install reports its machine's logins too; the report is best effort, so a refusal never fails account health.
  if (!fleet.managed) { if (logins && host && fleet.client?.observe) await fleet.client.observe({ host, observations: [], logins }).catch(() => undefined); return null; }
  const definition = fleet.registry.roles.find(entry => entry.name === role)!;
  const observations = await observeLocalAccounts(fleet.registry, host, { ...probe, loginHome: probe.loginHome ?? config.loginHome, registryLoginHome: probe.registryLoginHome ?? fleet.registry.loginHome, hostId: probe.hostId ?? host }, (account, runtime) =>
    needsSmoke(account, runtime, now) || !!(localLoginHome(account, runtime) && hostAccountCheck(localLoginHome(account, runtime)!)));
  const install = config.repository ?? config.url ?? host ?? undefined;
  const loginHomeReachable = await probeRemoteLoginHome(fleet.registry, config, host, install, probe);
  const factory = fleet.registry.loginHome && install ? install : undefined;
  if ((observations.length || loginHomeReachable || logins || factory && fleet.registry.loginHome?.host === host) && fleet.client.observe && host) {
    const report = { host, observations: observations.map(({ account, quota }) => ({ account, quota })), ...(loginHomeReachable ? { loginHomeReachable } : {}), ...(factory ? { factory } : {}), ...(logins ? { logins } : {}) };
    await fleet.client.observe(report); foldObservations(fleet.registry, report, { actor: host, at: new Date(now).toISOString() });
  }

  const roleLive = liveSessions(fleet.registry).filter(session => session.role === role);
  const ineligible = (account: FleetAccount) => accountIneligibility(fleet.registry, account, now, host, { expiredSmokeRetestable: true });
  const roleAccountLimit = (account: FleetAccount) => {
    if (role !== 'worker') return null;
    const count = roleLive.filter(session => session.account === account.name).length;
    const cap = workerCap(definition, account);
    return count >= cap ? `${account.name} is at its ${role} session limit (${count} of ${cap} live)` : null;
  };
  const accounts = definition.accounts.map(name => {
    const account = fleet.registry.accounts.find(entry => entry.name === name);
    const reason = account ? ineligible(account) ?? roleAccountLimit(account) ?? roleRuntimeRefusal(fleet.registry, account, role) : `${name} is not a registered account`;
    return { environment: name, healthy: !reason, reason, quota: account?.quota.state ?? 'unknown', resetsAt: account?.quota.resetsAt ?? null };
  });
  const running = roleLive.length;
  const limit = roleLimit(definition, fleet.registry.accounts), full = running >= limit ? `role ${role} is at its concurrency limit (${running} of ${limit} live)` : null;
  // With none of its own accounts healthy, the role still launches when another registry account can serve it (GY-3092) — except the worker role, a Builder's fence (GY-5124).
  const failover = role !== 'worker' && definition.accounts.length && !accounts.some(account => account.healthy) ? fleetOrder(fleet.registry, definition, null).find(name => {
    const account = fleet.registry.accounts.find(entry => entry.name === name)!;
    return !ineligible(account) && !roleAccountLimit(account) && !roleUnsupported(fleet.registry, definition, name);
  }) : undefined;
  const usable = !full && (accounts.some(account => account.healthy) || !!failover);
  return { available: usable, reason: usable ? null : full ?? `No eligible account for ${role}: ${accounts.map(account => account.reason).join('; ') || 'the role names no account'}`, accounts, running, failover: failover ?? null };
}

// ---------------------------------------------------------------------------
// Setup: discover what the host already has, and propose a registry from it.
// ---------------------------------------------------------------------------

export interface HostLogin { name: string; runtime: string; home: string | null; loggedIn: boolean | null; quota: EnvironmentHealth['quota']; reason: string | null; login: string | null; source: 'environment' | 'default-home' | 'executable'; /** A login whose credential is a Z.AI key. */ provider?: 'zai' }
const onPath = (executable: string) => { try { execFileSync('which', [executable], { stdio: 'ignore' }); return true; } catch { return false; } };

/** Resolve the real install directory, bypassing mise shims and global configuration (GY-3090). */
export function installDirectory(program: string): string | null {
  const found = onSearchPath(program);
  if (!found) return null;
  const real = realRuntimeBinary(program);
  return real !== program ? dirname(real) : isMiseShim(found) ? null : dirname(found);
}

/** A proposed runtime launched from its resolved install directory, with mise kept off every config. */
export function pinRuntime(runtime: FleetRuntime, install: (program: string) => string | null = installDirectory): FleetRuntime {
  const program = launchRecipe(runtime.launch.kind)?.program ?? runtime.launch.kind, directory = install(program);
  if (!directory) return runtime;
  const path = [directory, ...(process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':').filter(entry => entry && entry !== directory)].join(':');
  const environment: Record<string, string> = { ...runtime.launch.environment, PATH: path, MISE_NO_CONFIG: '1' }, pinned = { ...runtime, launch: { ...runtime.launch, environment } };
  // GY-3592: the version mise is told to run is the one the PATH entry names, so the two never disagree.
  const version = pinnedInstall(pinned)?.version;
  if (version) environment[`MISE_${program.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_VERSION`] = version;
  return pinned;
}

/** Discover isolated and default logins, then unprobed runtime executables without assuming a login. */
export async function discoverHostLogins(options: { directory?: string; home?: string; probe?: EnvironmentProbe; executables?: (name: string) => boolean } = {}): Promise<HostLogin[]> {
  // Discovery answers "what is logged in right now": never a cached look, and never the provider.
  const home = options.home ?? homedir(), probe = { quota: false, cacheMs: 0, ...options.probe };
  const environments = await discoverAgentEnvironments(agentEnvironmentRoot(options.directory));
  const found: HostLogin[] = [];
  const check = async (environment: AgentEnvironment, source: HostLogin['source']) => {
    const health = await checkAgentEnvironment(environment, probe);
    // Unused default homes are omitted; isolated environments remain visible even when logged out.
    if (source !== 'default-home' || health.loggedIn)
      found.push({ name: environment.name, runtime: environment.kind, home: environment.home, loggedIn: health.loggedIn, quota: health.quota, reason: health.reason, login: source === 'default-home' ? null : health.login, source });
  };
  for (const environment of environments) await check(environment, 'environment');
  for (const kind of environmentKinds) {
    const location = runtimeAdapter(kind)!.home!.default(home);
    if (await loginAlreadyFound(found, kind, location)) continue;
    const name = found.some(entry => entry.name === kind) ? `${kind}-default` : kind;
    await check({ name, kind, home: location }, 'default-home');
  }
  // A runtime Mainworks has no probe of its own for (Pi) keeps each login in an `<runtime>-<letter>`
  // environment too; its readiness is only whether the contract's login file exists.
  for (const location of await runtimeEnvironments(agentEnvironmentRoot(options.directory))) {
    const loggedIn = await access(resolve(location.home, location.runtime.launch.loginFile!)).then(() => true, () => false);
    found.push({ name: location.name, runtime: location.runtime.name, home: location.home, loggedIn, quota: 'unknown', reason: loggedIn ? null : `${location.name} is not logged in`,
      login: loggedIn ? null : location.runtime.launch.login?.replaceAll('{home}', location.home) ?? null, source: 'environment' });
  }
  const has = options.executables ?? onPath;
  for (const runtime of proposedRuntimes) {
    if ((environmentKinds as readonly string[]).includes(runtime.name) || found.some(entry => entry.runtime === runtime.name) || !has(runtime.launch.kind)) continue;
    found.push({ name: runtime.name, runtime: runtime.name, home: null, loggedIn: null, quota: 'unknown', reason: null, login: runtime.launch.login, source: 'executable' });
  }
  // An OpenCode or Pi login holding a Z.AI key is proposed Z.AI's strong model (GY-3705).
  for (const login of found) {
    const loginFile = zaiStrongModels[login.runtime] && login.home && proposedRuntimes.find(runtime => runtime.name === login.runtime)?.launch.loginFile;
    if (!loginFile) continue;
    const auth = await readFile(resolve(login.home!, loginFile), 'utf8').then(text => JSON.parse(text) as Record<string, unknown>, () => null);
    if (auth && ['zai-coding-plan', 'zai', 'z.ai'].some(key => key in auth)) login.provider = 'zai';
  }
  return found;
}

/** Deduplicate default-home aliases by canonical login file, retaining the isolated environment (GY-2939). */
const loginAlreadyFound = async (found: HostLogin[], kind: EnvironmentKind, location: string) => {
  if (found.some(entry => entry.home === location)) return true;
  const loginFile = proposedRuntimes.find(runtime => runtime.name === kind)?.launch.loginFile;
  const credential = (home: string) => realpath(loginFile ? resolve(home, loginFile) : home).catch(() => null);
  const target = await credential(location);
  if (target === null) return false;
  for (const entry of found) {
    if (!entry.home || entry.runtime !== kind) continue;
    if (await credential(entry.home) === target) return true;
  }
  return false;
};

/** Environment directories of the proposed runtimes Mainworks has no probe of its own for: `pi`, `pi-a`, `pi-b`. */
async function runtimeEnvironments(directory: string) {
  const runtimes = proposedRuntimes.filter(runtime => !(environmentKinds as readonly string[]).includes(runtime.name) && runtime.launch.homeVariable && runtime.launch.loginFile);
  let entries: string[];
  try { entries = await readdir(directory); } catch { return []; }
  const found: { name: string; home: string; runtime: FleetRuntime }[] = [];
  for (const name of entries.sort()) {
    const runtime = runtimes.find(entry => new RegExp(`^${entry.name}(?:-[a-z0-9][a-z0-9_-]{0,30})?$`).test(name));
    if (!runtime) continue;
    const home = resolve(directory, name);
    if (await stat(home).then(entry => entry.isDirectory(), () => false)) found.push({ name, home, runtime });
  }
  return found;
}

/** Z.AI's strong model as each runtime names it. */
const zaiStrongModels: Partial<Record<string, FleetModel>> = Object.fromEntries([['opencode', 'zai-coding-plan/glm-5.4'], ['pi', 'zai/glm-5.4']].map(([runtime, id]) =>
  [runtime, { name: `${runtime}-glm-5.4`, id, cost: { inputPerMTok: null, outputPerMTok: null }, capability: { tier: 'strong' as const, contextTokens: null, notes: 'Z.AI\'s strong model' } }]));

export interface FleetProposal { runtimes: FleetRuntime[]; models: FleetModel[]; accounts: FleetAccountInput[]; roles: FleetRole[] }
/** Propose discovered accounts and their runtimes/models, appending to existing role orders without replacing configuration. */
export function proposeFleet(logins: readonly (Pick<HostLogin, 'name' | 'runtime' | 'home' | 'loggedIn'> & Partial<HostLogin>)[], host: string, current: Pick<AgentRegistry, 'runtimes' | 'models' | 'accounts' | 'roles'> = { runtimes: [], models: [], accounts: [], roles: [] }, install?: (program: string) => string | null): FleetProposal {
  const usable = logins.filter(login => login.loggedIn !== false);
  const runtimes = [...new Set(usable.map(login => login.runtime))].filter(name => !current.runtimes.some(runtime => runtime.name === name))
    .flatMap(name => proposedRuntimes.filter(runtime => runtime.name === name)).map(runtime => install ? pinRuntime(runtime, install) : runtime);
  const known = (name: string) => current.runtimes.some(runtime => runtime.name === name) || runtimes.some(runtime => runtime.name === name);
  const modelName = (runtime: string) => `${runtime}-default`;
  const taken = new Set(current.accounts.map(account => account.name));
  const sameLogin = (login: Pick<HostLogin, 'runtime' | 'home'>) => current.accounts.some(account => account.runtime === login.runtime && account.credential.host === host && account.credential.home === login.home);
  const accounts: FleetAccountInput[] = [];
  for (const login of usable.filter(entry => known(entry.runtime) && !sameLogin(entry))) {
    let name = login.name; for (let suffix = 2; taken.has(name); suffix++) name = `${login.name}-${suffix}`;
    taken.add(name);
    const used = current.accounts.find(account => account.runtime === login.runtime)?.model;
    const zai = login.provider === 'zai' ? zaiStrongModels[login.runtime]?.name : undefined;
    accounts.push({ name, runtime: login.runtime, model: used ?? zai ?? modelName(login.runtime), credential: { host, home: login.home }, enabled: true, maxSessions: null });
  }
  const models: FleetModel[] = [...new Set(accounts.map(account => account.model))].filter(name => !current.models.some(model => model.name === name))
    .map(name => Object.values(zaiStrongModels).find(model => model!.name === name) ?? ({ name, id: null, cost: { inputPerMTok: null, outputPerMTok: null }, capability: { tier: 'strong' as const, contextTokens: null, notes: 'The account\'s own default model; name the real model, its cost and capability with master registry model set' } }));
  const kindOf = (name: string) => runtimes.find(runtime => runtime.name === name)?.launch.kind ?? current.runtimes.find(runtime => runtime.name === name)?.launch.kind ?? null;
  const serves = (account: FleetAccountInput, role: FleetRoleName) => {
    const capability = roleRuntimeKinds[role];
    // A role that can run only some runtimes is proposed only those accounts (GY-3093), whatever the runtime.
    if (capability) { const kind = kindOf(account.runtime); return !!kind && capability.includes(kind); }
    return proposedRuntimeRoles[account.runtime]?.includes(role) ?? true;
  };
  // The master role is proposed like the reviewer's (GY-2939): the same accounts in the same
  // preference order at concurrency 1, so a fresh install's loop can launch its master session
  // instead of failing every cycle until an operator names the account by hand.
  const roles: FleetRole[] = !accounts.length ? [] : fleetRoles.flatMap(name => {
    const added = accounts.filter(account => serves(account, name)).map(account => account.name);
    const existing = current.roles.find(role => role.name === name);
    if (existing) return [{ ...existing, accounts: [...existing.accounts, ...added.filter(account => !existing.accounts.includes(account))] }];
    return added.length ? [{ name, accounts: added, concurrency: proposedConcurrency[name] }] : [];
  });
  return { runtimes, models, accounts, roles };
}
