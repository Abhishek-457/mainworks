import { repeatingPaths as loopRepeatingPaths, touchesRepeatingPath } from './model/repeating-paths.js';
import { verificationMapDigest, type VerificationMap } from './verification-maps.js';
import { declaredPostDeploy, pinnedCases, type Work } from './model.js';
import type { ChangedAssertion } from './model/changed-assertions.js';
import { seamReviewSection } from './model/goal-seam.js';
export type ReviewCriterion = { id: string; text: string; proofs?: readonly string[] };
/**
 * The shared simplicity paragraph (GY-1999): defined once here and interpolated verbatim into every
 * role prompt — worker (dispatch.ts), reviewer, planner, acceptance and master — and put at the top
 * of AGENTS.md, so agents build the simplest thing that meets the criteria instead of machinery.
 */
export const simplicityParagraph = 'Build the simplest thing that meets the criteria and serves users well: no defensive layers, extra gates, permission checks, tests for hypothetical cases or process around corner cases. Prefer deleting code to adding it. ';
/**
 * GY-3382: what every item filer writes before anything else, so items stay short and agents build
 * what users need. The master prompt carries the short form, held to its brief's word budget;
 * `master guide` opens with the full rule.
 */
/**
 * GY-3478: the UX standard, a short paragraph in AGENTS.md and the `ux` piece of reviewStandards(),
 * so every worker, every review of a web/ change and the product reviewer judge UI by the same text.
 */
const uxStandard = 'UX standard: write for the owner first. One plain sentence per idea. Show state, numbers and the one next action, not prose. Keep internal ids, jargon and agent-to-agent chatter out of the primary view; Details holds the rest. An error says what to do in one line and is never false. Show nothing twice. Every page works at 390 and 1280 px with no horizontal scroll. ';
/**
 * GY-4790: the four page rules the UX standard adds for the product reviewer, who checks each on
 * the whole-page screenshots of every dashboard page a web/ change touches. A page that breaks one
 * at real volume — the conversation pushed below the fold by banners, a list that never folds — is
 * returned to the worker like any other defect.
 * GY-5103: a page that meets every criterion and still looks poor is refused the same way — the Map
 * passed eight reviews on empty databases and was unreadable on the real repository — in place of
 * the product questions' old closing sentence, which said the same in general.
 */
export const uxPageRules = 'Page rules: each page\'s primary content (for example the Lead conversation) is visible above the fold at 1280x800; at most one banner per page; any list over 5 rows shows 5 and a count that expands; no fact appears twice on a page. A change that breaks one is changes-requested. '
  + 'Refuse a changed page that is not legible at default zoom, leaves most of the content area empty, or would not tell a first-time user what it shows, even when every criterion is met: REQUEST_CHANGES naming the page and screenshot. ';
export const itemLeadBrief = 'Write why and simplest first in each item. ';
export const itemLeadRule = 'Before anything else in an item you file, write why (one sentence: how it helps users) and simplest (one sentence: why it is the simplest thing that works); keep the description short, and cut scope until the second sentence can be written. ';
/** The blocking standard (GY-2000, GY-5270): the only findings a review may hold a head with, stated beside the simplicity paragraph in both review prompts; anything else is at most a Nit. */
export const blockingStandardSection = 'A BLOCKING finding names a real user/operator defect, an unmet criterion, a leaked secret, or lost/corrupted data; anything else is at most a Nit. '
  + 'Removing a page-guard route, shrinking the seed, raising a guard limit, or adding data-layout-guard-ignore without criteria asking for it weakens requirements and blocks. ';
/**
 * How the reviewer judges declared post-deploy verifications (GY-1660): on the head's pre-merge
 * evidence, never holding the merge for the live observation, which is read on the serving
 * release after delivery. Empty when no criterion is declared, so every
 * other review request stays byte-identical.
 */
export function postDeployReviewSection(criteria?: readonly ReviewCriterion[]) {
  const declared = (criteria ?? []).filter(criterion => criterion.proofs && declaredPostDeploy({ proofs: criterion.proofs })).map(criterion => criterion.id);
  if (!declared.length) return '';
  return `${declared.join(', ')} ${declared.length === 1 ? 'is a declared post-deploy verification' : 'are declared post-deploy verifications'}: the live install can only show ${declared.length === 1 ? 'its' : 'their'} outcome after this change is merged and deployed. `
    + 'Judge each on this head\'s pre-merge evidence — the change that should produce the outcome, and what the head shows before merge — and never request changes or hold the merge because the live install or deployed release has not shown it yet; '
    + 'it is read on the serving release after delivery, and a failure is a follow-up naming the delivered item. ';
}
/**
 * Review a criterion pinned to one input for generality through code and coverage, within the
 * reviewer's read-only role. Execution belongs to the batch gate on main.
 * Empty when no criterion pins one, so every other review request stays byte-identical.
 */
export function singleCaseReviewSection(criteria?: readonly ReviewCriterion[]) {
  const flagged = (criteria ?? []).filter(criterion => pinnedCases(criterion.text).length === 1).map(criterion => criterion.id);
  if (!flagged.length) return '';
  return `${flagged.join(', ')} ${flagged.length === 1 ? 'checks' : 'check'} one case: a head can pass by tuning to that case. For each, inspect the implementation and test coverage for other seeds or inputs, and request changes if the code only handles the pinned case or the coverage does not establish the required generality. `;
}
/** What a feature's proof must be, in the reviewer's criteria rule and the worker brief. */
export const featureCaseRule = 'A feature must add or change an e2e case its criteria name. ';
/** The item's criteria verbatim and their launch-snapshot proof bindings: the reviewer's criteria rule and the worker brief (GY-3489) list them alike. */
export function criteriaListing(criteria: ReviewCriterion[] = [], scenarioRequirements: Work['scenarioRequirements'] = []) {
  // Each criterion verbatim: a condition cut from its tail would be judged FOLLOW-UP and silently
  // dropped, and collapsed whitespace changes an indented fragment or exact output it quotes.
  const listed = criteria.map(criterion => `[${criterion.id}] ${criterion.text}`).join(' ');
  const proofs = criteria.map(criterion => {
    const bindings = (criterion.proofs ?? []).map(proof => ({
      proof,
      ...(proof.startsWith('e2e:') ? { caseId: proof.slice(4), path: `e2e/cases/${proof.slice(4)}.json` } : {}),
      ...(scenarioRequirements.find(pin => pin.proof === proof) ?? {}),
    }));
    return `[${criterion.id}] proofs: ${JSON.stringify(bindings)}`;
  }).join(' ');
  return { listed, proofs };
}
/**
 * The criteria rule (GY-166). GY-164 took 19 attempts: its reviewer confirmed both
 * criteria met around round 16 and kept requesting changes for new edge cases. The reviewer judges
 * the item's acceptance criteria; anything worth fixing is BLOCKING and fixed on the same head,
 * and the rest are nits, never filed as work items (GY-1249). `criteria` are the item's own, written by its operator.
 * GY-2972: the finding classification and verdict rules moved to `guide review`; the brief names
 * that topic beside the criteria instead of restating them.
 * GY-3166: this is the judging half, ending mid-sentence so the worker's checklist can carry it;
 * a reviewer's request continues with criteriaVerdictRule.
 */
export function criteriaRuleSection(key: string, sha: string, criteria: ReviewCriterion[] = [], scenarioRequirements: Work['scenarioRequirements'] = [], seam?: string) {
  const { listed, proofs } = criteriaListing(criteria, scenarioRequirements);
  return `Review against the acceptance criteria of ${key}${listed ? `: ${listed}` : ''}. `
    + (proofs ? `Launch snapshot proof bindings: ${proofs}. Unlisted scenario pins are absent from this snapshot; do not invent revisions. ${featureCaseRule}` : '')
    + seamReviewSection(seam)
    + `Every feature or bug needs at least one proof that fails without the change. Judge every criterion met or unmet at head ${sha} from code and test coverage, including bound E2E cases`;
}
/** What a verdict-posting reviewer adds to the criteria rule: nothing here is a worker's to do. */
export const criteriaVerdictRule = '; state each judgement in the review body. Do not run builds, tests or servers. Post APPROVE or REQUEST_CHANGES before merge: missing later trusted results do not block review; missing or inadequate test implementation can. An approved head lands on main with no trial; the batch gate then runs its test/E2E proofs on main and reverts it if they fail. Never waive gates or ask workers for trusted evidence; no human step. ';

/** The paths whose changes run on every loop cycle (GY-404), shared with the scope rule's soak companion (GY-1892). */
export const repeatingPaths = loopRepeatingPaths;
export { touchesRepeatingPath };
/**
 * The question the review asks of a change to a repeating path: what it does across many cycles,
 * heads and items, and whether that behaviour stays bounded — asked, never required: the review
 * must not demand new soak-suite coverage of a repeating change (GY-2000). Files unknown (no
 * observation of this head), the question is asked conditionally.
 */
export function repetitionReviewSection(files?: readonly string[] | null) {
  if (files && !touchesRepeatingPath(files)) return '';
  const question = 'ask what it does when repeated across many cycles, heads and items: one follow-up per approval becomes 170 for 40 parents, one refresh per merge becomes one per merge for every open candidate, one session per decision stays open unless something closes it. '
    + 'Ask whether that repeated behaviour stays bounded; never require new soak-suite coverage of it — lacking tests/soak-*.test.ts coverage is at most a Nit. ';
  return files ? `This change touches ${files.filter(file => touchesRepeatingPath([file])).slice(0, 5).join(', ')}, which run on every loop cycle: ${question}`
    : `If this change touches ${repeatingPaths.join(', ')}, which run on every loop cycle, ${question}`;
}


/** The product reviewer's questions (GY-2989): what its request judges a user-facing feature by. */
const productQuestions = 'is this a good idea? Does it make the app better for the person using it — discoverable where they would look, worded as they would word it, and no more than it needs? ';
/**
 * The reviewers' standards from one place (GY-3166): both review requests and the worker brief read
 * these pieces, so what a worker checks before it submits cannot drift from what it is judged by.
 * `head` defaults to HEAD, the worker's own commit, which does not exist when its brief is built;
 * `files` left null asks the repetition question conditionally, as for a review with no observation.
 */
export function reviewStandards(work: Pick<Work, 'key'> & { criteria?: ReviewCriterion[]; scenarioRequirements?: Work['scenarioRequirements']; seam?: string }, head = 'HEAD', files?: readonly string[] | null) {
  return {
    simplicity: simplicityParagraph,
    criteria: criteriaRuleSection(work.key, head, work.criteria, work.scenarioRequirements, work.seam),
    repetition: repetitionReviewSection(files),
    product: productQuestions,
    ux: uxStandard,
    pages: uxPageRules,
  };
}

/**
 * The judging part of a control-plane review request (GY-1987): what the diff is read with, the
 * criteria rule, the declared post-deploy rule, the BLOCKING/Nit rule, the repetition section and
 * the verification maps — everything a diff is judged by, and none of the session, posting and
 * credential instructions around it. `review self`
 * prints this for the worker's own head, so a worker applies the standard the independent reviewer
 * will apply to the same diff before it submits. `context` carries the request's project-memory and
 * review-round sections through their exact pre-factoring positions inside this span, so the
 * request stays byte-identical whatever a session's history and memory hold; a self-review passes
 * none, and judges the diff by the shared standard alone.
 */
/**
 * GY-3635: lists every removed or modified assertion line in existing tests and E2E cases, so
 * the reviewer rules on each (kept meaning, or weakened) before approving. Empty when none.
 */
function changedAssertionsReviewSection(assertions?: readonly ChangedAssertion[] | null): string {
  if (!assertions?.length) return '';
  const items = assertions
    .map(item => `${item.path}:${item.line}: ${item.before}${item.after ? ` -> ${item.after}` : ' (removed)'}`)
    .join('\n');
  return `This change removes or modifies ${assertions.length} assertion line${assertions.length === 1 ? '' : 's'} in existing tests or cases:\n${items}\n`
    + 'Before you can APPROVE, rule on each changed assertion line above on its own line as "PATH:LINE — kept meaning" or "PATH:LINE — weakened". If any assertion was weakened, post REQUEST_CHANGES with a BLOCKING finding naming it. ';
}

export function reviewStandard(binding: { key: string; head: string; base: string }, criteria?: ReviewCriterion[], files?: readonly string[] | null, verification?: { maps: readonly VerificationMap[]; paths: readonly string[] } | null, context?: { memory?: string; round?: string; scenarioRequirements?: Work['scenarioRequirements']; changedAssertions?: readonly ChangedAssertion[]; seam?: string } | null) {
  const standards = reviewStandards({ key: binding.key, criteria, scenarioRequirements: context?.scenarioRequirements, seam: context?.seam }, binding.head, files);
  return `Read the change with: git diff ${binding.base} ${binding.head} (both commits are in this session's object store; git show --stat ${binding.head} lists its files). `
    + (context?.memory ?? '')
    + verificationMapDigest(verification?.maps, verification?.paths, 'reviewer')
    + (context?.round ?? '')
    + changedAssertionsReviewSection(context?.changedAssertions)
    + standards.criteria + criteriaVerdictRule
    + postDeployReviewSection(criteria)
    + singleCaseReviewSection(criteria)
    + controlPlaneFindingSection
    + blockingStandardSection
    + standards.repetition
    + (files?.some(file => file.startsWith('web/')) ? standards.ux : '');
}

/** Nits stay advisory and are kept for later workers. */
export const controlPlaneFindingSection = 'Name each nit on its own "Nit: PATH:LINE — FINDING" line. Nits are advisory in control-plane mode: Mainworks keeps them in project memory for later workers, and no bot fixes them, so put anything that must be fixed on a BLOCKING: line instead. ';
