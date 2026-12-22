// Concern: the loop's Lead session — launched when absent, adopted when visible, failed over on a limit notice, an expired login or exit, rotated on its interval, woken on changed causes or its heartbeat.
import { statSync } from 'node:fs';
import { PRODUCT_NAME } from '../model/product.js';
import { endedRuntimeStates } from '../model/sessions.js';
import type { FleetAccount } from '../model/registry.js';
import type { MasterConfig } from '../master/profiles.js';
import type { Work } from '../model/work.js';
import { parkedOnHuman } from '../model/human-request.js';
import { observationWindowHold } from '../model/work.js';
import { formatDuration } from '../model/duration.js';
import type { ExhaustionSignal } from '../model/capacity.js';
import { detectPaneLoggedOut, detectRuntimeExhaustion } from '../master/runtime-prompt.js';
import { capacityRefusal } from '../fleet.js';
import { masterCauses, masterCausePrompt, messageCauses, notMovingWakeRepeatMs, unclaimedAttention, type MasterCause } from './master-stalled-delivery.js';
import { trustedSender } from '../trusted-sender.js';
import { planReviewCauses, recordPlanReview } from './plan-review.js';
import { outcomeAlarmCauses } from './outcome-alarm.js';
import { normalizeFailureReason } from './repeated-failure.js';
import { captureConversation } from '../master/conversation.js';
import { masterHandover } from '../master/master-session.js';
import { stableCliPath } from '../install/cli-release.js';
import { herdrNameTaken, herdrWorkspaceOf } from '../master/herdr.js';
import { launchGraceMs } from '../model/registry-sessions.js';
import { paneAlreadyGone } from '../request-settlement.js';
import { quietedBaseFailures } from './cycle-merge-writer.js';
import { heavyJobsDirectory, readHeavyDrain } from '../master/verification-slots.js';
import { actionDetailMax, emptyMasterSession, message, touchStanding, type DaemonState, type MasterSessionState } from './state.js';
import type { DaemonEffects } from './effects.js';
import { closePane, iso, note, recordAction, tryNote } from './cycle-actions.js';
import type { Cycle } from './cycle.js';

/** The key the master session's launch is handed to the launcher under. */
export const masterLaunchKey = 'master:launch';
const masterFailoverKey = 'master:failover';
/** GY-3336: consecutive identical master-launch failures before backing off (1 min doubling, cap 15 min) with one standing line. */
export const masterLaunchBackoffAfter = 3;
export const masterLaunchRetryMs = (attempts: number) => Math.min(60_000 * 2 ** Math.max(0, attempts - masterLaunchBackoffAfter), 15 * 60_000);
/** GY-3519: two identical master launch failures on one account hold that account unusable for an hour. */
const masterAccountFailoverAfter = 2;
const masterAccountHoldMs = 3_600_000;
const masterKey = (config: Pick<MasterConfig, 'forPerson'>, base: string) => config.forPerson ? `${base}:${config.forPerson}` : base;
const masterLaunchFailureReason = (error: unknown) =>
  normalizeFailureReason(message(error).replace(/\bin pane\s+\S+/g, 'in pane'));
/** GY-5246: a settings file's identity for the trust hold — its size and mtime — or null once it is gone. */
const settingsStamp = (file: string) => { try { const entry = statSync(file); return `${entry.size}:${entry.mtimeMs}`; } catch { return null; } };
/** GY-5246: the one attention line for a Lead launch held on its folder-trust prompt, and what the owner can do. */
export const trustHoldLine = (file: string) => `The Lead does not start: Claude Code asks to trust its folder, which would load ${file}, and ${PRODUCT_NAME} never accepts that.`;
export const trustHoldNext = (file: string, leadRules: boolean) => leadRules
  ? `Trust the folder once in the Lead's Claude Code, then touch ${file}; the Lead launches again when the file changes. Removing it does not last: the Lead's own rules are written back into it at each launch`
  : `Remove ${file} from the Lead's checkout, or trust the folder once in the Lead's Claude Code and then touch it; the Lead launches again when the file changes`;
const activeUnusableAccounts = (master: DaemonState['master'], now: number) =>
  Object.fromEntries(Object.entries(master.unusableAccounts ?? {}).filter(([, entry]) => Date.parse(entry.until) > now));

/** GY-4194: maximum backed-off heartbeat interval (8 hours). */
export const maxHeartbeatMinutes = 8 * 60;

/** GY-4194: whether an open item can move inside the factory (not held, not waiting on a human or unfinished dependency). */
export function canMoveForHeartbeat(item: Work, all: readonly Work[], now: number): boolean {
  if (item.stage === 'done' || item.hold || parkedOnHuman(item) || observationWindowHold(item, new Date(now))) return false;
  if ((item.agentRequests ?? []).some(request => request.state === 'open' && (!!request.humanDecision || request.decider?.kind === 'human'))) return false;
  return !item.dependencies?.some(id => { const dep = all.find(entry => entry.id === id); return dep !== undefined && dep.stage !== 'done'; });
}

/** GY-4194: backed-off heartbeat interval in minutes — base * 2^streak, capped at 8 hours. */
export function heartbeatIntervalMinutes(baseMinutes = 30, streak = 0): number {
  return Math.min(Math.max(baseMinutes, maxHeartbeatMinutes), baseMinutes * 2 ** Math.min(streak, 10));
}

/** GY-4194: one-line status summary of the next Lead heartbeat. */
export function nextHeartbeatLine(master: MasterSessionState, open: readonly Work[], baseMinutes: number | undefined, now: number): string {
  if (!open.some(item => canMoveForHeartbeat(item, open, now))) return 'Paused (no movable work)';
  const since = Date.parse(master.lastWake?.at ?? master.startedAt ?? '');
  if (!Number.isFinite(since)) return 'None (no Lead session)';
  const interval = heartbeatIntervalMinutes(baseMinutes ?? 30, master.heartbeatStreak);
  const nextAt = since + interval * 60_000;
  if (nextAt <= now) return `Due now (interval ${formatDuration(interval)})`;
  return `${iso(nextAt)} (in ${formatDuration(Math.ceil((nextAt - now) / 60_000))}, interval ${formatDuration(interval)})`;
}

async function collectMasterCauses(cycle: Cycle, open: Work[], sessions: NonNullable<DaemonEffects['masterSession']>, extra: MasterCause[] = []): Promise<MasterCause[]> {
  const { config, state, effects } = cycle;
  const flow = config.forPerson ? null : await Promise.resolve(effects.flow?.() ?? null).catch(() => null);
  const notMoving = flow?.notMoving ?? [];
  const checks = cycle.snapshot.workerVerifications?.filter(job => job.state === 'queued' && job.host === config.hostId).map(job => job.key);
  // GY-4779: a base failure the merge writer's own revert answered or is answering is no cause: the hold lifts by itself.
  // GY-5233: a goal done, a goal stalled 30 minutes, or reactive fixes spiking asks the Lead to review the plan.
  const review = config.forPerson ? [] : planReviewCauses(cycle.snapshot.work, state.master, cycle.now(), item => canMoveForHeartbeat(item, cycle.snapshot.work, cycle.now()));
  // GY-5661: an outcome number past its limit wakes the Lead once a day.
  const outcomes = config.forPerson ? [] : outcomeAlarmCauses(state.master, flow?.outcomes, cycle.now());
  return [...masterCauses(open, state.actions, state.failureRuns, cycle.now(), notMoving, { heavy: !!readHeavyDrain(heavyJobsDirectory()), builders: cycle.buildersPaused, checks }, quietedBaseFailures(state.mergeWriter), flow?.bottleneck), ...review, ...outcomes, ...extra, ...(await sessions.pendingCauses?.(open) ?? [])];
}

/** GY-5304: how long one Lead session may run before the loop rotates it onto a fresh one, when `run.masterSessionMinutes` sets no interval (minutes). */
export const defaultMasterSessionMinutes = 240;

/**
 * The loop's master: launched when absent, adopted when visible, failed over on limit/exit (GY-2949), woken on changed causes.
 * GY-5304: a Lead whose login expired — its pane says so, or the registry already holds its account as not logged in — is ended
 * and relaunched on the role's next account the same cycle, and a Lead older than its rotation interval is rotated.
 * `registry` is the registry document the dispatch step read; null leaves the pane's screen as the only reading.
 */
export async function masterSession(cycle: Cycle, open: Work[], registry: { accounts: Pick<FleetAccount, 'name' | 'quota'>[] } | null = null) {
  const { config, state, effects, herdr, clock } = cycle, sessions = effects.masterSession;
  if (!sessions || !herdr.available) return;
  const movable: Work[] = [], unmovableIds: string[] = [];
  for (const item of open) if (canMoveForHeartbeat(item, open, cycle.now())) movable.push(item); else unmovableIds.push(item.id);
  const previouslyHeld = new Set(state.master.heldIds), lifted = movable.filter(item => previouslyHeld.has(item.id));
  const liftedCauses: MasterCause[] = lifted.map(item => ({ key: `unheld:${item.id.slice(0, 50)}`, detail: `${item.key}: hold or external block lifted; item can move again`, digest: String(item.revision) }));
  // GY-3345: unreadable peer messages keep already-delivered keys so none is delivered twice.
  const messages = config.forPerson ? [] : await Promise.resolve(effects.masterMessages?.() ?? []).catch(() => null);
  const causes = [...(await collectMasterCauses(cycle, open, sessions, liftedCauses)), ...messageCauses(messages ?? [], config.cliPath, config.peers?.map(peer => peer.name) ?? [])];
  const current = new Set(causes.map(cause => cause.key));
  if (!messages) for (const key of Object.keys(state.master.subjects)) if (key.startsWith('message:')) current.add(key);
  for (const item of open) if (item.mergeLedger?.state === 'intent' && item.mergeLedger.head === item.candidate?.sha && item.mergeLedger.baseTip)
    current.add(`base:${item.mergeLedger.baseTip}`);
  for (const key of Object.keys(state.master.subjects)) if (!current.has(key)) delete state.master.subjects[key];
  for (const key of Object.keys(state.master.subjectWakes)) {
    if (current.has(key) || (key.startsWith('not-moving:') && cycle.now() - Date.parse(state.master.subjectWakes[key]!) < notMovingWakeRepeatMs)) continue;
    delete state.master.subjectWakes[key];
  }
  const master = state.master, handle = herdr.agents.find(agent => agent.name === (master.agentName ?? config.masterAgentName));
  const recoveryKey = masterKey(config, 'master:continuity');
  let recoveryFailed = false, recoveryError: string | undefined;
  // GY-4966: an agy master records no native conversation, so there is none to recover.
  if ((!master.continuity && sessions.initialize && (handle || master.startedAt || master.account) && (master.runtime ?? handle?.agent) !== 'agy') || (!handle && master.continuity)) {
    try {
      if (master.continuity) await captureConversation(master.continuity.current);
      else master.continuity = await sessions.initialize!(master, handle, Object.values(state.actions).filter(action => action.kind === 'wake' && action.state === 'done').map(action => action.detail));
      if (state.actions[recoveryKey]?.state === 'failed') await note(cycle, recoveryKey, 'session', null, 'done', 'Master continuity recovery succeeded');
      await effects.persist(state);
    } catch (error) {
      // GY-4966: after an agy master's failover clears its runtime, its account names agy: nothing to recover.
      if (!(error as { noNativeConversation?: boolean })?.noNativeConversation) {
        recoveryFailed = true;
        recoveryError = message(error);
        const detail = `Master continuity recovery failed; retrying next cycle and retaining its state: ${recoveryError}`;
        if (state.actions[recoveryKey]?.detail !== detail) await note(cycle, recoveryKey, 'session', null, 'failed', detail);
        else touchStanding(state, recoveryKey, iso(cycle.now()));
      }
    }
  }
  if (!handle) {
    // GY-3237: close a master pane left in a migrated private Herdr workspace before relaunching.
    const pane = state.master.pane, workspace = pane ? herdrWorkspaceOf(pane) : null, key = `${masterKey(config, 'master:migrate-pane')}:${pane}`;
    if (sessions.closeMigratedPane && config.herdrInstance && pane && workspace && workspace !== config.herdrWorkspace && state.actions[key]?.state !== 'done') {
      await tryNote(cycle, key, 'failover', null, async () => {
        await Promise.resolve(sessions.closeMigratedPane!(pane, config.herdrInstance!)).catch(error => { if (!paneAlreadyGone(error)) throw error; });
        state.master = { ...state.master, pane: null };
        return `Closed the master pane ${pane} the Herdr migration left in workspace ${workspace}; the private server can drain and the master relaunches into workspace ${config.herdrWorkspace} with a confinement that reaches it`;
      }, `Could not close the master pane ${pane} the Herdr migration left in workspace ${workspace}`);
    }
    submitMasterLaunch(cycle, open, recoveryError);
    return;
  }
  // GY-5246: a Lead on screen is not held; the hold its launch was under is over.
  if (master.trustHold) master.trustHold = null;
  if (!master.agentName) state.master = { ...master, agentName: handle.name ?? config.masterAgentName, pane: handle.pane_id ?? null, startedAt: cycle.snapshot.now, adopted: true };
  if (handle.pane_id) state.master.pane = handle.pane_id;
  if (!state.master.startedAt) state.master.startedAt = cycle.snapshot.now;
  // GY-2949: fail over a master pane that hit a provider limit, exited, or sat as a bare shell for two cycles.
  if (!recoveryFailed && !cycle.launcher.busy(masterKey(config, masterLaunchKey))) {
    const liveMaster = state.master, exited = endedRuntimeStates.includes(handle.agent_status ?? ''), pane = handle.pane_id ?? liveMaster.pane ?? null;
    const screen = pane ? await Promise.resolve(effects.sessionScreen?.({ pane, agentName: liveMaster.agentName })).catch(() => null) ?? null : null;
    // GY-5304: the registry already holding the Lead's account as not logged in is the same refusal as the login-expired screen, whatever the pane shows.
    const screenLogin = screen !== null ? detectPaneLoggedOut(screen) : null;
    const held = registry?.accounts.find(account => account.name === liveMaster.account);
    const login: ExhaustionSignal | null = screenLogin
      ?? (held?.quota.loggedIn === false ? { reason: held.quota.reason || `${held.name} is not logged in`, resetsAt: null } : null);
    let notice: ExhaustionSignal | null = login ?? (screen !== null ? detectRuntimeExhaustion(screen, liveMaster.runtime, clock) : null);
    const bare = handle.agent === null && !exited;
    liveMaster.misses = bare ? liveMaster.misses + 1 : 0;
    const gone = exited || (bare && liveMaster.misses >= 2);
    // GY-5304: a Lead older than its rotation interval (run.masterSessionMinutes; default 240) is rotated onto a fresh session.
    const minutes = config.run.masterSessionMinutes ?? defaultMasterSessionMinutes;
    const rotation = !notice && !gone && Date.parse(liveMaster.startedAt ?? '') + minutes * 60_000 <= clock;
    if (notice || gone || rotation) {
      let reason = login ? `its sign-in expired: ${login.reason}` : notice ? `its pane showed its provider's limit notice: ${notice.reason}` : bare ? 'its pane held a bare shell with no agent on two consecutive cycles, so the session is gone' : rotation ? `it ran past its rotation interval of ${minutes} minutes` : `its pane's runtime reports ${handle.agent_status}, so the session is gone`;
      let falseAlarm = false;
      const key = masterKey(config, masterFailoverKey);
      try {
        if (notice && (!login || screenLogin) && liveMaster.account && sessions.exhaust) {
          const checked = await sessions.exhaust(liveMaster.account, notice);
          // GY-5304: a login refusal's recheck window running out is no pass — the account is signed out until a live check says otherwise.
          if (checked?.available || checked?.until && !login && Date.parse(checked.until) <= clock) {
            if (!gone) falseAlarm = true;
            else { notice = null; reason = 'its session exited; its account passed the live check'; }
          } else if (checked?.until && !login) {
            notice = { ...notice, reason: checked.reason ?? notice.reason, resetsAt: checked.until };
            reason = `its account failed the live request: ${notice.reason}`;
          }
        }
        if (!falseAlarm) {
          await closePane(effects, handle.pane_id);
          state.master = { ...liveMaster, agentName: null, pane: null, runtime: null, adopted: false, rotations: liveMaster.rotations + 1, misses: 0,
            lastEnd: { cause: notice && !login ? 'exhausted' : rotation ? 'budget' : 'exited', at: iso(clock), detail: reason.slice(0, 500) }, limitedUntil: notice?.resetsAt ?? null };
          const hold = login ? 'the account is signed out until its login works, and ' : notice ? 'the account it spent is held until its reset, and ' : '';
          await note(cycle, key, 'failover', null, 'done', `The master session ${liveMaster.agentName} is treated as absent (${reason}); ${hold}the master launches on the role's next account`);
          submitMasterLaunch(cycle, open, undefined, pane, rotation);
          return;
        }
      } catch (error) { await note(cycle, key, 'failover', null, 'failed', `Could not fail the master session over: ${message(error)}`); return; }
    }
  }
  // GY-4029: unclaimed attention past 30 min with no live master registry session triggers relaunch.
  if (unclaimedAttention(open, cycle.now()).length && sessions.live && !(await sessions.live()).length) {
    await closePane(effects, handle.pane_id);
    submitMasterLaunch(cycle, open, undefined, handle.pane_id ?? null);
    return;
  }
  const repeatDue = (cause: { key: string; repeatMs?: number }) => {
    if (!cause.repeatMs) return false;
    const last = Date.parse(state.master.subjectWakes[cause.key] ?? '');
    return !Number.isFinite(last) || cycle.now() - last >= cause.repeatMs;
  };
  const changed = causes.filter(cause => !cause.quiet && (cause.key.startsWith('not-moving:') && cause.repeatMs ? repeatDue(cause) : state.master.subjects[cause.key] !== cause.digest || repeatDue(cause)));
  const target = handle.pane_id ?? state.master.pane ?? handle.name;
  const since = Date.parse(state.master.lastWake?.at ?? state.master.startedAt ?? cycle.snapshot.now);
  const heartbeat = !changed.length && movable.length > 0 && cycle.now() - since >= heartbeatIntervalMinutes(config.run.masterHeartbeatMinutes ?? 30, state.master.heartbeatStreak) * 60_000;
  if ((!changed.length && !heartbeat) || !target || !sessions.wake) {
    if (!lifted.length) state.master.heldIds = unmovableIds;
    if (!movable.length) state.master.heartbeatStreak = 0;
    return;
  }
  // GY-5106: either wake names its sender, the install's own loop.
  const prompt = changed.length ? masterCausePrompt(changed, config.repository) : `Mainworks coordinator heartbeat: open in-scope work remains. This wake is from ${trustedSender('loop', config.repository)}. Continue from node ${stableCliPath(config.cliPath)} master status, diagnose stalled work and advance typed agent actions with every gate intact. Act without asking for routine human approval; when a gate stands in the way of a better path, ask the owner in one line for permission to take it.`;
  const key = masterKey(config, 'master:wake');
  cycle.launcher.submit(key, [], async sink => {
    try {
      await sessions.wake!(target, prompt, state.master.continuity);
      const at = iso(cycle.now());
      for (const cause of changed) { state.master.subjects[cause.key] = cause.digest; if (cause.repeatMs) state.master.subjectWakes[cause.key] = at; }
      state.master.lastWake = { at, causes: changed.map(cause => cause.key).slice(0, 20), heartbeat };
      recordPlanReview(state.master, changed, at);
      state.master.heartbeatStreak = heartbeat ? state.master.heartbeatStreak + 1 : 0;
      state.master.heldIds = unmovableIds;
      sink.push(await recordAction(cycle, key, 'wake', null, 'done', prompt, { attempts: 1 }));
    } catch (error) { sink.push(await recordAction(cycle, key, 'wake', null, 'failed', `Could not wake the master: ${message(error)}`)); }
  });
}

/** Launch the absent or failed-over master session on the launcher, ending previous registry sessions first; `fresh` (GY-5304, a rotation) starts a new conversation rather than resuming the old one. */
function submitMasterLaunch(cycle: Cycle, open: Work[], recoveryError?: string, closedPane: string | null = null, fresh = false) {
  const { config, state, effects, launcher } = cycle, sessions = effects.masterSession!;
  const launchKey = masterKey(config, masterLaunchKey), standing = state.actions[launchKey];
  const hold = state.master.trustHold;
  // GY-5246: a launch held on the folder-trust prompt for a settings file launches again once the file changes or is gone.
  if (hold && settingsStamp(hold.file) === hold.stamp) return;
  state.master.trustHold = null;
  if (cycle.checkoutTrustRefused?.has('master') || launcher.busy(launchKey)
    || (standing?.state === 'failed' && standing.attempts >= masterLaunchBackoffAfter && cycle.now() - Date.parse(standing.at) < masterLaunchRetryMs(standing.attempts))) return;
  const failoverKey = masterKey(config, masterFailoverKey);
  launcher.submit(launchKey, [], async sink => {
    const signedOut = new Set<string>();
    let pendingFailover: { account: string; count: number; error: unknown; detail: string } | null = null, clearedHolds = false;
    /** GY-5625: the stale pane closed after Herdr's agent_name_taken refusal and that refusal; one close and one retry a cycle. */
    let nameTaken: { pane: string; refusal: string } | null = null;
    const flushFailover = async () => {
      if (!pendingFailover) return;
      sink.push(await recordAction(cycle, failoverKey, 'failover', null, 'done', pendingFailover.detail, { attempts: pendingFailover.count }));
      pendingFailover = null;
    };
    for (;;) {
      const unusable = activeUnusableAccounts(state.master, cycle.now());
      state.master.unusableAccounts = unusable;
      const exclude = [...new Set([...Object.keys(unusable), ...signedOut])];
      try {
        // GY-3091: end every live master-role registry session before launching a replacement.
        if (sessions.end) {
          const recorded = state.master.session, agent = state.master.agentName ?? config.masterAgentName, pane = closedPane ?? state.master.pane;
          const live = sessions.live ? (await sessions.live()).filter(session => session.id === recorded || cycle.now() - Date.parse(session.selectedAt) >= launchGraceMs).map(session => session.id) : recorded ? [recorded] : [];
          for (const id of live) {
            const reason = id === recorded && pane ? `the master session's pane ${pane} is absent from Herdr's inventory; the loop launches its replacement`
              : `no pane in Herdr's inventory runs the master agent ${agent}${pane ? ` (the loop's last master pane ${pane} is absent)` : ''}; the loop launches its replacement`;
            try { await sessions.end(id, reason); }
            catch (error) { throw new Error(`Could not end the previous master registry session ${id} (${reason}): ${message(error)}`); }
          }
        }
        const causes = await collectMasterCauses(cycle, open, sessions);
        const { recoveryFailures, ...oldMaster } = state.master;
        const failures = recoveryError ? [...recoveryFailures, { at: iso(cycle.now()), error: recoveryError, master: oldMaster }] : recoveryFailures;
        const previous = recoveryError || fresh ? null : state.master.continuity;
        const recoveryHandoff = recoveryError ? `Previous native history is unreadable and has NOT been recovered. Recovery error: ${recoveryError}. Its history and original session provenance are retained in master.recoveryFailures; retry recovery from those references when readable. Continue current authoritative work without waiting for human approval.` : '';
        const launched = await sessions.launch([masterHandover({ work: open, cliPath: config.cliPath, repository: config.repository }), ...(recoveryError ? [recoveryHandoff] : []), ...(causes.some(cause => !cause.quiet) ? [masterCausePrompt(causes.filter(cause => !cause.quiet), config.repository)] : [])].join('\n'), previous, exclude.length ? { exclude } : undefined);
        const at = iso(cycle.now());
        state.master = { ...emptyMasterSession(), ...launched, continuity: launched.continuity ?? previous, recoveryFailures: failures, startedAt: at,
          unusableAccounts: activeUnusableAccounts(state.master, cycle.now()),
          subjects: Object.fromEntries(causes.map(cause => [cause.key, cause.digest])),
          subjectWakes: {
            ...Object.fromEntries(Object.entries(state.master.subjectWakes).filter(([key, sentAt]) => key.startsWith('not-moving:') && cycle.now() - Date.parse(sentAt) < notMovingWakeRepeatMs)),
            ...Object.fromEntries(causes.filter(cause => cause.repeatMs).map(cause => [cause.key, at])),
          },
          lastWake: causes.length ? { at, causes: causes.map(cause => cause.key).slice(0, 20), heartbeat: false } : null,
          heartbeatStreak: 0, heldIds: open.filter(item => !canMoveForHeartbeat(item, open, cycle.now())).map(item => item.id),
          lastReview: state.master.lastReview, planStalls: state.master.planStalls };
        recordPlanReview(state.master, causes.filter(cause => !cause.quiet), at);
        await flushFailover();
        sink.push(await recordAction(cycle, launchKey, 'session', null, 'done', `Launched the master session ${launched.agentName} in pane ${launched.pane}${nameTaken ? ` after closing the stale pane ${nameTaken.pane} that held its name` : ''}`, { attempts: 1 }));
        return;
      } catch (error) {
        // GY-5246: a folder-trust prompt that would load a settings file fails the same way on every
        // account and is never answered: one standing line, and no launch until the file changes.
        const settingsFile = (error as { settingsFile?: unknown })?.settingsFile;
        if (typeof settingsFile === 'string' && settingsFile) {
          await flushFailover();
          const stamp = settingsStamp(settingsFile);
          state.master.trustHold = stamp ? { file: settingsFile.slice(0, 1000), stamp, leadRules: (error as { leadRules?: unknown })?.leadRules === true } : null;
          sink.push(await recordAction(cycle, launchKey, 'session', null, 'failed', trustHoldLine(settingsFile).slice(0, actionDetailMax), { attempts: 1 }));
          return;
        }
        // GY-5625: a stale pane in this install's Herdr scope still holds the master's own name: close it and retry once.
        if (!nameTaken && herdrNameTaken(error)) {
          const name = config.masterAgentName, holder = (await Promise.resolve().then(() => effects.agents()).catch(() => [])).find(agent => agent.name === name)?.pane_id;
          const closeError = holder ? await closePane(effects, holder).then(() => null, (failure: unknown) => failure) : null;
          if (holder && !closeError) { nameTaken = { pane: holder, refusal: message(error) }; continue; }
          if (closeError && error instanceof Error) error.message = `${error.message}; closing the stale pane ${holder} that held the name failed: ${message(closeError)}`;
        }
        if (nameTaken && error instanceof Error) error.message = `${nameTaken.refusal}; the loop closed the stale pane ${nameTaken.pane} that held the name and retried once; the retry failed: ${error.message}`;
        const login = (error as { signedOutAccount?: string })?.signedOutAccount;
        if (login && !signedOut.has(login)) { signedOut.add(login); continue; }
        const exhausted = exclude.length > 0 && (error as { accountsExhausted?: unknown })?.accountsExhausted === true && !capacityRefusal(error);
        if (exhausted) { state.master.unusableAccounts = {}; if (!pendingFailover && !clearedHolds) { clearedHolds = true; continue; } }
        let reportError = error;
        if (exhausted && pendingFailover) { reportError = pendingFailover.error; pendingFailover = null; }
        else {
          await flushFailover();
          const reason = masterLaunchFailureReason(error);
          const failedAccount = typeof (error as { account?: unknown })?.account === 'string' && (error as { account: string }).account ? (error as { account: string }).account : null;
          if (failedAccount && reason && !exclude.includes(failedAccount)) {
            const priorFailure = state.master.launchFailures?.[failedAccount], count = priorFailure?.reason === reason ? priorFailure.count + 1 : 1;
            if (count >= masterAccountFailoverAfter && !clearedHolds) {
              state.master.unusableAccounts = { ...unusable, [failedAccount]: { until: iso(cycle.now() + masterAccountHoldMs), reason: reason.slice(0, 500) } };
              const rest = { ...(state.master.launchFailures ?? {}) };
              delete rest[failedAccount];
              state.master.launchFailures = rest;
              pendingFailover = { account: failedAccount, count, error, detail: `Skipped ${failedAccount} for the master for 1 hour after ${count} identical launch failures (${message(error)}); trying the next account.`.replace(/\s+/g, ' ').slice(0, actionDetailMax) };
              continue;
            }
            state.master.launchFailures = { ...(state.master.launchFailures ?? {}), [failedAccount]: { reason: reason.slice(0, 500), count, at: iso(cycle.now()) } };
          }
        }
        const reportReason = masterLaunchFailureReason(reportError), prior = state.actions[launchKey];
        const same = !!reportReason && prior?.state === 'failed' && normalizeFailureReason(prior.detail.replace(/\bin pane\s+\S+/g, 'in pane')).endsWith(reportReason);
        const attempts = same ? (prior.attempts ?? 0) + 1 : 1;
        const retried = iso(cycle.now() + masterLaunchRetryMs(Math.max(attempts, masterLaunchBackoffAfter)));
        const detail = attempts >= masterLaunchBackoffAfter
          ? `The master session's launch failed the same way ${attempts} times, so the loop backs off and retries it at ${retried} instead of opening a pane each cycle: ${message(reportError)}`
          : `The master session could not be launched; the next cycle tries again: ${message(reportError)}`;
        sink.push(await recordAction(cycle, launchKey, 'session', null, 'failed', detail.slice(0, actionDetailMax), { attempts }));
        // GY-4029: when no account can run the master, mark unclaimed attention items as master-spent so they list for the owner.
        if ((reportError as { accountsExhausted?: unknown })?.accountsExhausted === true && !capacityRefusal(reportError)) {
          const skipped = ((reportError as { skipped?: { environment: string; profile: string; reason: string }[] })?.skipped ?? []).slice(0, 40);
          const accounts = skipped.length ? skipped.map(skip => ({ account: skip.environment.slice(0, 80), profile: skip.profile.slice(0, 80), resetsAt: null, reason: skip.reason.slice(0, 500) }))
            : [{ account: 'none', profile: 'master', resetsAt: null, reason: message(reportError).slice(0, 500) || 'no account can run the master' }];
          for (const item of new Map(unclaimedAttention(open, cycle.now()).map(({ item }) => [item.id, item])).values())
            await Promise.resolve(effects.reportCapacity?.(item, { event: 'spent', role: 'master', accounts }))
              .catch(failure => cycle.log(`[mainworks-master] could not list ${item.key} for the owner: ${message(failure)}`));
        }
        return;
      }
    }
  });
}
