// Concern: the cycle's close step — end finished, failed-launch and attempt-bound sessions, reclaim lapsed leases, leftover worktrees and panes, and read the host's headroom, pressure and blockers.
import type { Work } from '../model/work.js';
import { gateRecordPath, readGateRecord } from '../batch-gate.js';
import type { CoordinationRounds } from '../server/work-view.js';
import { settledPurpose } from '../model/session-state.js';
import { attemptClaimedAt, attemptProgressFresh, attemptProgressWindowMs, noFileChangeEnding } from '../model/attempt-bound.js';
import { attemptCeilingMs, boundMinutes } from '../master/attempt-bound.js';
import { liveSessions } from '../model/registry-sessions.js';
import { exhaustionEvidence } from '../model/account-quota.js';
import { quotaExhaustedEnding } from '../model/capacity.js';
import type { FleetAccount } from '../model/registry.js';
import { skipHostHelperUpdate } from '../hosts.js';
import { hostShimDigest } from '../host-shim.js';
import { recordLaunchFailure } from './sessions.js';
import { record, type DaemonEffects } from './effects.js';
import { message, type DaemonState } from './state.js';
import { diskHeadroomStep } from './disk-headroom.js';
import { cpuPressureStep, heatClear, sessionUsageStep } from './cpu-pressure.js';
import { causeCleared, environmentCause } from './environment-blockers.js';
import { tallyLeftovers } from './leftovers.js';
import { earlyExitKey, silentLaunchMs, workerLaunchHealth } from './worker-launch-health.js';
import { closePane, iso, note, recordAction, tryNote } from './cycle-actions.js';
import { reclaimHostLeftovers, reclaimWorktrees } from './cycle-reclaim.js';
import { sharedRegistryRead } from './cycle-dispatch.js';
import type { Cycle } from './cycle.js';

const sessionEpoch = (session: { id: string; epoch?: number | null }) => session.epoch ?? Number(/:(\d+)$/.exec(session.id)?.[1]);

const recordSessionPatch = (effects: DaemonEffects, item: Work, session: NonNullable<Work['sessions']>[number], patch: { state: 'running' | 'finished'; outcome?: string; workTree?: { head: string | null; dirty: string | null; at: string } }) =>
  effects.recordSession?.(item, { id: session.id, kind: session.kind, principal: session.principal, runtime: session.runtime, host: session.host, subject: session.subject, ...patch });
/**
 * GY-5494: why a Builder session's account can no longer run it — the registry read it signed out, broken or
 * exhausted after the session started — or null. Such a session only holds its lease and Builder slot.
 */
function unusableAccount(account: FleetAccount | undefined, startedAt: string, now: number): string | null {
  const quota = account?.quota, readAt = Date.parse(quota?.since ?? quota?.observedAt ?? '');
  if (!account || !quota || !(readAt > Date.parse(startedAt))) return null;
  const why = quota.loggedIn === false ? 'is signed out' : quota.state === 'broken' ? 'is broken' : exhaustionEvidence(quota, now) ? 'is exhausted' : null;
  // GY-5736: an exhausted account's stop names the quota ending, so the attempt counts toward no bound of the item.
  return why && `${why === 'is exhausted' ? `${quotaExhaustedEnding}: ` : ''}its account ${account.name} ${why}${quota.reason ? ` (${quota.reason})` : ''}`;
}
const isControlPlaneUnreachable = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  if ((error as { confirmedRefusal?: unknown }).confirmedRefusal === true) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number') return status === 502 || status === 503 || status === 504;
  const name = (error as { name?: unknown }).name;
  if (name === 'TimeoutError' || name === 'AbortError' || name === 'FleetUnreachableError') return true;
  const text = typeof (error as { message?: unknown }).message === 'string' ? (error as { message: string }).message : '';
  return /^(?:fetch failed|terminated)$/i.test(text)
    || /is unreachable:|operation was aborted due to timeout|timed out|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT/i.test(text);
};

/** GY-5484: how long one cycle's close step waits on its control-plane calls; those still waiting at its end finish beside the cycle. */
export const closePlaneWaitMs = 10_000;
/** GY-5484: the close step's control-plane calls still waiting on a slow plane, per loop; the next cycle starts no new round while these wait. */
const planeRounds = new WeakMap<DaemonState, Promise<unknown>>();

export async function closeStep(cycle: Cycle) {
  const attemptedPanes = new Set<string>(), reported = cycle.performed, cycleNumber = cycle.state.cycle, original = cycle.effects;
  // GY-5484: the step's notes go to their own list, handed to the cycle as the step ends; a session flow still waiting on the plane then reports through the launcher when it settles.
  cycle = { ...cycle, performed: [], effects: { ...original, closeSession: pane => {
    attemptedPanes.add(pane);
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([Promise.resolve().then(() => original.closeSession(pane)), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('session close timed out after 5s; retrying next cycle')), 5_000);
    })]).finally(() => clearTimeout(timer));
  } } };
  try { await closeWork(cycle, attemptedPanes); }
  finally {
    reported.push(...cycle.performed);
    const handed = cycle.performed.length;
    planeRounds.get(cycle.state)?.then(() => {
      const waiting = cycle.performed.splice(handed);
      if (waiting.length) cycle.launcher.submit(`close-plane:${cycleNumber}`, [], async sink => { sink.push(...waiting); });
    });
  }
}

/**
 * GY-5484: the close step's control-plane calls — a session record for each live Builder whose worktree changed, the registry
 * document, registry-session ends, lease reclaims, unblocks and closures — queue on the plane's coordination lock, and under load
 * each answers slowly, so the unreachable short-circuit (GY-4968) never fired and the step ran past its timeout
 * (cryptob1/mainworks, cycles 117278, 117280 and 117293, 2026-12-09). The calls now share one wait per cycle: those still
 * waiting at its end finish beside the cycle and record their outcomes, the rest wait for the next cycle, and no new round
 * starts while one is still waiting; the round it leaves waiting is in planeRounds for closeStep to report.
 */
async function closeWork(cycle: Cycle, attemptedPanes: Set<string>): Promise<void> {
  const { config, state, effects, snapshot, clock } = cycle;
  // GY-4968: once a control-plane call in closeStep fails as unreachable (e.g. a 30 s HTTP timeout),
  // skip later control-plane calls in this cycle so sequential timeouts never stack past the 60 s step bound.
  let planeUnreachable = false, late = false;
  const planeDeadline = Date.now() + closePlaneWaitMs, priorRound = planeRounds.get(state), cycleNumber = state.cycle;
  /** Whether this cycle is done with the control plane: a call failed as unreachable, the step's wait was spent, or an earlier round still waits. */
  const planeOut = () => {
    if (!planeUnreachable && (priorRound || late || Date.now() >= planeDeadline)) planeUnreachable = true;
    return planeUnreachable;
  };
  const trackPlane = <T>(call: () => Promise<T> | undefined): Promise<T | undefined> => {
    if (Date.now() >= planeDeadline) {
      planeUnreachable = true;
      return Promise.reject(new Error(`the control plane took longer than this cycle's ${Math.round(closePlaneWaitMs / 1_000)} s wait; it is tried again next cycle`));
    }
    return Promise.resolve().then(call).catch(error => { if (isControlPlaneUnreachable(error)) planeUnreachable = true; throw error; });
  };
  for (const item of snapshot.work) if (item.stage === 'done') delete state.actions[earlyExitKey(item)];
  const registryRead = priorRound ? null : sharedRegistryRead(cycle);
  const registry = registryRead ? trackPlane(() => registryRead).catch(() => null) : Promise.resolve(null);
  // Close ended, failed-launch, or attempt-bound sessions and record worktree progress on live ones (GY-2961).
  const round = priorRound ? null : Promise.all(snapshot.work.flatMap(item => (item.sessions ?? []).map(async session => {
    const here = session.host === config.hostId, key = `close:${item.id}:${session.id}`;
    if ((!here && session.state !== 'running') || state.actions[key]?.state === 'done' || cycle.launcher.busy(key) || (session.state !== 'running' && item.stage === 'done')) return;
    const failure = item.stage === 'done' || !here ? null : await workerLaunchHealth(cycle, item, session);
    if (session.state !== 'running' && !failure) return;
    const epoch = sessionEpoch(session), lease = item.lease;
    const endedReason = item.stage === 'done' ? `${item.key} is done`
      : session.kind !== 'implementation' ? null
      : !lease || lease.owner !== session.principal || lease.epoch !== epoch ? `${item.key}'s attempt ${epoch} has ended`
      : Date.parse(lease.expiresAt) <= clock ? `${item.key}'s lease for attempt ${epoch} lapsed` : null;
    const reason = endedReason ?? (session.state !== 'running' ? failure : null);
    const closeAndRecord = (outcome: string, failed: string, run: () => Promise<string>) =>
      tryNote(cycle, key, 'close', item.key, async () => {
        if (here) await closePane(effects, session.pane);
        const detail = await run();
        await trackPlane(() => recordSessionPatch(effects, item, session, { state: 'finished', outcome: outcome.slice(0, 500) }));
        return detail;
      }, failed, session.principal);
    if (reason) {
      await closeAndRecord(failure ?? `closed by the loop: ${reason}${here ? '' : ` (it ran on ${session.host})`}`, `Could not close ${session.id}`, async () => {
        if (here && session.pane) tallyLeftovers(state, 'panes');
        return `Closed ${session.id}${session.pane ? ` (pane ${session.pane})` : ''}: ${failure ?? reason}`;
      });
      return;
    }
    if (!here || session.kind !== 'implementation') return;
    // GY-4719: a launched Builder session that writes no run log line within 5 minutes is ended as a failed launch.
    // Launch preparation belongs to the silence window; completing it must not restart the clock.
    const dispatch = state.actions[`dispatch:${item.id}:${epoch - 1}`];
    const launchStartedAt = dispatch?.state === 'done' && dispatch.principal === session.principal
      ? dispatch.since ?? dispatch.at : session.runtimeStartedAt ?? session.startedAt;
    const launchAge = clock - Date.parse(launchStartedAt);
    if (effects.sessionHasLog && effects.endSilentLaunch && Number.isFinite(launchAge) && launchAge >= silentLaunchMs) {
      const hasLog = await Promise.resolve(effects.sessionHasLog(session)).catch(() => null);
      if (hasLog === false) {
        const mins = Math.round(silentLaunchMs / 60_000);
        const why = `${item.key} epoch ${epoch}: failed launch — the ${session.runtime ?? 'worker'} session wrote no run log line within ${mins} minutes of launch`;
        await closeAndRecord(why, `Could not end silent launch ${session.id}`, async () => {
          await trackPlane(() => effects.endSilentLaunch!(item, session, why));
          recordLaunchFailure(state, session.runtime ?? null, item, why, clock);
          const previous = state.actions[earlyExitKey(item)];
          await record(state, earlyExitKey(item), { kind: 'dispatch', work: item.key, principal: session.principal, epoch, state: 'failed', detail: why.slice(0, 500),
            attempts: (previous?.attempts ?? 0) + 1, cycle: state.cycle }, clock, effects.persist);
          return `Ended ${session.id}: ${why}`;
        });
        return;
      }
    }
    if (!effects.endAttemptBound) return;
    const claimedAt = attemptClaimedAt(item, epoch);
    if (!claimedAt || !Number.isFinite(Date.parse(claimedAt))) return;
    const space = item.workspaces?.find(entry => entry.epoch === epoch && entry.host === config.hostId);
    const reading = space ? await Promise.resolve(effects.worktreeState?.(space)).catch(() => null) ?? null : null;
    const baseline = !session.workTree && !!reading && !reading.dirty && (!session.initialHead || reading.head === session.initialHead);
    // GY-5259: a test script live in the checkout, or the attempt's own verification still pending, is progress like a file change.
    const running = !!reading?.testing || !!snapshot.workerVerifications?.some(job => job.key === item.key && job.epoch === epoch);
    const changed = (!!reading && !baseline && (!session.workTree || session.workTree.head !== reading.head || session.workTree.dirty !== reading.dirty)) || running;
    const tree = reading ?? (running ? { head: session.workTree?.head ?? session.initialHead ?? null, dirty: session.workTree?.dirty ?? null } : null);
    if (tree && (changed || baseline) && !planeOut()) try {
      await trackPlane(() => recordSessionPatch(effects, item, session, { state: 'running', workTree: { head: tree.head, dirty: tree.dirty, at: baseline && !running ? claimedAt : iso(clock) } }));
      session.updatedAt = iso(clock);
    } catch { /* the reading stands for the next cycle */ }
    // GY-5494: a session whose account turned unusable ends now, so its lease and Builder slot go to a launch that can work.
    const fleet = space ? await registry : null;
    const account = fleet ? (await Promise.resolve(effects.workerRunRecord?.(session, space!.path)).catch(() => null))?.account : null;
    const unusable = account ? unusableAccount(fleet!.accounts.find(entry => entry.name === account), session.runtimeStartedAt ?? session.startedAt, clock) : null;
    const age = clock - Date.parse(claimedAt), ceiling = attemptCeilingMs(config.run);
    if (!unusable && (age < attemptProgressWindowMs || (age < ceiling && (changed || attemptProgressFresh(item, epoch, session.principal, claimedAt, clock))))) return;
    const why = unusable ?? (age >= ceiling
      ? `it ran past the ${boundMinutes(ceiling)} ceiling with no submission, however steadily it progressed`
      : noFileChangeEnding);
    const stoppedBy = unusable ? 'stopped because its account cannot run it' : 'stopped by the attempt bound';
    // GY-5203: the stop commits the attempt's uncommitted work and writes the capacity record, which on a loaded host outlasts the step; it runs beside the cycle.
    cycle.launcher.submit(key, [], async sink => {
      try {
        await closePane(effects, session.pane);
        const kept = await effects.endAttemptBound!(item, session, why, stoppedBy);
        await recordSessionPatch(effects, item, session, { state: 'finished', outcome: `${stoppedBy}: ${why}`.slice(0, 500) });
        sink.push(await recordAction(cycle, key, 'close', item.key, 'done', `Ended ${session.id}${session.pane ? ` (pane ${session.pane})` : ''}: ${unusable ? '' : 'the attempt '}${why}${kept?.state === 'committed' && kept.commit ? `; its uncommitted work is kept as ${kept.commit.slice(0, 12)}` : kept?.state === 'discarded' ? `; its uncommitted work could not be kept (${kept.detail ?? 'no detail'})` : ', and its worktree is as the attempt left it'}`, { principal: session.principal }));
      } catch (error) { sink.push(await recordAction(cycle, key, 'close', item.key, 'failed', `Could not end ${session.id} (${stoppedBy}): ${message(error)}`, { principal: session.principal })); }
    });
  }))).then(() => undefined, () => undefined);
  if (priorRound) cycle.log(`[mainworks-master] cycle ${cycleNumber}: the close step makes no control-plane calls this cycle; its earlier calls are still waiting on the plane`);
  if (round) {
    planeRounds.set(state, round);
    void round.then(() => { if (planeRounds.get(state) === round) planeRounds.delete(state); });
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([round, new Promise<void>(resolve => { timer = setTimeout(() => { late = true; resolve(); }, Math.max(0, planeDeadline - Date.now())); })]); }
    finally { clearTimeout(timer); }
    if (late) cycle.log(`[mainworks-master] cycle ${cycleNumber}: the close step's control-plane calls outlasted their ${Math.round(closePlaneWaitMs / 1_000)} s wait this cycle; those still waiting finish beside the cycle, and the rest wait for the next cycle`);
  }
  // GY-3346: end live registry sessions recorded on another host so their role slots return before dispatch.
  if (!planeOut() && effects.registry && effects.endRegistrySession) {
    const fleet = await registry;
    for (const session of liveSessions({ sessions: fleet?.sessions ?? [] })) {
      if (planeOut()) break;
      if (session.host === config.hostId) continue;
      await tryNote(cycle, `close:registry:${session.id}`, 'close', session.work, async () => {
        await trackPlane(() => effects.endRegistrySession!(session.id, `recorded on ${session.host}, this install runs on ${config.hostId}`));
        return `Ended the ${session.role} registry session ${session.id}: recorded on ${session.host}, this install runs on ${config.hostId}`;
      }, `Could not end the ${session.role} registry session ${session.id} recorded on ${session.host}`);
    }
  }
  if (!planeOut() && effects.reclaimLease) for (const item of snapshot.work) {
    if (planeOut()) break;
    if (item.stage === 'done' || item.submission) continue;
    const lease = item.lease, end = (item as Work & CoordinationRounds).attemptEnd;
    // GY-2953, GY-2956: preserve uncommitted work on a lapsed or already-reconciled expired lease.
    const reconciled = !lease && effects.endExpiredLease && end?.end === 'expired' && end.epoch === item.epoch
      && !(item.capacity?.exhaustions ?? []).some(entry => entry.role === 'worker' && entry.epoch === end.epoch)
      ? item.workspaces?.find(entry => entry.epoch === end.epoch && entry.host === config.hostId) : null;
    const ended = lease ? (Date.parse(lease.expiresAt) <= clock ? lease : null) : reconciled ? { owner: reconciled.owner, epoch: reconciled.epoch } : null;
    if (!ended) continue;
    await tryNote(cycle, `reclaim:lease:${item.id}:${ended.epoch}`, 'reclaim', item.key, async () => {
      const kept = effects.endExpiredLease ? await trackPlane(() => effects.endExpiredLease!(item, ended)) : null;
      if (!kept && lease) await trackPlane(() => effects.reclaimLease!(item));
      return kept
        ? `${item.key}: epoch ${ended.epoch}'s lease lapsed with nothing submitted; its work is on the record for the redispatch's handoff (${kept.state}${kept.commit ? `, commit ${kept.commit.slice(0, 12)}` : ''}${kept.branch ? ` on ${kept.branch}` : ''})${lease ? ', and the lease is ended' : ', whose reconciliation the control plane had already recorded'}`
        : `${item.key}: the lease ${ended.owner} held under epoch ${ended.epoch} lapsed with nothing submitted; the control plane reconciles it`;
    }, `${item.key}: the lapsed lease could not be reconciled`, ended.owner, true);
  }
  await reclaimWorktrees(cycle);
  // GY-2944: release agent-registry sessions for settled or vanished review/proof panes.
  if (!planeOut() && effects.releaseRegistrySession) for (const item of snapshot.work) {
    if (planeOut()) break;
    for (const session of item.sessions ?? []) {
      if (planeOut()) break;
      if (session.state !== 'running' || session.host !== config.hostId || (session.kind !== 'review' && session.kind !== 'proof')) continue;
      const paneGone = !!session.pane && cycle.herdr.available && !cycle.herdr.agents.some(agent => agent.pane_id === session.pane);
      const reason = settledPurpose(item, session, clock)
        ?? (paneGone ? `the Herdr inventory no longer reports pane ${session.pane} (${session.agentName ?? session.id}), so its session is gone` : null);
      if (!reason) continue;
      const kind = session.kind;
      await tryNote(cycle, `release:${item.id}:${session.id}`, 'close', item.key, async () => {
        const ended = await trackPlane(() => effects.releaseRegistrySession!({ key: item.key, id: session.id, kind, head: session.head ?? null, pane: session.pane ?? null, agentName: session.agentName ?? null }, reason));
        return `Released ${session.id}'s agent-registry session (${ended ?? 'none recorded'}): ${reason}`;
      }, `Could not release ${session.id}'s agent-registry session`, session.principal ?? null, true);
    }
  }
  const { reclaimDone } = await reclaimHostLeftovers(cycle, {
    attemptedPanes,
    planeUnreachable: planeOut,
    trackPlane,
    isControlPlaneUnreachable,
  });
  await diskHeadroomStep(reclaimDone ? { ...cycle, afterReclaim: reclaimDone } : cycle);
  await cpuPressureStep(cycle);
  // GY-3553: clear host-caused blockers once their cause clears; person/change blockers stay.
  if (!planeOut() && effects.unblock && effects.environmentReadings) {
    const blocked = snapshot.work.flatMap(item => {
      const cause = item.stage !== 'done' && item.blocker && !item.lease ? environmentCause(item.blocker) : null;
      return cause ? [{ item, cause }] : [];
    });
    // GY-5621: a launch refusal (a blocker that is its last attempt's release cause) is the release's: the loop notes the release it stood under and clears it once another is served.
    const refused = snapshot.work.filter(item => item.stage !== 'done' && !item.lease && !!item.blocker && (item as Work & CoordinationRounds).attemptEnd?.cause === item.blocker);
    if (blocked.length || refused.length) {
      const readings = { ...await effects.environmentReadings(), heatClear: heatClear(state) };
      for (const item of refused) {
        const key = `launch-refusal:${item.id}:${item.blockedAt}`, under = /under release ([0-9a-f]+)/.exec(state.actions[key]?.detail ?? '')?.[1];
        if (planeOut() || !readings.cliCommit || under === readings.cliCommit) continue;
        if (!under) { await note(cycle, key, 'blocker', item.key, 'waiting', `${item.key} holds on its launch refusal under release ${readings.cliCommit}`); continue; }
        const reason = `The loop cleared the launch refusal: release ${readings.cliCommit.slice(0, 12)} is served`;
        await tryNote(cycle, key, 'blocker', item.key, async () => { await trackPlane(() => effects.unblock!(item, reason)); return `${item.key}: ${reason}`; }, `Could not clear ${item.key}'s launch refusal under release ${under}`);
      }
      for (const { item, cause } of blocked) {
        if (planeOut()) break;
        const key = `environment-unblock:${item.id}:${item.blockedAt ?? item.revision}`;
        if (state.actions[key]?.state === 'done' || !await causeCleared(cause, item, readings)) continue;
        const reason = `The loop cleared the blocker: the ${cause} has cleared`;
        await tryNote(cycle, key, 'blocker', item.key, async () => { await trackPlane(() => effects.unblock!(item, reason)); return `${item.key}: ${reason}`; }, `Could not clear ${item.key}'s blocker (${cause} cleared)`);
      }
    }
  }
  // GY-5764: a diagnostic item whose failing case passed on a verified main commit recorded after it was filed is closed before any Builder launch,
  // as superseded by that commit, from the release check's own record: no trial runs.
  const gateRoot = effects.close ? effects.mergeWriter?.gate?.root : undefined, fixedOnMain = gateRoot ? readGateRecord(gateRecordPath(gateRoot))?.fixedOnMain : undefined;
  const fixedItems = snapshot.work.flatMap(item => {
    const fixed = item.faultKey?.startsWith('diagnostic:') && item.stage !== 'done' && !item.lease && !item.observation?.merged ? fixedOnMain?.[item.faultKey] : undefined;
    return fixed && Date.parse(fixed.at) > Date.parse(item.createdAt) ? [{ item, fixed }] : [];
  });
  // Hold every known fix out of this cycle's dispatch before any close can fail or time out.
  // The next snapshot reads its real state from the plane and retries an unsuccessful close.
  const fixedIds = new Set(fixedItems.map(({ item }) => item.id));
  snapshot.work = snapshot.work.map(item => fixedIds.has(item.id) ? { ...item, stage: 'done' } : item);
  for (const { item, fixed } of fixedItems) {
    if (planeOut()) break;
    const prefix = `Fixed on main: its failing case passed on verified commit ${fixed.passed.slice(0, 12)}, after failing on ${fixed.failed.slice(0, 12)}; merged between: `;
    const merges = fixed.merges.join(', ') || 'none recorded';
    // A large range is named exactly by its endpoints, with its first and last merge for orientation.
    const reason = prefix + (prefix.length + merges.length <= 2000 ? merges
      : `${fixed.failed}..${fixed.passed} (${fixed.merges.length} merges; first ${fixed.merges[0]}; last ${fixed.merges.at(-1)})`);
    const key = `fixed-on-main-close:${item.id}:${fixed.passed}`;
    await tryNote(cycle, key, 'judgement', item.key, async () => {
      await trackPlane(() => effects.close!(item, { kind: 'superseded', reason, ref: fixed.passed }, key));
      return `${item.key} closed as superseded by ${fixed.passed.slice(0, 12)}: ${reason}`;
    }, `Could not close ${item.key}, whose failing case passes on main`, config.operatorAgent?.id ?? null);
  }
  sessionUsageStep(cycle);
  const previousHosts = state.hosts;
  if (effects.hostReadings) {
    const nextHosts = await effects.hostReadings(previousHosts).catch(error => { cycle.log(`[mainworks-master] the host readings failed: ${message(error)}`); return previousHosts; });
    state.hosts = nextHosts.map(entry => {
      if (!entry.older || entry.away || entry.updateError) return entry;
      const prev = previousHosts.find(host => host.host === entry.host);
      return skipHostHelperUpdate(prev, cycle.now())
        ? { ...entry, updateError: prev!.updateError, updateFailedAt: prev!.updateFailedAt, ...(prev!.updateDigest ? { updateDigest: prev!.updateDigest } : {}) }
        : entry;
    });
  }
  if (effects.refreshHostHelper) for (const entry of state.hosts) {
    if (entry.local || entry.away || !entry.older || skipHostHelperUpdate(entry, cycle.now())) continue;
    cycle.launcher.submit(`host-helper-refresh:${entry.host}`, [], async () => {
      let error: string | null = null;
      try { error = (await effects.refreshHostHelper!(entry.host, entry.login)) ?? null; }
      catch (thrown) { error = message(thrown); }
      if (error) {
        state.hosts = state.hosts.map(host => host.host === entry.host ? { ...host, updateError: error!, updateFailedAt: iso(cycle.now()), updateDigest: hostShimDigest } : host);
        cycle.log(`[mainworks-master] host helper refresh failed for ${entry.host}: ${error}`);
        await effects.persist(state).catch(() => {});
      }
    });
  }
}
