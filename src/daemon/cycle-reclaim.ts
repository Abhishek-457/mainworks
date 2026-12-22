// Concern: reclaim host leftovers during the cycle's close step — ended/leftover worktrees, idle panes, orphaned processes and trials, job leftovers and CLI release copies.
import { existsSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { legacyName } from '../../bin/legacy-names.mjs';
import { dataDirectory } from '../install/worktree-root.js';
import { endedRuntimeStates } from '../model/sessions.js';
import type { Work } from '../model/work.js';
import { reworkWorktreePath } from '../cli/workspace-worktree.js';
import { message } from './state.js';
import { noteReclaimSkip } from './disk-headroom.js';
import { tallyLeftovers } from './leftovers.js';
import { closePane, iso, note, recordAction, tryNote } from './cycle-actions.js';
import type { Cycle } from './cycle.js';

const sessionEpoch = (session: { id: string; epoch?: number | null }) => session.epoch ?? Number(/:(\d+)$/.exec(session.id)?.[1]);

export async function reclaimWorktrees(cycle: Cycle) {
  const { config, state, effects, snapshot, clock } = cycle;
  // GY-3191, GY-3341, GY-3397, GY-3691: remove ended and leftover worktrees beside the cycle (up to 3 attempts per key).
  if (effects.removeWorktree) {
    const removeWorktree = (key: string, work: string, path: string, force: boolean, done: string, failed: string) => {
      const prior = state.actions[key];
      if (prior && (prior.state === 'done' || prior.attempts >= 3)) return;
      cycle.launcher.submit(key, [], async sink => {
        try { if (await effects.removeWorktree!(path, force)) { tallyLeftovers(state, 'worktrees'); if (state.leftovers.worktreeDisk) state.leftovers.worktreeDisk.stale = true; sink.push(await recordAction(cycle, key, 'reclaim', work, 'done', done)); } }
        catch (error) { sink.push(await recordAction(cycle, key, 'reclaim', work, 'failed', `${failed}: ${message(error)}`)); }
      });
    };
    for (const item of snapshot.work) for (const space of item.workspaces ?? []) {
      // GY-3632, GY-3689: skip worktrees reused by a later epoch, an open submitted item's rework, a live lease, or a running session.
      if (space.host !== config.hostId
        || (item.workspaces ?? []).some(later => later.epoch > space.epoch && later.host === config.hostId && later.path === space.path)
        || (item.stage !== 'done' && item.submission && reworkWorktreePath(item, space.branch, config.hostId) === space.path)
        || (item.lease && item.lease.epoch === space.epoch && Date.parse(item.lease.expiresAt) > clock)
        || (item.sessions ?? []).some(handle => handle.kind === 'implementation' && handle.state === 'running' && sessionEpoch(handle) === space.epoch)) continue;
      const force = item.stage === 'done' || space.epoch < item.epoch;
      removeWorktree(`worktree:${item.id}:${space.epoch}${force ? ':forced' : ''}`, item.key, space.path, force,
        `Removed ${item.key} epoch ${space.epoch}'s worktree ${space.path}: its attempt ended`,
        `Could not remove ${item.key} epoch ${space.epoch}'s worktree ${space.path}`);
    }
    for (const leftover of await effects.attemptWorktrees?.() ?? []) {
      const named = /^(GY-\d+)-(\d+)$/i.exec(basename(leftover.path));
      if (!named) continue;
      const workKey = named[1].toUpperCase(), held = snapshot.work.find(item => item.key.toUpperCase() === workKey);
      if (held ? held.stage !== 'done' || held.workspaces?.length : leftover.changedAt >= clock) continue;
      removeWorktree(`worktree:${named[1].toLowerCase()}-${named[2]}:forced`, workKey, leftover.path, true,
        `Removed the worktree ${leftover.path} of settled ${workKey} epoch ${named[2]}: nothing will resume in it`,
        `Could not remove the worktree ${leftover.path} of settled ${workKey}`);
    }
  }
  // GY-3691: measure worktree disk use beside the cycle when missing, stale, or over an hour old.
  const reading = state.leftovers.worktreeDisk;
  if (effects.worktreeDisk && (!reading || reading.stale || clock - Date.parse(reading.at) > 3_600_000)) {
    if (reading) reading.stale = false;
    cycle.launcher.submit('leftovers:worktree-disk', [], async () => {
      const bytes = await effects.worktreeDisk!();
      if (bytes === null) return;
      state.leftovers.worktreeDisk = { bytes, at: iso(cycle.now()), stale: !!state.leftovers.worktreeDisk?.stale };
      await effects.persist(state);
    });
  }
}

/** GY-4128: the reclaim the disk-use reading waits beside the cycle; boxed, since an async function returning the promise itself would make its caller await the reclaim (GY-5383). */
export async function reclaimHostLeftovers(
  cycle: Cycle,
  context: {
    attemptedPanes: ReadonlySet<string>;
    planeUnreachable: () => boolean;
    trackPlane: <T>(call: () => Promise<T> | undefined) => Promise<T | undefined>;
    isControlPlaneUnreachable: (error: unknown) => boolean;
  },
): Promise<{ reclaimDone: Promise<void> | undefined }> {
  const { config, state, effects, snapshot } = cycle;
  const { attemptedPanes, planeUnreachable, trackPlane, isControlPlaneUnreachable } = context;
  // GY-3188: close idle panes whose session ended or whose runtime exited in a removed worktree.
  const launched = new Set<string>(), ended = new Set<string>(), live = new Set<string>();
  const judge = (item: Work, session: NonNullable<Work['sessions']>[number]) => {
    if (!session.pane) return;
    launched.add(session.pane);
    if (item.stage === 'done' || session.state !== 'running') { if (!live.has(session.pane)) ended.add(session.pane); }
    else { live.add(session.pane); ended.delete(session.pane); }
  };
  for (const item of snapshot.work) for (const session of item.sessions ?? []) judge(item, session);
  const masters = new Set([state.master, ...Object.values(state.personalMasters)].map(master => master.pane));
  const managedRoots = [resolve(dataDirectory(), 'worktrees'), ...(config.run.worktreeRoot ? [resolve(config.run.worktreeRoot)] : [])];
  const recoveredItems = new Set<string>();
  if (cycle.herdr.available) for (const agent of cycle.herdr.agents) {
    const cwd = (agent.cwd ?? '').replace(/ \(deleted\)$/, ''), pane = agent.pane_id;
    if (!pane || attemptedPanes.has(pane) || masters.has(pane) || live.has(pane) || agent.agent_status === 'working') continue;
    if (!new RegExp("\\/\\.(" + legacyName + "|mainworks)\\/worktrees\\/").test(cwd) && !managedRoots.some(root => cwd.startsWith(root + sep))) continue;
    const gone = !existsSync(cwd), exited = !agent.agent || endedRuntimeStates.includes(agent.agent_status ?? '');
    const due = () => ended.has(pane) || (gone && exited && launched.has(pane));
    if (!due() && !planeUnreachable() && effects.sessionHistory) {
      const key = [...cwd.matchAll(/(?:^|[/-])(GY-\d+)(?=[/-]|$)/gi)].at(-1)?.[1].toUpperCase();
      const item = snapshot.work.find(work => work.key === key || work.workspaces?.some(space => space.path === cwd));
      if (item && !recoveredItems.has(item.id)) {
        const history = await trackPlane(() => effects.sessionHistory!(item)).catch(error => {
          if (isControlPlaneUnreachable(error)) return null;
          throw error;
        });
        if (history) {
          for (const session of history) judge(item, session);
          recoveredItems.add(item.id);
        }
      }
    }
    if (live.has(pane) || !due()) continue;
    const why = ended.has(pane) ? 'its session has ended' : `its runtime exited and its worktree ${cwd} is removed`;
    await tryNote(cycle, `pane:${pane}`, 'close', null, async () => { await closePane(effects, pane); tallyLeftovers(state, 'panes'); return `Closed pane ${pane}: ${why}`; }, `Could not close pane ${pane}`);
  }
  await effects.sweepCheckouts?.();
  for (const [fn, bucket, prefix, why] of [
    [effects.stopOrphanedProcesses, 'processes', 'orphans', 'still running against a removed worktree'],
    [effects.stopOrphanTrials, 'trialContainers', 'trial-orphans', 'a trial container whose checkout is gone or that outlived twice the trial deadline'],
  ] as const) {
    const stopped = await fn?.() ?? [];
    tallyLeftovers(state, bucket, stopped.length);
    if (stopped.length) await note(cycle, `${prefix}:${state.cycle}`, 'reclaim', null, 'done', `Stopped ${stopped.join(', ')}: ${why}`);
  }
  // GY-5750: every pass, beside the cycle, the trials folders' checkouts no trial holds go, counted for the day.
  if (effects.sweepTrialCheckouts) {
    const cycleNumber = state.cycle;
    cycle.launcher.submit('leftovers:trial-checkouts', [], async sink => {
      const swept = await effects.sweepTrialCheckouts!().catch(error => { cycle.log(`[mainworks-master] the trial checkout sweep failed: ${message(error)}`); return null; });
      if (!swept?.removed.length) return;
      tallyLeftovers(state, 'reclaimed', swept.removed.length); tallyLeftovers(state, 'trialCheckouts', swept.removed.length); tallyLeftovers(state, 'trialCheckoutBytes', swept.bytes);
      sink.push(await recordAction(cycle, `trial-checkouts:${cycleNumber}`, 'reclaim', null, 'done', `Removed ${swept.removed.length} trial checkout${swept.removed.length === 1 ? '' : 's'} under the trials folder that no running trial held (${Math.round(swept.bytes / 1e6)} MB): ${swept.removed.join(', ')}`, { cycle: cycleNumber }));
    });
  }
  // GY-4128: hourly job-leftovers reclaim and CLI release sweep run beside the cycle, one at a time.
  let reclaimDone: Promise<void> | undefined;
  if (effects.reclaimJobLeftovers) {
    const cycleNumber = state.cycle;
    let settled!: () => void;
    const pending = new Promise<void>(resolve => { settled = resolve; });
    if (cycle.launcher.submit('leftovers:job-reclaim', [], async sink => {
      try {
        const before = await effects.diskVolumes?.();
        const swept = await effects.reclaimJobLeftovers!() ?? null;
        if (swept?.length && before) {
          const volume = before.find(volume => volume.docker) ?? before[0];
          const after = (await effects.diskVolumes!()).find(entry => entry.path === volume?.path);
          if (volume?.freeBytes != null && after?.freeBytes != null) {
            const reclaimed = { at: new Date(cycle.now()).toISOString(), bytes: Math.max(0, after.freeBytes - volume.freeBytes), freeBytes: after.freeBytes, removed: [...swept], ...(swept.freed ? { freed: swept.freed } : {}) };
            state.diskUse = { at: reclaimed.at, readings: [], top: [], ...state.diskUse, freeBytes: after.freeBytes, reclaimed };
            await effects.persist(state);
          }
        }
        if (!swept) return;
        const networks = swept.filter(entry => entry.startsWith('network ')).length;
        tallyLeftovers(state, 'reclaimed', swept.length - networks);
        tallyLeftovers(state, 'networks', networks);
        if (swept.length) sink.push(await recordAction(cycle, `job-leftovers:${cycleNumber}`, 'reclaim', null, 'done', `Removed ${swept.join(', ')}: left behind by jobs that have ended`, { cycle: cycleNumber }));
        const skip = await noteReclaimSkip(state, 'job-leftovers:skipped', swept, cycle.now(), effects.persist);
        if (skip) sink.push(skip);
      } catch (error) { cycle.log(`[mainworks-master] the job leftovers reclaim failed: ${message(error)}`); }
      finally { settled(); }
    })) reclaimDone = pending;
  }
  if (effects.sweepCliReleases) {
    const cycleNumber = state.cycle;
    cycle.launcher.submit('leftovers:cli-releases', [], async sink => {
      const releases = await effects.sweepCliReleases!().catch(error => { cycle.log(`[mainworks-master] the CLI release sweep failed: ${message(error)}`); return null; });
      if (releases?.removed.length) {
        tallyLeftovers(state, 'cliReleases', releases.removed.length);
        tallyLeftovers(state, 'cliReleaseBytes', releases.bytes);
        sink.push(await recordAction(cycle, `cli-releases:${cycleNumber}`, 'reclaim', null, 'done', `Removed ${releases.removed.length} CLI release copies (${Math.round(releases.bytes / 1e6)} MB) nothing serves or runs: ${releases.removed.join(', ')}`, { cycle: cycleNumber }));
      }
      if (releases?.left.length) cycle.log(`[mainworks-master] CLI release copies left in place: ${releases.left.join('; ')}`);
    });
  }
  const restamped = await effects.repairCliStamp?.().catch(error => { cycle.log(`[mainworks-master] the CLI release stamp check failed: ${message(error)}`); return null; });
  if (restamped) await note(cycle, `cli-stamp:${restamped.commit}`, 'reclaim', null, 'done', `Restored the CLI release commit stamp ${restamped.file} to ${restamped.commit.slice(0, 12)}, the commit checked out in it (was ${restamped.was?.slice(0, 12) ?? 'missing'})`);
  return { reclaimDone };
}
