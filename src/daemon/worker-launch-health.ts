// Concern: a runtime that started but failed before doing useful work is a failed launch.
import type { Work } from '../model.js';
import { runTranscript, type SessionHandle } from '../model/sessions.js';
import type { CoordinationRounds } from '../server/work-view.js';
import { resumeExitWindowMs } from '../master/session-resume.js';
import { launchStartMs } from '../master/launch.js';
import type { HeadlessWorkerExit } from '../master/dispatch.js';
import { redactString } from '../redaction.js';
import type { Cycle } from './cycle.js';
import { record } from './effects.js';
import { brokenAfterLaunchFailures, clearLaunchFailures, quickExitEnding, quickExitMs, recordLaunchCooldown, recordLaunchFailure } from './sessions.js';

import { earlyExitKey, leaseLossReason } from './repeated-failure.js';
import { detectLoggedOut, detectPaneLoggedOut, detectShellFailure } from '../master/runtime-prompt.js';
import { extractRefusedLoginHome, isLoginUnavailableMessage } from '../login-home.js';
import { quotaEnded } from '../model/capacity.js';
export { earlyExitKey };
/** How long a launched Builder session may stay silent with no run log line before it is ended as a failed launch (GY-4719). */
export const silentLaunchMs = 5 * 60_000;

/** Read before the session closes: diagnose crashes and workers that stopped on a lease refusal. */
export async function workerLaunchHealth(cycle: Cycle, item: Work, session: SessionHandle): Promise<string | null> {
  if (session.kind !== 'implementation') return null;
  const { config, effects, state, clock } = cycle;
  const epoch = session.epoch ?? Number(/:(\d+)$/.exec(session.id)?.[1]);
  // GY-5869: only the lease holder's authoritative notStarted release excludes a session; raw exit text or code 76 never erases a started failure.
  if (item.sessions?.some(entry => entry.id === session.id && entry.notStarted)
    || [item.lastAssignment, item.previousAssignment].some(entry => entry?.notStarted && entry.epoch === epoch && entry.owner === session.principal)) return null;
  const profile = config.workers.find(profile => profile.principal === session.principal);
  const latest = (item as Work & CoordinationRounds).attemptEnd;
  const end = latest?.epoch === epoch ? latest : item.pipeline?.attempts.find(attempt => attempt.epoch === epoch);
  const ended = end?.epoch === epoch && !!end.endedAt;
  const startedAt = session.runtimeStartedAt ?? session.startedAt;
  const age = Date.parse(ended ? end.endedAt! : new Date(clock).toISOString()) - Date.parse(startedAt);
  const key = earlyExitKey(item);
  const runtime = session.runtime ?? null;
  const recovered = () => { if (state.failureRuns[item.id]?.kind === 'lease') delete state.failureRuns[item.id]; delete state.actions[key]; if (runtime) clearLaunchFailures(state, runtime, item); return null; };
  if (item.submission?.epoch === epoch) return epoch === item.epoch ? recovered() : null;
  // Dispatch already held this account and requeued the work. Its login refusal is not a strike.
  if (item.capacity?.exhaustions.some(entry => entry.role === 'worker' && entry.epoch === epoch && detectLoggedOut(entry.reason))) return epoch === item.epoch ? recovered() : null;
  // GY-5736: an attempt its provider's usage limit ended is the account's, not a strike against the item.
  if (quotaEnded(end?.cause)) return epoch === item.epoch ? recovered() : null;
  const previous = state.actions[key];
  if (previous?.epoch != null && previous.epoch >= epoch) return previous.epoch === epoch ? previous.detail : null;
  // GY-5069: a session the loop already closed on a launch failure of its account is judged; once its close action is pruned it is neither counted again nor charged.
  if (session.outcome?.includes(quickExitEnding)) return null;
  const leaseMissing = !item.lease || item.lease.epoch !== epoch || Date.parse(item.lease.expiresAt) <= clock;
  const exited = ended || session.state === 'finished' || session.observed === 'ended';
  if (!exited) {
    if (epoch === item.epoch && state.failureRuns[item.id]?.kind !== 'lease' && age >= resumeExitWindowMs) {
      const hasLog = await Promise.resolve().then(() => effects.sessionHasLog?.(session)).catch(() => null);
      if (hasLog !== false) return recovered();
    }
    return null;
  }
  const screen = await Promise.resolve().then(() => effects.sessionScreen?.(session)).catch(() => null) ?? '';
  const exit = end?.cause?.match(/the agent process exited \((code (-?\d+)|SIG[A-Z0-9]+)\) while its lease was live/);
  // A clean exit is read from its last lines only: a sign-out it printed while working stays in its tail.
  const cleanExit = exit?.[2] === '0';
  // As session-watch reads it, a login the host could not lend is never the account's sign-out, in the screen or the ending.
  const unavailable = cleanExit ? undefined : [screen, end?.cause ?? ''].find(isLoginUnavailableMessage);
  if (unavailable) {
    if (epoch === item.epoch) recovered();
    const refusedHome = extractRefusedLoginHome(unavailable);
    return refusedHome
      ? `Host fault: login-home refused ${refusedHome}`
      : `The ${runtime ?? 'Builder'} session waited for a usable login`;
  }
  // GY-5406: session-watch names a sign-out it read in the attempt's ending, which holds however long the screen is or with none.
  const login = detectLoggedOut(end?.cause ?? '')?.replace(/^.*while its lease was live: /, '')
    ?? (!exit ? null : cleanExit ? detectPaneLoggedOut(screen)?.reason ?? null : detectLoggedOut(screen));
  if (login) {
    await effects.holdSignedOutWorker?.(session, login, end?.endedAt ? Date.parse(end.endedAt) : clock);
    if (epoch === item.epoch) recovered();
    // Close also records this for an already-finished handle, so later cycles do not report it again.
    return `The ${runtime ?? 'Builder'} account is signed out: ${login}`;
  }
  // GY-5055: a shell that never started fails every command on this host; the runtime is held there, not the item.
  const shell = exit ? detectShellFailure(maskedTail(screen, profile?.environment, 20)) : null;
  if (shell) {
    await effects.holdBrokenRuntime?.(session, shell, end?.endedAt ? Date.parse(end.endedAt) : clock);
    if (epoch === item.epoch) recovered();
    return `The ${runtime ?? 'Builder'} runtime cannot start its shell on this host: ${shell}`;
  }
  // GY-5069: a session that ended within two minutes of launch with no commit and no CLI call is a launch
  // failure of its account on this host: the account cools down there and the item relaunches with no strike.
  // Only a session whose recorded head still is its worktree's made no commit; without a workspace here or a recorded head, nothing is judged.
  const space = item.workspaces.find(space => space.epoch === epoch && space.host === config.hostId);
  const reading = space && session.initialHead ? await Promise.resolve().then(() => effects.worktreeState?.(space)).catch(() => null) : null;
  const unchanged = !!session.initialHead && !!space && reading?.head === session.initialHead;
  const run = exit && age >= 0 && age < quickExitMs && unchanged
    ? await Promise.resolve().then(() => effects.workerRunRecord?.(session, space!.path)).catch(() => null) : null;
  const launchFailure = run ? await accountLaunchFailure(cycle, { account: run.account, calledCli: run.calledCli, runtime, attempt: `${item.key}:${epoch}`, age, exit: exit![1], said: lastSaid(screen, profile?.environment) }, clock) : null;
  if (launchFailure) {
    if (epoch === item.epoch) recovered();
    return `${item.key} epoch ${epoch}: ${launchFailure}`;
  }
  // A successful process exit can still be an abandoned assignment: the agent stopped on a
  // lease refusal. Do not forgive it for running longer or preserving a commit first.
  // GY-3586: a run that ended inside its launch window was ended by its own dispatch, which read why
  // and started the next account under the next epoch. The snapshot keeps only the newest attempt's
  // end, so this one's is unknown here, not lost.
  const endedAtLaunch = !end && !!session.endedAt && Date.parse(session.endedAt) - Date.parse(session.startedAt) < launchStartMs(config);
  if ((leaseMissing && !endedAtLaunch && end?.end !== 'released' && end?.end !== 'submitted') || /Lease missing, expired, or superseded/.test(screen)) {
    // A newer attempt already claimed or submitted the item: this one was replaced, not lost; nothing to wake the Lead for.
    const newest = Math.max(item.epoch, item.submission?.epoch ?? 0);
    if (epoch < newest) return `${item.key} attempt ${epoch} superseded by attempt ${newest}`;
    const reason = `${item.key} epoch ${epoch}: ${leaseLossReason}`;
    await record(state, key, { kind: 'dispatch', work: item.key, principal: session.principal, epoch, state: 'failed', detail: reason,
      attempts: (previous?.attempts ?? 0) + 1, cycle: state.cycle }, clock, effects.persist);
    return reason;
  }
  if (epoch !== item.epoch) return null;
  // GY-5026: a session that exits 0 with its lease live stopped before submitting (44 of 49 in 24 h were
  // Muse Builders ending their one task mid-change). Record what it last said as the ending and keep its
  // runtime off this item, so the next attempt runs elsewhere instead of relaunching the same stop.
  if (cleanExit) {
    const said = lastSaid(screen, profile?.environment);
    const reason = `${item.key} epoch ${epoch}: the ${runtime ?? 'Builder'} session stopped (code 0) without submitting${said ? `; it last said: ${said}` : ''}`.slice(0, 500);
    recordLaunchFailure(state, runtime, item, reason, clock);
    await record(state, key, { kind: 'dispatch', work: item.key, principal: session.principal, epoch, state: 'failed', detail: reason,
      attempts: (previous?.attempts ?? 0) + 1, cycle: state.cycle }, clock, effects.persist);
    return reason;
  }
  if (age >= resumeExitWindowMs) return recovered();
  if (reading?.head && reading.head !== session.initialHead) return recovered();
  // A release, blocker, lease expiry, successful exit or unreadable inventory is not proof of a crash.
  if (!ended || age < 0 || !exit) return recovered();
  const tail = maskedTail(screen, profile?.environment, 20);
  const reason = `${item.key} epoch ${epoch}: worker exited unsuccessfully (${exit[1]}) within ${resumeExitWindowMs / 1000}s without submitting or committing${tail ? `: ${tail}` : ''}`.slice(0, 500);
  recordLaunchFailure(state, runtime, item, reason, clock);
  await record(state, key, { kind: 'dispatch', work: item.key, principal: session.principal, epoch, state: 'failed', detail: reason,
    attempts: (previous?.attempts ?? 0) + 1, cycle: state.cycle }, clock, effects.persist);
  return reason;
}

/**
 * GY-5069: a Builder session that ended within two minutes of launch with no commit and no Mainworks call is a launch
 * failure of its account on this host, not of the item: the account cools down there for 15 minutes, is broken from its
 * third within an hour, and the item is charged nothing. Returns the reason, or null when the ending is not one.
 */
async function accountLaunchFailure(cycle: Cycle, ending: { account: string | null; calledCli: boolean; runtime: string | null; attempt: string; age: number; exit: string; said: string }, now: number): Promise<string | null> {
  const account = ending.account;
  if (!account || ending.calledCli || ending.age < 0 || ending.age >= quickExitMs) return null;
  const reason = `the ${ending.runtime ?? 'Builder'} session on ${account} ended ${Math.round(ending.age / 1000)}s after launch (${ending.exit}) ${quickExitEnding}${ending.said ? `; it last said: ${ending.said}` : ''}`.slice(0, 500);
  const failures = recordLaunchCooldown(cycle.state, { account, host: cycle.config.hostId, attempt: ending.attempt, reason }, now);
  // A refused broken mark keeps neither the cooldown nor the ending waiting: the account's next launch failure within the hour marks it again.
  if (failures >= brokenAfterLaunchFailures) await Promise.resolve().then(() => cycle.effects.markAccountBroken?.(account, ending.said || reason, now)).catch(() => undefined);
  await cycle.effects.persist(cycle.state);
  return reason;
}

/**
 * GY-5069: a worker that exited inside dispatch's startup observation ended its session at once, and dispatch fails on
 * it. The same rule as at session end applies there and then: with no commit and no Mainworks call the ending is a launch
 * failure of its account on this host and the reason comes back; null keeps the item's failed launch.
 */
export async function launchObservationExit(cycle: Cycle, item: Pick<Work, 'key'>, error: HeadlessWorkerExit, environment: Record<string, string> | undefined): Promise<string | null> {
  const launch = error.launch;
  if (!launch) return null;
  const session = { pane: null, agentName: null, transcript: runTranscript(launch.run) };
  const [run, reading, screen] = await Promise.all([
    Promise.resolve().then(() => cycle.effects.workerRunRecord?.(session, launch.path)).catch(() => null),
    Promise.resolve().then(() => cycle.effects.worktreeState?.({ path: launch.path, epoch: error.epoch })).catch(() => null),
    Promise.resolve().then(() => cycle.effects.sessionScreen?.(session)).catch(() => null),
  ]);
  if (!run || !launch.initialHead || reading?.head !== launch.initialHead) return null;
  return accountLaunchFailure(cycle, { account: run.account, calledCli: run.calledCli, runtime: launch.runtime, attempt: `${item.key}:${error.epoch}`,
    age: cycle.now() - Date.parse(launch.runtimeStartedAt), exit: launch.exit, said: lastSaid(screen ?? '', environment) }, cycle.now());
}

/** The last LINES lines of a session's screen, credentials masked. */
function maskedTail(screen: string, environment: Record<string, string> | undefined, lines: number) {
  // Mask full values before taking a tail or bounding it: cutting a secret first can leak a prefix.
  let safe = screen;
  for (const [name, value] of Object.entries({ ...process.env, ...environment })) {
    if (value && /token|password|passwd|secret|api[_-]?key|authorization/i.test(name)) safe = safe.split(value).join('[redacted]');
  }
  return redactString(safe.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').filter(line => line.trim()).slice(-lines).join('\n')).trim();
}
/** What a session last said, its last three lines on one line. */
const lastSaid = (screen: string, environment: Record<string, string> | undefined) => maskedTail(screen, environment, 3).split('\n').map(line => line.trim()).filter(Boolean).join(' / ');
