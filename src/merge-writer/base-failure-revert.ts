// Concern: GY-4779 — when main newly fails a test, the merge writer takes back out the landing that
// turned it red, instead of holding the queue for a hand-filed repair. The failing tests are run at
// main's landings: galloping back by doubling until one passes (the last green tip), then bisecting
// for the oldest landing that fails them. That landing is reverted on main's tip, the revert rides
// the writer's normal trial and leased push (as a proofless pseudo-item, GY-2990), and the culprit's
// item goes back to rework naming the failing tests. Nothing touches main
// until the revert's own trial passes. No single landing failing them — they fail on the oldest
// landing too, the landing names no item, or a revert of it already stands — leaves the hold and the
// repair path as they were (AC-2).
import type { Work } from '../model.js';
import { trialFailureReason, type MergeTrialRun } from './executor.js';
import { baseStillFails, revertMergeCommit, serveLandings, serveRangeCommits, tipRevertsMerge, trialAndPushRevert, type ServeRevertGit } from './serve-revert.js';

/** The base failure a revert answers: main's tip, and the test files that fail there with the cases that failed (as `baseFailureReason` names them). */
export interface BaseFailure { tip: string; files: string[]; tests: string[] }

/** The landing that turned main red: the commit to take back out, the tip before it, its subject, and its item (null when the snapshot no longer holds it). */
export interface BaseCulprit { key: string; item: Work | null; mergeSha: string; before: string; subject: string }

/** The ports the revert runs through: the checkout's git, the writer's normal trial and the leased push. */
export interface BaseRevertPorts {
  git: ServeRevertGit;
  trial(commit: string, files: readonly string[], item: Pick<Work, 'key' | 'criteria'> & { type?: Work['type'] }, options?: { onStep?: (step: string) => void; signal?: AbortSignal }): Promise<MergeTrialRun>;
  push(revertSha: string, baseTip: string): Promise<'pushed' | 'rejected'>;
}

const short = (sha: string) => sha.slice(0, 12);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** What fails on main, as a person reads it. */
export const baseFailureName = (failure: Pick<BaseFailure, 'files'>) => `tests ${failure.files.join(', ')}`;

/** What a probe runs: the failing test files as the trial's changed files (so the selection runs them), on a proofless pseudo-item. */
const probeItem: Pick<Work, 'key' | 'criteria'> & { type?: Work['type'] } = { key: 'base-revert', type: 'chore', criteria: [] };

type Verdict = 'red' | 'green' | { retry: string } | { none: string };

/** Whether `commit` fails every failing test file. A test file absent at `commit` cannot fail there. */
async function probe(ports: Pick<BaseRevertPorts, 'git' | 'trial'>, failure: BaseFailure, commit: string): Promise<Verdict> {
  const paths = failure.files;
  const present = new Set((await ports.git(['ls-tree', '-r', '--name-only', commit, '--', ...paths]).catch(() => paths.join('\n'))).split('\n').map(line => line.trim()));
  if (paths.some(path => !present.has(path))) return 'green';
  let run: MergeTrialRun;
  try { run = await ports.trial(commit, failure.files, probeItem); }
  catch (error) { return { retry: `the trial at ${short(commit)} reached no verdict: ${errorText(error).slice(0, 500)}` }; }
  if (run.build !== 'pass') return { none: `the build fails at ${short(commit)} (${trialFailureReason({ run }) ?? 'no step named'}), so main cannot be bisected further back` };
  return failure.files.every(file => run.tests.failed.includes(file)) ? 'red' : 'green';
}

export type BaseCulpritSearch =
  | { outcome: 'culprit'; culprit: BaseCulprit; landings: number }
  | { outcome: 'none'; reason: string }
  | { outcome: 'retry'; reason: string };

/**
 * The landing since the last green tip that turns the failure red: main's tip fails it (a repair
 * may have landed since the trial found it), the landings are galloped back by doubling until one
 * passes, and the oldest failing one between there and the tip is bisected for. The landing must
 * name an item (its ledger's merge, or the `Merge GY-N` subject) and not already be reverted.
 */
export async function findBaseFailureCulprit(ports: Pick<BaseRevertPorts, 'git' | 'trial'>, failure: BaseFailure, work: readonly Work[], onStep?: (step: string) => void): Promise<BaseCulpritSearch> {
  const named = baseFailureName(failure), tip = failure.tip;
  const step = (what: string) => onStep?.(`bisecting main for ${named}: ${what}`);
  step(`running on main's tip ${short(tip)}`);
  const first = await probe(ports, failure, tip);
  if (first === 'green') return { outcome: 'none', reason: `${named} fail on no tip now: it passes on main's tip ${short(tip)}` };
  if (first !== 'red') return 'retry' in first ? { outcome: 'retry', reason: first.retry } : { outcome: 'none', reason: first.none };
  const chain = (await ports.git(['rev-list', '--first-parent', tip])).split('\n').map(line => line.trim()).filter(Boolean);
  // Newest first; the root commit itself is no landing (it has no tip before it).
  const landings = serveLandings(await serveRangeCommits(ports.git, chain.at(-1)!, tip), work).reverse();
  if (!landings.length) return { outcome: 'none', reason: `${named} fail on main's only commit, which nothing can revert` };
  let green = -1;
  for (let span = 1; ; span *= 2) {
    const index = Math.min(span, landings.length - 1), landing = landings[index]!;
    step(`landing ${index + 1} of ${landings.length} back, ${short(landing.sha)}`);
    const verdict = await probe(ports, failure, landing.sha);
    if (verdict === 'green') { green = index; break; }
    if (verdict !== 'red') return 'retry' in verdict ? { outcome: 'retry', reason: verdict.retry } : { outcome: 'none', reason: verdict.none };
    if (index === landings.length - 1) return { outcome: 'none', reason: `${named} fail on main's oldest landing ${short(landing.sha)} too, so no landing on main turned it red` };
  }
  // The oldest failing landing: landings newer than `lo` fail, those older than `hi` pass.
  let lo = 0, hi = green - 1;
  while (lo < hi) {
    const middle = (lo + hi + 1) >> 1;
    step(`landing ${middle + 1} of ${landings.length} back, ${short(landings[middle]!.sha)}`);
    const verdict = await probe(ports, failure, landings[middle]!.sha);
    if (verdict === 'red') lo = middle;
    else if (verdict === 'green') hi = middle - 1;
    else return 'retry' in verdict ? { outcome: 'retry', reason: verdict.retry } : { outcome: 'none', reason: verdict.none };
  }
  const landing = landings[lo]!, key = landing.item?.key ?? /^Merge (GY-\d+)\b/i.exec(landing.subject)?.[1]?.toUpperCase() ?? null;
  if (!key) return { outcome: 'none', reason: `the landing that turns ${named} red names no item (${landing.subject.slice(0, 120)}), so there is no item to reopen` };
  if (await tipRevertsMerge(ports.git, tip, landing.sha)) return { outcome: 'none', reason: `${key}'s merge ${short(landing.sha)} is already reverted, so no landing left on main turned ${named} red` };
  return { outcome: 'culprit', culprit: { key, item: landing.item, mergeSha: landing.sha, before: landing.before, subject: landing.subject }, landings: landings.length };
}

/** A revert prepared and persisted before its trial and push start. */
export interface PreparedBaseRevert { failure: BaseFailure; culprit: BaseCulprit; revertSha: string }

/** What one base-failure revert came to. `held` is a failure no revert answers: the hold stays for the repair path. */
export type BaseRevertResult =
  | { outcome: 'reverted'; culprit: BaseCulprit; revertSha: string }
  | { outcome: 'held'; culprit: BaseCulprit | null; reason: string }
  | { outcome: 'retry'; culprit: BaseCulprit | null; revertSha?: string; reason: string }
  | { outcome: 'scheduled' };

/**
 * One base-failure revert, end to end: the culprit, its revert commit on the tip, the normal trial
 * (the failing test files ride along as changed files, so it runs them whatever the selection maps)
 * and the leased push. A revert whose trial fails only where the
 * base still fails, or for a reason of its own, is held with its reason; a push the base move
 * rejects or a trial that did not start is retried, never held. The loop supplies `schedule` to
 * persist the prepared revert before running its trial and push beside the cycle.
 */
export async function runBaseFailureRevert(ports: BaseRevertPorts, failure: BaseFailure, work: readonly Work[], onStep?: (step: string) => void,
  schedule?: (prepared: PreparedBaseRevert, run: () => Promise<BaseRevertResult>) => Promise<void>): Promise<BaseRevertResult> {
  const found = await findBaseFailureCulprit(ports, failure, work, onStep);
  if (found.outcome === 'none') return { outcome: 'held', culprit: null, reason: found.reason };
  if (found.outcome !== 'culprit') return { outcome: 'retry', culprit: null, reason: found.reason };
  const { culprit } = found, named = baseFailureName(failure);
  const revert = await revertMergeCommit(ports.git, { mergeSha: culprit.mergeSha, before: culprit.before, baseTip: failure.tip, subject: culprit.subject });
  if ('conflict' in revert) return { outcome: 'held', culprit, reason: `the revert of ${culprit.key}'s merge ${short(culprit.mergeSha)} does not apply cleanly on ${short(failure.tip)}: ${revert.conflict.slice(0, 20).join(', ')}` };
  const run = async (): Promise<BaseRevertResult> => {
    const changed = (await ports.git(['diff', '--name-only', failure.tip, revert.revertSha])).split('\n').map(line => line.trim()).filter(Boolean);
    const decided = await trialAndPushRevert({ trial: (sha, files, item, options) => ports.trial(sha, files, item, options), push: ports.push },
      { revertSha: revert.revertSha, files: [...new Set([...changed, ...failure.files])], baseTip: failure.tip, culpritKey: culprit.key, mergeSha: culprit.mergeSha, onStep });
    if ('retry' in decided) return decided.retry === baseStillFails
      ? { outcome: 'held', culprit, reason: `${named} still fail with ${culprit.key}'s merge reverted, so no single merge turned it red` }
      : { outcome: 'retry', culprit, revertSha: revert.revertSha, reason: decided.retry };
    if ('held' in decided) return { outcome: 'held', culprit, reason: decided.held };
    return { outcome: 'reverted', culprit, revertSha: revert.revertSha };
  };
  if (schedule) { await schedule({ failure, culprit, revertSha: revert.revertSha }, run); return { outcome: 'scheduled' }; }
  return run();
}
