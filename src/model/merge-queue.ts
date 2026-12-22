// Concern: the merge writer's queue (GY-1524), pure over the work and its folded ledger: it orders which approved head lands next, so the board reads that order.
import type { Work } from './work.js';
import { parkedOnHuman } from './human-request.js';
import { isReworkCause, type MergeLedgerState, type MergeRefusalCause } from './merge-ledger.js';

/** GY-1834: how long a revert that needs another try waits before it is tried again on whatever the tip then is. */
export const baseFailureHoldMs = 30 * 60_000;

/**
 * When the item's current head was handed in. The pipeline timeline's resubmission or submission
 * when the snapshot carries it; the loop's coordination view drops that timeline, so there the
 * moment this very head was first observed (`headObserved`, set when the candidate changed) stands
 * in, then the candidate's creation, then the stage entry.
 */
export function submittedAtOf(item: Pick<Work, 'stageEnteredAt' | 'candidate' | 'headObserved'>): number {
  const pipeline = (item as { pipeline?: { submittedAt?: string | null; resubmittedAt?: string | null } }).pipeline;
  const observed = item.headObserved && item.candidate && item.headObserved.sha.toLowerCase() === item.candidate.sha.toLowerCase() ? item.headObserved.at : null;
  for (const at of [pipeline?.resubmittedAt, pipeline?.submittedAt, observed, item.candidate?.createdAt, item.stageEnteredAt]) if (at && Number.isFinite(Date.parse(at))) return Date.parse(at);
  return 0;
}

/** GY-3229: how a trial that could not write a read-only file system names itself; the control plane records that reason as the item's blocker. */
export const readOnlyTrialBlocker = 'Read-only file system';
export const trialOverloadPrefix = 'Trial-host overload:';

/** One queued control-plane candidate, highest priority first, oldest on ties. */
interface QueuedMerge { key: string; id: string; head: string; submittedAt: string; waitingMs: number; priority: number; waiting?: string }
export interface MergeQueue {
  /** The candidate the writer merges next, or null: nothing is due, or an open intent blocks the queue. */
  next: Work | null;
  /** Every candidate due a merge, highest priority then oldest first (`next` leading it), or none while an open intent blocks the queue. */
  due: Work[];
  queue: QueuedMerge[];
  /** The item whose open intent (or unreconciled push) holds the queue until it is reconciled; null when none does. */
  blockedBy: string | null;
}
export const open = (state: MergeLedgerState) => state.state === 'intent' || state.state === 'pushed';
export const gate = (item: Work, name: string) => item.gates.find(entry => entry.name === name)?.passed === true;

/**
 * GY-3695 / GY-4985: the queue ages. A head counts one priority level higher for each full hour it
 * has waited, down to 0 so after an hour every head competes by wait time.
 */
export const effectivePriority = (priority: number, waitingMs: number) => Math.max(0, priority - Math.floor(Math.max(0, waitingMs) / 3_600_000));
const createdAtOf = (item: Pick<Work, 'createdAt'>) => Date.parse(item.createdAt) || 0;
/** A hotfix (an item titled `Hotfix: …`): exempt from red-base / red-gate tip-failure holds, but no longer jumps the merge queue ahead of older heads (GY-4985). */
export const isHotfix = (item: Pick<Work, 'title'>) => /^hotfix:/i.test(item.title ?? '');
/** A base-failure repair, titled `Base branch B fails CHECK test: T`: it unblocks every held head, so it goes first. */
export const isBaseRepair = (item: Pick<Work, 'title'>) => /^base branch \S+ fails .+ test: /i.test(item.title ?? '');
/** GY-4159: an item whose criteria name `batch-gate-repaired` repairs the batch gate, so it lands ahead of ordinary work while the gate is red. */
export const isGateRepair = (item: Pick<Work, 'criteria'>) =>
  (item.criteria ?? []).some(criterion =>
    criterion.proofs.some(proof => proof.includes('batch-gate-repaired'))
    || /\bbatch-gate-repaired\b/i.test(criterion.text ?? ''));
const mergesFirst = (item: Pick<Work, 'title' | 'yardRepair' | 'criteria'>) => isBaseRepair(item) || isGateRepair(item) || !!item.yardRepair;
/**
 * The refusal the item's own record holds for its exact candidate head that asks for rework (a
 * conflict), or null: it takes the head out of the queue and grounds the rework releasing it.
 * The queue and the writer's rework debt read the same record, so a head the queue drops is always a
 * head whose rework is asked for (GY-2166).
 */
export function conflictRefusalHeld(candidate: Work['candidate'], state: MergeLedgerState | null | undefined): { reason: string; cause: MergeRefusalCause } | null {
  const head = candidate?.sha.toLowerCase();
  return state && head && state.state === 'refused' && state.head === head
    && state.refusal?.kind === 'merge' && isReworkCause(state.refusal.cause)
    ? { reason: state.refusal.reason, cause: state.refusal.cause! } : null;
}
/** Why an unapproved head waits: its review gate, or the acceptance proofs still missing. */
export const awaitsReviewReason = (key: string, proofs?: string[]) => proofs
  ? `${key}'s acceptance gate awaits ${proofs.join('; ')}; the head lands once the missing proof is recorded`
  : `${key}'s review gate has not passed for this head; the head lands once the same head is approved`;
/**
 * Whether the item is owed a merge at its current head — the queue's own `due` test: submitted (a
 * candidate the control plane observed itself, GY-1523), not done, not returned to a worker, not
 * held (GY-3728), with the `build` and `review` gates passed and the `acceptance` gate not refused,
 * as the control plane served them. No trial runs before the landing: the batch gate tests main's tip
 * after it. A head refused for a conflict waits for its rework; one refused for another cause (a push
 * rejected on an unmoved tip, a lost approval) is queued again. The served gates are the control
 * plane's verdict under the deployment's policy, never this process's own reading of mainworks.json (GY-1843).
 */
export function awaitsMerge(item: Work, ledger: Readonly<Record<string, MergeLedgerState>>): boolean {
  const candidate = item.candidate;
  if (item.stage === 'done' || !item.submission || !candidate || item.observation?.source !== 'control-plane' || item.reworkRequested || item.hold || parkedOnHuman(item) || item.observation?.merged) return false;
  if (!gate(item, 'build') || !gate(item, 'review') || item.gates.find(entry => entry.name === 'acceptance')?.passed === false) return false;
  const state = ledger[item.key];
  if (conflictRefusalHeld(candidate, state)) return false;
  return !(state && state.head === candidate.sha.toLowerCase() && state.state === 'reconciled');
}

/** Whether `dep` currently stands on main (done, and if reverted, its re-land stands on main; `forKey` being that re-land does not wait on it). */
function dependencyOnMain(dep: Work, work: readonly Work[], forKey: string, seen = new Set<string>()): boolean {
  if (dep.stage !== 'done') return false;
  if (seen.has(dep.id)) return true;
  seen.add(dep.id);
  const mergeSha = dep.delivery?.mergeSha.toLowerCase();
  const revert = mergeSha && dep.mergeLedger?.serveReverts?.find(entry => entry.outcome === 'reverted' && entry.mergeSha.toLowerCase() === mergeSha);
  if (!revert || revert.reland === forKey) return true;
  const reland = revert.reland ? work.find(entry => entry.key === revert.reland) : undefined;
  return !!reland && dependencyOnMain(reland, work, forKey, seen);
}

/**
 * GY-5282: the key of a dependency of `item` delivered by a merge a revert took back out whose re-land
 * has not merged. The re-land itself does not wait on it. An open dependency is left to merge admission,
 * which records the refusal on the item (GY-4688).
 */
export function revertedDependency(item: Pick<Work, 'key' | 'dependencies'>, work: readonly Work[]): string | null {
  for (const id of item.dependencies ?? []) {
    const dep = work.find(entry => entry.id === id);
    if (dep?.stage === 'done' && !dependencyOnMain(dep, work, item.key)) return dep.key;
  }
  return null;
}

/** GY-5459: what a page says for an item held behind a reverted delivery: its state, the reason, and what lifts it. */
export const relandHoldText = (key: string) => `Held: ${key} was reverted; merges after ${key} lands again`;

/**
 * GY-5459: the item `item` waits for because its delivered merge was reverted and has not landed again, or null.
 * Either the merge queue keeps `item` — a head otherwise owed a merge — behind a dependency a revert took off
 * main (the queue's own hold, lifted when the re-land merges), or a Lead's `--until-item` hold names such an item
 * (the loop releases that hold itself, daemon/hold-release.ts).
 */
export function relandHold(item: Work, work: readonly Work[], ledger: Readonly<Record<string, MergeLedgerState>>): string | null {
  const until = item.holdUntil;
  if (item.hold && until?.kind === 'item') {
    const named = work.find(entry => entry.key === until.key);
    return named ? revertedDependency({ key: item.key, dependencies: [named.id] }, work) : null;
  }
  return awaitsMerge(item, ledger) ? revertedDependency(item, work) : null;
}

/**
 * The control-plane candidates owed a merge, base-failure, gate and yard repairs first, then by effective priority (0 first, GY-3098; aged per hour waited down to 0, GY-3695 / GY-4985), then longest-waiting submission (`submittedAt`) first, breaking equal waits by item creation time (`createdAt`) then key (GY-4186).
 * An item whose ledger holds an open intent or an unreconciled push blocks the whole queue:
 * `reconcileIntents` settles it before any new flight starts.
 */
export function mergeQueue(work: readonly Work[], ledger: Readonly<Record<string, MergeLedgerState>>, now: number): MergeQueue {
  const blocking = Object.values(ledger).find(open);
  // GY-3695: by effective priority — the item's own, one level higher per full hour its head has waited.
  // GY-4186: among heads at the same effective priority, order by how long the current head has waited (submittedAt), oldest first, then by item creation time (createdAt), then key.
  const level = (item: Work) => effectivePriority(item.priority, now - submittedAtOf(item));
  const owed = work.filter(item => awaitsMerge(item, ledger))
    .sort((a, b) => Number(mergesFirst(b)) - Number(mergesFirst(a)) || level(a) - level(b) || submittedAtOf(a) - submittedAtOf(b) || createdAtOf(a) - createdAtOf(b) || a.key.localeCompare(b.key));
  const waitsOn = new Map(owed.flatMap(item => { const dep = revertedDependency(item, work); return dep ? [[item.id, dep] as const] : []; }));
  const queue = owed.map(item => { const at = submittedAtOf(item), dep = waitsOn.get(item.id); return { key: item.key, id: item.id, head: item.candidate!.sha.toLowerCase(), submittedAt: new Date(at).toISOString(), waitingMs: Math.max(0, now - at), priority: level(item), ...(dep ? { waiting: `${dep} to land on main` } : {}) }; });
  const due = blocking ? [] : owed.filter(item => !waitsOn.has(item.id));
  return { next: due[0] ?? null, due, queue, blockedBy: blocking?.key ?? null };
}
/** The oldest-submitted candidate due a merge (base-failure, gate and yard repairs first), or null while nothing is due or an open intent blocks the queue (AC-1). */
export const nextToMerge = (work: readonly Work[], ledger: Readonly<Record<string, MergeLedgerState>>, now: number) => mergeQueue(work, ledger, now).next;
