// Concern: the merge writer's answer to a served commit that fails live verification (GY-2990) —
// revert only the item that broke it, and file that item's re-land. Delivered work is immutable,
// so nothing is undone in history: when the served commit fails a required case and the last
// verified commit passed, the landings between them — merge commits and fast-forwarded heads alike
// — name their items (each landing's ledger merge sha, else the `Merge GY-N` subject the writer
// gave it); the culprit is the one whose own `e2e:` proof names the failing case, else the newest
// landing when every landing names its item. The revert is a commit on the base tip that takes
// exactly that landing back out, made without a worktree like the trial's own
// merges, and rides the writer's normal trial (as a proofless pseudo-item, under the Node major the
// repository declares like every trial, GY-3207) and push. The loop files one `Re-land GY-N` item
// carrying the original criteria plus the failing case, linked to GY-N and the failing serve.
import type { Work } from '../model.js';
import { e2eProofsOf, failureIsBase, trialFailureReason, type MergeTrialRun } from './executor.js';
import { trialAuthor } from './trial.js';
import { loopAuthorEnvironment } from '../check-in-author.js';

/** One git call in the coordinator's object store: the arguments after `git -C <root>` (and the environment, for the revert's author), the child's stdout. */
export type ServeRevertGit = (args: string[], env?: Record<string, string>) => Promise<string>;

/** The failing serve: the served commit and the required case it failed, as the serve pass recorded it. */
export interface ServeFailure { serve: string; failingCase: string; failingStep: string | null; failingReason: string | null }
/** One commit on the first-parent chain between the last verified commit (exclusive) and the served commit (inclusive), oldest first, with its first parent. */
export interface ServeRangeCommit { sha: string; parent: string; merge: boolean; subject: string }
/**
 * One landing in that range: the commits from `before` (exclusive) to `sha` (inclusive) one item
 * brought onto main — a merge commit, or the head itself when main fast-forwarded to it — and the
 * item, null when nothing names it.
 */
export interface ServeLanding { sha: string; before: string; subject: string; item: Work | null }

const fullSha = /^[0-9a-f]{40}$/;

/**
 * Every commit on the first-parent chain from `lastVerified` (exclusive) to `served` (inclusive),
 * oldest first: merge commits and fast-forwarded heads alike. Throws when either end is unknown to
 * the checkout, so the caller — the loop step, whose failure runs again next cycle — waits for the
 * fetch that names them.
 */
export async function serveRangeCommits(git: ServeRevertGit, lastVerified: string, served: string): Promise<ServeRangeCommit[]> {
  const out = (await git(['log', '--first-parent', '--reverse', '--format=%H%x00%P%x00%s', `${lastVerified.toLowerCase()}..${served.toLowerCase()}`, '--'])).split('\n');
  return out.map(line => line.trim()).filter(Boolean).map(line => {
    const [sha = '', parents = '', ...subject] = line.split('\0');
    const [parent = ''] = parents.trim().toLowerCase().split(/\s+/);
    if (!fullSha.test(sha.trim().toLowerCase()) || !fullSha.test(parent)) throw new Error(`git log answered no commit and parent in ${line.slice(0, 80)}`);
    return { sha: sha.trim().toLowerCase(), parent, merge: parents.trim().split(/\s+/).length > 1, subject: subject.join('\0') };
  });
}

/**
 * The item a landing commit is for: its ledger's merge sha first (the head itself for a fast-forward),
 * then a head fast-forwarded this cycle, whose ledger the cycle's snapshot predates, else the
 * `Merge GY-N` subject the writer gave it.
 */
function serveMergeOwner(commit: Pick<ServeRangeCommit, 'sha' | 'subject'>, work: readonly Work[]): Work | null {
  const ledged = work.find(item => item.mergeLedger?.mergeSha?.toLowerCase() === commit.sha) ?? work.find(item => item.candidate?.sha.toLowerCase() === commit.sha);
  if (ledged) return ledged;
  const key = /^Merge (GY-\d+)\b/.exec(commit.subject)?.[1]?.toUpperCase();
  return key ? work.find(item => item.key.toUpperCase() === key) ?? null : null;
}

/**
 * The range's commits grouped into landings: a fast-forwarded head an item owns closes the landing
 * that began after the previous one, so it carries its own commits. A merge commit is a landing of
 * its own from its first parent (GY-3881), so unowned commits before it — a direct landing, a plain
 * revert — are a landing with no item, never taken back out with the merge; so are commits after the last landing.
 */
export function serveLandings(commits: readonly ServeRangeCommit[], work: readonly Work[]): ServeLanding[] {
  const landings: ServeLanding[] = [];
  let before = commits[0]?.parent ?? '', previous: ServeRangeCommit | null = null;
  const closeUnowned = () => { if (previous && previous.sha !== before) landings.push({ sha: previous.sha, before, subject: previous.subject, item: null }); };
  for (const commit of commits) {
    const item = serveMergeOwner(commit, work);
    if (commit.merge) { closeUnowned(); landings.push({ sha: commit.sha, before: commit.parent, subject: commit.subject, item }); before = commit.sha; }
    else if (item) { landings.push({ sha: commit.sha, before, subject: commit.subject, item }); before = commit.sha; }
    previous = commit;
  }
  closeUnowned();
  return landings;
}

/**
 * The landing that broke the serve: the one whose item's own `e2e:` proof names the failing case
 * (an `e2e:NAME` proof is the case file `e2e/cases/NAME.json`, so `e2e:<case>` is the case), else
 * the newest landing — but only when every landing in range names its item, so a bystander is
 * never reverted for a landing nothing names. Null otherwise.
 */
export function selectServeCulprit(commits: readonly ServeRangeCommit[], work: readonly Work[], failingCase: string): { item: Work; mergeSha: string; before: string; subject: string } | null {
  const landings = serveLandings(commits, work);
  const named = landings.find(({ item }) => item && e2eProofsOf(item).some(proof => proof.slice(4) === failingCase))
    ?? landings.find(({ item }) => item?.passedTrialCheck && (!item.candidate?.sha || item.passedTrialCheck.head === item.candidate.sha)
      && (item.passedTrialCheck.deferred ?? []).some(proof => proof.slice(4) === failingCase));
  const landing = named ?? (landings.length && landings.every(entry => entry.item) ? landings[landings.length - 1]! : null);
  return landing?.item ? { item: landing.item, mergeSha: landing.sha, before: landing.before, subject: landing.subject } : null;
}

/**
 * Whether `tip`'s first-parent history since `mergeSha` already holds a commit that reverts it
 * (`This reverts commit <sha>.`), as the gate and base-failure revert both need (GY-5046).
 */
export async function tipRevertsMerge(git: ServeRevertGit, tip: string, mergeSha: string): Promise<boolean> {
  const sha = mergeSha.toLowerCase(), at = tip.toLowerCase();
  if (sha === at) return false;
  const since = await git(['log', '--first-parent', '--format=%B', `${sha}..${at}`]).catch(() => '');
  return since.includes(`This reverts commit ${sha}.`);
}

/**
 * The commit that takes exactly `mergeSha` back out of `baseTip`, made without a worktree: the
 * three-way merge of the tip with the first-parent tip before the landing against the landing itself
 * (`--merge-base` is the landing: for a merge commit what `git revert -m 1` applies, for a
 * fast-forward every commit the head brought), committed by the merge writer, authored by the owner (GY-3850). A conflicted revert names
 * its paths instead — the loop holds it, since no trial can judge a commit that was never made.
 */
export async function revertMergeCommit(git: ServeRevertGit, input: { mergeSha: string; before: string; baseTip: string; subject: string }): Promise<{ revertSha: string } | { conflict: string[] }> {
  const mergeSha = input.mergeSha.toLowerCase(), before = input.before.toLowerCase(), baseTip = input.baseTip.toLowerCase();
  if (![mergeSha, before, baseTip].every(sha => fullSha.test(sha))) throw new Error('A serve revert names the landing, the tip before it and the base tip by their full 40-hex shas');
  let out: string;
  try { out = (await git(['merge-tree', '--write-tree', '--name-only', '-z', '--merge-base', mergeSha, baseTip, before])).split('\0')[0]!.trim(); }
  catch (error) {
    // Exit 1 is a conflicted merge, like the trial's own (trial-merge.ts `trialMerge`): the tree id,
    // then the conflicted paths, then the informational messages.
    if ((error as { status?: number | null }).status !== 1 || typeof (error as { stdout?: unknown }).stdout !== 'string') throw error;
    const [, ...rest] = String((error as { stdout?: unknown }).stdout).split('\0');
    const end = rest.indexOf('');
    return { conflict: [...new Set(rest.slice(0, end < 0 ? rest.length : end))].filter(Boolean) };
  }
  if (!fullSha.test(out)) throw new Error(`git merge-tree answered no tree for the revert of ${mergeSha.slice(0, 12)}`);
  const email = `${trialAuthor}@users.noreply.invalid`;
  const revertSha = (await git(['commit-tree', out, '-p', baseTip, '-m', `Revert "${input.subject}"\n\nThis reverts commit ${mergeSha}.`],
    { ...loopAuthorEnvironment(), GIT_COMMITTER_NAME: trialAuthor, GIT_COMMITTER_EMAIL: email })).trim().toLowerCase();
  if (!fullSha.test(revertSha)) throw new Error(`git commit-tree answered no revert commit for ${mergeSha.slice(0, 12)}`);
  return { revertSha };
}

/** The title of the follow-up the loop files for a reverted item. */
export const relandTitle = (item: Pick<Work, 'key'>) => `Re-land ${item.key}`;
/** What the loop files for a reverted item (`POST /api/work` as the master's operator-agent identity). */
export interface RelandInput { title: string; type: Work['type']; priority: number; description: string; why: string; simplest: string; criteria: { id: string; text: string; proofs: string[] }[]; dependencies: string[]; reason: string; owner?: string; faultKey?: string }

/** The most criteria, the most proofs on one and the longest text the create route accepts (model/work.ts, model/policy.ts). */
const relandCriteriaLimit = 50, criterionProofLimit = 20, criterionTextLimit = 2000;
const withFailingCase = (carried: RelandInput['criteria'], failingCase: string, proof: string) => {
  const clause = ` From this head, the served app also passes the required case "${failingCase}", fixed at its cause.`;
  const fits = (criterion: RelandInput['criteria'][number]) => criterion.text.length + clause.length <= criterionTextLimit;
  const host = carried.find(criterion => criterion.proofs.includes(proof) && fits(criterion)) ?? carried.find(criterion => criterion.proofs.length < criterionProofLimit && fits(criterion));
  return carried.map(criterion => criterion !== host ? criterion : { ...criterion, text: `${criterion.text}${clause}`, proofs: [...new Set([...criterion.proofs, proof])] });
};

/**
 * The `Re-land GY-N` item for a reverted merge: the original criteria carried over, plus the
 * failing case as a criterion of its own, linked to GY-N by dependency and to the failing serve
 * in the description. A carried criterion keeps its id, text and proofs; a bootstrap deferral is
 * not carried — the re-land satisfies everything now, it does not re-defer it. An original at the
 * create route's criteria limit has no room for another, so the case joins the first carried
 * criterion its proof and text fit (the one already proving it, if any); the description names the
 * case whatever fits. The criterion's text is anchored to the head and leaves the step to the
 * description: a case or step naming production would otherwise read as a live observation, which
 * the create route refuses (model/post-merge-proofs.ts).
 */
export function relandItemFor(original: Work, input: ServeFailure & { mergeSha: string; baseBranch: string }): RelandInput {
  const used = new Set(original.criteria.map(criterion => criterion.id));
  let next = original.criteria.length + 1;
  while (used.has(`AC-${next}`)) next++;
  const proof = `e2e:${input.failingCase}`, carried = original.criteria.map(criterion => ({ id: criterion.id, text: criterion.text, proofs: [...criterion.proofs] }));
  const step = input.failingStep ? ` (${input.failingStep})` : '', reason = input.failingReason ? `: ${input.failingReason}` : '';
  return {
    title: `${relandTitle(original)}${original.title ? `: ${original.title}` : ''}`.slice(0, 200),
    type: original.type, priority: original.priority,
    // GY-3382: the re-land helps users as the original did, and stays as small.
    why: original.why ?? `Gives users ${original.key}'s change back, now passing the case that reverted it.`,
    simplest: original.simplest ?? 'The same change landed again with the failing case fixed; nothing new is added.',
    ...(original.owner ? { owner: original.owner } : {}),
    description: [
      `Re-land of ${original.key}${original.title ? ` ("${original.title}")` : ''}: the merge writer reverted its merge ${input.mergeSha.slice(0, 12)} from ${input.baseBranch} after the served commit ${input.serve.slice(0, 12)} failed the required E2E case "${input.failingCase}"${step}${reason}.`,
      `This item carries ${original.key}'s criteria plus that failing case, and is linked to ${original.key} and the failing serve. Land the change again with the case passing.`,
    ].join('\n\n').slice(0, 20000),
    criteria: carried.length < relandCriteriaLimit
      ? [...carried, { id: `AC-${next}`, text: `From this head, the served app passes the required case "${input.failingCase}", fixed at its cause rather than skipped or weakened`, proofs: [proof] }]
      : withFailingCase(carried, input.failingCase, proof),
    dependencies: [original.id],
    reason: `The served commit ${input.serve.slice(0, 12)} failed the required case "${input.failingCase}", so ${original.key}'s merge ${input.mergeSha.slice(0, 12)} was reverted; this re-lands it with the case as a criterion`.slice(0, 2000),
  };
}

/** The ports the serve revert runs through: the checkout's git, the writer's normal trial and leased push, and the loop's filing of the re-land. */
export interface ServeRevertPorts {
  git: ServeRevertGit;
  /**
   * The build and tests on the revert commit — the writer's normal trial, but on a proofless
   * pseudo-item (`revertTrialItem`), never the culprit: the culprit's own `e2e:` proof names the
   * case that is failing on the served app, so trialling the revert as the culprit's head would
   * hold every real revert (a case the revert removes reads as missing; one it keeps still fails).
   * A batch gate's revert is trialled on its failing check alone instead (`checkOnlyTrial`).
   */
  trial(revertSha: string, files: readonly string[], item: RevertTrialItem, options?: { onStep?: (step: string) => void; signal?: AbortSignal }): Promise<MergeTrialRun>;
  /** The leased push of the revert commit onto the tip it was trialled on. */
  push(revertSha: string, baseTip: string): Promise<'pushed' | 'rejected'>;
  /** Files the re-land item; answers what the control plane filed, or null when this loop cannot file. */
  file(input: RelandInput): Promise<{ key?: string } | null>;
}

/** A prepared revert, persisted before the loop starts its trial and push. */
interface PreparedServeRevert { culprit: Work; mergeSha: string; revertSha: string }

/** The loop schedules the shared trial and push beside its cycle; standalone callers await it. */
export type ScheduleServeRevert = (prepared: PreparedServeRevert, run: () => Promise<ServeRevertResult>) => Promise<void>;

/** What one serve revert came to. */
export type ServeRevertResult =
  | { outcome: 'scheduled' }
  | { outcome: 'reverted'; culprit: Work; mergeSha: string; revertSha: string; reland: string | null }
  | { outcome: 'held'; culprit: Work; mergeSha: string; reason: string }
  | { outcome: 'retry'; culprit: Work; mergeSha: string; revertSha: string; reason: string }
  | { outcome: 'already-reverted'; culprit: Work; mergeSha: string }
  | { outcome: 'unattributed'; merges: string[] }
  | { outcome: 'up-to-date' };

/** Why the revert's trial fails it: the base's own failure retries, anything else holds. */
const revertTrialVerdict = (run: MergeTrialRun): { retry: string } | { held: string } | null => {
  if (failureIsBase(run)) return { retry: baseStillFails };
  const failed = trialFailureReason({ run });
  return failed ? { held: failed } : null;
};

/**
 * GY-3629: the retry a revert earns when its trial failed only checks the base tip fails too — the
 * tip without the culprit still fails them. The batch gate reads this reason to bisect the reverted
 * tip for the next culprit (and file flaky only if no prefix fails) instead of ending in retry.
 */
export const baseStillFails = 'the base tip fails the same checks, so the revert proves nothing yet';

/** GY-5589: tsc's error lines in build output, `path(line,col): error TSn: …` or its pretty `path:line:col - error TSn: …`, colour codes stripped. */
export const buildErrorLines = (output: string) =>
  // eslint-disable-next-line no-control-regex
  output.replace(/\u001b\[[0-9;]*m/g, '').split('\n').flatMap(line => /[\w./@-]+\.[cm]?[jt]sx?(?:\(\d+,\d+\)|:\d+:\d+)\s*[:-]\s*error TS\d+.*/.exec(line)?.[0].trim() ?? []);
/** GY-5589: the files tsc's error lines in build output name. */
export const buildErrorFiles = (output: string) => new Set(buildErrorLines(output).map(line => /^[\w./@-]+?\.[cm]?[jt]sx?/.exec(line)![0].replace(/^\.\//, '')));

/** What a revert is trialled as: a pseudo-item under the culprit's key; `boundOnly` keeps a batch gate revert to its own check (GY-5283). */
export type RevertTrialItem = Pick<Work, 'key' | 'criteria'> & { type?: Work['type']; boundOnly?: boolean };

/**
 * What the revert is trialled as: a proofless pseudo-item under the culprit's key, with no bug
 * type — so the trial judges the revert on the repository's own checks (build plus the affected
 * and required tests), without the culprit's proofs, bound cases or bug-reproduction check.
 */
const revertTrialItem = (culpritKey: string): RevertTrialItem =>
  ({ key: culpritKey, criteria: [] });

/**
 * GY-5283: what the batch gate's culprit revert is trialled as — the build and the failing
 * `check` alone, never the revert diff's test selection (on 12-07 one such trial ran over 1 h 40 min
 * holding every merge push): its e2e case, its one test file, or the build itself. A chore, so the
 * trial never runs the check again on the base tip to reproduce it, and `boundOnly`, so no other
 * repository check runs. The gate's next batch run verifies the reverted tip in full.
 */
const checkOnlyTrial = (culpritKey: string, check: string): { files: readonly string[]; item: RevertTrialItem } => ({
  files: check.startsWith('test:') ? [check.slice(5)] : [],
  item: { key: culpritKey, type: 'chore', criteria: check.startsWith('e2e:') ? [{ id: 'AC-1', text: `The batch gate check ${check} passes`, proofs: [check] }] : [], boundOnly: true },
});

/** GY-3802: a revert's trial creates its run this soon after taking its heavy-job slot, or gives the slot back. */
const revertStartMs = 60_000;

/**
 * The revert commit's trial and leased push: pass, a held trial failure, or a retry (a failing base,
 * a push the base move rejected, or a trial that did not start). GY-3802: the trial's first step
 * after its heavy-job slot is `checkout`; a trial still there `startMs` later is stopped, its slot
 * freed, and the retry says so. `onStep` hears every step, the wait for the slot included.
 */
export async function trialAndPushRevert(ports: Pick<ServeRevertPorts, 'trial' | 'push'>,
  input: { revertSha: string; baseTip: string; culpritKey: string; mergeSha: string; onStep?: (step: string) => void; startMs?: number;
    /** The revert diff's files, the trial's test selection when no `check` narrows it. */
    files?: readonly string[];
    /**
     * GY-5058: `check` is the batch gate's bisected check, whose trial (GY-5283) runs the build and that check alone;
     * `knownRed` names which of the trial's failing checks also fail on the verified commit (filing each once), and only those never fail the revert.
     * The check itself is the caller's to judge there: the gate excuses it only as smoke at the step the verified commit already fails (GY-4900).
     * Failing alone, the check is `baseStillFails` — the gate confirmed it on the base tip — so the gate bisects the reverted tip.
     */
    check?: string; knownRed?: (failing: readonly string[], output: string) => Promise<readonly string[]>;
    /** GY-5589: the tsc error lines the gate's tip failed the build with; a trial failing the build with none but these is the base still failing. */
    buildErrors?: readonly string[] }): Promise<{ ok: true; knownRed?: string[] } | { held: string } | { retry: string }> {
  const stop = new AbortController(), startMs = input.startMs ?? revertStartMs;
  let timer: ReturnType<typeof setTimeout> | undefined, started = false, settled = false;
  const stuck = new Promise<{ retry: string }>(resolve => stop.signal.addEventListener('abort', () => resolve({
    retry: `the revert of ${input.culpritKey}'s merge ${input.mergeSha.slice(0, 12)} did not start its trial within ${Math.round(startMs / 1000)} s of taking its heavy-job slot: it was still creating its checkout, so it gave the slot back` })));
  const onStep = (step: string) => {
    if (settled) return;
    input.onStep?.(step);
    if (started || step.startsWith('waiting')) return;
    if (step === 'checkout') timer ??= setTimeout(() => stop.abort(), startMs);
    else { started = true; clearTimeout(timer); }
  };
  const target = input.check ? checkOnlyTrial(input.culpritKey, input.check) : { files: input.files ?? [], item: revertTrialItem(input.culpritKey) };
  const trial = ports.trial(input.revertSha, target.files, target.item, { onStep, signal: stop.signal });
  const run = await Promise.race([trial, stuck]).finally(() => { settled = true; clearTimeout(timer); });
  if ('retry' in run) { input.onStep?.(`gave its heavy-job slot back: its trial was still creating its checkout after ${Math.round(startMs / 1000)} s`); return run; }
  // GY-5058: a revert fails only on a check that passes on the verified commit; each `knownRed` names is excused and reported beside it.
  const failing = run.build === 'pass' ? [...(run.e2e ?? []).filter(entry => entry.failed > 0 || entry.missing || entry.executed === 0).map(entry => entry.proof), ...run.tests.failed.map(file => `test:${file}`)] : [];
  const known = input.knownRed && failing.length ? await input.knownRed(failing, trialFailureReason({ run }) ?? '') : [];
  const onlyKnown = known.length > 0 && failing.every(check => known.includes(check));
  if (onlyKnown) input.onStep?.(`passed but for ${known.join(', ')}, which fail${known.length === 1 ? 's' : ''} on the verified commit too`);
  // GY-3629: a trial failing only what the base tip fails too proves nothing yet, and the gate bisects the reverted tip for the next
  // culprit: the base's own test failures (`failureIsBase`), or — for a trial narrowed to the gate's `check` (GY-5283) — that check
  // itself, which the gate confirmed on the base tip. Nothing is pushed either way.
  const check = input.check;
  const onlyCheck = !!check && failing.length > 0 && failing.every(entry => entry === check)
    && ((run.e2e ?? []).some(entry => entry.proof === check && entry.failed > 0) || run.tests.failed.some(file => `test:${file}` === check));
  // GY-5589: a build failing only with error lines the tip printed is the tip's own break, so the gate bisects on rather than holding.
  const errors = run.build === 'fail' && input.buildErrors?.length ? buildErrorLines(`${run.failingCase ?? ''}\n${run.logTail}`) : [];
  const sameBuildError = errors.length > 0 && errors.every(line => input.buildErrors!.includes(line));
  const verdict = onlyKnown ? null : onlyCheck || sameBuildError ? { retry: baseStillFails } : revertTrialVerdict(run);
  if (verdict && 'retry' in verdict) return { retry: verdict.retry };
  if (verdict) return { held: `the revert of ${input.culpritKey}'s merge ${input.mergeSha.slice(0, 12)} failed its trial: ${verdict.held}` };
  if (await ports.push(input.revertSha, input.baseTip) !== 'pushed') return { retry: `the leased push of the revert of ${input.culpritKey}'s merge was rejected; the base moved` };
  return { ok: true, ...(onlyKnown ? { knownRed: [...known] } : {}) };
}

/**
 * One serve revert, end to end: the merges since the last verified commit, the culprit among
 * them, its revert commit on `baseTip`, the normal trial and the leased push, and the filed
 * re-land. A revert the trial fails is held with its reason; a push the base move rejects is
 * retried, never held. A merge named by `alreadyReverted` stays reverted: reverting it again
 * would re-apply its change onto its own revert and oscillate main while the serve keeps
 * failing. A filing that fails (or a loop that cannot file) still stands on the pushed revert:
 * the re-land rides as null and the loop files it from the recorded revert. The loop supplies
 * `schedule` to persist the prepared revert before running its trial and push beside the cycle.
 */
export async function runServeRevert(ports: ServeRevertPorts, input: ServeFailure & { lastVerified: string; baseTip: string; baseBranch: string; work: readonly Work[]; alreadyReverted?: readonly string[]; schedule?: ScheduleServeRevert }): Promise<ServeRevertResult> {
  const commits = await serveRangeCommits(ports.git, input.lastVerified, input.serve);
  if (!commits.length) return { outcome: 'up-to-date' };
  const culprit = selectServeCulprit(commits, input.work, input.failingCase);
  if (!culprit) return { outcome: 'unattributed', merges: serveLandings(commits, input.work).map(landing => landing.sha) };
  if (input.alreadyReverted?.some(sha => sha.toLowerCase() === culprit.mergeSha)) return { outcome: 'already-reverted', culprit: culprit.item, mergeSha: culprit.mergeSha };
  const revert = await revertMergeCommit(ports.git, { mergeSha: culprit.mergeSha, before: culprit.before, baseTip: input.baseTip, subject: culprit.subject });
  if ('conflict' in revert) return { outcome: 'held', culprit: culprit.item, mergeSha: culprit.mergeSha,
    reason: `the revert of ${culprit.item.key}'s merge ${culprit.mergeSha.slice(0, 12)} does not apply cleanly on ${input.baseTip.slice(0, 12)}: ${revert.conflict.slice(0, 20).join(', ')}` };
  const run = async (): Promise<ServeRevertResult> => {
    const files = (await ports.git(['diff', '--name-only', input.baseTip, revert.revertSha])).split('\n').map(line => line.trim()).filter(Boolean);
    const decided = await trialAndPushRevert(ports, { revertSha: revert.revertSha, files, baseTip: input.baseTip, culpritKey: culprit.item.key, mergeSha: culprit.mergeSha });
    if ('retry' in decided) return { outcome: 'retry', culprit: culprit.item, mergeSha: culprit.mergeSha, revertSha: revert.revertSha, reason: decided.retry };
    if ('held' in decided) return { outcome: 'held', culprit: culprit.item, mergeSha: culprit.mergeSha, reason: decided.held };
    const reland = relandItemFor(culprit.item, { ...input, mergeSha: culprit.mergeSha });
    let filed: { key?: string } | null = null;
    try { filed = await ports.file(reland); } catch { filed = null; }
    return { outcome: 'reverted', culprit: culprit.item, mergeSha: culprit.mergeSha, revertSha: revert.revertSha, reland: filed?.key ?? null };
  };
  if (input.schedule) {
    await input.schedule({ culprit: culprit.item, mergeSha: culprit.mergeSha, revertSha: revert.revertSha }, run);
    return { outcome: 'scheduled' };
  }
  return run();
}
