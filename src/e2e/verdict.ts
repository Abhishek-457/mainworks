import { readFile } from 'node:fs/promises';
import { registeredRevision, scenarioDefinition, type Api, type CaseFile, type ReleaseContract } from './case.js';
import { checkoutRepositoryPolicy, repositoryPolicy } from '../model-boundary/repository-policy.js';
import { type RepositoryPolicy } from '../model/repository-policy.js';
import type { StepRecord } from './steps.js';
import type { ExternalEvidence, ExternalRunResult, ExternalVerdict } from '../runner-report.js';
import { importedEvidenceArtifacts, type EvidenceArtifact } from '../model/evidence.js';
import type { RunStepEvidence } from '../model/test-cases.js';
import { message, runCases, type AttemptResult, type CaseOutcome, type CaseVerdict, type E2eReport, type FailingStep, type RunOptions } from './runner.js';

/** Release verdicts, step evidence and screenshots, scenario-run recording and the UAT `e2e` suite (GY-5410: moved out of runner.ts). */
export const pendingUnder = (pendingCases: readonly string[], policy: RepositoryPolicy = repositoryPolicy()) =>
  policy.e2e.pendingOutcomes === 'blocking' ? [] : pendingCases;

/** An accepted flaky result (GY-1378): the evidence decision that accepted one case of one run at one exact SHA. */
export interface FlakyAcceptance { case: string; runId: string; sha: string; decision: string }

/** Shared verdict filter for release and imported runs: required cases block on `alwaysBlock` or unaccepted `flaky`, split into blocking vs pending. */
function filterVerdict<T extends { id: string; required: boolean; verdict: string }>(
  run: { runId: string; sha?: string | null; cases: readonly T[] },
  acceptances: readonly FlakyAcceptance[],
  pendingCases: readonly string[],
  alwaysBlock: readonly string[],
) {
  const accepted = (id: string) => !!run.sha && acceptances.some(entry => entry.case === id && entry.runId === run.runId && entry.sha === run.sha);
  const wouldBlock = (outcome: T) => outcome.required && (alwaysBlock.includes(outcome.verdict) || (outcome.verdict === 'flaky' && !accepted(outcome.id)));
  const blocking = run.cases.filter(outcome => wouldBlock(outcome) && !pendingCases.includes(outcome.id));
  const pending = run.cases.filter(outcome => wouldBlock(outcome) && pendingCases.includes(outcome.id));
  return { passed: blocking.length === 0, blocking, pending, accepted };
}

/** Pure: the release verdict of a run (GY-1378, GY-1802, GY-1843). */
export function releaseVerdict(report: Pick<E2eReport, 'runId' | 'sha' | 'cases'>, acceptances: readonly FlakyAcceptance[] = [], pending: readonly string[] = [], policy?: RepositoryPolicy) {
  const { passed, blocking, pending: pendingOutcomes, accepted } = filterVerdict(report, acceptances, pendingUnder(pending, policy), ['failed']);
  const of = (verdict: CaseVerdict) => report.cases.filter(outcome => outcome.verdict === verdict);
  return {
    passed, blocking, pending: pendingOutcomes, flaky: of('flaky'), unrun: of('unrun'),
    acceptedFlaky: of('flaky').filter(outcome => outcome.required && accepted(outcome.id)),
    optionalFailures: report.cases.filter(outcome => !outcome.required && (outcome.verdict === 'failed' || outcome.verdict === 'flaky')),
  };
}

export interface ImportedBlockingCase { id: string; verdict: ExternalVerdict; reason?: string; evidence: EvidenceArtifact[]; evidencePointers?: Exclude<ExternalEvidence, string>[] }

/** Pure: the release verdict of an imported run (GY-1842, GY-1860). */
export function importedRunVerdict(run: ExternalRunResult, acceptances: readonly FlakyAcceptance[] = [], pendingCases: readonly string[] = []) {
  const { passed, blocking, pending } = filterVerdict(run, acceptances, pendingCases, ['failed', 'blocked', 'unrun', 'skipped']);
  const listed = (outcome: ExternalRunResult['cases'][number]): ImportedBlockingCase => {
    const pointers = outcome.evidence.filter(entry => typeof entry !== 'string');
    return {
      id: outcome.id, verdict: outcome.verdict, ...(outcome.reason ? { reason: outcome.reason } : {}),
      evidence: importedEvidenceArtifacts(outcome.evidence.filter(entry => typeof entry === 'string')),
      ...(pointers.length ? { evidencePointers: pointers } : {}),
    };
  };
  return { passed, blocking: blocking.map(listed), pending: pending.map(listed) };
}

const pendingNote = '; recorded pending: its outcome has no delivered item yet, so it does not block the candidate';
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const runScreenshotBytesMax = 512 * 1024, runScreenshotsMax = 10;

/** Compact per-step evidence summaries (step index, name, kind, outcome, truncated output) for storage on a test run (GY-4732). */
export function summarizeStepEvidence(steps?: readonly StepRecord[]): RunStepEvidence[] {
  if (!steps?.length) return [];
  return steps.slice(0, 50).map(step => ({
    index: step.index,
    name: step.name.slice(0, 500),
    kind: step.kind,
    outcome: step.outcome,
    output: (step.output ?? []).slice(-20).map(line => line.slice(0, 500)),
    ...(step.verdict ? { verdict: step.verdict.slice(0, 500) } : {}),
  }));
}

/** Read valid PNG screenshots captured by a run's steps, within the byte and count caps (GY-4732). */
export async function collectStepScreenshots(caseId: string, steps?: readonly StepRecord[]): Promise<{ name: string; data: string; stepIndex: number }[]> {
  if (!steps?.length) return [];
  const safeCase = caseId.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 60) || 'case';
  const collected: { name: string; data: string; stepIndex: number }[] = [];
  for (const step of steps) {
    if (!step.screenshots?.length) continue;
    let shotIndex = 0;
    for (const file of step.screenshots) {
      if (collected.length >= runScreenshotsMax) return collected;
      try {
        const bytes = await readFile(file);
        if (!bytes.length || bytes.length > runScreenshotBytesMax || !bytes.subarray(0, pngSignature.length).equals(pngSignature)) continue;
        shotIndex++;
        const suffix = shotIndex > 1 ? `-${shotIndex}` : '';
        collected.push({ name: `${safeCase}-step-${step.index + 1}${suffix}.png`, data: bytes.toString('base64'), stepIndex: step.index });
      } catch { /* unreadable screenshot file is skipped */ }
    }
  }
  return collected;
}

const recordScenarioRun = async (
  api: Api, report: E2eReport, id: string, revision: number | undefined, runId: string,
  attempt: Pick<AttemptResult, 'durationMs' | 'outcome' | 'executed' | 'failingStep' | 'steps'>, pending?: boolean,
) => {
  const failingStep = attempt.failingStep && pending ? { ...attempt.failingStep, reason: `${attempt.failingStep.reason}${pendingNote}`.slice(0, 2500) } : attempt.failingStep;
  const steps = summarizeStepEvidence(attempt.steps);
  const screenshots = await collectStepScreenshots(id, attempt.steps);
  return api(`scenarios/${encodeURIComponent(id)}/runs`, { revision, runId, baseUrl: report.url, sha: report.sha, environment: report.environment,
    durationMs: attempt.durationMs, outcome: attempt.outcome, executed: attempt.executed, failingStep,
    ...(steps.length ? { steps } : {}), ...(screenshots.length ? { screenshots } : {}) }, `e2e-run:${runId}:${id}`);
};

/** Append each attempt of each executed case as a run of its registered scenario revision. */
export async function recordRuns(api: Api, cases: readonly CaseFile[], report: E2eReport) {
  let registry: { id: string; revision: number }[];
  try { registry = await api('scenarios'); }
  catch (error) { for (const outcome of report.cases) outcome.recorded = { error: `could not read the scenario registry: ${message(error)}` }; return report; }
  for (const outcome of report.cases) {
    if (outcome.verdict === 'unrun') continue;
    const entry = cases.find(candidate => candidate.definition.id === outcome.id);
    let revision = entry ? registeredRevision(registry, scenarioDefinition(entry)) ?? undefined : undefined;
    const attempts = outcome.attemptResults?.length ? outcome.attemptResults : [{ attempt: outcome.attempts, outcome: outcome.outcome ?? 'fail', durationMs: outcome.durationMs, executed: outcome.executed, failingStep: outcome.failingStep }];
    try {
      for (const attempt of attempts) {
        const runId = attempts.length > 1 ? `${report.runId}:attempt-${attempt.attempt}` : report.runId;
        const recorded = await recordScenarioRun(api, report, outcome.id, revision, runId, attempt, outcome.pending);
        revision = recorded.scenarioRevision;
      }
      const failed = outcome.pending && outcome.verdict === 'flaky' ? attempts.find(attempt => attempt.failingStep) : undefined;
      if (failed?.failingStep) await recordScenarioRun(api, report, outcome.id, revision, `${report.runId}:pending`, { ...failed, outcome: 'fail' }, true);
      outcome.recorded = { revision: revision! };
    } catch (error) { outcome.recorded = { error: message(error) }; }
  }
  return report;
}

const verdictWord: Record<CaseVerdict, string> = { passed: 'PASS', failed: 'FAIL', flaky: 'FLAKY', unrun: 'UNRUN' };
const stepLine = (step: FailingStep) => `step ${step.index + 1} ${step.name}: ${step.reason}`;

/** The report in words: one line per case, the failing step and reason under each failure. */
export function summarize(report: E2eReport) {
  const lines = report.cases.map(outcome => {
    const verdict = outcome.verdict ?? (outcome.outcome === 'pass' ? 'passed' : 'failed');
    const head = `${verdictWord[verdict]} ${outcome.id}${outcome.required ? '' : ' (optional)'}`;
    if (verdict === 'unrun') return `${head}: not run, the run stopped at required case ${outcome.stoppedBy}`;
    return `${head} (${outcome.durationMs} ms)`
      + (outcome.pending ? `\n     pending: its outcome has no delivered item yet, so it does not block` : '')
      + (verdict === 'flaky' && outcome.failingStep ? `\n     attempt 1 failed at ${stepLine(outcome.failingStep)}; attempt ${outcome.attempts} passed at ${report.sha}` : '')
      + (verdict === 'failed' && outcome.failingStep ? `\n     ${stepLine(outcome.failingStep)}` : '')
      + (outcome.recorded && 'error' in outcome.recorded ? `\n     not recorded: ${outcome.recorded.error}` : '');
  });
  const pending = report.cases.filter(outcome => outcome.pending).length;
  const extra = [report.flaky ? `${report.flaky} flaky` : '', report.unrun ? `${report.unrun} unrun` : '', pending ? `${pending} pending` : ''].filter(Boolean);
  return [`E2E run ${report.runId} against ${report.url} (${report.environment}, serving ${report.sha ?? 'an unreported commit'})`, ...lines,
    [`${report.passed} passed, ${report.failed} failed`, ...extra].join(', ')].join('\n');
}

const caseFailure = (outcome: CaseOutcome) => outcome.verdict === 'flaky'
  ? `case ${outcome.id} was flaky: it failed at step ${outcome.failingStep!.index + 1} (${outcome.failingStep!.name}) and passed on attempt ${outcome.attempts}; it blocks until an evidence decision accepts it`
  : `case ${outcome.id} failed at step ${outcome.failingStep!.index + 1} (${outcome.failingStep!.name}): ${outcome.failingStep!.reason}`;
const failureDetail = (verdict: ReturnType<typeof releaseVerdict>) => [
  verdict.blocking.filter(outcome => outcome.failingStep).map(caseFailure).join('; '),
  verdict.unrun.length ? `unrun after required case ${verdict.unrun[0].stoppedBy} stopped the run: ${verdict.unrun.map(outcome => outcome.id).join(', ')}` : '',
  verdict.pending.length ? `pending, not blocking: ${verdict.pending.map(caseFailure).join('; ')}` : '',
  verdict.optionalFailures.length ? `optional, not blocking: ${verdict.optionalFailures.map(outcome => `${outcome.id} ${outcome.verdict}`).join(', ')}` : '',
].filter(Boolean).join('; ');

const releaseRetries = 1, releaseWaitBudgetMs = 1800 * 1000;
const exercisesDelivery = (definition: Pick<CaseFile['definition'], 'steps'>): boolean =>
  definition.steps.some(step => step.kind === 'http' && (step.path.startsWith('/api/delivery') || step.path.startsWith('/production/')));

/** Probe whether the install at `url` serves deliveries (GY-1938) and application previews (GY-2217). */
const installServesDeliveries = async (url: string, token: string, fetcher: typeof fetch = fetch, uat = true) => {
  const read = async (path: string): Promise<any> => {
    try { const response = await fetcher(new URL(path, url), { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }); return response.ok ? await response.json() : null; } catch { return null; }
  };
  const merger = await read('api/merger'), mode = merger?.mode ?? merger?.merger;
  if (!mode) return { servesDeliveries: true, merger: 'unreadable', repositoryWired: true, previewsServed: true };
  const status = await read('api/status');
  const previewsServed = !!status?.project?.delivery && status.project.delivery.previews === 'local'
    && (status.project.delivery.applications?.length ?? 0) > 0 && Object.keys(status.project.delivery.cases ?? {}).length > 0;
  const repositoryWired = mode !== 'github' || (!!status && (status.github === true || status.githubRepository != null));
  return { servesDeliveries: mode === 'github' ? repositoryWired : uat, merger: mode, repositoryWired, previewsServed };
};

const deliverySuspendedCases = (cases: readonly CaseFile[], servesDeliveries: boolean): string[] =>
  servesDeliveries ? [] : cases.filter(entry => entry.definition.required && exercisesDelivery(entry.definition)).map(entry => entry.definition.id);
const exercisesApplications = (definition: Pick<CaseFile['definition'], 'tags'>): boolean => definition.tags.includes('preview') || definition.tags.includes('static-preview');
export const applicationSuspendedCases = (cases: readonly CaseFile[], previewsServed: boolean): string[] =>
  previewsServed ? [] : cases.filter(entry => exercisesApplications(entry.definition)).map(entry => entry.definition.id);
const contractPendingCases = (contract: Pick<ReleaseContract, 'outcomes'> | null | undefined, pendingOutcomes: readonly string[] | undefined): string[] =>
  !contract || !pendingOutcomes?.length ? [] : [...new Set(contract.outcomes.filter(outcome => pendingOutcomes.includes(outcome.id)).flatMap(outcome => outcome.cases))]
    .filter(id => !contract.outcomes.some(outcome => !pendingOutcomes.includes(outcome.id) && outcome.cases.includes(id)));

type E2eSuiteOptions = Pick<RunOptions, 'fetcher' | 'launcher' | 'stepTimeoutMs' | 'root' | 'signal' | 'withholdSecrets' | 'hostEnvironment' | 'artifactsDirectory' | 'policy' | 'processRunner' | 'lanes' | 'versionPath' | 'waitUntil' | 'now' | 'sleep' | 'onProgress' | 'caseDeadline' | 'commandCache'> & {
  report?: (report: E2eReport) => void | Promise<void>;
  select?: (entry: CaseFile) => boolean;
  runAll?: boolean;
  contract?: ReleaseContract | null;
  uat?: boolean;
};

/** The release `e2e` suite (GY-1351, GY-1535, GY-1938, GY-2217). */
export const e2eSuite = (cases: readonly CaseFile[], token: string, options: E2eSuiteOptions = {}) => ({
  name: 'e2e',
  run: async (url: string, candidate: { id: string; pendingOutcomes?: readonly string[] } | null) => {
    const selected = cases.filter(options.select ?? (entry => entry.definition.target === 'uat'));
    if (!selected.length) return { name: 'e2e', passed: false, detail: options.select ? 'no required or uat E2E case is in the checkout, so the suite exercised nothing' : 'no E2E case targets uat, so the suite exercised nothing' };
    const policy = options.policy ?? (options.root ? checkoutRepositoryPolicy(options.root) : repositoryPolicy());
    const probed = options.signal ? { servesDeliveries: true, merger: 'unreadable', repositoryWired: true, previewsServed: true } : await installServesDeliveries(url, token, options.fetcher ?? fetch, options.uat ?? true);
    const suspended = deliverySuspendedCases(selected, probed.servesDeliveries);
    const suspendedPreviews = applicationSuspendedCases(selected, probed.previewsServed);
    const pendingCases = pendingUnder([...contractPendingCases(options.contract, candidate?.pendingOutcomes), ...suspended, ...suspendedPreviews], policy);
    const report = await runCases(selected, { url, token, environment: 'uat', runId: candidate ? `rc-${candidate.id}` : undefined, fetcher: options.fetcher, launcher: options.launcher, stepTimeoutMs: options.stepTimeoutMs,
      root: options.root, retries: releaseRetries, waitUntil: options.waitUntil ?? (options.now ?? Date.now)() + releaseWaitBudgetMs, now: options.now, sleep: options.sleep, stopOnRequiredFailure: !options.runAll, signal: options.signal, withholdSecrets: options.withholdSecrets, hostEnvironment: options.hostEnvironment, artifactsDirectory: options.artifactsDirectory, pendingCases, policy, processRunner: options.processRunner, lanes: options.lanes, versionPath: options.versionPath, caseDeadline: options.caseDeadline, commandCache: options.commandCache, onProgress: options.onProgress });
    if (suspended.length) report.suspendedDeliveries = { cases: suspended, merger: probed.merger, repositoryWired: probed.repositoryWired };
    if (suspendedPreviews.length) report.suspendedPreviews = { cases: suspendedPreviews };
    if (!options.signal && probed.merger === 'unreadable') report.deliveryProbe = 'unreadable';
    await options.report?.(report);
    const verdict = releaseVerdict(report, [], pendingCases, policy), detail = failureDetail(verdict);
    const suspension = suspended.length ? `; the install serves no deliveries (merger ${probed.merger} without ${probed.merger === 'github' ? 'a repository wired' : 'a UAT the loop promotes through'}), so its delivery cases ${suspended.join(', ')} are pending, not blocking`
      : suspendedPreviews.length ? `; the install declares no application previews, so the cases exercising one ${suspendedPreviews.join(', ')} are pending, not blocking` : '';
    const executed = report.cases.length - verdict.unrun.length;
    return !verdict.passed
      ? { name: 'e2e', passed: false, detail: `${verdict.blocking.length} of ${executed} E2E cases ${verdict.blocking.every(outcome => outcome.verdict === 'flaky') ? 'were flaky' : 'failed'}: ${detail}${suspension}` }
      : { name: 'e2e', passed: true, detail: `${report.passed} E2E case${report.passed === 1 ? '' : 's'} passed against UAT serving ${report.sha ?? 'an unreported commit'}${suspension}${detail ? `; ${detail}` : ''}` };
  },
});
