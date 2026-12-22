// Concern: dispatch queue helpers — test-queue occupancy, active merge-writer entries, releasable backlog ordering, and runtime canary failure recording.
import type { Work } from '../model/work.js';
import { providerLimit, type ExhaustionSignal } from '../model/capacity.js';
import { hostCauseRefusal, loopOwnedRefusal, ownerHoldRefusal } from '../model/loop-owned.js';
import { snapshotLedger } from './cycle-merge-writer.js';
import type { MergeWriterState } from './merge-writer-state.js';
import { awaitsMerge } from '../model/merge-queue.js';
import { heavyJobLimit, heavyJobsDirectory } from '../master/verification-slots.js';
import { note } from './cycle-actions.js';
import type { Cycle } from './cycle.js';

type MergeWriterQueue = Pick<MergeWriterState, 'queue' | 'inFlight' | 'inFlights'> | null | undefined;
export function activeMergeEntries(work: readonly Work[], mergeWriter: MergeWriterQueue, excludeId?: string) {
  const byKey = new Map(work.map(item => [item.key, item]));
  const flying = mergeWriter?.inFlights ?? (mergeWriter?.inFlight && !mergeWriter.inFlight.revert ? [mergeWriter.inFlight] : []);
  return [...flying, ...(mergeWriter?.queue ?? [])].filter(entry => {
    const item = byKey.get(entry.key);
    return !item || (item.id !== excludeId && item.stage !== 'done' && !item.reworkRequested);
  });
}
/** GY-3694, GY-5836: current test-queue merge count and pending/running Builder checks beside the limit (twice the available trial slots). */
export function testQueueStatus(
  work: readonly Work[],
  mergeWriter: MergeWriterQueue,
  hosts: readonly { local?: boolean; away: boolean }[] = [],
  now: number = Date.now(),
  localLimit: number = heavyJobLimit(heavyJobsDirectory()),
  workerVerifications: Cycle['snapshot']['workerVerifications'] = [],
) {
  const slots = localLimit + hosts.filter(host => !host.local && !host.away).length, ledger = snapshotLedger(work);
  const byKey = new Map(work.map(item => [item.key, item]));
  const merges = new Map(work.filter(item => awaitsMerge(item, ledger)).map(item => [item.key, item.candidate!.sha.toLowerCase()]));
  for (const entry of activeMergeEntries(work, mergeWriter)) {
    const item = byKey.get(entry.key);
    if (item?.candidate && item.candidate.sha.toLowerCase() !== entry.head.toLowerCase()) continue;
    merges.set(entry.key, entry.head.toLowerCase());
  }
  // A check can still be visible as its head enters the merge queue.
  const checks = new Set<string>();
  for (const check of workerVerifications) {
    if (check.state !== 'queued' && check.state !== 'pending' && check.state !== 'running') continue;
    const item = byKey.get(check.key);
    if (item?.stage === 'done' || (item && check.epoch !== undefined && check.epoch !== item.epoch)) continue;
    const head = check.head?.toLowerCase();
    if (merges.has(check.key) && (!head || merges.get(check.key) === head)) continue;
    checks.add(`${check.key}:${head ?? check.epoch}`);
  }
  return { count: merges.size, builderChecks: checks.size, limit: slots * 2, slots };
}

/** GY-2991, GY-3694, GY-3102: backlog items eligible for auto-release, ordered by yardRepair, priority, then age. */
export function releasableBacklog(work: readonly Work[], identity?: { id: string; role: 'operator-agent' }): Work[] {
  return work
    .filter(item => item.criteria.length > 0 && item.stage !== 'done' && !item.ready && (item.horizon ?? 'now') === 'now' && !item.hold && !item.blocker && !loopOwnedRefusal(item) && !ownerHoldRefusal(item, identity) && !hostCauseRefusal(item)
      && item.dependencies.every(dep => work.find(entry => entry.id === dep)?.stage === 'done'))
    .sort((a, b) => Number(!!b.yardRepair) - Number(!!a.yardRepair) || a.priority - b.priority || Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** GY-3883: provider-limit canary stops are inconclusive and retried; real failures keep the runtime pinned. */
export async function failCanary(cycle: Cycle, runtime: string, error: string, spent?: ExhaustionSignal | null) {
  const canary = cycle.state.canaries[runtime];
  if (!canary) return;
  const notice = spent ?? providerLimit(error, cycle.clock);
  if (notice) {
    Object.assign(canary, { epoch: null, startedAt: null, inconclusive: { notice: notice.reason.slice(0, 500), resetsAt: notice.resetsAt } });
    await note(cycle, `runtime-canary:${runtime}`, 'judgement', canary.work, 'waiting', `The canary of ${runtime} ${canary.version} stopped on its provider's limit notice, so it is inconclusive: retried on another ${runtime} account or after ${notice.resetsAt ?? 'the reset'}. ${notice.reason}`);
    return;
  }
  canary.failed = error.slice(0, 500);
  await note(cycle, `runtime-canary:${runtime}`, 'judgement', canary.work, 'failed', `The canary of ${runtime} ${canary.version} failed, so ${runtime} stays on its pinned version: ${error}`);
}
