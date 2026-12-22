// Concern: GY-2965 — the merge trial serves the head and runs its bound E2E cases (AC-2).
import { configFile, configName, configPath } from '../model/repository-policy.js';
import { featureMapCaseId, featureMapCase, readAppOnboarding } from '../app-feature-check.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { declaredEnvironments, localEnvironment, type AppEnvironment } from '../app-environments.js';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { randomUUID } from 'node:crypto';
import { loadCase, parseCase, type CaseFile } from '../e2e/case.js';
import { projectCaseSuite } from '../release-project.js';
import { budgetSpent, commandStepFiles, defaultStepLanes, relayLane, summarizeStepEvidence, type CaseOutcome, type CommandCache, type E2eReport } from '../e2e/runner.js';
import type { RunStepEvidence } from '../model/test-cases.js';
import { confinedSession } from '../e2e/steps.js';
import { composeProjectName } from '../compose-preview.js';
import { checkoutRepositoryPolicy, parseRepositoryPolicyText } from '../model-boundary/repository-policy.js';
import { loadProjectDelivery, parseProjectDelivery } from '../model-boundary/project-applications.js';
import { previewable, type PreviewableApplication } from '../project-applications.js';
import { isPlaceholderServe, onboardingCaseId, placeholderServeRefusalFor } from '../model/onboarding-work.js';
import { commandApplication, serveHead, ServeCommandError, type CommandApplication, type ServedApplication } from './serve-head.js';
import { legacyPrefix } from '../../bin/legacy-names.mjs';

/** GY-5301: the failing step of a case the run never started: another required case failed first, or the run's budget ran out (`cancelled`). */
export const neverRanStep = (stoppedBy?: string | null) => stoppedBy ? `the run stopped at required case ${stoppedBy}` : 'the case never ran';
/** GY-5786: a case the check's budget kept from starting; the merge trial of that head runs it. */
export const deferredStep = 'deferred to merge trial';
/** Whether a failing step says the case never started, so the case itself never failed; GY-5870: the sweep's own part may follow it with its context (`the case never ran: …`). */
export const neverRan = (step: string | null | undefined) => !!step && (step === neverRanStep() || step.startsWith(`${neverRanStep()}: `) || step.startsWith('the run stopped at required case '));

/** How one bound case came out of the trial's run against the served head. */
export interface TrialE2eCase {
  proof: string; case: string;
  /** 1 when the case ran, 0 when it never did (a missing case file, or the run stopped before it). */
  executed: number; failed: number;
  /** Set when the head holds no case at the proof's bound path. */
  missing?: boolean;
  /** The step that failed, as the runner names it, or why the case could not run. */
  failingStep?: string | null;
  /** GY-3265, GY-3343: the failing step's last lines of output, secrets redacted; a serve command that never served carries them so the refusal names why (the diagnostics' filing carries them the same way; the Mainworks record a trial posts still strips them). */
  output?: string[];
  /** GY-3180: the case's browser or runner could not start, so the head was never judged: the trial ends with no verdict. */
  hostFailure?: boolean;
  /** GY-4002: the test machine the case ran on; absent when it ran on the coordinator. */
  host?: string;
  /**
   * GY-3267: the last screenshot of the case's browser run (base64 PNG), kept for the item page;
   * absent when the run kept none — an item whose cases drove no browser shows no screenshot.
   */
  screenshot?: string;
  /** GY-4732: compact per-step evidence summaries captured during the case's last attempt. */
  steps?: RunStepEvidence[];
  /** GY-4732: the origin the case ran against and the case's own time across its attempts; the batch gate records both on the run. */
  target?: string; durationMs?: number;
  /** GY-4732: the step that failed as the runner named it; `failingStep` is the sentence made of it. */
  failedStep?: { index: number; name: string; reason: string };
  /** GY-5608: every failing step of the case's last attempt with the test files it runs, so the batch gate maps each to its culprit. */
  failedSteps?: { index: number; name: string; files: string[] }[];
  /** GY-5753: the commit whose passing run this case reused; absent when this trial ran the case itself. */
  reusedFrom?: string;
  /** GY-5786: a Builder's budgeted check never started this case, so it failed nothing; the merge trial of the head runs it. */
  deferred?: true;
  /** GY-5786: in a Builder's budgeted check, a case that failed and then passed on its retry: set aside as flaky, never a failure. */
  flaky?: true;
}

/** GY-3267: the most bytes of one kept screenshot (a small PNG) and the most cases whose screenshots one trial keeps. GY-4732: the most screenshots one recorded test run keeps. */
export const trialScreenshotBytesMax = 512 * 1024, trialScreenshotCasesMax = 10, runScreenshotsMax = 10;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** GY-3267: the last screenshot a case's run kept, as base64, when it is a PNG within the byte bound; none otherwise. */
export async function keptScreenshot(outcome: Pick<CaseOutcome, 'attemptResults'>): Promise<string | undefined> {
  const shot = (outcome.attemptResults.at(-1)?.steps ?? []).findLast(step => step.screenshots?.length)?.screenshots?.at(-1);
  if (!shot) return undefined;
  try {
    const bytes = await readFile(shot);
    if (bytes.length > trialScreenshotBytesMax || !bytes.subarray(0, pngSignature.length).equals(pngSignature)) return undefined;
    return bytes.toString('base64');
  } catch { /* a screenshot that cannot be read is not kept */ }
}

/** Why a case cannot run and the trial refuses the head: the declaration to add. */
const noServeRefusal = (file: string = configFile) => `no way to serve the head: declare "e2e": { "serve": { "command", "url", "readySeconds" } } in ${file}, or declare a previewable application in delivery.applications`;

/** GY-3343: the file a serve command's whole output is kept in, beside the trial's run. */
export const serveOutputName = (id: string, sha: string) => `serve-${id}-${sha.slice(0, 12)}.log`;

/** What serves the head while the cases run, and how it is stopped. */
interface Served { origin: string; close(): Promise<void>; ended?(): string | null }

/** The checkout's own declarations parsed from its mainworks.json text (null when absent). */
export function declaredServeFromText(text: string | null): { serve: CommandApplication | null; applications: PreviewableApplication[]; bindings: Record<string, string>; environments: Record<string, AppEnvironment> } {
  const environments = declaredEnvironments(text);
  let serve: CommandApplication | null = null;
  if (text !== null) {
    try { const declared = parseRepositoryPolicyText(text).e2e.serve; serve = declared ? commandApplication(declared) : null; } catch { /* a policy the head broke: no serve, the case run names it */ }
    try {
      const delivery = parseProjectDelivery(text);
      if (delivery.previews !== 'off') return { serve, applications: previewable(delivery.applications), bindings: delivery.cases, environments };
    } catch { /* a delivery the head broke: the case run refuses naming why */ }
  }
  return { serve, applications: [], bindings: {}, environments };
}

/** The checkout's own declarations, read from its mainworks.json and never from the process's: its `e2e.serve` read as a command application (its migration source). */
export function declaredServe(worktree: string): { serve: CommandApplication | null; applications: PreviewableApplication[]; bindings: Record<string, string>; environments: Record<string, AppEnvironment> } {
  let serve: CommandApplication | null = null, text: string | null = null;
  try { text = readFileSync(configPath({ existsSync }, { join }, worktree), 'utf8'); } catch { /* no declaration */ }
  const environments = declaredEnvironments(text);
  try { const declared = checkoutRepositoryPolicy(worktree).e2e.serve; serve = declared ? commandApplication(declared) : null; } catch { /* a policy the head broke: no serve, the case run names it */ }
  try {
    const delivery = loadProjectDelivery({}, worktree);
    if (delivery.previews !== 'off') return { serve, applications: previewable(delivery.applications), bindings: delivery.cases, environments };
  } catch { /* a delivery the head broke: the case run refuses naming why */ }
  return { serve, applications: [], bindings: {}, environments };
}

/** The head's case `name`'s tags and environment; none and local for a case that does not parse, which runs and names why. */
async function caseDeclaration(worktree: string, name: string): Promise<{ tags: string[]; environment: string }> {
  try { return parseCase(`e2e/cases/${name}.json`, await readFile(join(worktree, 'e2e/cases', `${name}.json`), 'utf8')); } catch { return { tags: [], environment: localEnvironment }; }
}

/**
 * Every bound case of `proofs` run against the head served in `worktree`: the case file each
 * `e2e:NAME` proof names must exist on the head (`e2e/cases/NAME.json`), each case runs against the
 * application delivery.cases binds it to, and every unbound case against the head's own `e2e.serve`
 * (the only application, when no serve and one application is declared), and every case runs with the existing E2E runner. Never throws for the merge's own failures — those come back as
 * `missing` or `failingStep` — so the trial's verdict carries them as a refusal.
 */
export async function runTrialE2eCases(input: {
  worktree: string; mergeSha: string; proofs: readonly string[];
  env: Record<string, string>; scratch: string;
  /** The trial's remaining budget in milliseconds: the serve and the run stay within it. */
  budgetMs: number;
  /** GY-5280: wall-clock end time (ms) for this group so any wait before the runner starts comes out of its budget. */
  endsAt?: number;
  holds: (path: string) => Promise<boolean>;
  log: (line: string) => void;
  /** GY-2997: the trial's confinement words the serve command runs under. */
  wrapper?: readonly string[];
  /** Trusted outer launcher dispatches groups into private-root containers. */
  runGroup?: typeof runTrialE2eGroup;
  /** GY-3296: case id → URL of the named app environment the batch gate provisioned for it. */
  origins?: Record<string, string>;
  /** GY-4951: build machines whose lanes take independent command steps, relayed through DIRECTORY by the trial outside the container. */
  relay?: { directory: string; hosts: readonly { name: string; slots: number }[] };
  /** GY-5786: a Builder's budgeted check: no case starts after this epoch time (each one left is deferred to the merge trial), and a case that passes on its retry is flaky, not failed. */
  caseDeadline?: number;
  /** GY-5786: shared across groups of one Builder check so identical independent command steps run once. */
  commandCache?: CommandCache;
}): Promise<TrialE2eCase[]> {
  const cases: TrialE2eCase[] = [];
  const pending: string[] = [];
  for (const proof of input.proofs) {
    const name = proof.slice('e2e:'.length);
    if (name === featureMapCaseId || await input.holds(`e2e/cases/${name}.json`)) pending.push(proof);
    else cases.push({ proof, case: name, executed: 0, failed: 1, missing: true });
  }
  if (!pending.length) return cases;
  const declared = declaredServe(input.worktree);
  const declarationFile = configName({ existsSync }, { join }, input.worktree);
  if (pending.includes(`e2e:${featureMapCaseId}`)) {
    const app = readAppOnboarding(input.worktree);
    if (app.fault) {
      cases.push({ proof: `e2e:${featureMapCaseId}`, case: featureMapCaseId, executed: 0, failed: 1, failingStep: app.fault });
      pending.splice(pending.indexOf(`e2e:${featureMapCaseId}`), 1);
    }
  }
  // GY-3145: a case delivery.cases binds to an application runs against it; every other case runs
  // against `e2e.serve`, or, with no serve declared, against the only application.
  const groups = new Map<string, { target: ServedApplication; proofs: string[]; origin?: string }>();
  for (const proof of pending) {
    const name = proof.slice(4);
    // GY-3296: a case whose named environment the batch gate provisioned runs against its URL; with
    // none provisioned (a merge trial) it is left out, and an undeclared name fails naming the fix.
    const origin = input.origins?.[name];
    if (origin) {
      const group = groups.get(`environment:${origin}`) ?? { target: { id: 'environment', kind: 'command', command: 'true', url: origin, readySeconds: 1 }, proofs: [], origin };
      group.proofs.push(proof);
      groups.set(`environment:${origin}`, group);
      continue;
    }
    const declaration = await caseDeclaration(input.worktree, name);
    if (declaration.environment !== localEnvironment) {
      if (declared.environments[declaration.environment]) input.log(`left out ${proof}: it runs in environment ${declaration.environment}, which the batch gate provisions`);
      else cases.push({ proof, case: name, executed: 0, failed: 1, failingStep: `case ${name} names environment "${declaration.environment}", which ${declarationFile} e2e.environments does not declare: declare it with up and down commands, or remove "environment" to run on local` });
      continue;
    }
    if (!declared.serve && !declared.applications.length) {
      cases.push({ proof, case: name, executed: 0, failed: 1, failingStep: noServeRefusal(declarationFile) });
      continue;
    }
    const bound = name === featureMapCaseId ? undefined : declared.applications.find(application => application.id === declared.bindings[name]);
    const fallback = declared.serve ? null : declared.applications.length === 1 ? declared.applications[0]! : null;
    const application = bound ?? fallback;
    const id = application ? `application:${application.id}` : declared.serve && !declared.bindings[name] ? 'serve' : null;
    const target = application ?? (id ? declared.serve : null);
    // GY-3128: an unbound case needing a Compose item preview cannot pass on e2e.serve: the trial
    // withholds Docker from the head's code (GY-2997). It is left out, named in the log, and the
    // daily run proves it on the host (GY-3193, merge-writer/served-previews.ts).
    const tags = id === 'serve' ? declaration.tags : [];
    if (tags.includes('compose')) {
      input.log(`left out ${proof}: it needs a Compose item preview, which the daily served run proves`);
      continue;
    }
    // GY-3245: a `fixture` case targets the fixture project's own application. A repository that
    // binds it to none of its applications serves it only e2e.serve, whose page is never the
    // fixture's: the case citing it runs it in the fixture project (fixture-node-home under
    // node-application-preview), so it is left out here, named in the log.
    if (tags.includes('fixture')) {
      input.log(`left out ${proof}: it targets the fixture project's application, which this repository binds it to none of`);
      continue;
    }
    // GY-3208: onboarding's placeholder serve runs none of the application, so only onboarding's own
    // first case (the head answers) may pass against it; every other case fails naming it.
    if (id === 'serve' && isPlaceholderServe(declared.serve) && name !== onboardingCaseId) {
      cases.push({ proof, case: name, executed: 0, failed: 1, failingStep: placeholderServeRefusalFor(declarationFile) });
      continue;
    }
    if (!target) {
      cases.push({ proof, case: name, executed: 0, failed: 1, failingStep: `case "${name}" is bound to no declared application: bind it in delivery.cases to one of ${declared.applications.map(application => application.id).join(', ')}` });
      continue;
    }
    const group: { target: ServedApplication; proofs: string[]; origin?: string } = groups.get(id!) ?? { target, proofs: [] };
    group.proofs.push(proof);
    groups.set(id!, group);
  }
  const deadline = input.endsAt ?? Date.now() + input.budgetMs;
  const commandCache = input.commandCache ?? (input.caseDeadline !== undefined ? new Map() as CommandCache : undefined);
  for (const group of groups.values()) {
    // GY-5786: once the check's budget is spent, a group still owing cases is not even served: each of its cases is deferred to the merge trial.
    if (input.caseDeadline !== undefined && Date.now() >= input.caseDeadline) { cases.push(...group.proofs.map((proof): TrialE2eCase => ({ proof, case: proof.slice(4), executed: 0, failed: 0, deferred: true, failingStep: deferredStep }))); continue; }
    cases.push(...await (input.runGroup ?? runTrialE2eGroup)(group.target, group.proofs, { ...input, budgetMs: Math.max(1_000, deadline - Date.now()), ...(commandCache ? { commandCache } : {}) }, group.origin));
  }
  return cases;
}

/** `proofs` run against `target` served from the head; every case comes back, failed naming why when it could not run. */
export async function runTrialE2eGroup(target: ServedApplication, proofs: readonly string[], input: Parameters<typeof runTrialE2eCases>[0], origin?: string): Promise<TrialE2eCase[]> {
  const cases: TrialE2eCase[] = [];
  const endsAt = input.endsAt ?? Date.now() + input.budgetMs;
  const left = () => Math.max(1_000, endsAt - Date.now());
  const loadBefore = loadavg()[0] ?? 0;
  let served: Served | null = null;
  // The cases' bearer token, handed to a serve command as MAINWORKS_E2E_TOKEN and beside it under the former prefix (GY-5333), so the head it serves accepts it under either name.
  const token = `trial-${randomUUID()}`;
  try {
    if (origin) served = { origin, close: async () => {} };
    else {
      // The cases' token reaches the head's processes, so a serve command's application can accept it.
      const serving = serveHead(input.worktree, target, { sha: input.mergeSha, env: { ...input.env, MAINWORKS_E2E_TOKEN: token, [`${legacyPrefix}_E2E_TOKEN`]: token }, budgetMs: left(), wrapper: input.wrapper, log: input.log,
        outputFile: join(input.scratch, serveOutputName(target.id, input.mergeSha)), scratch: join(input.scratch, `compose-${target.id}`), project: composeProjectName(`trial-e2e-${target.id}`, input.mergeSha) });
      // Whatever started is closed whatever happened while it came up: `served` holds it first.
      served = { origin: '', close: serving.close, ended: serving.ended };
      served.origin = await serving.ready;
      input.log(`[e2e] served ${target.id} at ${served.origin}`);
    }
    // Every present case loads before any runs; one that does not parse fails as a failing step would.
    const loaded: { proof: string; caseFile: CaseFile }[] = [];
    for (const proof of proofs) {
      const name = proof.slice(4), file = `e2e/cases/${name}.json`;
      try { loaded.push({ proof, caseFile: name === featureMapCaseId ? featureMapCase(input.worktree) : await loadCase(input.worktree, file) }); }
      catch (error) { cases.push({ proof, case: name, executed: 0, failed: 1, failingStep: error instanceof Error ? error.message : String(error) }); }
    }
    if (loaded.length) {
      let report: E2eReport | null = null;
      // GY-2997: one confined session for every step invocation — the masks and the fresh /proc held
      // across them — so an agent leg's browser, opened by one invocation of its shared `--session`,
      // outlives it; the session's namespace ends when the run does. The host carries this trial's
      // credential-free environment: it is the namespace's PID 1, whose /proc/1/environ every child
      // can read.
      const steps = confinedSession(input.wrapper ?? [], input.env);
      const suite = projectCaseSuite(input.worktree, token, {
        cases: loaded.map(entry => entry.caseFile),
        // The cases come from the head itself, so they never read the install's secrets; agent-step screenshots stay in the trial's scratch, which the trial removes.
        // GY-2997: command and agent steps run under the same confinement as the serve and static build.
        select: () => true, hostEnvironment: input.env, withholdSecrets: true, artifactsDirectory: join(input.scratch, 'e2e-artifacts'), signal: AbortSignal.timeout(left()),
        processRunner: steps.run, versionPath: target.kind === 'command' ? undefined : target.versionPath,
        ...(input.relay?.hosts.length ? { lanes: [...defaultStepLanes(steps.run, input.env), ...input.relay.hosts.map(host => relayLane(input.relay!.directory, host.name, host.slots, input.log))] } : {}),
        // GY-3246: the budget above bounds the run; a release run's shared wait budget would leave a case late in a
        // whole catalog (the batch gate's diagnostics) seconds to wait for what it waits a minute for alone.
        waitUntil: Infinity,
        caseDeadline: input.caseDeadline,
        commandCache: input.commandCache,
        onProgress: input.log,
        report: value => { report = value; },
      });
      try { await suite.run(served.origin, null); } finally { await steps.close().catch(() => {}); }
      // A serve command that ended during the run left the endpoint to whatever answered after it, so no case counts.
      const ended = served.ended?.();
      if (ended) throw new Error(`${ended} while the cases ran`);
      const ran = report as E2eReport | null;
      for (const entry of loaded) {
        const outcome = ran?.cases.find((item: { id: string }) => item.id === entry.proof.slice(4));
        // GY-3267: the case's last screenshot rides the result whatever its verdict, so the item page shows the changed page.
        const screenshot = outcome && outcome.verdict !== 'unrun' ? await keptScreenshot(outcome) : undefined;
        const stepSummaries = outcome && outcome.verdict !== 'unrun' ? summarizeStepEvidence(outcome.attemptResults.at(-1)?.steps) : [];
        if (outcome?.attemptResults?.at(-1)?.hostFailure)
          cases.push({ proof: entry.proof, case: entry.proof.slice(4), executed: 0, failed: 1, hostFailure: true, failingStep: outcome.failingStep?.reason ?? 'the case could not start' });
        else if (outcome?.stoppedBy === budgetSpent)
          // GY-5786: the check's budget ran out before this case started. It failed nothing: the merge trial of this head runs it.
          cases.push({ proof: entry.proof, case: entry.proof.slice(4), executed: 0, failed: 0, deferred: true, failingStep: deferredStep });
        else if (!outcome || outcome.verdict === 'unrun')
          cases.push({ proof: entry.proof, case: entry.proof.slice(4), executed: 0, failed: 1, failingStep: neverRanStep(outcome?.stoppedBy) });
        else if (outcome.verdict === 'passed')
          cases.push({ proof: entry.proof, case: entry.proof.slice(4), executed: 1, failed: 0, target: served.origin, durationMs: outcome.durationMs, ...(screenshot ? { screenshot } : {}), ...(stepSummaries.length ? { steps: stepSummaries } : {}) });
        else if (outcome.verdict === 'flaky' && input.caseDeadline !== undefined) {
          // GY-5786: inside a Builder's budgeted check a case that failed and passed on its retry is set aside on its own as flaky, and the check passes.
          const step = outcome.failingStep, first = outcome.attemptResults.find(attempt => attempt.failingStep), output = step && first?.steps?.find(record => record.index === step.index)?.output;
          cases.push({ proof: entry.proof, case: entry.proof.slice(4), executed: 1, failed: 0, flaky: true, target: served.origin, durationMs: outcome.durationMs,
            failingStep: step ? `step ${step.index + 1} ${step.name}: ${step.reason}` : 'a step failed without naming one',
            ...(output?.length ? { output } : {}), ...(screenshot ? { screenshot } : {}), ...(stepSummaries.length ? { steps: stepSummaries } : {}) });
        }
        else {
          const step = outcome.failingStep, attempt = outcome.attemptResults.findLast(entry => entry.failingStep);
          const outputOf = (index: number) => attempt?.steps?.find(record => record.index === index)?.output;
          const output = step && outputOf(step.index);
          // GY-4908: a run that kept going names every failing step, each with the end of its output.
          const failingStep = attempt?.failures
            ? attempt.failures.map(failed => [`step ${failed.index + 1} ${failed.name}: ${failed.reason}`, ...(outputOf(failed.index) ?? []).slice(-10)].join('\n')).join('\n')
            : step ? `step ${step.index + 1} ${step.name}: ${step.reason}` : 'a step failed without naming one';
          const definition = entry.caseFile.definition, failedSteps = (attempt?.failures ?? (step ? [step] : [])).map(failed => {
            const ran = definition.steps[failed.index];
            return { index: failed.index, name: failed.name, files: ran?.kind === 'command' ? commandStepFiles(ran) : [] };
          });
          cases.push({ proof: entry.proof, case: entry.proof.slice(4), executed: 1, failed: 1, target: served.origin, durationMs: outcome.durationMs,
            failingStep, ...(step ? { failedStep: step } : {}), ...(failedSteps.length ? { failedSteps } : {}),
            ...(output?.length ? { output } : {}), ...(screenshot ? { screenshot } : {}), ...(stepSummaries.length ? { steps: stepSummaries } : {}) });
        }
      }
    }
    return cases;
  } catch (error) {
    // A head that could not be served or run is the merge's to fix: every pending case fails naming why.
    const why = error instanceof Error ? error.message : String(error);
    input.log(`the E2E cases could not run against the served head: ${why}`);
    const named = new Set(cases.map(entry => entry.proof));
    // GY-3343: a serve command that never served keeps its last lines in the result; its whole output is in the trial run directory.
    const serve = error instanceof ServeCommandError ? { failingStep: `${why}; its whole output is in the trial run directory as ${serveOutputName(target.id, input.mergeSha)}`, output: error.output } : { failingStep: why };
    for (const proof of proofs) if (!named.has(proof)) cases.push({ proof, case: proof.slice(4), executed: 0, failed: 1, ...serve });
    return cases;
  } finally {
    // GY-4929: the load and cores this step's container saw, numbers first so a long case list never cuts them off (a trial keeps 300 characters of a line).
    input.log(`[cpu] e2e: load ${Math.max(loadBefore, loadavg()[0] ?? 0).toFixed(1)} / ${availableParallelism()} cores (${proofs.map(proof => proof.slice(4)).join(', ')})`);
    await served?.close().catch(error => input.log(`the served head was not stopped cleanly: ${error instanceof Error ? error.message : String(error)}`));
  }
}

/**
 * GY-4947: a base reproduction placed on a build machine runs a commit of the base tip carrying the head's
 * e2e/ and tests/ (when it runs e2e cases) and edited proof files, so it needs no overlay on this machine.
 */
export async function reproductionCommit(input: { root: string; mergeSha: string; e2eFrom?: string; e2eProofs?: readonly string[]; candidateProofFiles?: readonly string[]; run?: ChildRun }): Promise<string> {
  const run = input.run ?? defaultChildRun, base = input.mergeSha, head = input.e2eFrom!;
  const git = (args: string[], env?: Record<string, string>) => Promise.resolve(run('git', ['-C', input.root, ...args], env ? { env: { ...process.env, ...env } } : undefined)).then(out => String(out).trim());
  const changed = async (paths: readonly string[], filter?: string) => paths.length ? (await git(['diff', '--name-only', ...(filter ? [`--diff-filter=${filter}`] : []), base, head, '--', ...paths])).split('\n').filter(Boolean) : [];
  const paths = [...new Set([...await changed(input.e2eProofs?.length ? ['e2e/', 'tests/'] : []), ...await changed(input.candidateProofFiles ?? [], 'M')])];
  if (!paths.length) return base;
  const scratch = await mkdtemp(join(tmpdir(), 'gy-reproduce-'));
  try {
    const index = { GIT_INDEX_FILE: join(scratch, 'index') };
    await git(['read-tree', base], index);
    await git(['reset', '-q', head, '--', ...paths], index);
    const tree = await git(['write-tree'], index), stamp = { GIT_AUTHOR_NAME: 'Mainworks', GIT_AUTHOR_EMAIL: 'mainworks@localhost', GIT_AUTHOR_DATE: '@0 +0000', GIT_COMMITTER_NAME: 'Mainworks', GIT_COMMITTER_EMAIL: 'mainworks@localhost', GIT_COMMITTER_DATE: '@0 +0000' };
    return await git(['commit-tree', tree, '-p', base, '-m', `base ${base.slice(0, 12)} with the tests of ${head.slice(0, 12)}`], stamp);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
