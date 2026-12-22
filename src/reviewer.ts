import { legacyPrefix } from '../bin/legacy-names.mjs';
import { atomicPrivateWrite, readCredentialFile } from './private-file.js';
import type { ReviewCriterion } from './review-prompt.js';
export type { ReviewCriterion };
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { dirname, basename, isAbsolute, resolve, sep } from 'node:path';
import { z } from 'zod';
import { defaultChildRun, type ChildRun } from './child-runner.js';
import { acknowledgeLaunch, acknowledgementMs, deliverPrompt, markReprompted, readSessionScreen, screenDigest, sessionWords, settlementDue, settlementReason } from './master/launch.js';
import { agentLaunchPlan } from './master/environments.js';
import { settleCheckout } from './master/worktrees.js';
import { loadStoredMasterConfig } from './master/config.js';
import { closeHerdrPane, type HerdrAgent } from './master/herdr.js';
import { profileConcurrency, reviewerProfileSchema, sessionAgentName, type MasterConfig } from './master/profiles.js';
import { type CredentialMask } from './master/confinement.js';
import { postReview, verdictStateOf } from './review-post.js';
import { failedRunExit, jsonAnswer, type HeadlessAdopter } from './headless-session.js';
import { isPreparing, liveRun } from './runner/registry.js';
import { lostRunReason } from './producer.js';
import { liveSessions, type AgentRegistry } from './model/registry.js';
import { type Work } from './model.js';
import { behindBaseHold, liveReviewRequest } from './model/dispatch.js';
import { paneAlreadyGone, sessionReported, withPaneGone } from './request-settlement.js';
import { conflictingVerdictStates } from './model/review-conflict.js';
import { reviewLaunchKind, reviewLaunchesOf, type ControlPlaneReviewLaunch } from './model/post-merge-review.js';
import { resolveRepositoryPolicy } from './model-boundary/repository-policy.js';
import { type E2eServe, policySections, readConfig } from './model/repository-policy.js';
import { stopReviewServe } from './review-serve.js';
import { browserInstallCommand, browserToolName } from './browser-tool.js';
import { stateDirectory } from './install/layout.js';
import { type ContainedStepInput } from './model/contained-step.js';
import { preparedContainedStepPayload } from './contained-failure-client.js';
import { readReviewLedger, legacyLedgerLock, releaseClosedRequests, reviewLedgerSpec, saveReviewLedger, updateReviewLedger, type ReviewRecord } from './reviewer-ledger.js';
import { launchReview } from './reviewer-launch.js';
import { launcherPath, reviewRetryPrompt } from './reviewer-prompt.js';
export { postMergeFindingsMax, reviewRecordSchema, reviewLedgerSchema, sessionLedgerRetention, terminalSessionStates, reviewLedgerSpec, pinnedSessionRecords, unrecordedPaneStopped, retainSessionRecords, releaseClosedRequests, readReviewLedger, saveReviewLedger, updateReviewLedger, type ReviewRecord, type ReviewLedger, type SessionLedgerSpec } from './reviewer-ledger.js';
export { reviewRoundSection, reviewPrompt, productTrialEvidence, headlessReviewAnswer, reviewDiffBytes, reviewDiff, reviewRetryPrompt, reviewPostSection, type ControlPlanePrompt } from './reviewer-prompt.js';

type ReviewKind = ReturnType<typeof reviewLaunchKind>;
export const reviewKindSpec = {
  code: { group: undefined as 'product' | 'post-merge' | undefined, recordFlags: {}, launchFlags: { postMerge: false }, checkImplementer: true, trackEarlierRound: true, collectChangedAssertions: true, checkBaseStale: true },
  product: { group: 'product' as const, recordFlags: { product: true as const }, launchFlags: { postMerge: false, product: true as const }, checkImplementer: true, trackEarlierRound: true, collectChangedAssertions: false, checkBaseStale: false },
  'post-merge': { group: 'post-merge' as const, recordFlags: { postMerge: true as const }, launchFlags: { postMerge: true }, checkImplementer: false, trackEarlierRound: false, collectChangedAssertions: true, checkBaseStale: false },
} as const;
export const recordKind = (record: Partial<Pick<ReviewRecord, 'postMerge' | 'product'>>): ReviewKind =>
  reviewLaunchKind({ postMerge: !!record.postMerge, product: !!record.product });

export const errorMessage = (error: unknown, fallback?: string) => error instanceof Error ? error.message : fallback ?? String(error);
const agentLabel = (record: Pick<ReviewRecord, 'agentName' | 'account'>) => `${record.agentName}${record.account ? ` on ${record.account}` : ''}`;
export const reviewLive = (record: Pick<ReviewRecord, 'pane' | 'agentName'>, agents?: readonly { name?: string }[] | null) =>
  (!record.pane && !!liveRun(record.agentName)) || !!agents?.some(agent => agent.name === record.agentName);

export const reviewLaunchReservationMs = 10 * 60_000;
export const reviewNotLiveMs = 2 * 60_000;

export function requestSessionInHerdr(records: Pick<ReviewRecord, 'key' | 'sha' | 'requestId' | 'agentName' | 'state' | 'closeFailure'>[], agents: { name?: string }[], profiles: { agentName: string; concurrency?: number }[], request: { key: string; sha: string; requestId?: string }): string | null {
  const visible = new Set(agents.map(agent => agent.name).filter((name): name is string => !!name));
  const recorded = records.find(record => (record.state === 'pending' || !!record.closeFailure) && (request.requestId ? record.requestId === request.requestId : record.key === request.key && record.sha === request.sha) && visible.has(record.agentName));
  if (recorded) return recorded.agentName;
  if (!request.requestId) return null;
  for (const profile of profiles) {
    if (profileConcurrency(profile) === 1) continue;
    for (let attempt = 1; attempt <= 50; attempt++) {
      const name = sessionAgentName(profile, { id: request.requestId, requestId: request.requestId, attempt });
      if (visible.has(name)) return name;
    }
  }
  return null;
}


export async function saveReviewerProfile(root: string, profileInput: unknown) {
  const profile = reviewerProfileSchema.parse(profileInput);
  const config = await loadStoredMasterConfig(root);
  if (config.reviewers.some(item => item.name === profile.name || item.agentName === profile.agentName)) throw new Error('Reviewer profile name and agent name must be unique');
  if (config.workers.some(item => item.agentName === profile.agentName)) throw new Error('A worker profile already uses that Herdr agent name');
  await atomicPrivateWrite(resolve(stateDirectory(root), 'master.json'), { ...config, reviewers: [...config.reviewers, profile] });
  const launch = agentLaunchPlan(profile.kind, profile.approvals, profile.agentArgs, profile.environment);
  return { added: profile.name, agentName: profile.agentName, kind: profile.kind, reviewers: config.reviewers.length + 1, launch };
}

/** Remove a reviewer profile; an automatic-dispatch setting that named it is cleared with it. */
export async function removeReviewerProfile(root: string, name: string) {
  const config = await loadStoredMasterConfig(root);
  const removed = config.reviewers.find(item => item.name === name);
  if (!removed) throw new Error(`Unknown reviewer profile ${name}`);
  const reviewers = config.reviewers.filter(item => item.name !== name);
  const clearedAutomatic = config.run.reviewerProfile === name;
  const run = { ...config.run }; if (clearedAutomatic) delete run.reviewerProfile;
  await atomicPrivateWrite(resolve(stateDirectory(root), 'master.json'), { ...config, reviewers, run });
  return { removed: name, agentName: removed.agentName, reviewers: reviewers.length, clearedAutomatic,
    automatic: run.reviewerProfile ?? (reviewers.length === 1 ? reviewers[0].name : null),
    next: reviewers.length ? 'master run adopts the change on its next tick' : 'No reviewer profile remains; review requests wait until one is added with master reviewer add' };
}

/** Verify that the work item has a current, mergeable observed candidate and return its binding. */
export function assertReviewCandidate(work: Work, observedAt: string, request?: { sha: string; baseSha: string; policyRevision: number }) {
  if (!Number.isFinite(Date.parse(observedAt))) throw new Error('A reviewer launch requires a valid Mainworks snapshot clock');
  const candidate = work.candidate, observation = work.observation;
  if (!work.submission || !candidate) throw new Error(`${work.key} has no independently observed pull-request candidate to review`);
  if (work.reworkRequested) throw new Error(`${work.key} is awaiting rework; review the next submitted candidate`);
  if (!observation || observation.candidate.sha !== candidate.sha || observation.candidate.baseSha !== candidate.baseSha) throw new Error(`${work.key} GitHub observation does not match the current candidate`);
  if (!Number.isFinite(Date.parse(observation.at))) throw new Error(`${work.key} GitHub observation has no valid time`);
  if (request && (request.sha !== candidate.sha || request.policyRevision !== work.policyRevision)) throw new Error(`${work.key} review request for ${request.sha.slice(0, 12)} under policy revision ${request.policyRevision} is superseded: the latest observation is of head ${candidate.sha.slice(0, 12)} under policy revision ${work.policyRevision}`);
  if (observation.prState === 'closed') throw new Error(`${work.key} pull request is closed`);
  if (observation.draft) throw new Error(`${work.key} pull request is still a draft`);
  if (behindBaseHold(work)) throw new Error(`${work.key} candidate ${candidate.sha.slice(0, 12)} does not contain the base branch tip ${observation.baseTip?.slice(0, 12) ?? ''}; ${observation.conflicting ? 'GitHub reports a merge conflict with it' : 'GitHub does not report it mergeable'}, so a review would judge a diff the sync will change. Run mainworks sync ${work.key} and push`);
  return { key: work.key, pr: candidate.pr, sha: candidate.sha, baseSha: observation.mergeBase ?? candidate.baseSha, policyRevision: work.policyRevision, author: candidate.author, branch: candidate.branch };
}

export type ReviewBinding = ReturnType<typeof assertReviewCandidate>;
export type ReviewHistory = NonNullable<ReviewRecord['reviewRound']>;

export function reviewHistory(records: ReviewRecord[], binding: Pick<ReviewBinding, 'key' | 'pr' | 'sha' | 'policyRevision'>, reviewer: string, earlier?: { head: string; findings: readonly string[] } | null): ReviewHistory {
  const own = (record: ReviewRecord) => record.key === binding.key && record.pr === binding.pr && !!record.verdict && record.verdict.reviewer.toLowerCase() === reviewer.toLowerCase();
  const reviewed = records.filter(record => own(record) && record.sha !== binding.sha)
    .sort((a, b) => (Date.parse(a.verdict!.submittedAt) || 0) - (Date.parse(b.verdict!.submittedAt) || 0));
  const round = records.filter(record => record.key === binding.key && record.pr === binding.pr && record.policyRevision === binding.policyRevision);
  const requested = (record: ReviewRecord) => own(record) && record.verdict!.state === 'CHANGES_REQUESTED';
  const recorded = new Set(round.filter(requested).map(record => record.verdict!.reviewId)).size;
  const carried = Math.max(0, ...round.filter(record => record.reviewRound).map(record => record.reviewRound!.changesRequested + (requested(record) ? 1 : 0)));
  const previousHead = reviewed.at(-1)?.sha ?? earlier?.head;
  const earlierFindings = previousHead && earlier && earlier.head === previousHead && earlier.findings.length
    ? earlier.findings.slice(0, 10).map(finding => finding.slice(0, 300)) : undefined;
  return { ...(previousHead ? { previousHead } : {}), ...(earlierFindings ? { earlierFindings } : {}), changesRequested: Math.max(recorded, carried) };
}

export function earlierChangeRequest(observation: Work['observation'], sha: string): { head: string; findings: readonly string[] } | null {
  const earlier = (observation?.reviews ?? [])
    .filter(review => review.state === 'CHANGES_REQUESTED' && /^[0-9a-f]{40}$/.test(review.sha) && review.sha !== sha)
    .sort((a, b) => (Date.parse(a.submittedAt ?? '') || 0) - (Date.parse(b.submittedAt ?? '') || 0)).at(-1);
  return earlier ? { head: earlier.sha, findings: earlier.blocking ?? [] } : null;
}

/** Point the session directory at the shared Git directory so `git fetch` / `git worktree add` work from there. */
export { LauncherUnavailableError } from './master/config.js';
export { launchReview };

export function cliUnreachableRefusal(config: Partial<Pick<MasterConfig, 'cliPath'>>, mask?: CredentialMask): string | null {
  const cli = config.cliPath ?? launcherPath;
  const underHome = (path: string) => !!mask && (path === mask.configHome || path.startsWith(`${mask.configHome}${sep}`));
  if (!cli || !isAbsolute(cli)) return `the config names no absolute CLI path, so the session's prompt would name a CLI no sandbox holds; set cliPath with mainworks master setup`;
  if (!existsSync(cli)) return `the CLI the prompt names (node ${cli}) is not on this host, so no session could post its verdict; restore the deploy checkout it names, or set cliPath with mainworks master setup`;
  if (underHome(cli) && !(mask?.cli ?? []).some(kept => cli === kept || cli.startsWith(`${kept}${sep}`))) return `the CLI the prompt names (node ${cli}) sits under the masked config home and this launch's sandbox would not keep it, so no session could post its verdict; set cliPath with mainworks master setup`;
  return null;
}

export function productLaunchRefusal(config: Pick<MasterConfig, 'url' | 'cliPath'>, mask: CredentialMask | undefined, tool: string | null, installError?: string | null): string | null {
  if (!config.url) return 'MAINWORKS_URL is unset: this launch cannot tell its reviewer the control plane\'s address; set url with mainworks master setup';
  const unreachable = cliUnreachableRefusal(config, mask);
  if (unreachable) return unreachable;
  if (!tool && installError) return `no browser tool on the session's PATH (agent-browser), and ${installError}; the loop tries the install again in 15 minutes, or run: ${browserInstallCommand()}`;
  if (!tool) return `no browser tool on the session's PATH (agent-browser): a product review walks the app with it, so this launch starts no reviewer; install ${browserToolName} with: ${browserInstallCommand()}`;
  return null;
}
export async function postWorkRoute(config: Pick<MasterConfig, 'url' | 'credentialFile'>, work: Work, route: string, idempotencyKey: string, body: unknown) {
  const token = await readCredentialFile(config.credentialFile);
  return fetch(`${config.url}/api/work/${encodeURIComponent(work.id)}/${route}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
}
export const recordCouldNotRunReview = (config: Pick<MasterConfig, 'url' | 'credentialFile'>, work: Work, review: { reviewer: string; sha: string; baseSha: string; reason: string; containedStep?: ContainedStepInput }) =>
  recordProductVerdict(config, work, { ...review, verdict: 'could-not-run' });
/** A product verdict the launcher itself records, with no session: a review that could not run, or a head that conflicts with main (GY-5068) or is clearly not its goal's approved reference (GY-5107). */
export async function recordProductVerdict(config: Pick<MasterConfig, 'url' | 'credentialFile'>, work: Work, review: { reviewer: string; sha: string; baseSha: string; mainSha?: string; verdict: 'could-not-run' | 'changes-requested'; reason: string; containedStep?: ContainedStepInput; screenshots?: { name: string; mediaType: 'image/png'; bytes: string }[] }) {
  const key = `product-${review.verdict}:${review.sha}:${createHash('sha256').update(review.reason).digest('hex').slice(0, 16)}`;
  const response = await postWorkRoute(config, work, 'product-review', key, { reviewer: review.reviewer, sha: review.sha, baseSha: review.baseSha, ...(review.mainSha ? { mainSha: review.mainSha } : {}), verdict: review.verdict, findings: review.reason.slice(0, 65_536), screenshots: review.screenshots ?? [], ...(review.containedStep ? { containedStep: preparedContainedStepPayload(review.containedStep) } : {}) });
  if (!response.ok) throw new Error(`The control plane refused the ${review.verdict} record for ${work.key} (${response.status})`);
}
export function failedStepTail(error: unknown, elapsedMs: number, lines = 40): string {
  const { stdout = '', stderr = '', status, code, signal, timedOut, message = String(error) } = (error ?? {}) as { stdout?: string; stderr?: string; status?: number | null; code?: unknown; signal?: string | null; timedOut?: boolean; message?: string };
  const exit = status ?? code, how = signal ? `killed by ${signal}` : typeof exit === 'number' ? `exit code ${exit}` : message.split('\n')[0];
  const output = `${stdout}\n${stderr}`.split('\n').filter(line => line.trim() && !/^npm notice\b/.test(line));
  return `${how}; review timeout fired: ${timedOut ? 'yes' : 'no'}; elapsed ${Math.round(elapsedMs / 1000)} s\n${output.slice(-lines).join('\n') || 'no output'}`;
}
export function serveStarter(serve: E2eServe, url: string, port: string, build: string[] | null): string[] {
  const wait = `const [url, seconds] = process.argv.slice(1), end = Date.now() + Number(seconds) * 1000;
(async () => { for (;;) { if (await fetch(url).then(response => response.ok, () => false)) return; if (Date.now() > end) { console.error('the serve command did not answer ' + url + ' within ' + seconds + 's'); process.exit(1); } await new Promise(done => setTimeout(done, 200)); } })();`;
  const quote = (word: string) => `'${word.replace(/'/g, "'\\''")}'`;
  return ['sh', '-c', `command=$0 url=$1 seconds=$2; shift 2
${build ? `${build.map(quote).join(' ')} >&2 || exit 1
` : ''}PORT=${port} MAINWORKS_SERVE_PORT=${port} MAINWORKS_E2E_SERVE_PORT=${port} ${legacyPrefix}_E2E_SERVE_PORT=${port} setsid sh -c "$command" </dev/null >&2 & served=$!
trap 'kill -TERM -"$served" 2>/dev/null; wait "$served" 2>/dev/null' EXIT
trap 'exit 143' HUP INT TERM
node -e ${quote(wait)} "$url" "$seconds" >&2 || exit 1
"$@"; exit $?`, serve.command.replaceAll('{port}', port), url, String(serve.readySeconds)];
}

export async function headServeDeclaration(root: string, sha: string, run: ChildRun = defaultChildRun): Promise<E2eServe | null> {
  try { return resolveRepositoryPolicy(policySections(JSON.parse(String(await readConfig(file => run('git', ['-C', root, 'show', `${sha}:${file}`])))))).e2e.serve; }
  catch { return null; }
}

export const headlessVerdictSchema = z.object({ verdict: z.enum(['APPROVE', 'BLOCKING', 'REJECT', 'COULD_NOT_RUN']), body: z.string().trim().min(1).max(60_000), findings: z.array(z.string().trim().min(1).max(2_000)).max(100).default([]) })
  .refine(answer => answer.verdict !== 'APPROVE' || !answer.findings.length, 'an APPROVE verdict lists no findings')
  .refine(answer => answer.verdict !== 'COULD_NOT_RUN' || !answer.findings.length, 'a COULD_NOT_RUN verdict lists no findings: the reason is the body')
  .refine(answer => answer.verdict !== 'BLOCKING' || answer.findings.length > 0, 'a BLOCKING verdict lists at least one finding');
const headlessVerdictEvents = { APPROVE: 'APPROVE', REJECT: 'REJECT', COULD_NOT_RUN: 'COULD_NOT_RUN', BLOCKING: 'REQUEST_CHANGES' } as const;
export function headlessVerdictPost(answer: z.infer<typeof headlessVerdictSchema>) {
  return { event: headlessVerdictEvents[answer.verdict], body: [answer.body, ...answer.findings.map(finding => `BLOCKING: ${finding.replace(/^BLOCKING:\s*/i, '')}`)].join('\n') };
}
export type HeadlessReviewContext = { id: string; sha: string; reviewer: string; kind: string; cliPath: string; GH_CONFIG_DIR: string; MAINWORKS_REVIEW: string; MAINWORKS_URL: string; screenshots?: string; serve?: string; /** GY-5107: the measured comparison with the goal's approved reference, closed into the verdict body. */ reference?: string };
export function postHeadlessReview(root: string, context: HeadlessReviewContext, output: string, run: ChildRun = defaultChildRun) {
  const environment = { GH_CONFIG_DIR: context.GH_CONFIG_DIR, MAINWORKS_REVIEW: context.MAINWORKS_REVIEW, MAINWORKS_URL: context.MAINWORKS_URL };
  const posted = headlessVerdictPost(jsonAnswer(output, headlessVerdictSchema));
  // The reference check's measurements ride under the reviewer's own words, whatever it decided.
  if (context.reference) posted.body = `${posted.body}\n\n${context.reference}`;
  return postReview({ ...posted, cliPath: context.cliPath, environment, screenshotDirectory: context.screenshots }, { run: (command, args) => run(command, args, { cwd: root }) });
}
export async function settleHeadlessReview(root: string, context: HeadlessReviewContext, outcome: Awaited<ReturnType<typeof postReview>> | string, dependencies: { run?: ChildRun; now?: () => Date } = {}) {
  const now = dependencies.now ?? (() => new Date());
  try {
    return await updateReviewLedger(root, async ledger => {
      const entry = ledger.reviews.find(candidate => candidate.id === context.id);
      if (entry?.state !== 'pending' || entry.verdict) return;
      if (typeof outcome !== 'string') { if (outcome.reviewId !== null) entry.verdict = { state: verdictStateOf(outcome.event), reviewer: context.reviewer, reviewId: outcome.reviewId, submittedAt: now().toISOString() }; return; }
      await closeReviewSession(root, entry, { run: dependencies.run, now }, { state: 'failed', force: true,
        resolution: `${lostRunReason}: the reviewer headless run (${agentLabel(entry)}) stopped without a verdict on ${context.sha.slice(0, 12)} (${context.kind}: ${outcome}); it is relaunched at once on another reviewer profile`.slice(0, 900) });
    });
  } finally {
    if (context.serve) await stopReviewServe(context.serve);
  }
}
export const headlessReviewAdopter = (root: string): HeadlessAdopter => session => {
  const context = session.context as HeadlessReviewContext;
  let posted: Awaited<ReturnType<typeof postReview>> | null = null;
  return { answer: async output => { posted = await postHeadlessReview(root, context, output); return posted; }, settle: failure => settleHeadlessReview(root, context, failure ?? posted!) };
};

export class ReviewSessionPending extends Error {
  readonly reviewSessionPending = true;
  constructor(message: string, readonly work: string, readonly pending: { sha: string; agentName: string; requestId?: string; answered?: { state: string; reviewId: number; at: string } }) { super(message); }
}
export function answeringRecord(records: readonly ReviewRecord[], requestId: string, sha: string, observation?: Work['observation']): ReviewRecord | null {
  return records.filter(record => record.requestId === requestId && record.sha === sha && record.state === 'completed'
    && !!record.verdict && conflictingVerdictStates.includes(record.verdict.state) && !withdrawnSinceSettled(record, observation)).at(-1) ?? null;
}
function withdrawnSinceSettled(record: ReviewRecord, observation: Work['observation'] | undefined) {
  const listed = observation?.reviews.find(review => review.id === record.verdict!.reviewId);
  if (listed) return !conflictingVerdictStates.includes(listed.state);
  if (observation?.dismissedReviewIds) return observation.dismissedReviewIds.includes(record.verdict!.reviewId);
  const settledAt = Date.parse(record.closedAt ?? record.verdict!.submittedAt), observedAt = Date.parse(observation?.at ?? '');
  return Number.isFinite(settledAt) && Number.isFinite(observedAt) && observedAt > settledAt;
}
export const answeredByPendingReview = (error: unknown, request: { sha: string }) =>
  (error as { reviewSessionPending?: boolean } | null)?.reviewSessionPending === true && (error as ReviewSessionPending).pending.sha === request.sha ? (error as ReviewSessionPending).pending : null;

export class UnknownReviewerProfileError extends Error {
  constructor(readonly profile: string, message: string) { super(message); }
}
export const reviewerProfileRefusalLimit = 3;
export const reviewerProfileRetryMs = 5 * 60_000;

const reviewerProfileRefusalSchema = z.object({
  version: z.literal(1), profile: z.string().min(1).max(100), refusals: z.number().int().min(1), at: z.string(), profiles: z.string(),
}).strict();
export type ReviewerProfileRefusal = z.infer<typeof reviewerProfileRefusalSchema>;

export function configuredProfileFingerprint(config: Pick<MasterConfig, 'workers' | 'reviewers'>): string {
  return JSON.stringify([config.reviewers.map(profile => profile.name).sort(), config.workers.map(profile => profile.name).sort()]);
}
export const reviewerProfileRefusalPath = (config: Pick<MasterConfig, 'credentialFile'>) =>
  resolve(dirname(config.credentialFile), `${basename(config.credentialFile).replace(/\.token$/, '')}.reviewer-profile-refusals.json`);
export async function readReviewerProfileRefusal(config: Pick<MasterConfig, 'credentialFile'>): Promise<ReviewerProfileRefusal | null> {
  try { return reviewerProfileRefusalSchema.parse(JSON.parse(await readFile(reviewerProfileRefusalPath(config), 'utf8'))); } catch { return null; }
}
export async function recordReviewerProfileRefusal(config: Pick<MasterConfig, 'credentialFile' | 'workers' | 'reviewers'>, profile: string, now = Date.now()): Promise<ReviewerProfileRefusal> {
  const known = await readReviewerProfileRefusal(config), profiles = configuredProfileFingerprint(config);
  const refusal = reviewerProfileRefusalSchema.parse({ version: 1, profile: profile.slice(0, 100), refusals: known && known.profile === profile && known.profiles === profiles ? known.refusals + 1 : 1, at: new Date(now).toISOString(), profiles });
  await atomicPrivateWrite(reviewerProfileRefusalPath(config), refusal);
  return refusal;
}
export async function clearReviewerProfileRefusal(config: Pick<MasterConfig, 'credentialFile'>): Promise<void> {
  await rm(reviewerProfileRefusalPath(config), { force: true });
}


export async function reviewCommand(root: string, args: string[], snapshot: { work: Work[]; now: string }, agents: { name?: string }[], dependencies: Parameters<typeof launchReview>[5] = {}) {
  if (!args[0]) throw new Error('Use master review GY-N [PROFILE]');
  const work = snapshot.work.find(item => item.id === args[0] || item.key === args[0]);
  if (!work) throw new Error(`Unknown work item ${args[0]}`);
  const request = liveReviewRequest(work);
  return launchReview(root, work, args[1], agents, snapshot.now, { ...dependencies, replaceDead: true, ...(request ? { requestId: request.id } : {}) });
}

type ReviewLookup = Pick<ReviewRecord, 'key' | 'sha' | 'launch'> & Partial<Pick<ReviewRecord, 'postMerge' | 'product'>>;
type StaleLookup = Pick<ReviewRecord, 'key' | 'sha' | 'baseSha' | 'policyRevision'> & Partial<Pick<ReviewRecord, 'postMerge' | 'product'>>;
function controlPlaneLaunch(record: ReviewLookup, work: Work[] | undefined): ControlPlaneReviewLaunch | null {
  const item = work?.find(candidate => candidate.key === record.key);
  if (!item) return null;
  const launches = reviewLaunchesOf(item);
  if (record.launch) return launches.find(launch => launch.id === record.launch) ?? null;
  const kind = recordKind(record);
  return launches.find(launch => launch.head === record.sha && reviewLaunchKind(launch) === kind) ?? null;
}
export function controlPlaneVerdict(record: ReviewLookup, work: Work[] | undefined): ObservedVerdict {
  const verdict = controlPlaneLaunch(record, work)?.verdict;
  return verdict && verdict.sha === record.sha ? { state: verdict.state, reviewer: verdict.reviewer, reviewId: verdict.reviewId, submittedAt: verdict.submittedAt } : null;
}
export function controlPlaneRefusal(record: ReviewLookup, work: Work[] | undefined): string | null {
  const launch = controlPlaneLaunch(record, work);
  return launch?.refused ? `the control plane refused the verdict: ${launch.refused.reason}`.slice(0, 900) : null;
}
export function dismissalResolution(record: Pick<ReviewRecord, 'key' | 'sha' | 'baseSha' | 'policyRevision'>, work: Work[] | undefined): string {
  const moved = staleReviewReason(record, work);
  return moved
    ? `the approval of ${record.sha.slice(0, 12)} was dismissed and ${moved}; the request for the current head is answered afresh`
    : `the approval of ${record.sha.slice(0, 12)} was dismissed while it was still the candidate; the same commit is reviewed again`;
}

export const reviewIdleGraceMs = reviewLedgerSpec.idleGraceMs;
export const reviewVerdictReminderMs = 120_000;
export const defaultReviewSilenceMinutes = 10;
export const reviewSilenceMs = (config: Pick<MasterConfig, 'run'>) => (config.run.reviewSilenceMinutes ?? defaultReviewSilenceMinutes) * 60_000;
export const silentReviewReason = (minutes: number) => `silent for ${minutes} minute${minutes === 1 ? '' : 's'}: the reviewer session posted no verdict and changed no output, so it is ended and its review relaunched on another reviewer profile`;
export const settledCloseAttempts = 3;
export const unpostedVerdict = /^the reviewer session (?:finished \(|ended waiting on input)/;

export function staleReviewReason(record: StaleLookup, work: Work[] | undefined): string | null {
  const item = work?.find(candidate => candidate.key === record.key);
  if (!item) return null;
  const kind = recordKind(record);
  if (kind === 'post-merge') return item.delivery?.mergeSha === record.sha ? null : `the item is not delivered as ${record.sha.slice(0, 12)}`;
  if (item.stage === 'done' || item.observation?.merged) return 'the work is delivered';
  if (item.reworkRequested) return 'rework was requested for the item';
  if (!item.submission || !item.candidate) return 'the item no longer has a submitted candidate';
  if (item.candidate.sha !== record.sha) return `head changed from ${record.sha.slice(0, 12)} to ${item.candidate.sha.slice(0, 12)}`;
  if (reviewKindSpec[kind].checkBaseStale) {
    const base = item.observation?.mergeBase ?? item.candidate.baseSha;
    if (base !== record.baseSha) return `base changed from ${record.baseSha.slice(0, 12)} to ${base.slice(0, 12)}`;
  }
  if (item.policyRevision !== record.policyRevision) return `policy revision changed from ${record.policyRevision} to ${item.policyRevision}`;
  return null;
}

const paneKey = (pane: string | null | undefined, agentName: string | null | undefined) => `${pane ?? ''}\0${agentName ?? ''}`;
async function withdrawCredential(record: Pick<ReviewRecord, 'sessionDirectory'>): Promise<string | null> {
  try { await rm(record.sessionDirectory, { recursive: true, force: true }); return null; }
  catch (error) { return `the reviewer credential directory ${record.sessionDirectory} could not be removed: ${errorMessage(error, 'unknown reason')}`.slice(0, 500); }
}
async function closePane(pane: string, run: ChildRun | undefined, label: string) {
  try { await closeHerdrPane(pane, run); return { gone: false, failure: undefined as string | undefined }; }
  catch (error) { return paneAlreadyGone(error) ? { gone: true, failure: undefined } : { gone: false, failure: `Herdr could not close pane ${pane}${label}: ${errorMessage(error, 'unknown reason')}` }; }
}

export async function closeReviewSession(root: string, record: ReviewRecord, dependencies: { run?: ChildRun; now: () => Date }, options: { state: ReviewRecord['state']; resolution?: string; force?: boolean }) {
  if (!record.pane) liveRun(record.agentName)?.run.cancel(options.resolution ?? `the review session settled ${options.state}`);
  if (record.serve) await stopReviewServe(record.serve);
  const pane = record.pane ? await closePane(record.pane, dependencies.run, '') : { gone: false, failure: undefined };
  let closeFailure = pane.failure;
  if (!closeFailure || options.force) closeFailure = [closeFailure, await withdrawCredential(record)].filter(Boolean).join('; ').slice(0, 500) || undefined;
  record.closeFailure = closeFailure;
  if (!closeFailure || options.force) {
    const failure = await settleCheckout(root, record.checkout);
    if (failure) record.checkoutFailure = failure; else delete record.checkoutFailure;
    record.state = options.state; record.closedAt = dependencies.now().toISOString();
    if (options.resolution) record.resolution = options.resolution;
    if (pane.gone) record.resolution = withPaneGone(options.resolution, record.pane!);
  }
  return closeFailure;
}

type ObservedVerdict = { state: string; reviewer: string; reviewId: number; submittedAt: string } | null;
const unread = Symbol('unread');
export async function reconcileReviews(root: string, config: MasterConfig, dependencies: {
  run?: ChildRun;
  observe?: (record: ReviewRecord, reviewer: string, answered: Set<number>) => ObservedVerdict | Promise<ObservedVerdict>;
  now?: () => Date;
  work?: Work[];
  agents?: HerdrAgent[] | null;
  retry?: (record: ReviewRecord, message: string) => void | Promise<void>;
  registry?: Pick<AgentRegistry, 'sessions'> | null;
} = {}) {
  await rm(legacyLedgerLock(root), { force: true }).catch(() => {});
  const ledger = await readReviewLedger(root);
  const notLive: { key: string; sha: string; requestId?: string; id: string; agentName: string; account?: string; session?: string; resolution: string }[] = [];
  if (!ledger.reviews.length) return { reviews: ledger.reviews, changed: 0, released: [] as { pane: string; agentName: string }[], notLive };
  const readVerdict = dependencies.observe;
  let readFailed = false, changed = 0;
  const observe = async (record: ReviewRecord): Promise<ObservedVerdict | typeof unread> => {
    if (readFailed || !readVerdict) return unread;
    const answered = new Set(ledger.reviews.filter(entry => entry.id !== record.id && entry.key === record.key && entry.sha === record.sha && entry.verdict).map(entry => entry.verdict!.reviewId));
    try { return await readVerdict(record, 'control-plane', answered); }
    catch { readFailed = true; return unread; }
  };
  const now = (dependencies.now ?? (() => new Date()))(), nowMs = now.getTime(), nowIso = now.toISOString();
  const settle = async (record: ReviewRecord, options: Parameters<typeof closeReviewSession>[3]) => { await closeReviewSession(root, record, { run: dependencies.run, now: () => now }, options); changed++; };
  const recordNotLive = (record: ReviewRecord, resolution: string) => notLive.push({ key: record.key, sha: record.sha, requestId: record.requestId, id: record.id, agentName: record.agentName, account: record.account, session: record.session, resolution });
  const retry = dependencies.retry ?? (async (record: ReviewRecord, message: string) => { await deliverPrompt(record.agentName, message, dependencies.run); });
  const ackMs = acknowledgementMs(config);
  const pendingBefore = new Set(ledger.reviews.filter(record => record.state === 'pending').map(record => record.id));
  for (const record of ledger.reviews) {
    if (record.state !== 'pending') continue;
    if (record.launching) {
      // GY-5512: a launch this process is still preparing (a product review's build and capture) is live however long it takes.
      if (isPreparing(record.agentName) || nowMs - Date.parse(record.requestedAt) < (reviewLive(record, dependencies.agents) ? reviewLaunchReservationMs : reviewNotLiveMs)) continue;
      delete record.launching;
      const resolution = `${lostRunReason}: the launch reserved at ${record.requestedAt} never confirmed its runtime started and was not live 2 minutes after launch (${agentLabel(record)}); released and relaunched on the next eligible account`;
      await settle(record, { state: 'failed', resolution, force: true });
      recordNotLive(record, resolution);
      continue;
    }
    if (record.mode !== 'control-plane' && !record.verdict && !readVerdict) {
      await settle(record, { state: 'cancelled', resolution: `GitHub pull-request reviews are no longer read (GY-2010); the review of ${record.sha.slice(0, 12)} is asked again through the control plane`, force: true });
      continue;
    }
    const observed = record.verdict ?? (readVerdict ? await observe(record) : controlPlaneVerdict(record, dependencies.work));
    if (observed === unread) continue;
    const verdict = observed ?? undefined;
    const refusedLaunch = !verdict && record.mode === 'control-plane' ? controlPlaneRefusal(record, dependencies.work) : null;
    const dismissed = verdict?.state === 'DISMISSED' ? dismissalResolution(record, dependencies.work) : null;
    const expired = !verdict && Date.parse(record.tokenExpiresAt) <= nowMs;
    const stale = verdict ? null : staleReviewReason(record, dependencies.work);
    let failed: string | null = refusedLaunch;
    if (!verdict && !expired && !stale && !failed && dependencies.agents) {
      const agent = dependencies.agents.find(candidate => candidate.name === record.agentName);
      const screen = () => readSessionScreen(record.agentName, dependencies.run);
      const judged = await acknowledgeLaunch(record, agent, { now: nowMs, ackMs, result: false, screen });
      if (judged.changed) changed++;
      // GY-5580: a headless run whose runtime exited non-zero without a verdict is over, though its settle may never finish.
      const directory = !record.pane && agent?.agent_status === 'exited' ? liveRun(record.agentName)?.run.directory : undefined;
      const exit = directory ? failedRunExit(directory) : null;
      if (exit) failed = `${lostRunReason}: the reviewer headless run (${agentLabel(record)}) exited without a verdict on ${record.sha.slice(0, 12)} (${exit}); it is relaunched at once on the next eligible account`.slice(0, 900);
      else if (!agent && record.session && dependencies.registry && !liveSessions(dependencies.registry).some(session => session.id === record.session))
        failed = `${lostRunReason}: the reviewer ${record.pane ? `pane ${record.pane}` : 'headless run'} (${record.agentName}) exited and its registry session ${record.session} is ended, without a verdict on ${record.sha.slice(0, 12)}; it is relaunched at once`;
      else if (!record.pane && !agent && !reviewLive(record) && nowMs - Date.parse(record.requestedAt) >= reviewNotLiveMs) {
        failed = `${lostRunReason}: the reviewer session (${agentLabel(record)}) was not live 2 minutes after launch without a verdict on ${record.sha.slice(0, 12)}; released and relaunched on the next eligible account`;
        recordNotLive(record, failed);
      } else if (!agent || ['done', 'idle', 'blocked'].includes(agent.agent_status ?? '')) {
        if (!record.idleSince) {
          record.idleSince = nowIso; changed++;
          if (agent && !record.repromptedAt) markReprompted(record, nowMs);
          const item = dependencies.work?.find(entry => entry.key === record.key && entry.policyRevision === record.policyRevision);
          if (record.pane) try { await retry(record, reviewRetryPrompt(config.repository, record, item?.criteria, config.cliPath, item?.scenarioRequirements)); } catch {}
        } else if (nowMs - Date.parse(record.idleSince) >= (record.acknowledgedAt ? reviewVerdictReminderMs : reviewIdleGraceMs) && settlementDue(record, agent, { now: nowMs, ackMs })) failed = await settlementReason(record, agent, { now: nowMs, ackMs, screen }, agent?.agent_status === 'blocked'
          ? `the reviewer session ended waiting on input (Herdr reports it blocked) instead of deciding on its own, without a verdict on ${record.sha.slice(0, 12)}`
          : `the reviewer session finished (${agent?.agent_status ?? 'gone from Herdr'}) without posting a verdict on ${record.sha.slice(0, 12)}`);
      } else {
        if (record.idleSince) { delete record.idleSince; changed++; }
        const silence = reviewSilenceMs(config);
        if (Date.parse(record.requestedAt) <= nowMs - silence) {
          const words = sessionWords(await screen());
          if (words) {
            const digest = screenDigest(words);
            if (record.silentSince && record.silentScreen === digest) {
              if (nowMs - Date.parse(record.silentSince) >= silence) failed = silentReviewReason(Math.max(1, Math.round((nowMs - Date.parse(record.silentSince)) / 60_000)));
            } else { record.silentScreen = digest; record.silentSince = nowIso; changed++; }
          }
        }
      }
    }
    if (verdict && !record.acknowledgedAt) { record.acknowledgedAt = nowIso; changed++; }
    if (!verdict && !expired && !stale && !failed) continue;
    if (verdict) record.verdict = verdict;
    await settle(record, dismissed ? { state: 'failed', resolution: dismissed, force: true }
      : verdict ? { state: 'completed', force: true }
      : stale ? { state: 'cancelled', resolution: stale, force: true }
      : { state: failed ? 'failed' : 'expired', resolution: failed ?? `the reviewer token expired at ${record.tokenExpiresAt} without a verdict on ${record.sha.slice(0, 12)}`, force: !failed && !sessionReported(dependencies.agents, record.agentName) });
  }
  // Sweep settled sessions that still hold a pane in Herdr (bounded by settledCloseAttempts).
  const released: { pane: string; agentName: string }[] = [];
  // GY-5262: a session this pass settled holds its name no longer — its headless run is stopped, its pane closed — so the dispatcher launches the request's next attempt in this same tick instead of reading the runtime listing from before the settle as a session still serving the request.
  for (const record of ledger.reviews) if (pendingBefore.has(record.id) && record.state !== 'pending' && !record.closeFailure) released.push({ pane: record.pane ?? '', agentName: record.agentName });
  const listed = new Set((dependencies.agents ?? []).map(agent => paneKey(agent.pane_id, agent.name)));
  const pendingNames = new Set(ledger.reviews.filter(record => record.state === 'pending').map(record => record.agentName));
  for (const record of dependencies.agents ? ledger.reviews : []) {
    if (record.state === 'pending' || !record.pane || pendingBefore.has(record.id)) continue;
    if (!listed.has(paneKey(record.pane, record.agentName))) {
      if (record.closeAttempts && record.closeFailure) {
        const credential = await withdrawCredential(record);
        if (credential !== record.closeFailure) { if (credential) record.closeFailure = credential; else delete record.closeFailure; changed++; }
      }
      continue;
    }
    if (pendingNames.has(record.agentName) || (record.closeAttempts ?? 0) >= settledCloseAttempts) continue;
    record.closeAttempts = (record.closeAttempts ?? 0) + 1;
    const closed = await closePane(record.pane, dependencies.run, ` of the settled session holding ${record.agentName}`);
    if (!closed.failure) released.push({ pane: record.pane, agentName: record.agentName });
    const failure = [closed.failure, await withdrawCredential(record)].filter(Boolean).join('; ').slice(0, 500);
    if (failure) record.closeFailure = failure; else delete record.closeFailure;
    changed++;
  }
  if (dependencies.work) changed += releaseClosedRequests(ledger.reviews, dependencies.work, now);
  if (changed) await saveReviewLedger(root, ledger);
  return { reviews: changed ? (await readReviewLedger(root)).reviews : ledger.reviews, changed, released, notLive };
}
