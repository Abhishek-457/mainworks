// Concern: the merge writer's revert reconciliation, split from cycle-merge-writer.ts (GY-5228) — the base-failure revert (GY-4779) and the serve revert (GY-2990), run beside the cycle and settled by mergeWriterStep.
import { randomUUID } from 'node:crypto';
import { timedMergePorts } from './trial-timings.js';
import { baseRevertFilesMax, baseRevertTestsMax, isBaseRevert, type BaseRevertFlight, type MergeWriterState, type RevertFlight } from './merge-writer-state.js';
import { busyTrialSlots } from './trial-slots.js';
import type { Work } from '../model.js';
import { relandItemFor, relandTitle, runServeRevert } from '../merge-writer/serve-revert.js';
import { standingBaseFailure as standingFailureOn } from '../merge-writer/base-failure-hold.js';
import { baseFailureName, runBaseFailureRevert, type BaseFailure, type BaseRevertResult } from '../merge-writer/base-failure-revert.js';
import { baseFailureHoldMs, parseBaseFailureReason, type MergeRecordEvent } from '../merge-writer/executor.js';
import { message, type DaemonState } from './state.js';
import { cpuPressureHeld } from './cpu-pressure.js';
import type { Cycle } from './cycle.js';
import { drainRetryQueue, errorText, flightsOf, flying, mergeWriterActionKey, nowIso, recordAction, revertWaiting, snapshotLedger, writerAction, type MergeWriterReads, type ServeRevertCycle } from './cycle-merge-writer.js';

export type RevertSettled = { ok: true } | { ok: false; reason: string; retry?: boolean };
export interface Flight { key: string; id: string; head: string; startedAt: string; settled: { error: unknown } | { revert: RevertSettled } | { baseRevert: BaseRevertResult } | null; done?: Promise<void>; revert?: RevertFlight | BaseRevertFlight; baseFailure?: BaseFailure; failureTip?: string }

// ---- The base-failure revert: the merge that turned main red comes back out (GY-4779) ------------------

/** How many answered base failures `state.mergeWriter` keeps. */
export const mergeWriterKeptBaseReverts = 20;
const baseRevertState = (state: DaemonState) => state.mergeWriter.baseRevert ??= { searching: null, answered: [], retry: null };

/** GY-4779: the base failures a landed revert answers, by the tip its trial failed on: the hold lifts for them. */
export const answeredBaseFailures = (writer: Partial<MergeWriterState> | null | undefined): string[] =>
  (writer?.baseRevert?.answered ?? []).filter(entry => entry.revert).map(entry => entry.failureTip);
/** GY-4779: the base failures the writer answered or is answering itself (a landed revert, a bisect or revert in flight): the Lead is not woken for them. */
export const quietedBaseFailures = (writer: Partial<MergeWriterState> | null | undefined): string[] => {
  const cursor = writer?.baseRevert, revert = writer?.inFlight?.revert;
  return [...answeredBaseFailures(writer), ...(cursor?.searching ? [cursor.searching.tip] : []), ...(revert && isBaseRevert(revert) ? [revert.failureTip] : [])];
};

/** GY-4779: the base failure standing on main's tip now, with that tip and the tip the ledger named, as the hold reads it; null when none stands. */
async function standingBaseFailure(cycle: ServeRevertCycle, reads: MergeWriterReads, fetchedTip?: string): Promise<{ tip: string; failureTip: string; failure: BaseFailure } | null> {
  const ledger = snapshotLedger(cycle.snapshot.work);
  if (!reads.git || !Object.values(ledger).some(entry => entry.state === 'refused' && entry.refusal?.cause === 'host-fault')) return null;
  try {
    const tip = fetchedTip ?? (await reads.fetch()).toLowerCase();
    const standing = await standingFailureOn(args => reads.git!(args), ledger, tip, answeredBaseFailures(cycle.state.mergeWriter));
    const parsed = standing ? parseBaseFailureReason(standing.reason) : null;
    if (!parsed) return null;
    // The revert targets main's current `tip` (a hotfix may have moved main since `parsed.tip`), while `failureTip` keys the ledger's hold.
    // The lists are kept to the state's caps, so the bisect, the revert in flight and the answer all persist.
    return { tip, failureTip: parsed.tip, failure: { tip, files: parsed.files.slice(0, baseRevertFilesMax), tests: parsed.tests.slice(0, baseRevertTestsMax) } };
  } catch { return null; }
}

/** GY-4779: sends a reverted culprit back to rework, naming the failing tests; false when this loop cannot (no master identity, or the item left the snapshot). */
async function reworkBaseCulprit(cycle: ServeRevertCycle, culprit: string, revertSha: string, failure: Pick<BaseFailure, 'tip' | 'files' | 'tests'>): Promise<boolean> {
  const item = cycle.snapshot.work.find(entry => entry.key === culprit);
  if (!item || !cycle.effects.rework) return false;
  const tests = failure.tests.length ? ` (${failure.tests.slice(0, 10).join('; ')})` : '';
  await cycle.effects.rework(item, `Your merge was reverted from main as ${revertSha.slice(0, 12)}: ${baseFailureName(failure)} failed on main's tip ${failure.tip.slice(0, 12)} once it landed${tests}. Land it again with those tests passing, fixed at the cause.`.slice(0, 4000), undefined, revertSha);
  return true;
}

/** GY-4779: one base-failure revert attempt. The standing failure's landings are bisected and its culprit's revert tried and pushed beside the cycle, merges waiting meanwhile; true when this cycle started one. */
export async function baseRevertAttempt(cycle: ServeRevertCycle, reads: MergeWriterReads, fetchedTip?: string): Promise<boolean> {
  const { state, snapshot } = cycle, writer = state.mergeWriter, cursor = baseRevertState(state);
  if (writer.inFlight?.revert || flying(state)) return false;
  cursor.searching = null;
  const standing = await standingBaseFailure(cycle, reads, fetchedTip);
  if (!standing) return false;
  const { tip, failureTip, failure } = standing, named = baseFailureName(failure);
  if (cursor.answered.some(entry => entry.failureTip === failureTip)) return false;
  if (state.diskHeadroom || cpuPressureHeld(state) || reads.drain?.()) return false;
  if (cursor.retry?.failureTip === failureTip && cursor.retry.baseTip === tip && cycle.now() - Date.parse(cursor.retry.at) < baseFailureHoldMs) return false;
  cursor.retry = null;
  const at = () => nowIso(cycle), share = Math.max(1, busyTrialSlots(state)), actionKey = `merge-writer-base-revert:${failureTip.slice(0, 12)}`;
  const timed = timedMergePorts(reads, writer, () => cycle.effects.persist(state));
  let onStep: ((step: string) => void) | undefined;
  const entry: Flight = { key: 'main', id: 'main', head: tip, startedAt: at(), settled: null, baseFailure: failure, failureTip };
  cursor.searching = { tip: failureTip, files: failure.files, tests: failure.tests };
  flightsOf(state).add(entry);
  recordAction(cycle, actionKey, null, 'done', `Main fails ${named} on ${tip.slice(0, 12)}: finding the merge that turned it red`, 1);
  const retry = (reason: string): BaseRevertResult => ({ outcome: 'retry', culprit: null, reason: reason.slice(0, 2000) });
  entry.done = runBaseFailureRevert({ git: reads.git!, push: timed.push,
    trial: (sha, files, item, options) => timed.trial(sha, files, item, undefined, options?.onStep, undefined, [{ key: item.key, head: sha }], share) },
  failure, snapshot.work,
  step => {
    if (entry.settled) return;
    if (!entry.revert) { writer.progress = { at: at(), what: step }; void cycle.effects.persist(state).catch(() => {}); return; }
    onStep?.(step);
  },
  async (prepared, run) => {
    const { culprit } = prepared, startedAt = at();
    const context: BaseRevertFlight = { failureTip, failingFiles: failure.files, failingTests: failure.tests,
      culprit: culprit.key, mergeSha: culprit.mergeSha, revertSha: prepared.revertSha, baseTip: tip };
    writer.inFlight = { key: culprit.key, id: culprit.item?.id ?? culprit.key, head: prepared.revertSha, startedAt, attempt: randomUUID(), step: 'revert trial', stepStartedAt: startedAt, revert: context };
    try { await cycle.effects.persist(state); } catch (error) { writer.inFlight = null; throw error; }
    Object.assign(entry, { key: culprit.key, id: culprit.item?.id ?? culprit.key, head: prepared.revertSha, revert: context });
    onStep = step => {
      if (writer.inFlight?.head !== prepared.revertSha) return;
      if (step !== writer.inFlight.step) writer.inFlight = { ...writer.inFlight, step, stepStartedAt: at() };
      void cycle.effects.persist(state).catch(() => {});
    };
    await run().then(decided => { entry.settled = { baseRevert: decided }; }, error => { entry.settled = { baseRevert: retry(errorText(error)) }; });
  }).then(decided => { if (decided.outcome !== 'scheduled') entry.settled = { baseRevert: decided }; }, error => { entry.settled ??= { baseRevert: retry(errorText(error)) }; });
  return true;
}

/** GY-4779: settles one base-failure revert flight: a landed revert is remembered (its hold lifts) and its culprit sent back to rework; a failure no revert answers is remembered too, so nothing tries it twice; a push to retry is waited for. */
async function settleBaseRevert(cycle: ServeRevertCycle, reads: MergeWriterReads, flight: { key: string; baseFailure?: BaseFailure; failureTip?: string; revert?: RevertFlight | BaseRevertFlight }, result: BaseRevertResult) {
  const cursor = baseRevertState(cycle.state), revert = flight.revert && isBaseRevert(flight.revert) ? flight.revert : null;
  const failure: BaseFailure | null = flight.baseFailure ?? (revert ? { tip: revert.baseTip, files: revert.failingFiles, tests: revert.failingTests } : null);
  if (!failure || result.outcome === 'scheduled') return;
  const failureTip = flight.failureTip ?? revert?.failureTip ?? failure.tip;
  if (cursor.searching?.tip === failureTip) cursor.searching = null;
  const named = baseFailureName(failure), actionKey = `merge-writer-base-revert:${failureTip.slice(0, 12)}`, attempts = (cycle.state.actions[actionKey]?.attempts ?? 0) + 1;
  const culprit = result.culprit;
  const remember = (answer: Omit<(typeof cursor.answered)[number], 'failureTip'>) => {
    cursor.answered = [...cursor.answered.filter(entry => entry.failureTip !== failureTip), { failureTip, ...answer }].slice(-mergeWriterKeptBaseReverts);
    if (cursor.retry?.failureTip === failureTip) cursor.retry = null;
  };
  if (result.outcome === 'retry') {
    cursor.retry = { failureTip, baseTip: revert?.baseTip ?? failure.tip, reason: result.reason.slice(0, 2000), at: nowIso(cycle) };
    recordAction(cycle, actionKey, culprit?.key ?? null, 'failed', `The revert of ${culprit ? `${culprit.key}'s merge ${culprit.mergeSha.slice(0, 12)}` : named} for main's ${named.slice(0, 200)} on ${failure.tip.slice(0, 12)} was not pushed: ${result.reason}; it is tried again once the base tip moves or the hold elapses`, attempts);
    return;
  }
  if (result.outcome === 'held') {
    remember({ failingFiles: failure.files, failingTests: failure.tests, at: nowIso(cycle), culprit: culprit?.key ?? null, revert: null, reason: result.reason.slice(0, 2000) });
    recordAction(cycle, actionKey, culprit?.key ?? null, 'failed', `Main fails ${named} on ${failure.tip.slice(0, 12)} and no revert answers it: ${result.reason}; the hold stays for its repair`, attempts);
    return;
  }
  if (!culprit) return;
  let reworked = false, failed: string | null = null;
  try { reworked = await reworkBaseCulprit(cycle, culprit.key, result.revertSha, failure); }
  catch (error) { failed = errorText(error); }
  remember({ failingFiles: failure.files, failingTests: failure.tests, at: nowIso(cycle), culprit: culprit.key, revert: { mergeSha: culprit.mergeSha, revertSha: result.revertSha, reworked }, reason: null });
  cycle.state.mergeWriter.lastMergeAt = nowIso(cycle);
  recordAction(cycle, actionKey, culprit.key, 'done', `Reverted ${culprit.key}'s merge ${culprit.mergeSha.slice(0, 12)} from ${reads.baseBranch} as ${result.revertSha.slice(0, 12)} after ${named} failed on ${failure.tip.slice(0, 12)}${reworked ? `; ${culprit.key} went back to rework with that passing` : `; ${culprit.key} goes back to rework next cycle${failed ? ` (${failed.slice(0, 300)})` : ''}`}`, attempts);
}

/** GY-4779: sends back to rework every culprit whose landed revert still owes it, once the control plane answers. */
export async function reworkOwedCulprits(cycle: ServeRevertCycle): Promise<boolean> {
  const owed = (cycle.state.mergeWriter.baseRevert?.answered ?? []).filter(entry => entry.revert && !entry.revert.reworked && entry.culprit);
  if (!owed.length || !cycle.effects.rework) return false;
  let changed = false;
  await drainRetryQueue(cycle, owed,
    done => ({ key: `base-revert:${done.revert!.revertSha.slice(0, 12)}`, work: done.culprit!, attempts: (cycle.state.actions[`base-revert:${done.revert!.revertSha.slice(0, 12)}`]?.attempts ?? 0) + 1 }),
    async (done, _kept, action) => {
      try {
        if (!await reworkBaseCulprit(cycle, done.culprit!, done.revert!.revertSha, { tip: done.failureTip, files: done.failingFiles, tests: done.failingTests })) return;
        done.revert!.reworked = true;
        action('done', `Sent ${done.culprit} back to rework after the revert of its merge ${done.revert!.mergeSha.slice(0, 12)}`);
      } catch (error) { action('failed', `Sending ${done.culprit} back to rework after the revert of its merge ${done.revert!.mergeSha.slice(0, 12)} failed and is retried: ${message(error)}`); }
      changed = true;
    });
  return changed;
}

// ---- The serve revert: one failing item comes back out (GY-2990) ----------------------------------

const serveRevertState = (state: DaemonState) => state.mergeWriter.serveRevert ??= { lastVerified: null, reverts: [], held: null, retry: null, answered: null };
type RevertReceipt = NonNullable<MergeWriterState['serveRevert']>['reverts'][number];
type ServeRevertRecord = Extract<MergeRecordEvent, { kind: 'serve-revert' }>;

/** GY-4068: queues an unrecorded batch-gate revert for `syncServeRevertLedger` to persist on the culprit's ledger. */
export function oweServeRevertRecord(state: DaemonState | undefined, owed: Omit<RevertReceipt, 'recorded'>): void {
  if (state) serveRevertState(state).reverts.push({ recorded: false, ...owed });
}

/** Records a `serve-revert` ledger event (reverted or refused), picking only schema fields with defaults for omitted ones. */
const recordServeRevert = (reads: MergeWriterReads, culprit: Work, event: Pick<ServeRevertRecord, 'serve' | 'mergeSha' | 'outcome' | 'at'> & Partial<Omit<ServeRevertRecord, 'kind'>>) =>
  reads.record(culprit, {
    kind: 'serve-revert', serve: event.serve, mergeSha: event.mergeSha, outcome: event.outcome, at: event.at,
    revertSha: event.outcome === 'reverted' ? (event.revertSha ?? null) : null, reason: event.reason ?? null, reland: event.reland ?? null,
    failingCase: event.failingCase ?? '', failingStep: event.failingStep ?? null, failingReason: event.failingReason ?? null,
  });

/** Flushes cursor-only serve-revert receipts to the ledger and hydrates the cursor cache from snapshot ledgers. */
export async function syncServeRevertLedger(state: DaemonState, snapshot: Cycle['snapshot'], reads: MergeWriterReads) {
  const revertCache = serveRevertState(state);
  for (const done of revertCache.reverts.filter(entry => !entry.recorded)) {
    const culprit = snapshot.work.find(item => item.key === done.culprit);
    if (!culprit) continue;
    const recorded = culprit.mergeLedger?.serveReverts?.find(entry => entry.serve === done.serve && entry.mergeSha === done.mergeSha && entry.outcome === 'reverted');
    if (!recorded || (done.reland && !recorded.reland)) await recordServeRevert(reads, culprit, { ...done, outcome: 'reverted' });
    done.recorded = true;
  }
  const held = revertCache.held;
  if (held && !held.recorded) {
    const culprit = snapshot.work.find(item => item.key === held.culprit);
    const mergeSha = culprit?.delivery?.mergeSha ?? culprit?.mergeLedger?.mergeSha;
    if (culprit && mergeSha) {
      if (!culprit.mergeLedger?.serveReverts?.some(entry => entry.serve === held.serve && entry.outcome === 'refused')) {
        await recordServeRevert(reads, culprit, { serve: held.serve, mergeSha, at: held.at, outcome: 'refused', reason: held.reason });
      }
      held.recorded = true;
    }
  }
  const cachedReverts = new Map(revertCache.reverts.map(entry => [entry.mergeSha, entry]));
  for (const item of snapshot.work) for (const entry of item.mergeLedger?.serveReverts ?? []) {
    if (entry.outcome === 'reverted' && entry.revertSha) {
      const existing = cachedReverts.get(entry.mergeSha);
      if (!existing) revertCache.reverts.push({ recorded: true, serve: entry.serve, mergeSha: entry.mergeSha, revertSha: entry.revertSha, culprit: item.key, reland: entry.reland, failingCase: entry.failingCase, failingStep: entry.failingStep, failingReason: entry.failingReason, at: entry.at });
      else if (entry.reland) existing.reland = entry.reland;
    } else if (entry.outcome === 'refused') {
      revertCache.held = { recorded: true, serve: entry.serve, culprit: item.key, reason: entry.reason ?? '', at: entry.at };
    }
  }
}

async function holdServeRevert(cycle: ServeRevertCycle, reads: MergeWriterReads, culprit: Work, revert: Pick<RevertFlight, 'serve' | 'mergeSha' | 'failingCase' | 'failingStep' | 'failingReason'>, reason: string, actionKey: string, attempts?: number) {
  const revertState = serveRevertState(cycle.state), at = nowIso(cycle), bounded = reason.slice(0, 2000);
  await recordServeRevert(reads, culprit, { ...revert, outcome: 'refused', reason: bounded, at });
  if (revertState.retry?.serve === revert.serve) revertState.retry = null;
  revertState.held = { recorded: true, serve: revert.serve, culprit: culprit.key, reason: bounded, at };
  cycle.performed.push(writerAction(cycle.state, actionKey, culprit.key, 'failed', `Held: ${reason}`, at, attempts));
}

async function settleServeRevertFlight(cycle: ServeRevertCycle, reads: MergeWriterReads, flight: { key: string; head: string; revert: RevertFlight | BaseRevertFlight }, settled: RevertSettled) {
  const revert = flight.revert, writer = cycle.state.mergeWriter, revertState = serveRevertState(cycle.state), short = (sha: string) => sha.slice(0, 12);
  // GY-4779: a base-failure revert answers its own cursor, not the serve's.
  if (isBaseRevert(revert)) return settleBaseRevert(cycle, reads, { key: flight.key, revert }, settled.ok ? { outcome: 'reverted', culprit: { key: revert.culprit, item: cycle.snapshot.work.find(item => item.key === revert.culprit) ?? null, mergeSha: revert.mergeSha, before: '', subject: '' }, revertSha: revert.revertSha }
    : settled.retry ? { outcome: 'retry', culprit: { key: revert.culprit, item: null, mergeSha: revert.mergeSha, before: '', subject: '' }, revertSha: revert.revertSha, reason: settled.reason }
    : { outcome: 'held', culprit: { key: revert.culprit, item: null, mergeSha: revert.mergeSha, before: '', subject: '' }, reason: settled.reason });
  const actionKey = mergeWriterActionKey(flight.key, flight.head);
  if (!settled.ok && settled.retry) {
    revertState.retry = { serve: revert.serve, culprit: flight.key, mergeSha: revert.mergeSha, baseTip: revert.baseTip, reason: settled.reason.slice(0, 2000), at: nowIso(cycle) };
    recordAction(cycle, actionKey, flight.key, 'failed', `The revert of ${flight.key}'s merge ${short(revert.mergeSha)} was not pushed: ${settled.reason}; it is tried again once the base tip moves or the hold elapses`);
    return;
  }
  const culprit = cycle.snapshot.work.find(item => item.key === flight.key);
  if (!culprit) throw new Error(`Missing revert culprit ${flight.key}`);
  if (!settled.ok) return holdServeRevert(cycle, reads, culprit, revert, settled.reason, actionKey);
  const receipt = { recorded: true, serve: revert.serve, culprit: flight.key, mergeSha: revert.mergeSha, revertSha: revert.revertSha, reland: null, failingCase: revert.failingCase, failingStep: revert.failingStep, failingReason: revert.failingReason, at: nowIso(cycle) };
  await recordServeRevert(reads, culprit, { ...receipt, outcome: 'reverted' });
  if (revertState.retry?.serve === revert.serve) revertState.retry = null;
  revertState.reverts = [...revertState.reverts.filter(entry => entry.mergeSha !== revert.mergeSha), receipt];
  if (revertState.held?.serve === revert.serve) revertState.held = null;
  writer.lastMergeAt = nowIso(cycle);
  recordAction(cycle, actionKey, flight.key, 'done', `Reverted ${flight.key}'s merge ${short(revert.mergeSha)} from ${reads.baseBranch} as ${short(revert.revertSha)} after served ${short(revert.serve)} failed the required case ${revert.failingCase}`);
}

export async function reconcileServeRevert(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const writer = cycle.state.mergeWriter, inFlight = writer.inFlight;
  if (!inFlight?.revert || flying(cycle.state)) return false;
  let pushed: boolean;
  try { await reads.fetch(); pushed = await reads.holds(inFlight.revert.revertSha); } catch { return false; }
  if (pushed) await settleServeRevertFlight(cycle, reads, { key: inFlight.key, head: inFlight.head, revert: inFlight.revert }, { ok: true });
  writer.inFlight = null;
  return true;
}

/** Files every re-land a pushed revert still owes, adopting `Re-land GY-N` and keying by `mergeSha`. */
export async function fileOwedRelands(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const owed = (cycle.state.mergeWriter.serveRevert?.reverts ?? []).filter(done => !done.reland);
  if (!owed.length) return false;
  let changed = false;
  await drainRetryQueue(
    cycle,
    owed,
    done => { const key = `serve-revert:${done.serve}`; return { key, work: done.culprit, attempts: (cycle.state.actions[key]?.attempts ?? 0) + 1 }; },
    async (done, _kept, action) => {
      const culprit = cycle.snapshot.work.find(entry => entry.key === done.culprit);
      if (!culprit) return;
      try {
        const expected = relandTitle(culprit);
        const adopted = cycle.snapshot.work.find(entry => entry.title === expected || entry.title.startsWith(`${expected}:`));
        const reland = adopted?.key ?? (await reads.createWork?.(relandItemFor(culprit, { ...done, baseBranch: reads.baseBranch }), `serve-reland:${done.mergeSha}`))?.key;
        if (!reland) return;
        await recordServeRevert(reads, culprit, { ...done, reland, outcome: 'reverted' });
        done.reland = reland;
        action('done', `Filed ${reland} for the revert of ${done.culprit}'s merge ${done.mergeSha.slice(0, 12)}`);
      } catch (error) {
        action('failed', `Filing the re-land for the revert of ${done.culprit}'s merge failed and is retried: ${message(error)}`);
      }
      changed = true;
    },
  );
  return changed;
}

/** One serve-revert attempt (GY-2990): a passing serve advances the baseline; a failing serve past it reverts its culprit beside the cycle. */
export async function serveRevertAttempt(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const { state, snapshot } = cycle, writer = state.mergeWriter, revertState = serveRevertState(state);
  if (!reads.git || !reads.serveRecord || writer.inFlight?.revert) return false;
  let record: Awaited<ReturnType<NonNullable<MergeWriterReads['serveRecord']>>>;
  try { record = await reads.serveRecord(); } catch { return false; }
  if (!record?.commit || !fullServeSha(record.commit)) return false;
  const serve = record.commit.toLowerCase(), check = record.check;
  if (check?.verified) {
    if (revertState.lastVerified === serve && !revertState.held) return false;
    revertState.lastVerified = serve; revertState.held = null;
    return true;
  }
  if (!check || check.verified || !check.case || !revertState.lastVerified || serve === revertState.lastVerified) return false;
  const failing = { serve, failingCase: check.case.slice(0, 500), failingStep: check.step?.slice(0, 2000) ?? null, failingReason: check.reason?.slice(0, 2000) ?? null };
  if (revertState.reverts.some(entry => entry.serve === serve) || revertState.held?.serve === serve
    || snapshot.work.some(item => item.mergeLedger?.serveReverts?.some(entry => entry.serve === serve && entry.outcome === 'refused'))) return false;
  if (flying(state)) { revertWaiting.add(state); return false; }
  if (state.diskHeadroom || cpuPressureHeld(state) || reads.drain?.()) return false;
  if (revertState.answered?.serve === serve && revertState.answered.lastVerified === revertState.lastVerified) return false;
  let baseTip: string;
  try { baseTip = (await reads.fetch()).toLowerCase(); } catch { return false; }
  if (revertState.retry?.serve === serve) {
    if (baseTip === revertState.retry.baseTip && cycle.now() - Date.parse(revertState.retry.at) < baseFailureHoldMs) return false;
    revertState.retry = null;
  }
  let onStep: ((step: string) => void) | undefined;
  const timed = timedMergePorts(reads, writer, () => cycle.effects.persist(state));
  try {
    const result = await runServeRevert({
      git: reads.git,
      trial: (sha, files, item) => timed.trial(sha, files, item, baseTip, onStep, undefined, [{ key: item.key, head: sha }], Math.max(1, busyTrialSlots(state))),
      push: timed.push, file: async () => null,
    }, {
      ...failing, lastVerified: revertState.lastVerified, baseTip, baseBranch: reads.baseBranch,
      work: snapshot.work, alreadyReverted: revertState.reverts.map(entry => entry.mergeSha),
      schedule: async ({ culprit, mergeSha, revertSha }, run) => {
        const key = culprit.key, id = culprit.id, startedAt = nowIso(cycle), context: RevertFlight = { ...failing, mergeSha, revertSha, baseTip };
        const entry: Flight = { key, id, head: revertSha, startedAt, settled: null, revert: context };
        writer.inFlight = { key, id, head: revertSha, startedAt, attempt: randomUUID(), step: 'revert trial', stepStartedAt: startedAt, revert: context };
        try { await cycle.effects.persist(state); } catch (error) { writer.inFlight = null; throw error; }
        flightsOf(state).add(entry);
        onStep = step => {
          if (writer.inFlight?.head !== revertSha) return;
          if (step !== writer.inFlight.step) writer.inFlight = { ...writer.inFlight, step, stepStartedAt: nowIso(cycle) };
          void cycle.effects.persist(state).catch(() => {});
        };
        entry.done = run().then(decided => {
          if (decided.outcome === 'reverted') entry.settled = { revert: { ok: true } };
          else if (decided.outcome === 'held' || decided.outcome === 'retry')
            entry.settled = { revert: { ok: false, reason: decided.reason, retry: decided.outcome === 'retry' } };
        }).catch(error => { entry.settled = { error }; });
      },
    });
    if (result.outcome === 'already-reverted') { revertState.answered = { serve, lastVerified: revertState.lastVerified }; return true; }
    if (result.outcome === 'held') { await holdServeRevert(cycle, reads, result.culprit, { ...failing, mergeSha: result.mergeSha }, result.reason, mergeWriterActionKey(result.culprit.key, result.mergeSha), 1); return true; }
    return result.outcome === 'scheduled';
  } catch { return false; }
}

/** Settles every finished revert flight (serve or base failure) and removes it from `live`. */
export async function settleFlights(cycle: Cycle, reads: MergeWriterReads, live: Set<Flight>): Promise<boolean> {
  const settled = [...live].filter(flight => flight.settled);
  for (const flight of settled) {
    const settledAs = flight.settled!;
    if ('baseRevert' in settledAs) await settleBaseRevert(cycle, reads, flight, settledAs.baseRevert);
    else if (flight.revert) await settleServeRevertFlight(cycle, reads, { key: flight.key, head: flight.head, revert: flight.revert }, 'revert' in settledAs ? settledAs.revert
      : { ok: false, reason: `the revert trial failed before it was recorded: ${message(settledAs.error)}`, retry: true });
    live.delete(flight);
  }
  return settled.length > 0;
}

const fullServeSha = (sha: string) => /^[0-9a-f]{40}$/i.test(sha);
