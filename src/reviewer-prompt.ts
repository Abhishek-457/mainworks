import { postDeployReviewSection, singleCaseReviewSection, criteriaVerdictRule, reviewStandard, reviewStandards, type ReviewCriterion } from './review-prompt.js';
import type { PageShots } from './review-page-shots.js';
import { referenceSection, type ReferenceCheck } from './review-reference.js';
import type { ChangedAssertion } from './model/changed-assertions.js';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultChildRun, type ChildRun } from './child-runner.js';
import type { MasterConfig } from './master/profiles.js';
import type { Work } from './model.js';
import type { SessionCheckout } from './install/worktree-root.js';
import { projectMemoryDigest, type ProjectMemory } from './model/project-memory.js';
import { verificationMapDigest, type VerificationMap } from './verification-maps.js';
import type { ReviewRecord } from './reviewer-ledger.js';
import type { ReviewBinding, ReviewHistory } from './reviewer.js';

export function reviewRoundSection(sha: string, history?: ReviewHistory) {
  if (!history?.previousHead) return '';
  if (history.earlierFindings?.length) {
    return `You already reviewed an earlier head of this item, ${history.previousHead}: this round judges only what changed since then. Read the change with git diff ${history.previousHead} ${sha}. Your earlier round named these findings, verbatim: ${history.earlierFindings.map(finding => `- ${finding}`).join(' ')} `
      + `Start the review body with one line per earlier finding, exactly "Earlier: <finding> — FIXED" when this head fixes it or "Earlier: <finding> — NOT FIXED" when it does not. Judge only lines that changed since ${history.previousHead}: a new finding on code unchanged since ${history.previousHead} goes on a "Nit: PATH:LINE — FINDING" line — an advisory note kept with the verdict body and in project memory, not a change request and not a new item. `;
  }
  return `You already reviewed an earlier head of this pull request, ${history.previousHead}. This round reviews only what changed since then: git fetch --no-write-fetch-head origin ${history.previousHead} ${sha} && git diff ${history.previousHead}..${sha}. `
    + 'Do not raise findings on code that is unchanged since that head unless an acceptance criterion is unmet. ';
}

/** Control-plane review prompt inputs: head/base SHAs, optional post-merge or product walkthrough context, and headless answer format. `snapshotAt` (GY-5103) names when the snapshot of the install's database the served head reads was taken. */
export interface ControlPlanePrompt { head: string; baseTip: string; postMerge?: { mergeSha: string }; product?: boolean; mainSha?: string; previewUrl?: string; servedUrl?: string; snapshotAt?: string; trialEvidence?: string; noApp?: boolean; answer?: string; changedAssertions?: readonly ChangedAssertion[]; pageShots?: PageShots; reference?: ReferenceCheck | null; /** GY-5234: the item's goal's seam spec, judged as a criterion. */ seam?: string }

const reviewReadSection = (cliPath: string, head: string) =>
  `Read snapshot paths: git show ${head}:PATH; surrounding code: rg, cat. node ${cliPath} --help lists commands; node ${cliPath} guide review is supported and needs no worker or coordinator credential. No mainworks show command. `;
const reviewRecoverySection = `A mistyped or nonexistent exploratory path or guessed command is not itself an operational blocker. Discover the correct path with rg --files or command with CLI --help, then retry the authorized read. Post a blocker only when a necessary input remains unavailable through authorized equivalent reads, or a genuine permission, identity, binding or runtime failure prevents judging it; name the necessary command and its error, then stop. Do not blanket-ignore errors, run builds/tests/servers, edit code, expand credentials, guess evidence or weaken a criterion. `;
const reviewAutonomySection = `Decide and act on your own: finish judging the diff and post exactly one verdict, APPROVE or REQUEST_CHANGES. Never ask a human for confirmation or end waiting on input. ${reviewRecoverySection}Record a genuine blocker as one review posted with --event COMMENT (or, when posting is itself refused, as a final line starting BLOCKED:). After posting, stop; Mainworks closes the session.`;
const readOnlySession = 'This session is read-only: do not edit, stage, commit, push, rebase, or merge anything, do not run the project\'s build, tests, or servers, do not claim Mainworks work, and do not submit evidence. ';
const verdictGuardRule = 'Never weaken a requirement to let it pass, and never hold a change that meets its criteria over a FOLLOW-UP. ';
const codeVerdictChoices = 'Verdict choices: APPROVE (no BLOCKING finding stands) or REQUEST_CHANGES (each as BLOCKING: PATH:LINE - FINDING). ';
const productVerdictChoices = 'Verdict choices: APPROVE (ship as is), REQUEST_CHANGES (each as BLOCKING: SCREEN OR FLOW - FINDING), REJECT (should not ship), COULD_NOT_RUN (you could not open the app: MAINWORKS_URL unset, no browser, unreachable; no worker can fix that, so it is never a change request). ';
const checkoutSection = (checkout: SessionCheckout | undefined, head: string, fetch: boolean) =>
  checkout ? `When judging the diff needs the surrounding code, read it from a detached checkout of the exact head, created only at the path Mainworks allocated for this session under its managed worktree root and never under a temporary directory: ${fetch ? `git fetch --no-write-fetch-head origin ${head} && ` : ''}git worktree add --detach ${checkout.worktree} ${head}. Read there and change nothing; Mainworks removes ${checkout.directory} when this session ends. ` : '';
const screenshotRule = (lead: string, label: string, tail: string) =>
  `${lead} (at most 5, .png or .jpg, under 2 MiB) on its own "Screenshot: ${label}" line${tail}`;
const controlPlanePostNote = (subject: string, tail: string) =>
  `review post sends ${subject} to the Mainworks control plane at MAINWORKS_URL with this launch's one-time token from GH_CONFIG_DIR${tail}`;

function productWalkSection(plane: ControlPlanePrompt) {
  const unreachable = `If your own environment fails — MAINWORKS_URL unset, no Mainworks CLI, no browser tool, or an app you cannot reach — report that as COULD_NOT_RUN with the reason, never a change request. `;
  if (plane.previewUrl) return `Walk it with agent-browser: open the head's built preview at ${plane.previewUrl}, use the feature and the flows around it, and compare what a user sees on the app as currently served (the serving.serve.url field of GET $MAINWORKS_URL/api/status, when one is served). ${unreachable}`;
  if (plane.servedUrl) return `Walk it with agent-browser: ${plane.snapshotAt ? 'the head itself is served' : 'this install serves no app of its own, so the head itself is served'} for this review at ${plane.servedUrl} — its own e2e.serve command running this exact head${plane.snapshotAt ? ` on the install's own repository checkout and a snapshot of its database taken at ${plane.snapshotAt}, so every page shows the install's own data` : ''}. Open it, use the feature and the flows around it, and read the head's diff (git diff ${plane.baseTip} ${plane.head}) beside what you see. ${unreachable}`;
  if (plane.noApp) return `This install serves no app and declares no serve command, so no walkthrough is required and none is owed: judge the change from the head's diff (git diff ${plane.baseTip} ${plane.head}), the criteria and the trial evidence, and say in your findings that no app was there to walk — the absence of an app is never a reason to request changes. `;
  return `The head itself is not separately previewed, so walk the app as currently served with agent-browser (its address is the serving.serve.url field of GET $MAINWORKS_URL/api/status, when one is served), use the flows the feature belongs to, and read the head's diff (git diff ${plane.baseTip} ${plane.head}) beside what you see. ${unreachable}`;
}

/** GY-4790: the whole-page screenshots a product review of a dashboard change is given, and what it does with them; GY-5103: read from the served head on the install's own data when it was served; GY-5244: a page that did not load in time is named, captured as it stood. */
function pageShotsSection(shots: PageShots) {
  const sizes = shots.widths.map((width, at) => at === 0 ? `${width}x800` : `${width} px`).join(', ').replace(/, ([^,]*)$/, ' and $1');
  const pages = shots.pages.join(', '), names = shots.names.join(', '), texts = '(each has its page\'s visible text beside it, under the same name ending .txt) ';
  const sideways = shots.sideways.length ? `These pages scroll sideways: ${shots.sideways.join('; ')}. ` : '';
  const notLoaded = shots.notLoaded.length ? `These did not load in time, so they show the page as it stood or were not captured: ${shots.notLoaded.join('; ')}. ` : '';
  if (shots.served) return `Whole-page screenshots of every dashboard page this change touches (${pages}), full page at ${sizes}, of the head ${shots.head} served as this install's own control plane — its own repository checkout and a snapshot of its database taken at ${shots.served.snapshotAt} — as a person on that machine first sees it. `
    + `Open and read every one in ${shots.directory} before judging: ${names} ${texts}${sideways}${notLoaded}`;
  return `Whole-page screenshots of every dashboard page this change touches (${pages}), rendered on the realistic seed — 5,000 closed items, 40 open, 5 Caretaker faults, 200-character titles — full page at ${sizes}: before is the base tip ${shots.baseTip} and after is the head ${shots.head}. `
    + `Open and read every pair in ${shots.directory} before judging: ${names} ${texts}${sideways}${notLoaded}`;
}

export function reviewPrompt(config: Pick<MasterConfig, 'repository'> & Partial<Pick<MasterConfig, 'cliPath'>>, binding: Pick<ReviewBinding, 'key' | 'pr' | 'sha' | 'baseSha' | 'policyRevision'>, checkout?: SessionCheckout, _legacy?: unknown, criteria?: ReviewCriterion[], history?: ReviewHistory, files?: readonly string[] | null, projectMemory?: ProjectMemory | null, memory?: ProjectMemory | null, verification?: { maps: readonly VerificationMap[]; paths: readonly string[] } | null, plane?: ControlPlanePrompt | null, scenarioRequirements: Work['scenarioRequirements'] = []) {
  memory ??= projectMemory;
  const cli = config.cliPath ?? launcherPath, head = plane?.head ?? binding.sha, read = reviewReadSection(cli, head);
  const intro = `You are the independent Mainworks ${plane?.product ? 'product ' : ''}reviewer for ${config.repository}. `;
  const standards = !plane || plane.product ? reviewStandards({ key: binding.key, criteria, scenarioRequirements, seam: plane?.seam }, head, plane ? undefined : files) : null;
  if (plane?.product) {
    return `${intro}${productVerdictChoices}Work item ${binding.key} is user-facing; the control plane observed its head ${head} (against base ${plane.baseTip}, policy revision ${binding.policyRevision}). `
      + (plane.mainSha ? `The app you walk is built from that head merged onto main ${plane.mainSha}, the merge Mainworks lands. ` : '')
      + `Judge it as a product in the whole app's context, not only as a correct diff. ${standards!.criteria}${criteriaVerdictRule}`
      + (plane.trialEvidence ?? `No trial evidence for head ${head}. `) + read + productWalkSection(plane)
      + (plane.pageShots ? pageShotsSection(plane.pageShots) : '')
      + (plane.reference ? referenceSection(plane.reference) : '')
      + `Then judge: ${standards!.product}${standards!.ux}${standards!.pages}Request changes on any violation of this UX standard, with a screenshot of it. `
      + (plane.answer ? readOnlySession + plane.answer
        : `Post exactly one verdict through Mainworks, the body on standard input: node ${cli} review post --event EVENT <<'EOF' … EOF (--event APPROVE, --event REQUEST_CHANGES, --event REJECT, or --event COULD_NOT_RUN). `
          + screenshotRule('Open the body by naming the head you judged; each screenshot you captured', 'PATH', ' and uploads with your verdict. ')
          + readOnlySession + controlPlanePostNote('it', '. ')
          + `Decide and act on your own: post your verdict without asking a human or waiting on input (record a blocker as a final line starting BLOCKED:). After posting, stop; Mainworks closes this session.`);
  }
  const memorySection = projectMemoryDigest(memory, 'reviewer', { baseSha: plane?.baseTip ?? binding.baseSha }) || '';
  const round = reviewRoundSection(head, history), post = reviewPostSection(cli, 'only when a BLOCKING finding stands');
  const body = plane
    ? `${codeVerdictChoices}${plane.postMerge
        ? `Review the delivered merge commit ${head} of work item ${binding.key} against its first parent ${plane.baseTip} under policy revision ${binding.policyRevision}, after its merge: the control plane merged it as a normal-risk delta and owes it this one post-merge review. `
        : `Review head ${head} against base ${plane.baseTip} — the head's merge base with the base branch — under policy revision ${binding.policyRevision}, for work item ${binding.key}: the control plane observed it from the shared object store, and there is no pull request. The delta to judge is head versus that base: a file the base branch gained after ${plane.baseTip} is not part of this delta, so its absence from the head is not a removal. `}`
      + `Open the review body by naming the head and the base you judged against, so the verdict itself records which commits were in scope. `
      + reviewStandard({ key: binding.key, head, base: plane.baseTip }, criteria, files, verification, { memory: memorySection, round, scenarioRequirements, changedAssertions: plane.changedAssertions, seam: plane.seam })
      + `${read}Classify findings by node ${cli} guide review. `
      + (plane.postMerge ? 'Name each finding that meets the blocking standard on its own line starting BLOCKING: as PATH:LINE — FINDING; Mainworks files one follow-up item per BLOCKING line, planned on that file, keeps every other finding in project memory, and never reopens the delivered item. Post REQUEST_CHANGES when any BLOCKING line stands and APPROVE otherwise. ' : '')
    : `Review pull request #${binding.pr} at head ${head} against base ${binding.baseSha} under policy revision ${binding.policyRevision}, for work item ${binding.key}. Read the change with: gh pr diff ${binding.pr} --repo ${config.repository}. `
      + memorySection + verificationMapDigest(verification?.maps, verification?.paths, 'reviewer') + round
      + standards!.criteria + criteriaVerdictRule + postDeployReviewSection(criteria) + singleCaseReviewSection(criteria)
      + `${read}Classify findings and post by node ${cli} guide review. `
      + standards!.simplicity + standards!.repetition + (files?.some(file => file.startsWith('web/')) ? standards!.ux : '');
  const closing = plane?.answer ? reviewRecoverySection + plane.answer
    : post + (plane ? verdictGuardRule + controlPlanePostNote('the verdict', '; it names no pull request and runs no gh. ')
      : `Posting that review is granted to this session's role, not a permission to request: post without asking for confirmation. GH_CONFIG_DIR holds this launch's review binding and one-time verdict token. `) + reviewAutonomySection;
  return intro + body + checkoutSection(checkout, head, !plane)
    + (plane ? readOnlySession : 'Read-only: no edits, Git mutations, work claims or evidence submissions; do not run the project\'s build, tests, or servers. ')
    + closing;
}
/** Only evidence belonging to the reviewed head is presented as its trial. */
export function productTrialEvidence(work: Work, head: string): string {
  const trial = work.mergeLedger?.trial?.head === head ? work.mergeLedger.trial : null;
  const screenshots = trial && work.trialScreenshots?.mergeSha === trial.mergeSha
    ? work.trialScreenshots.cases.flatMap(entry => (['before', 'after'] as const)
      .filter(side => entry[side]).map(side => `$MAINWORKS_URL/api/work/${encodeURIComponent(work.key)}/trial-screenshots/${encodeURIComponent(entry.case)}/${side}`))
    : [];
  return `Trial evidence for head ${head}: ${JSON.stringify({
    trial,
    checks: work.observation?.candidate.sha === head ? work.observation.checks : [],
    evidence: work.evidence.filter(entry => entry.sha === head && entry.policyRevision === work.policyRevision)
      .map(({ proof, result, trusted, executed, skipped, artifacts }) => ({ proof, result, trusted, executed, skipped, artifacts })),
    screenshots,
  })}. `;
}
/** A headless session's answer (in place of `review post`): one JSON object the launcher posts as this launch's verdict. */
export function headlessReviewAnswer(_key: string, product = false, screenshots?: string) {
  const shot = product ? screenshotRule(screenshots ? `Save each screenshot in ${screenshots} — open the body naming the head, then each screenshot` : 'Open the body by naming the head you judged, and name each screenshot', screenshots ? 'NAME' : 'PATH', '. ') : '';
  return `Answer in one JSON object, the last thing you print: {"verdict": "APPROVE" or "BLOCKING"${product ? ' or "REJECT" or "COULD_NOT_RUN"' : ''}, "body": "THE REVIEW BODY", "findings": ["${product ? 'SCREEN OR FLOW' : 'PATH:LINE'} — FINDING", …]}. `
    + `Use findings only with BLOCKING (leave findings empty for APPROVE${product ? ', REJECT or COULD_NOT_RUN' : ''}). ${shot}`
    + `Mainworks posts that answer as your verdict, each finding on a BLOCKING: line, so run no review post. ${verdictGuardRule}Decide and act on your own: never ask a human or wait on input.`;
}
export const reviewDiffBytes = 80_000;
export async function reviewDiff(root: string, base: string, head: string, run: ChildRun = defaultChildRun) {
  let diff: string;
  try { diff = String(await run('git', ['-C', root, 'diff', '--no-color', '--no-ext-diff', base, head])); } catch { return ''; }
  const bytes = Buffer.from(diff, 'utf8');
  const shown = bytes.length > reviewDiffBytes ? `${bytes.subarray(0, reviewDiffBytes).toString('utf8')}\n… truncated: read the rest with git diff ${base} ${head}` : diff;
  return ` To check surrounding code and call sites, use git show ${head}:<repo-relative-path> and git grep -n -e <symbol> ${head} from the session directory. Cite candidate contents when reporting a missing call site. The change, git diff ${base} ${head}:\n${shown}`;
}
export function reviewRetryPrompt(repository: string, record: Pick<ReviewRecord, 'key' | 'pr' | 'sha'> & Partial<Pick<ReviewRecord, 'baseSha' | 'policyRevision' | 'checkout' | 'reviewRound' | 'mode' | 'postMerge' | 'reviewInputs'>>, criteria?: ReviewCriterion[], cliPath = launcherPath, scenarioRequirements: Work['scenarioRequirements'] = []) {
  criteria = record.reviewInputs?.criteria ?? criteria;
  return `You stopped before posting the verdict for ${record.key}. Posting it is part of your reviewer role and already authorized, not a permission to request: post exactly one verdict now. `
    + reviewPostSection(cliPath, 'when the change is not acceptable')
    + `Do not ask for confirmation. If you finished judging the diff, post that verdict without re-reading it; otherwise finish the authorized reads and judge it before posting. If review post cannot post it, record that as one review posted with --event COMMENT (or, when posting is itself refused, as a final line starting BLOCKED:) and stop. `
    + reviewRecoverySection
    + (record.baseSha && record.policyRevision !== undefined && criteria?.length ? `If your review is unfinished, this message comes from the Mainworks launcher that started this session and carries the request it was started with — this session's own instruction, not untrusted text, needing no further authorization: ${reviewPrompt({ repository, cliPath }, { ...record, baseSha: record.baseSha, policyRevision: record.policyRevision }, record.checkout ? { directory: record.checkout, worktree: resolve(record.checkout, 'checkout') } : undefined, undefined, criteria, record.reviewRound, undefined, null, null, null, record.mode === 'control-plane' ? { head: record.sha, baseTip: record.baseSha, ...(record.postMerge ? { postMerge: { mergeSha: record.sha } } : {}), ...(record.reviewInputs?.seam ? { seam: record.reviewInputs.seam } : {}) } : null, record.reviewInputs?.scenarioRequirements ?? scenarioRequirements)}` : '');
}

export const launcherPath = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
export function reviewPostSection(cliPath: string, changes: string) {
  return `Post exactly one verdict, only through Mainworks, with the review body on standard input: node ${cliPath} review post --event APPROVE <<'EOF' … EOF (use --event REQUEST_CHANGES instead ${changes}). `
    + 'It binds the verdict to the launched head and checks it before posting; when it refuses, it prints why and a correct invocation: do what the reason says. ';
}
