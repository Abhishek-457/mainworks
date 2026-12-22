import { randomUUID } from 'node:crypto';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describeStep, type CaseFile, type E2eStep } from './case.js';
import { type RepositoryPolicy } from '../model/repository-policy.js';
import { E2eHostError, installSecretsDirectory, loadSecrets, redact, redactValues, runAgentStep, runCommandStep, runProcess, stepEnvironment, unansweredCommandStep, type CompareJudge, type ProcessRunner, type StepRecord } from './steps.js';
import { HostBusyError, HostDroppedError, isLoadTestFile, runShardsOnHosts, type HostReading, type PlacedHost } from '../shard-placement.js';
import { pendingUnder } from './verdict.js';
export { applicationSuspendedCases, collectStepScreenshots, e2eSuite, importedRunVerdict, recordRuns, releaseVerdict, summarize, summarizeStepEvidence, type FlakyAcceptance, type ImportedBlockingCase } from './verdict.js';

/**
 * E2E case runner (GY-1351, GY-1378, GY-1536): runs repository cases against one target URL with
 * per-step timeouts and optional retries, judges release and imported verdicts, and records each
 * attempt against its registered scenario revision.
 */
const defaultStepTimeoutMs = 30_000;

export interface E2eLauncher { launch(options: { headless: boolean }): Promise<E2eBrowser> }
interface E2eBrowser { newPage(): Promise<E2ePage>; close(): Promise<void> }
interface E2eLocator {
  first(): E2eLocator;
  click(options: { timeout: number }): Promise<void>;
  fill(value: string, options: { timeout: number }): Promise<void>;
  waitFor(options: { state: 'visible'; timeout: number }): Promise<void>;
}
export interface E2ePage {
  on(event: 'pageerror', listener: (error: Error) => void): unknown;
  goto(url: string, options: { waitUntil: 'load'; timeout: number }): Promise<unknown>;
  getByLabel(text: string): E2eLocator;
  getByRole(role: string, options: { name: string; exact: boolean }): E2eLocator;
  getByText(text: string, options: { exact: boolean }): E2eLocator;
  close(): Promise<void>;
}

export interface FailingStep { index: number; name: string; reason: string }
export type CaseVerdict = 'passed' | 'failed' | 'flaky' | 'unrun';
export interface AttemptResult {
  attempt: number; outcome: 'pass' | 'fail'; durationMs: number; executed: number; failingStep: FailingStep | null;
  hostFailure?: boolean; steps?: StepRecord[];
  /** GY-4908: every failing step, when the run keeps going past the first (a Builder's `check trial`). */
  failures?: FailingStep[];
}
export interface CaseOutcome {
  id: string; title: string; file: string;
  outcome: 'pass' | 'fail' | null;
  verdict: CaseVerdict; required: boolean;
  stoppedBy?: string;
  durationMs: number; attempts: number;
  attemptResults: AttemptResult[];
  executed: number;
  failingStep: FailingStep | null;
  pending?: true;
  recorded?: { revision: number } | { error: string };
}
export interface E2eReport {
  runId: string; url: string; environment: string; sha: string | null; startedAt: string; finishedAt: string;
  passed: number; failed: number; flaky?: number; unrun?: number; cases: CaseOutcome[];
  /** GY-5786: total defined steps vs distinct commands across all selected cases in a Builder check. */
  steps?: { defined: number; distinct: number };
  pendingOutcomes?: RepositoryPolicy['e2e']['pendingOutcomes'];
  suspendedDeliveries?: { cases: string[]; merger: string; repositoryWired: boolean };
  suspendedPreviews?: { cases: string[] };
  deliveryProbe?: 'unreadable';
  created?: CreatedWork[];
}

interface CreatedWork { id: string; key: string | null; case: string }
/** GY-4951: where a case's concurrent command steps run: a machine's process runner, how many steps it takes at once, and its host reading for shard placement. */
export interface StepLane { name: string; slots: number; run: ProcessRunner; reading?: HostReading;
  /** GY-5035: the far side kills each command at its own timeout and always answers, so the runner adds no bound that would count the wait before the command starts. */
  bounded?: true }
/** One lane on this machine, a step slot for every four free cores (cores less the load) with per-step worker concurrency capped to share cores cleanly; MAINWORKS_E2E_SERIAL=1 runs every step alone, as before GY-4951. */
export const defaultStepLanes = (run: ProcessRunner, environment: NodeJS.ProcessEnv = process.env, cores = availableParallelism(), load = loadavg()[0] ?? 0): StepLane[] => {
  const slots = environment[serialStepsVariable] === '1' ? 1 : Math.max(1, Math.floor((cores - load) / 4));
  const perStep = Math.max(1, Math.floor(cores / slots));
  const bounded: ProcessRunner = slots === 1 ? run : (command, args, opts) => run(command, args, { ...opts, env: { VITEST_MAX_WORKERS: String(perStep), ...opts.env } });
  return [{ name: 'here', slots, run: bounded }];
};
/** A relayed step's request line: the trial outside the container runs DIRECTORY/ID.json on build machine NAME and answers in DIRECTORY/ID.out.json. */
export const laneRequest = /^\[e2e-lane\] (\S+) ([\w-]+)$/;
export interface LaneAnswer { code?: number | null; output?: string; timedOut?: boolean; dropped?: string; busy?: boolean }
/** GY-4951: a build machine's lane seen from inside the trial container: each step goes out as a request line and comes back as the trial's answer file. */
export const relayLane = (directory: string, name: string, slots: number, log: (line: string) => void, pollMs = 250): StepLane => ({
  name, slots: Math.max(1, slots), bounded: true,
  run: async (command, _args, options) => {
    const id = randomUUID(), answer = join(directory, `${id}.out.json`);
    await writeFile(join(directory, `${id}.json`), JSON.stringify({ command, timeoutMs: options.timeoutMs }));
    log(`[e2e-lane] ${name} ${id}`);
    for (;;) {
      const text = await readFile(answer, 'utf8').catch(() => null);
      if (text !== null) {
        const ended = JSON.parse(text) as LaneAnswer;
        if (ended.busy) throw new HostBusyError(name);
        if (ended.dropped !== undefined) throw new HostDroppedError(name, ended.dropped);
        return { code: ended.code ?? null, output: ended.output ?? '', timedOut: ended.timedOut === true };
      }
      if (options.signal?.aborted) return { code: null, output: '', timedOut: false };
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  },
});
/** The trial's side of a relayed step: run the request on the build machine and write its answer where the lane reads it. */
export async function answerLaneRequest(directory: string, id: string, step: (command: string, timeoutMs: number) => Promise<LaneAnswer>): Promise<void> {
  let ended: LaneAnswer;
  try { const { command, timeoutMs } = JSON.parse(await readFile(join(directory, `${id}.json`), 'utf8')) as { command: string; timeoutMs: number }; ended = await step(command, timeoutMs); }
  catch (error) { ended = error instanceof HostBusyError ? { busy: true } : { dropped: error instanceof Error ? error.message : String(error) }; }
  await writeFile(join(directory, `${id}.tmp`), JSON.stringify(ended));
  await rename(join(directory, `${id}.tmp`), join(directory, `${id}.out.json`));
}
export const serialStepsVariable = 'MAINWORKS_E2E_SERIAL';
// GY-5715: a step running one of the head's scripts (a seed or serve-record script) works on this host's serve
// through its .mainworks/e2e-serve-PORT.json, which a build machine's checkout lacks, so it keeps its order here.
const orderedStep = (step: E2eStep) => step.kind !== 'command' || step.serial === true || step.slotBound === true || /\{\{/.test(step.run) || /\bTARGET_URL\b/.test(step.run) || /\bscripts\//.test(step.run);
/** The test files a command step runs, as its command names them. */
export const commandStepFiles = (step: Extract<E2eStep, { kind: 'command' }>) => [...step.run.matchAll(/(?:tests|browser-tests)\/[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?/g)].map(match => match[0]);
/** GY-5471: a step that names anything under browser-tests/ (a spec file, or the directory a case runs whole), Playwright or Chromium, launches a browser. */
const browserStep = (step: Extract<E2eStep, { kind: 'command' }>) => /\bbrowser-tests\/|\bplaywright\b|\bchromium\b/.test(step.run);
export interface RunOptions {
  url: string; token: string; environment?: string; runId?: string;
  stepTimeoutMs?: number; retries?: number;
  waitPollMs?: number; maxWaitSeconds?: number;
  waitUntil?: number;
  sleep?: (ms: number) => Promise<void>;
  stopOnRequiredFailure?: boolean;
  pendingCases?: readonly string[];
  policy?: RepositoryPolicy;
  fetcher?: typeof fetch; launcher?: E2eLauncher; now?: () => number;
  root?: string;
  secretsDirectory?: string;
  withholdSecrets?: boolean;
  artifactsDirectory?: string;
  baselineUrl?: string;
  judge?: CompareJudge;
  hostEnvironment?: NodeJS.ProcessEnv; processRunner?: ProcessRunner;
  /** GY-4951: the lanes command steps run on; one on this machine by default. */
  lanes?: readonly StepLane[];
  signal?: AbortSignal;
  /**
   * GY-5786: a Builder's budgeted check. No case starts after this epoch time: the case running finishes, and each case left is
   * `unrun`, stopped by `budgetSpent`. A case that passes on its retry is flaky even when the target reports no commit, because
   * the check serves the head it runs itself; a release run keeps requiring the commit, since its target may have changed.
   */
  caseDeadline?: number;
  /** GY-5786: shared across groups of one Builder check so identical independent command steps run once. */
  commandCache?: CommandCache;
  versionPath?: string;
  onProgress?: (line: string) => void;
}

const cancelledRun = 'cancelled';
/** GY-5786: what stopped a run whose budget ran out between two cases; no case failed. */
export const budgetSpent = 'the budget ran out';
/** A step the run's cancel stopped or kept from starting (GY-5300): in a trial, its budget ran out. */
export const cancelledStep = 'the run was cancelled';
const cancellable = (fetcher: typeof fetch, signal: AbortSignal): typeof fetch =>
  (input, init) => fetcher(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });

const fullSha = (...values: unknown[]): string | null =>
  values.map(value => typeof value === 'string' ? value.toLowerCase() : '').find(sha => /^[0-9a-f]{40}$/.test(sha)) ?? null;

/** The commit the target reports serving — at its declared version path, else at /healthz — or null when unreported. */
async function readServed(url: string, fetcher: typeof fetch, timeoutMs: number, versionPath?: string) {
  if (versionPath) {
    try {
      const response = await fetcher(new URL(versionPath, url), { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) {
        const text = await response.text();
        let body: any = null;
        try { body = JSON.parse(text); } catch { /* plain text */ }
        const sha = fullSha(text.trim(), body?.commit, body?.revision, body?.sha, body?.version);
        if (sha) return sha;
      }
    } catch { /* /healthz is read next */ }
  }
  try {
    const response = await fetcher(new URL('/healthz', url), { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const health: any = await response.json();
    return fullSha(health?.commit, health?.revision);
  } catch { return null; }
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 900);
const redactedMessage = (error: unknown, secrets: Record<string, string>) => message(redact(error instanceof Error ? error.message : String(error), secrets));

function valueAt(value: unknown, path: string): unknown {
  if (!path) return value;
  return path.split('.').reduce<unknown>((current, key) => current !== null && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined, value);
}
const matches = (actual: unknown, expected: unknown): boolean => expected !== null && typeof expected === 'object' && !Array.isArray(expected)
  ? actual !== null && typeof actual === 'object' && Object.entries(expected).every(([key, value]) => matches((actual as Record<string, unknown>)[key], value))
  : JSON.stringify(actual) === JSON.stringify(expected);
const typeOf = (value: unknown) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

/** Every `{{name}}` or `{{secret:NAME}}` in a value replaced from `vars`; an unknown name fails the step. */
export function substitute<T>(value: T, vars: Record<string, string>): T {
  if (typeof value === 'string') return value.replace(/\{\{\s*((?:secret:)?[a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g, (_, name) => {
    if (!(name in vars)) throw new Error(name.startsWith('secret:') ? `{{${name}}} is not declared: add ${name.slice('secret:'.length)} to the case's secrets` : `{{${name}}} is not set: no earlier step saved it`);
    return vars[name];
  }) as T;
  if (Array.isArray(value)) return value.map(entry => substitute(entry, vars)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substitute(entry, vars)])) as T;
  return value;
}

const unsetAt = (body: unknown, path: string) => {
  const keys = path.split('.');
  for (let length = keys.length - 1; length >= 0; length--) {
    const parent = keys.slice(0, length).join('.'), value = valueAt(body, parent);
    if (value !== undefined) return `unset (${parent || '(body)'} is ${JSON.stringify(value)?.slice(0, 200)})`;
  }
  return 'unset (the answer has no body)';
};

function checkAnswer(step: Extract<E2eStep, { kind: 'http' }>, status: number, body: unknown, text: string): string | null {
  if (status !== step.status) return `expected status ${step.status}, got ${status}${text ? `: ${text.slice(0, 200)}` : ''}`;
  for (const check of step.expect) {
    const actual = valueAt(body, check.path), at = check.path || '(body)';
    if ('equals' in check && !matches(actual, check.equals)) return `${at} is ${JSON.stringify(actual)?.slice(0, 200)}, expected ${JSON.stringify(check.equals)}`;
    if (check.exists !== undefined && (actual !== undefined) !== check.exists) return `${at} ${check.exists ? 'is missing' : 'is present'}`;
    if (check.type && typeOf(actual) !== check.type) return `${at} is ${actual === undefined ? unsetAt(body, check.path) : typeOf(actual)}, expected ${check.type}`;
    if ('includes' in check) {
      const found = Array.isArray(actual) ? actual.some(entry => matches(entry, check.includes)) : typeof actual === 'string' && typeof check.includes === 'string' && actual.includes(check.includes);
      if (!found) return `${at} does not include ${JSON.stringify(check.includes)}`;
    }
  }
  return null;
}

/** `path` resolved on the target, refused when it leaves the target's origin (GY-1718). */
const onTarget = (path: string, url: string) => {
  const resolved = new URL(path, url);
  if (resolved.origin !== new URL(url).origin) throw new Error(`the path ${path} leaves the target ${new URL(url).origin}`);
  return resolved;
};

class StepTimeoutError extends Error {}
const withTimeout = <T>(work: Promise<T>, ms: number, what: string) => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new StepTimeoutError(`${what} did not finish within ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
};

const createdWork = (parsed: unknown): { id: string; key: string | null } | null => {
  const body = parsed as Record<string, unknown> | null;
  return body && typeof body === 'object' && typeof body.id === 'string' ? { id: body.id, key: typeof body.key === 'string' ? body.key : null } : null;
};

interface CaseContext {
  url: string; vars: Record<string, string>; timeoutMs: number; pollMs: number; maxWaitSeconds: number; waitUntil: number; waitBudgetMs: number;
  now: () => number; sleep: (ms: number) => Promise<void>; fetcher: typeof fetch; page: () => Promise<E2ePage>; pageErrors: string[];
  idempotency: (index: number) => string; created: (item: { id: string; key: string | null }) => void; secrets: Record<string, string>;
  general: { root: string; env: Record<string, string>; run: ProcessRunner; artifacts: string; session: (index: number) => string; signal?: AbortSignal; judge?: CompareJudge; onOutput?: (text: string) => void };
}

const timeoutOf = (step: E2eStep, context: Pick<CaseContext, 'timeoutMs' | 'maxWaitSeconds' | 'waitUntil' | 'now'>) => step.kind === 'command' || step.kind === 'agent' ? step.timeoutSeconds * 1000
  : step.kind === 'http' && step.waitSeconds ? waitMs(step.waitSeconds, context) + context.timeoutMs : context.timeoutMs;
const waitMs = (waitSeconds: number, context: Pick<CaseContext, 'maxWaitSeconds' | 'waitUntil' | 'now'>) =>
  Math.max(0, Math.min(Math.min(waitSeconds, context.maxWaitSeconds) * 1000, context.waitUntil - context.now()));
const httpWaitPollMs = 5_000;

async function runStep(step: E2eStep, index: number, context: CaseContext): Promise<Omit<StepRecord, 'index' | 'name'> | void> {
  if (step.kind === 'command' || step.kind === 'agent') {
    const general = { url: context.url, secrets: context.secrets, ...context.general, session: context.general.session(index) };
    const { record, reason } = step.kind === 'command' ? await runCommandStep(substitute(step, context.vars), general) : await runAgentStep(substitute(step, context.vars), general);
    if (reason) throw Object.assign(new Error(reason), { record });
    return record;
  }
  if (step.kind === 'http') {
    const path = substitute(step.path, context.vars);
    const body = step.body === undefined ? undefined : JSON.stringify(substitute(step.body, context.vars));
    const target = onTarget(path, context.url);
    const waitSeconds = Math.min(step.waitSeconds ?? 0, context.maxWaitSeconds), allowed = waitMs(step.waitSeconds ?? 0, context), deadline = context.now() + allowed;
    const waited = !waitSeconds ? '' : allowed < waitSeconds * 1000 ? ` (still, after waiting ${Math.round(allowed / 1000)} s, all that remained of case ${context.vars.case}'s ${Math.round(context.waitBudgetMs / 1000)} s wait budget for this attempt)` : ` (still, after waiting ${waitSeconds} s)`;
    let parsed: unknown = undefined;
    for (;;) {
      const response = await context.fetcher(target, { method: step.method, signal: AbortSignal.timeout(context.timeoutMs),
        headers: { Authorization: `Bearer ${context.vars.token}`, 'Content-Type': 'application/json', ...(step.method === 'POST' ? { 'Idempotency-Key': context.idempotency(index) } : {}) }, body });
      const text = await response.text();
      parsed = undefined;
      try { parsed = text ? JSON.parse(text) : undefined; } catch { /* a non-JSON answer passes only checks that need no body */ }
      const failure = checkAnswer(substitute(step, context.vars), response.status, parsed, text);
      if (!failure) break;
      if (context.now() + context.pollMs > deadline) throw new Error(`${failure}${waited}`);
      await context.sleep(context.pollMs);
    }
    const created = step.method === 'POST' && target.pathname === '/api/work' ? createdWork(parsed) : null;
    if (created) context.created(created);
    for (const [name, at] of Object.entries(step.save ?? {})) {
      const value = valueAt(parsed, at);
      if (value === undefined || value === null || typeof value === 'object') throw new Error(`could not save ${name}: ${at || '(body)'} is ${JSON.stringify(value) ?? 'missing'}`);
      context.vars[name] = String(value);
    }
    return;
  }
  const page = await context.page();
  const before = context.pageErrors.length, timeout = context.timeoutMs;
  const text = step.text === undefined ? '' : substitute(step.text, context.vars), exact = step.exact ?? true;
  const target = () => step.role ? page.getByRole(step.role, { name: text, exact }).first() : page.getByText(text, { exact }).first();
  if (step.action === 'open') await page.goto(onTarget(substitute(step.path!, context.vars), context.url).toString(), { waitUntil: 'load', timeout });
  else if (step.action === 'fill') await page.getByLabel(substitute(step.label!, context.vars)).first().fill(substitute(step.value!, context.vars), { timeout });
  else if (step.action === 'click') await target().click({ timeout });
  else await target().waitFor({ state: 'visible', timeout });
  if (context.pageErrors.length > before) throw new Error(`page error: ${context.pageErrors[before]}`);
}

/** GY-5786: command key for cross-case deduplication in a Builder check; ordered/stateful steps (serial, slotBound, case variables, TARGET_URL, scripts/) are never merged. */
const dedupeKey = (step: E2eStep) => step.kind === 'command' && !orderedStep(step) ? step.run.trim() : null;
type CachedCommandResult = { record?: Omit<StepRecord, 'index' | 'name'>; error?: { reason: string; hostFailure: boolean; record?: Omit<StepRecord, 'index' | 'name'> }; confirmed?: boolean; owner?: symbol; retry?: true };
export type CommandCache = Map<string, Promise<CachedCommandResult>>;
/** GY-5786: count defined and distinct steps across selected cases (identical independent command steps count once). */
export function countCaseSteps(cases: readonly CaseFile[]): { defined: number; distinct: number } {
  let defined = 0, distinct = 0;
  const seen = new Set<string>();
  for (const entry of cases) {
    for (const step of entry.definition.steps) {
      defined++;
      const key = dedupeKey(step);
      if (!key || !seen.has(key)) { distinct++; if (key) seen.add(key); }
    }
  }
  return { defined, distinct };
}

/** Run one case once: declared secrets first, then steps in order, stopping at the first failure unless the environment keeps going. */
async function attemptCase(entry: CaseFile, options: Required<Pick<RunOptions, 'url' | 'token' | 'stepTimeoutMs' | 'root' | 'artifactsDirectory' | 'hostEnvironment' | 'processRunner'>> & { runId: string; attempt: number; fetcher: typeof fetch; launcher: () => Promise<E2eLauncher>; secretsDirectory: () => string; signal?: AbortSignal; withholdSecrets?: boolean; waitPollMs?: number; maxWaitSeconds?: number; waitUntil?: number; waitBudgetMs?: number; now: () => number; sleep: (ms: number) => Promise<void>; created: (item: { id: string; key: string | null }) => void; baselineUrl?: string; judge?: CompareJudge; onProgress?: (line: string) => void; lanes?: readonly StepLane[]; commandCache?: CommandCache; confirmFailure?: boolean }) {
  const { definition } = entry;
  const steps: StepRecord[] = [];
  let secrets: Record<string, string>;
  try {
    if (options.withholdSecrets && definition.secrets.length) throw new Error(`declared secret ${definition.secrets[0]} is withheld: this run never reads the install's secrets`);
    secrets = await loadSecrets(definition.secrets, definition.target, options.secretsDirectory);
  }
  catch (error) { return { executed: 0, failingStep: { index: 0, name: 'declared secrets', reason: message(error) }, steps }; }
  const vars: Record<string, string> = { token: options.token, run: `${options.runId}-${options.attempt}`, case: definition.id, ...Object.fromEntries(Object.entries(secrets).map(([name, value]) => [`secret:${name}`, value])) };
  const pageErrors: string[] = [];
  let browser: E2eBrowser | null = null, page: E2ePage | null = null;
  const session = (index: number) => `mainworks-e2e-${options.runId}-${definition.id}-${options.attempt}-${index + 1}`.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 120);
  const context: CaseContext = { url: options.url, vars, timeoutMs: options.stepTimeoutMs, pollMs: options.waitPollMs ?? httpWaitPollMs, maxWaitSeconds: options.maxWaitSeconds ?? Infinity, waitUntil: options.waitUntil ?? Infinity, waitBudgetMs: options.waitBudgetMs ?? Infinity, now: options.now, sleep: options.sleep, fetcher: options.fetcher, pageErrors, secrets, created: options.created,
    general: { root: options.root, env: stepEnvironment(options.url, secrets, options.hostEnvironment, options.baselineUrl), run: options.processRunner, artifacts: options.artifactsDirectory, session, signal: options.signal, judge: options.judge },
    idempotency: index => `e2e:${definition.id}:${options.runId}:${options.attempt}:${index}`,
    page: async () => {
      if (!page) {
        if (options.signal?.aborted) throw new Error(cancelledStep);
        try {
          browser = await (await options.launcher()).launch({ headless: true });
          page = await browser.newPage();
        } catch (error) { throw new E2eHostError(`the browser could not start: ${message(error)}`); }
        page.on('pageerror', error => pageErrors.push(message(error)));
      }
      return page;
    } };
  let executed = 0, failingStep: FailingStep | null = null, hostFailure = false, confirmedFailures = 0;
  // GY-4908: a Builder's trial check runs every step and names each that failed, as does a batch gate trial (GY-5608); every other run stops at the first.
  const keepGoing = options.hostEnvironment[keepGoingVariable] === '1', failures: FailingStep[] = [];
  const name = (step: E2eStep) => { let ran = step; try { ran = substitute(step, vars); } catch { /* the failure names the missing value */ } return describeStep(redactValues(ran, secrets)); };
  const closeOnCancel = () => { if (browser) (browser as E2eBrowser).close().catch(() => {}); };
  options.signal?.addEventListener('abort', closeOnCancel, { once: true });
  // GY-4951: hand independent command steps to runShardsOnHosts across this machine and any ready build machine;
  // http/browser/agent steps, saved-variable, TARGET_URL or head-script steps, and serial/slotBound steps keep their order.
  const lanes = options.lanes ?? defaultStepLanes(options.processRunner, options.hostEnvironment);
  const placed: PlacedHost<StepLane>[] = lanes.map(lane => ({
    name: lane.name, room: Math.max(1, lane.slots),
    reading: lane.reading ?? { name: lane.name, cores: Math.max(1, lane.slots), busy: 0, steal: 0, celsius: null, limit: 100, away: false },
    remote: lane,
  }));
  const counted = new Set<number>(), attemptOwner = Symbol('attempt');
  const runOne = async (index: number, step: E2eStep, run: ProcessRunner, bounded = false) => {
    const cacheKey = options.commandCache ? dedupeKey(step) : null;
    if (cacheKey) {
      const existing = options.commandCache!.get(cacheKey);
      if (existing) {
        const cached = await existing;
        // Reuse a passed command, a confirmed failure from an earlier case, or an in-flight failure from this same attempt; unconfirmed failures from an earlier attempt re-run fresh on retry.
        if (!cached.retry && (!cached.error || cached.confirmed || cached.owner === attemptOwner)) {
          if (cached.error) {
            steps.push(cached.error.record ? { index, name: name(step), ...cached.error.record } : { index, name: name(step), kind: step.kind, outcome: 'fail', output: [cached.error.reason] });
            failures.push({ index, name: name(step), reason: cached.error.reason });
            if (cached.confirmed) confirmedFailures++;
            hostFailure ||= cached.error.hostFailure;
          } else {
            steps.push(cached.record ? { index, name: name(step), ...cached.record } : { index, name: name(step), kind: step.kind, outcome: 'pass', output: [] });
          }
          return;
        }
      }
    }
    let settle!: (value: CachedCommandResult) => void;
    const inflight = cacheKey ? new Promise<CachedCommandResult>(resolve => { settle = resolve; }) : null;
    if (cacheKey && inflight) options.commandCache!.set(cacheKey, inflight);
    const releaseCache = (value: CachedCommandResult, keep: boolean) => {
      if (!cacheKey || !inflight) return;
      if (!keep && options.commandCache!.get(cacheKey) === inflight) options.commandCache!.delete(cacheKey);
      settle(value);
    };
    const stepBudgetMs = timeoutOf(step, context);
    // A process killed at its timeout can still hold its pipes open (its test files run in their own process groups),
    // so the step never settles; keep what it printed so the timeout below still names how far it got.
    let printed = '';
    const onOutput = (text: string) => { printed = (printed + text).slice(-1_000_000); };
    const stepContext = { ...context, general: { ...context.general, run, onOutput } };
    try {
      const record = await (bounded ? runStep(step, index, stepContext) : withTimeout(runStep(step, index, stepContext), stepBudgetMs + 1_000, `step ${index + 1}`));
      steps.push(record ? { index, name: name(step), ...record } : { index, name: name(step), kind: step.kind, outcome: 'pass', output: [] });
      releaseCache({ record: record ?? undefined }, !options.signal?.aborted);
    } catch (error) {
      if (error instanceof HostBusyError || error instanceof HostDroppedError) { releaseCache({ retry: true }, false); throw error; }
      const unanswered = error instanceof StepTimeoutError && step.kind === 'command' && printed ? unansweredCommandStep(step, printed, secrets) : null;
      const record = unanswered?.record ?? (error as { record?: Omit<StepRecord, 'index' | 'name'> }).record;
      // GY-5300: the run's cancel (its budget) killed the step's process group: the run's time ran out, not the step.
      const reason = options.signal?.aborted ? cancelledStep : record ? redact(`${error instanceof Error ? error.message : String(error)}${unanswered ? `; ${unanswered.reason}` : ''}`, secrets).slice(0, 2400) : redactedMessage(error, secrets);
      steps.push(record ? { index, name: name(step), ...record } : { index, name: name(step), kind: step.kind, outcome: 'fail', output: [reason] });
      const failed = { index, name: name(step), reason };
      const isHost = error instanceof E2eHostError;
      failures.push(failed); hostFailure ||= isHost;
      const confirmed = Boolean(options.confirmFailure);
      if (options.signal?.aborted) releaseCache({ retry: true }, false);
      else releaseCache({ error: { reason, hostFailure: isHost, record }, confirmed, owner: attemptOwner }, true);
    }
  };
  const stopped = () => hostFailure || (!keepGoing && failures.length > 0);
  const serialOnly = placed.length === 1 && placed[0]!.room <= 1;
  try {
    for (let cursor = 0; cursor < definition.steps.length; ) {
      if (stopped()) break;
      const step = definition.steps[cursor]!;
      if (serialOnly || orderedStep(step)) {
        if (options.signal?.aborted) { failures.push({ index: cursor, name: name(step), reason: cancelledStep }); break; }
        executed++;
        options.onProgress?.(`[e2e] ${definition.id} step ${cursor + 1}/${definition.steps.length} (${Math.ceil(timeoutOf(step, context) / 1000)}s): ${name(step)}`);
        await runOne(cursor, step, context.general.run);
        cursor++;
        continue;
      }
      const batch: { index: number; step: Extract<E2eStep, { kind: 'command' }> }[] = [];
      while (cursor < definition.steps.length && !orderedStep(definition.steps[cursor]!)) {
        batch.push({ index: cursor, step: definition.steps[cursor] as Extract<E2eStep, { kind: 'command' }> });
        cursor++;
      }
      if (batch.length === 1 && placed.length === 1) {
        const only = batch[0]!;
        if (options.signal?.aborted) { failures.push({ index: only.index, name: name(only.step), reason: cancelledStep }); break; }
        executed++;
        options.onProgress?.(`[e2e] ${definition.id} step ${only.index + 1}/${definition.steps.length} (${Math.ceil(timeoutOf(only.step, context) / 1000)}s): ${name(only.step)}`);
        await runOne(only.index, only.step, context.general.run);
        continue;
      }
      await runShardsOnHosts({
        // Smoke steps use every machine at once, this one included (GY-4951).
        count: batch.length, hosts: placed, breadth: 1, shareLead: true, stopped: () => stopped() || Boolean(options.signal?.aborted),
        load: batch.map(item => commandStepFiles(item.step).some(isLoadTestFile)),
        browser: batch.map(item => browserStep(item.step)),
        run: async (host, pos) => {
          const item = batch[pos]!;
          if (options.signal?.aborted) { failures.push({ index: item.index, name: name(item.step), reason: cancelledStep }); return; }
          if (!counted.has(item.index)) { counted.add(item.index); executed++; }
          options.onProgress?.(`[e2e] ${definition.id} step ${item.index + 1}/${definition.steps.length} (${Math.ceil(timeoutOf(item.step, context) / 1000)}s): ${name(item.step)}`);
          await runOne(item.index, item.step, host.remote!.run, host.remote!.bounded);
        },
      });
    }
    failures.sort((a, b) => a.index - b.index);
    steps.sort((a, b) => a.index - b.index);
    failingStep = failures[0] ?? null;
  } finally {
    options.onProgress?.(`[e2e] ${definition.id} done`);
    options.signal?.removeEventListener('abort', closeOnCancel);
    if (browser) await (browser as E2eBrowser).close().catch(() => {});
  }
  return { executed, failingStep, steps, ...(hostFailure ? { hostFailure } : {}), ...(keepGoing && failures.length ? { failures } : {}), ...(failures.length > 0 && confirmedFailures === failures.length ? { allConfirmedFailures: true } : {}) };
}
/** GY-4908: set to 1 in a run's environment, a case keeps running after a failing step. */
export const keepGoingVariable = 'MAINWORKS_E2E_KEEP_GOING';

/** Run the selected cases sequentially against `url` and report each outcome. */
export async function runCases(cases: readonly CaseFile[], options: RunOptions): Promise<E2eReport> {
  const now = options.now ?? Date.now, sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))), signal = options.signal, fetcher = signal ? cancellable(options.fetcher ?? fetch, signal) : options.fetcher ?? fetch;
  const runId = options.runId ?? randomUUID(), retries = options.retries ?? 0, stepTimeoutMs = options.stepTimeoutMs ?? defaultStepTimeoutMs;
  const pendingCases = pendingUnder(options.pendingCases ?? [], options.policy);
  const root = options.root ?? process.cwd();
  let secretsDirectory = options.secretsDirectory;
  const general = { root, artifactsDirectory: options.artifactsDirectory ?? join(tmpdir(), `mainworks-e2e-${runId}`), hostEnvironment: options.hostEnvironment ?? process.env, processRunner: options.processRunner ?? runProcess,
    secretsDirectory: () => secretsDirectory ??= installSecretsDirectory(root) };
  let launcher: E2eLauncher | undefined = options.launcher;
  const launch = async () => launcher ??= (await import('@playwright/test')).chromium as unknown as E2eLauncher;
  const startedAt = new Date(now()).toISOString();
  const sha = await readServed(options.url, fetcher, stepTimeoutMs, options.versionPath);
  const outcomes: CaseOutcome[] = [], created: CreatedWork[] = [];
  // GY-5786: a Builder check runs each identical command step once across all selected cases and reports defined vs distinct step counts.
  const stepCounts = options.caseDeadline !== undefined ? countCaseSteps(cases) : undefined;
  const commandCache = options.commandCache ?? (options.caseDeadline !== undefined ? new Map<string, Promise<CachedCommandResult>>() : undefined);
  if (stepCounts) options.onProgress?.(`[e2e] steps: ${stepCounts.defined} defined, ${stepCounts.distinct} distinct`);
  let stoppedBy: string | null = null;
  let waitLeft = (options.waitUntil ?? Infinity) - now(), waitingLeft = cases.filter(entry => !pendingCases.includes(entry.definition.id)).length;
  for (const entry of cases) {
    const { id, title, required } = entry.definition;
    if (!stoppedBy && signal?.aborted) stoppedBy = cancelledRun;
    // GY-5786: a budgeted run starts no case once its budget is spent; the case that was running has finished by itself.
    if (!stoppedBy && options.caseDeadline !== undefined && now() >= options.caseDeadline) stoppedBy = budgetSpent;
    if (stoppedBy) { outcomes.push({ id, title, file: entry.file, outcome: null, verdict: 'unrun', required, stoppedBy, durationMs: 0, attempts: 0, attemptResults: [], executed: 0, failingStep: null }); continue; }
    const started = now(), waits = !pendingCases.includes(id), waitBudgetMs = waits ? waitLeft / Math.max(1, waitingLeft) : 0;
    const attemptResults: AttemptResult[] = [];
    let allConfirmedFailures = false;
    do {
      const began = now(), attemptBudgetMs = Math.max(0, started + waitBudgetMs - began) / (retries + 1 - attemptResults.length);
      const { allConfirmedFailures: confirmed, ...result } = await attemptCase(entry, { url: options.url, token: options.token, stepTimeoutMs, runId, attempt: attemptResults.length + 1, fetcher, launcher: launch, signal, withholdSecrets: options.withholdSecrets, waitPollMs: options.waitPollMs, created: item => created.push({ ...item, case: id }), baselineUrl: options.baselineUrl, judge: options.judge, onProgress: options.onProgress, lanes: options.lanes,
        commandCache, confirmFailure: attemptResults.length >= retries,
        maxWaitSeconds: pendingCases.includes(id) ? 0 : options.maxWaitSeconds, waitUntil: began + attemptBudgetMs, waitBudgetMs: attemptBudgetMs, now, sleep, ...general });
      allConfirmedFailures = Boolean(confirmed);
      attemptResults.push({ attempt: attemptResults.length + 1, outcome: result.failingStep ? 'fail' : 'pass', durationMs: Math.max(0, now() - began), ...result });
    } while (attemptResults.at(-1)!.outcome === 'fail' && !allConfirmedFailures && attemptResults.length <= retries && !signal?.aborted);
    const last = attemptResults.at(-1)!;
    const verdict: CaseVerdict = last.outcome === 'fail' || (attemptResults.length > 1 && !sha && options.caseDeadline === undefined) ? 'failed' : attemptResults.length > 1 ? 'flaky' : 'passed';
    const pending = required && pendingCases.includes(id) && (verdict === 'failed' || verdict === 'flaky');
    const durationMs = attemptResults.reduce((total, attempt) => total + attempt.durationMs, 0);
    outcomes.push({ id, title, file: entry.file, outcome: last.outcome, verdict, required, durationMs, attempts: attemptResults.length, attemptResults,
      executed: last.executed, failingStep: last.failingStep ?? attemptResults.find(attempt => attempt.failingStep)?.failingStep ?? null, ...(pending ? { pending: true } : {}) });
    if (waits) { waitLeft -= Math.min(now() - started, waitBudgetMs); waitingLeft--; }
    if (verdict === 'failed' && required && options.stopOnRequiredFailure && !pendingCases.includes(id)) stoppedBy = id;
  }
  const tally = (verdict: CaseVerdict) => outcomes.filter(outcome => outcome.verdict === verdict).length;
  return { runId, url: options.url, environment: options.environment ?? new URL(options.url).host, sha, startedAt, finishedAt: new Date(now()).toISOString(),
    passed: tally('passed'), failed: tally('failed'), flaky: tally('flaky'), unrun: tally('unrun'), cases: outcomes, ...(stepCounts ? { steps: stepCounts } : {}), ...(created.length ? { created } : {}),
    ...(options.policy ? { pendingOutcomes: options.policy.e2e.pendingOutcomes } : {}) };
}
