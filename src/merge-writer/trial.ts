import { configFiles } from '../model/repository-policy.js';
import { trialCpuLines, trialCpuMonitor, trialOverloadFault, type TrialCpuReading } from './trial-cpu.js';
// Concern: the merge writer's trial — a head's build and affected tests in a credential-free checkout, on the exact merge commit of the head onto main.
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { allocateSessionCheckout, defaultWorktreeRootMinFreeGb, removeSessionCheckout, type FilesystemProbe } from '../install/worktree-root.js';
import { pnpm, testArgv, type PackageManager } from '../package-manager.js';
import { type SecretScanInput, type SecretScanResult } from './secret-scan.js';
import { machineName } from '../model/machine-load.js';
import { reproductionCommit, type TrialE2eCase } from './e2e-trial.js';
import type { HostMemoryReading } from '../master/host-memory.js';
import { containerTrialE2e, trialContainerBoundary, trialImage } from './trial-container.js';
import { cachedCasePasses, cachedPasses, caseResultKeysFromGit, recordCaseResults, recordPasses, testResultKeys, testResultKeysFromGit } from './trial-caches.js';
import { shellQuote } from '../shell-quote.js';
import { smokeProof } from '../model/proof.js';
import { hostTrialSteps, slotsDirectoryVariable, projectVariable, takeHostLaneSlot, testMergeLabel, type HeldSlot } from '../master/verification-slots.js';
import { HostBusyError, HostDroppedError, HostGoneError, isBrowserTestFile, isLoadTestFile, isOverloadedHost, overloadedHostReason, shardReportMs, shardSshSession, type ShardSshSession, runShardsOnHosts, realFreeCores, recordRemoteShardRun, remoteSelectionTimeoutMs, remoteShardSession, shardHosts, hostableTrialCase, trialE2eOnHosts, splitLocalOnlyTests, trialImageHasBrowser, underHeatLimit, readyHost, computeLaneHosts, trialShardHosts, type HostReading, type PlacedHost } from './remote-shards.js';
import { TrialRepositoryImageError } from './repository-trial-image.js';
import { startCheckServices } from '../compose-preview.js';
import { containerWaitSteps, gateTrialKey, trialFileTimeoutMs, trialShardLanes } from './trial-load.js';
import { maskSecrets } from '../redaction.js';
import { setting } from '../setting.js';
import { cancelledStep } from '../e2e/runner.js';
import { type TrialPhaseDurations, type TrialNoVerdict, type TrialStepReport, TrialCleanupError, trialNoVerdict, TrialReadOnlyError, TrialHostFaultError, TrialNetworkPoolError, TrialSandboxFaultError, setTrialAttempts, tailLength, type TrialPhase, TrialTimeoutError, repositoryCheckFailure, TrialRunnerError, failureTail, errorMessage, networkPoolFault, checkoutDurations, runnerRecords, failingFilesInLog, slowestFile, runningFiles, durationRecords, refreshDurations, attemptContext, TrialEnvironmentError, type Ended } from './trial-log.js';
import { type TrialAttempt, trialAttemptLog } from './trial-attempt-log.js';
import { caseSeconds, type TrialCaseCost } from './trial-cost.js';
import { trialAttemptEnvironment } from './trial-attempt-environment.js';
import { trialTemporaryRoots, keptBaseBuild, trialCheckoutRoot, trialCheckoutRoots, lookupPoisoned, type RepositoryTrialCheck, noTestCheckConfigured, checkCommandArgv, type TrialCheckDeclaration, declaredPreMerge, repositoryTrialChecks } from './trial-environment.js';
import { declareTrialFiles, groupTestFiles, shardTestFiles, trialAffordableFiles, trialShardBreadth } from './trial-shard-planning.js';
// GY-5414: the trial merge and the shard planning left this file for trial-merge.ts and trial-shard-planning.ts; they are re-exported here so their callers are unchanged.
export { trialAuthor, trialRef, firstParentHolds, trialMerge, type TrialGit, type TrialMergeResult } from './trial-merge.js';
export { trialTestGroupSize, groupTestFiles, trialShardBreadth, trialAffordableFiles, declareTrialFiles, shardTestFiles } from './trial-shard-planning.js';

/** A trial's test outcome as the merge record accepts it (src/server/merge-record.ts): at most 100 failed files of at most 300 characters, so a mass failure is still recorded instead of refused. */
export const recordedTests = (tests: { passed: number; failed: string[]; files: number }) => ({ ...tests, failed: tests.failed.slice(0, 100).map(file => file.slice(0, 300)) });

/** The subject of a head's merge commit: `Merge GY-N: <title>`, or `Merge GY-N` for an item whose title is not at hand. */
export const mergeSubject = (item: { key: string; title?: string | null }) => `Merge ${item.key}${item.title ? `: ${item.title}` : ''}`;

export interface TrialRun {
  build: 'pass' | 'fail'; tests: { passed: number; failed: string[]; files: number }; durationMs: number; logTail: string; runnerExit?: number | null; groups?: TrialGroup[];
  slowest?: { file: string; durationMs: number };
  phases?: TrialPhaseDurations;
  retried?: TrialNoVerdict[];
  failingCase?: string;
  timedOut?: boolean;
  e2e?: TrialE2eCase[];
  checks?: Record<string, 'pass' | 'fail'>;
  testCache?: { cached: number; ran: number }; host?: string; cpu?: string[];
  /** GY-5752: every case this trial selected — each test file and e2e case — whether it ran or was reused, and its seconds. */
  cases?: TrialCaseCost[];
}
const trialRetries = 1;
export interface TrialGroup { files: string[]; status: number | null; signal: string | null; failed: string[] }
const touchesPaths = (files: readonly string[], paths: readonly string[]) =>
  files.some(file => paths.some(path => file === path || (path.endsWith('/') && file.startsWith(path))));
export interface TrialRunMetrics {
  shardsPerHost: Record<string, number>;
  hostTemperatures: Record<string, number | null>;
  fileDurations: { file: string; durationMs: number }[];
}
export interface RunTrialInput {
  ensureTrialImage?: () => Promise<void>;
  root: string;
  base: string;
  mergeSha: string;
  baseTip?: string;
  changedFiles: readonly string[];
  timeoutMs: number;
  selectorApproved?: boolean;
  /** GY-5753: 'results' reads and records the result caches without keeping this commit's built tree (a Builder check's head is never trialled again). */
  caches?: boolean | 'results';
  key?: string;
  rerun?: boolean;
  boundOnly?: boolean | 'tests';
  run?: ChildRun;
  files?: readonly string[];
  selections?: Map<string, { selected: string[]; cached: Set<string> }>;
  selectFiles?: (files: string[], timeoutMs: number) => Promise<string[]>;
  environment?: NodeJS.ProcessEnv;
  now?: () => number;
  runDirectory?: string;
  remove?: typeof removeSessionCheckout;
  groupSize?: number;
  cores?: number;
  cpu?: () => TrialCpuReading | null;
  memory?: () => Promise<HostMemoryReading | null>;
  retries?: number;
  onAttempt?: (attempt: number) => void;
  onStep?: (step: string, report?: TrialStepReport) => void;
  onTiming?: (step: string, durationMs: number) => void;
  onLog?: (line: string) => void;
  signal?: AbortSignal;
  temporaryRoots?: readonly string[];
  checkoutRoots?: readonly string[];
  minFreeBytes?: number;
  probe?: FilesystemProbe;
  secretScan?: ((input: SecretScanInput) => Promise<SecretScanResult>) | false;
  e2eProofs?: readonly string[];
  checkProofs?: readonly string[];
  e2eFrom?: string;
  candidateProofFiles?: readonly string[];
  e2eOrigins?: Record<string, string>; e2eSilenceMs?: number;
  countProofs?: (checkout: { root: string; rev?: string; scratch: string; runner: (command: string, args: string[]) => Promise<unknown>; readReport?: (report: string) => Promise<string | null>; git: ChildRun }) => Promise<void>;
  hidden?: readonly string[];
  services?: typeof startCheckServices;
  reporter?: { args: readonly string[]; output: (out: string) => void };
  only?: string;
  remote?: { hosts?: readonly string[]; read?: (hosts: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>; transport?: ShardSshSession; heatRereadMs?: number; heatSleep?: (ms: number) => Promise<void>; silenceMs?: number; silencePollMs?: number; selectionTimeoutMs?: number; hostsFile?: string };
  trialHost?: string;
  slotsDirectory?: string;
  onHostCheck?: (entry: { check: string; host: string; fallback?: string }) => void;
  localSlot?: string;
  onMetrics?: (metrics: TrialRunMetrics) => void;
  /** GY-5591: a priority-0 item's check trial: its parts on this machine start ahead of the release check's first claim on trial slots. */
  ahead?: boolean;
  /** GY-5810: a post-verify diagnostic sweep: its containers queue with the merge trials, never in the release check's half of the slots. */
  sweep?: boolean;
  keepGoing?: boolean; // GY-4908 check trial: every check and e2e step runs and reports; a local part takes only an idle slot.
  /** GY-5786: a Builder's budgeted check: the epoch time after which no e2e case starts (each case left is deferred to the merge trial), and a case that passes on its retry is flaky, not failed. */
  caseDeadline?: number;
  /** GY-4969: a check trial's build-machine slot, given up while a local part waits for this machine and taken back before the run goes on. */
  yieldHost?: { release: (line: string) => void; retake: () => Promise<void> };
}

/** GY-5608: a Builder's check trial and every batch gate trial run each e2e case's every step, so one run names all of a case's failing steps. */
export const casesKeepGoing = (input: Pick<RunTrialInput, 'keepGoing' | 'key'>) => !!input.keepGoing || input.key === gateTrialKey;

/** Runs `runTrialAttempt`, retrying once (`trialRetries`) on host/timeout/cancel no-verdict errors (GY-1832). */
export async function runTrial(given: RunTrialInput): Promise<TrialRun> {
  const input = given.trialHost && given.e2eFrom ? { ...given, mergeSha: await reproductionCommit(given) } : given, attempts: TrialNoVerdict[] = [], retries = Math.max(0, Math.floor(input.retries ?? trialRetries)), selections = input.selections ?? new Map();
  for (let attempt = 0; ; attempt++) {
    try {
      input.onAttempt?.(attempt);
      const verdict = await runTrialAttempt({ ...input, selections });
      return attempts.length ? { ...verdict, retried: attempts } : verdict;
    } catch (error) {
      if (error instanceof TrialCleanupError && error.verdict) { if (attempts.length) error.verdict.retried = attempts; throw error; }
      attempts.push(trialNoVerdict(error));
      if (attempt >= retries || input.signal?.aborted || error instanceof TrialReadOnlyError || error instanceof TrialHostFaultError || error instanceof TrialNetworkPoolError || trialOverloadFault(error) || error instanceof TrialSandboxFaultError || error instanceof TrialRepositoryImageError) {
        setTrialAttempts(error, attempts);
        throw error;
      }
    }
  }
}

/** Prepare a detached checkout, scan it, build it, and run its declared checks under one deadline.
 * Selected files run in bounded shards; cleanup runs for both verdicts and host failures.
 */
export async function runTrialAttempt(input: RunTrialInput): Promise<TrialRun> {
  const run = input.run ?? defaultChildRun, now = input.now ?? Date.now, startedAt = now(), deadline = startedAt + input.timeoutMs;
  let signal = input.signal, joined: Promise<void> | undefined; const log: string[] = [], e2e: TrialE2eCase[] = []; // GY-4881: the gate's lanes share one signal, and its verdict awaits `joined`, the e2e lane's end
  let e2eDone = false, e2eShare: { cases: number; remote: number } | undefined, testCache = { cached: 0, ran: 0 };
  // GY-5752: the cases this attempt selected, each with why it was selected (when narrower than the trial's own reason), whether it ran or came from the test-result cache, and how long it took.
  const selectedCases = new Map<string, { ran: 'run' | 'reused'; durationMs?: number; reason?: string }>();
  const noteCases = (files: Iterable<string>, ran: 'run' | 'reused', reason?: string) => {
    for (const file of files) { const known = selectedCases.get(file); if (known?.ran === 'run' && ran === 'reused') continue; selectedCases.set(file, { ran, ...(known?.durationMs !== undefined ? { durationMs: known.durationMs } : {}), ...(reason ?? known?.reason ? { reason: reason ?? known?.reason } : {}) }); }
  };
  const remaining = () => Math.max(1000, deadline - now()), tail = () => log.join('\n').slice(-tailLength);
  const isTimedOut = (error: unknown) => !!(error as { timedOut?: boolean }).timedOut;
  const phases: TrialPhaseDurations = { install: 0, build: 0, selection: 0, tests: 0 };
  let phase: TrialPhase = 'install', phaseAt = startedAt;
  const enter = (next: TrialPhase = phase) => { const at = now(); phases[phase] += Math.max(0, at - phaseAt); phase = next; phaseAt = at; return { ...phases }; };
  const timeoutError = (targetPhase: TrialPhase = phase, detail = tail(), running: readonly string[] = []) => new TrialTimeoutError(targetPhase, Math.max(0, now() - startedAt), detail, running);
  // GY-2963: report step starts and log each step's duration. GY-4881: run beside the test checks, the e2e lane's step is kept in e2eStep and written when that lane ends.
  const hostSteps = hostTrialSteps(input.slotsDirectory ?? setting(slotsDirectoryVariable), input.localSlot ?? testMergeLabel(input.key ?? input.mergeSha.slice(0, 12)), input.trialHost, setting(projectVariable), AbortSignal.any([...(input.signal ? [input.signal] : []), AbortSignal.timeout(input.timeoutMs)]), input.onStep, input.yieldHost?.retake);
  let stepLabel = 'checkout', stepAt = startedAt, stepClosed = false, e2eStep = { label: '', at: startedAt };
  const closeStep = () => { if (!stepClosed && !stepLabel.startsWith('waiting for ')) input.onTiming?.(stepLabel, Math.max(0, now() - stepAt)); stepClosed = true; };
  const stepSeconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;
  input.onStep?.(stepLabel);
  const imageWait = (reason: string | null) => { if (reason) log.push(`[remote] ${reason}`); hostSteps.setStep(reason ?? stepLabel); input.onStep?.(reason ?? stepLabel); };
  const enterStep = (label: string) => { const at = now(); if (stepLabel) log.push(`[step] ${stepLabel} took ${stepSeconds(at - stepAt)}`); closeStep(); stepClosed = false; stepLabel = label; stepAt = at; hostSteps.setStep(label); input.onStep?.(label); };
  let checkout: Awaited<ReturnType<typeof allocateSessionCheckout>> | null = null;
  const roots = input.temporaryRoots ?? trialTemporaryRoots();
  let home: string | null = null, temporary: string | null = null, place: string | null = null, worktree = '', guarded: string | null = null;
  let env: Record<string, string>, wrapper: string[], unqueued: string[] | undefined, boundary: ReturnType<typeof trialContainerBoundary>, runImage: string | undefined;
  let dependencies: string | null = null, warm: string | null = null, caches = '';
  let localPrepared = false, localDepsReady = false, localBuilt = false;
  // GY-5079: the attempt's runner output and environment steps live beside their concerns; they share this attempt's state through `attempt`.
  const attempt: TrialAttempt = {
    get input() { return input; }, get run() { return run; }, get now() { return now; }, get startedAt() { return startedAt; },
    get deadline() { return deadline; }, get signal() { return signal; }, set signal(value) { signal = value; },
    get joined() { return joined; }, set joined(value) { joined = value; }, get log() { return log; }, get e2e() { return e2e; },
    get testCache() { return testCache; }, set testCache(value) { testCache = value; }, get remaining() { return remaining; },
    get tail() { return tail; }, get isTimedOut() { return isTimedOut; }, get enter() { return enter; }, get timeoutError() { return timeoutError; },
    get hostSteps() { return hostSteps; }, get stepLabel() { return stepLabel; }, set stepLabel(value) { stepLabel = value; },
    get stepAt() { return stepAt; }, set stepAt(value) { stepAt = value; }, get e2eStep() { return e2eStep; }, set e2eStep(value) { e2eStep = value; }, get e2eDone() { return e2eDone; },
    get closeStep() { return closeStep; }, get stepSeconds() { return stepSeconds; }, get imageWait() { return imageWait; },
    get enterStep() { return enterStep; }, get checkout() { return checkout; }, set checkout(value) { checkout = value; }, get roots() { return roots; },
    get home() { return home; }, set home(value) { home = value; }, get temporary() { return temporary; }, set temporary(value) { temporary = value; },
    get place() { return place; }, set place(value) { place = value; }, get worktree() { return worktree; }, set worktree(value) { worktree = value; },
    get guarded() { return guarded; }, set guarded(value) { guarded = value; }, get env() { return env; }, set env(value) { env = value; },
    get wrapper() { return wrapper; }, set wrapper(value) { wrapper = value; },
    get unqueued() { return unqueued; }, set unqueued(value) { unqueued = value; },
    get boundary() { return boundary; }, set boundary(value) { boundary = value; },
    get runImage() { return runImage; }, set runImage(value) { runImage = value; },
    get dependencies() { return dependencies; }, set dependencies(value) { dependencies = value; },
    get warm() { return warm; }, set warm(value) { warm = value; }, get caches() { return caches; }, set caches(value) { caches = value; },
    get localPrepared() { return localPrepared; }, set localPrepared(value) { localPrepared = value; },
    get localDepsReady() { return localDepsReady; }, set localDepsReady(value) { localDepsReady = value; },
    get localBuilt() { return localBuilt; }, set localBuilt(value) { localBuilt = value; }, get slotGate() { return slotGate; },
    get readyGate() { return readyGate; },
    get localFallbackSlot() { return localFallbackSlot; }, set localFallbackSlot(value) { localFallbackSlot = value; },
    get localFallbackSlotDepth() { return localFallbackSlotDepth; }, set localFallbackSlotDepth(value) { localFallbackSlotDepth = value; },
    get localFallbackPreviousStep() { return localFallbackPreviousStep; }, set localFallbackPreviousStep(value) { localFallbackPreviousStep = value; },
    get hostYielded() { return hostYielded; }, set hostYielded(value) { hostYielded = value; },
    get firstRemoteStepIndex() { return firstRemoteStepIndex; },
    get remoteTrial() { return remoteTrial; }, set remoteTrial(value) { remoteTrial = value; },
    get trialRunHost() { return trialRunHost; }, set trialRunHost(value) { trialRunHost = value; }, get stepLabelFor() { return stepLabelFor; },
    get onRemoteLog() { return onRemoteLog; }, get gitAt() { return gitAt; }, get gitRoot() { return gitRoot; }, get gitShow() { return gitShow; },
    get readCheckoutFile() { return readCheckoutFile; }, get keptSha() { return keptSha; }, get keptEntry() { return keptEntry; },
    get kept() { return kept; }, set kept(value) { kept = value; }, get reused() { return reused; }, set reused(value) { reused = value; },
    get releaseKeptLock() { return releaseKeptLock; }, set releaseKeptLock(value) { releaseKeptLock = value; },
    get releaseKeptUse() { return releaseKeptUse; }, set releaseKeptUse(value) { releaseKeptUse = value; },
    get e2eOverlay() { return e2eOverlay; }, set e2eOverlay(value) { e2eOverlay = value; },
    get proofOverlay() { return proofOverlay; }, set proofOverlay(value) { proofOverlay = value; },
    get needsExclusive() { return needsExclusive; }, set needsExclusive(value) { needsExclusive = value; }, get diffFromE2e() { return diffFromE2e; },
    get editedProofFiles() { return editedProofFiles; }, get nearCheckoutRoot() { return nearCheckoutRoot; }, get child() { return child; },
    get hostEnded() { return hostEnded; }, get toolchainStartFailed() { return toolchainStartFailed; }, get readOnly() { return readOnly; },
    get fetching() { return fetching; }, get runnerFailure() { return runnerFailure; }, get failBuild() { return failBuild; },
    get holds() { return holds; }, get remoteEnded() { return remoteEnded; }, get remoteStep() { return remoteStep; },
    get packageScripts() { return packageScripts; }, set packageScripts(value) { packageScripts = value; },
    get nodePackage() { return nodePackage; }, set nodePackage(value) { nodePackage = value; },
    get manager() { return manager; }, set manager(value) { manager = value; },
    get affected() { return affected; }, set affected(value) { affected = value; }, get ensureLocalReady() { return ensureLocalReady; },
    get cpu() { return cpu; }
  };
  const { output, exitCode, endedOf, child, hostEnded, toolchainStartFailed, readOnly, fetching, runnerFailure, finish, failBuild, holds, remoteEnded, remoteStep, scan, finishTests, withRestoredOverlay } = trialAttemptLog(attempt);
  const { makeGate, readHostsFor, rereadHot, openRemoteSession, recordHeat, clear, withLocalFallbackSlot, runLocalFallback, prepare, image, prepareRemote, installAndBuild, ensureLocalReady, withServices, remoteTrialReady, onHost } = trialAttemptEnvironment(attempt);
  const slotGate = makeGate(), readyGate = makeGate();
  let localFallbackSlot: HeldSlot | null = null, localFallbackSlotDepth = 0, localFallbackPreviousStep = stepLabel, hostYielded = false;
  // GY-4176: step indices start at 9001 (within 1..9999) so step record files never collide with shard files.
  const firstRemoteStepIndex = 9001, firstStepLaneIndex = 7001;
  let remoteTrial: { host: string; shortHost: string; reading: HostReading; transport: ShardSshSession; session: ReturnType<typeof remoteShardSession>; stepIndex: number } | null = null, trialRunHost = machineName(hostname()), shardTransport: ShardSshSession | undefined; // GY-4839: the tests step's shard transport, closed by the trial too when the step throws before its own end
  const stepLabelFor = (label: string, localOnly = false) => remoteTrial && !localOnly ? `${label} on ${remoteTrial.shortHost}` : label;
  const onRemoteLog = (line: string) => { log.push(line); input.onLog?.(line); };
  const gitAt = (cwd: string, args: string[], signal?: AbortSignal) =>
    Promise.resolve(run('git', ['-C', cwd, ...args], { timeoutMs: remaining(), ...(signal ? { signal } : {}) })).then(String);
  const gitRoot = (args: string[], signal?: AbortSignal) => gitAt(input.root, args, signal);
  const gitShowAt = (rev: string, path: string) => gitRoot(['show', `${rev}:${path}`]);
  const gitShow = (path: string) => gitShowAt(input.mergeSha, path);
  const readCheckoutFile = (path: string, fromGit = !localPrepared) => fromGit ? gitShow(path) : readFile(join(worktree, path), 'utf8');
  const resultKeys = (targetFiles: readonly string[]) =>
    localPrepared ? testResultKeys(worktree, targetFiles, dependencies!) : testResultKeysFromGit(input.root, input.mergeSha, targetFiles, dependencies!);
  // GY-3640: a caching trial runs in its commit's kept built tree (keptBaseBuild), reused by later passes.
  const keptSha = input.caches === true ? input.mergeSha.toLowerCase() : null;
  const keptEntry = keptSha ? keptBaseBuild(input.base, keptSha) : null;
  let kept: string | null = null, reused = false, releaseKeptLock = async () => {}, releaseKeptUse = async () => {};
  let e2eOverlay: string[] = [], proofOverlay: string[] = [], needsExclusive = false;
  const diffFromE2e = async (cwd: string, paths: readonly string[], filter?: string) => input.e2eFrom && paths.length
    ? (await gitAt(cwd, ['diff', '--name-only', '-z', ...(filter ? [`--diff-filter=${filter}`] : []), input.mergeSha, input.e2eFrom, '--', ...paths])).split('\0').filter(Boolean)
    : [];
  const editedProofFiles = (cwd: string) => diffFromE2e(cwd, input.candidateProofFiles ?? [], 'M');
  const nearCheckoutRoot = () => trialCheckoutRoot(input.checkoutRoots ?? trialCheckoutRoots(), input.minFreeBytes ?? defaultWorktreeRootMinFreeGb * 1e9, input.probe, input.checkoutRoots ? [] : undefined);
  let packageScripts: Record<string, unknown> | undefined;
  let nodePackage = false;
  let manager: PackageManager = { name: 'npm' };
  let affected: string[] | null = null;
  const onThisMachine = input.localSlot ? (await import('../master/verification-slots.js')).sharedHeavyJob(input.localSlot, { strictOnly: true, step: 'local-only tests' }) : <T>(part: () => Promise<T>) => part();
  const runChecks = async (checks: RepositoryTrialCheck[]): Promise<TrialRun> => {
    const cases = async () => { if (input.e2eProofs?.length && !e2eDone) { enter('tests'); enterStep(stepLabelFor('tests: e2e')); e2eStep = { label: stepLabel, at: stepAt };
      const overlay = kept ? e2eOverlay : await diffFromE2e(localPrepared ? worktree : input.root, ['e2e/', 'tests/']), cpuBefore = cpu.sample();
      // GY-5144: reserve shardReportMs on long gate e2e lanes so cases stop and report inside the trial deadline instead of getting killed with no verdict.
      const e2eBudgetMs = () => Math.max(1_000, remaining() - (input.key === gateTrialKey && input.timeoutMs >= 3 * shardReportMs ? shardReportMs : 0));
      // GY-5753: a case whose reached files, lockfile and runtime are unchanged since a run that passed it is not run again.
      // The reproduce-on-base probe runs another commit's cases and tests over the base, so it neither reads nor records.
      const allProofs = input.e2eProofs!, cacheOn = !!input.caches && input.key !== gateTrialKey && !input.e2eFrom && !input.rerun && !!dependencies;
      let caseKeys = new Map<string, string>();
      if (cacheOn) try { caseKeys = caseResultKeysFromGit(input.root, input.mergeSha, allProofs.map(proof => proof.slice(4)), dependencies!); } catch { /* an unreadable tree caches nothing */ }
      const earlier = caseKeys.size ? cachedCasePasses(caches, caseKeys) : new Map<string, string>();
      const reused: TrialE2eCase[] = [...earlier].map(([id, sha]) => {
        log.push(`[e2e] reused pass from ${sha.slice(0, 12)}: e2e:${id}`);
        return { proof: `e2e:${id}`, case: id, executed: 1, failed: 0, durationMs: 0, reusedFrom: sha };
      });
      const runProofs = allProofs.filter(proof => !earlier.has(proof.slice(4))), order = new Map(allProofs.map((proof, index) => [proof, index]));
      const finish = async (executed: TrialE2eCase[]) => {
        if (caseKeys.size) {
          const passed = executed.filter(entry => entry.executed > 0 && !entry.failed && !entry.flaky && !entry.missing && !entry.hostFailure).flatMap(entry => { const key = caseKeys.get(entry.case); return key ? [{ key, sha: input.mergeSha }] : []; });
          const failed = executed.filter(entry => !entry.hostFailure && (entry.missing || (entry.executed > 0 && entry.failed > 0))).flatMap(entry => caseKeys.get(entry.case) ?? []);
          await recordCaseResults(caches, passed, failed).catch(error => log.push(`the case-result cache was not written: ${errorMessage(error)}`));
        }
        return [...reused, ...executed].sort((a, b) => (order.get(a.proof) ?? 0) - (order.get(b.proof) ?? 0));
      };
      const here = (proofs: readonly string[], stepHosts?: Parameters<typeof containerTrialE2e>[0]['stepHosts']) => !proofs.length ? Promise.resolve([]) : runLocalFallback(true, input.e2eFrom ? 'reproduce on base' : 'local-only e2e', () => containerTrialE2e({
        worktree, mergeSha: input.mergeSha, proofs, env: casesKeepGoing(input) ? { ...env, MAINWORKS_E2E_KEEP_GOING: '1' } : env, wrapper: boundary.e2e(), origins: input.e2eOrigins,
        networkWrapper: boundary.e2e, runDirectory: input.runDirectory, scratch: temporary ?? checkout!.directory, budgetMs: e2eBudgetMs(), caseDeadline: input.caseDeadline, run, log: line => log.push(line), silenceMs: input.e2eSilenceMs, signal, stepHosts,
        containerWait: () => containerWaitSteps(input.onStep, () => e2eStep.label || stepLabel),
      }).catch(async error => { throw await networkPoolFault(error, env) ?? error; }));
      // GY-4951: smoke runs here and hands its independent command steps to the ready build machines' lanes, a step slot per four free cores there; a machine with fewer than four free cores gets no lane.
      const hereOnLanes = async (proofs: readonly string[], hosts: readonly string[]) => {
        const ownTransport = !input.remote?.transport, transport = input.remote?.transport ?? shardSshSession(run);
        let session: ReturnType<typeof remoteShardSession> | null = null, index = firstStepLaneIndex;
        try {
          // A machine that cannot be read or prepared gets no lane; smoke runs here all the same.
          const readings = (await readHostsFor(transport)(hosts).catch(error => { log.push(`[remote] smoke steps stay on this machine: ${errorMessage(error)}`); return []; }))
            .slice(1).filter(reading => readyHost(reading) && realFreeCores(reading) >= 4);
          session = openRemoteSession(transport, readings, { onLog: onRemoteLog });
          const opened = session;
          const prepared = (await Promise.all(readings.map(reading => opened.ready(reading.name).then(() => reading, error => { log.push(`[remote] ${reading.name} takes no smoke steps: ${errorMessage(error)}`); return null; })))).filter(reading => reading !== null);
          return await here(proofs, prepared.map(reading => ({ name: reading.name, slots: Math.floor(realFreeCores(reading) / 4), step: async (command: string, timeoutMs: number) => {
            const ended = await opened.step(reading.name, index++, ['sh', '-c', `VITEST_MAX_WORKERS=4 timeout -s KILL ${Math.max(1, Math.ceil(timeoutMs / 1000))} sh -c ${shellQuote(command)}`], 4);
            return { code: ended.status, output: ended.out, timedOut: ended.status === 124 || ended.status === 137 };
          } })));
        } finally { await (session ? session.close() : ownTransport ? transport.close() : Promise.resolve()).catch(() => {}); }
      };
      const runE2e = () => withRestoredOverlay(overlay, needsExclusive && !proofOverlay.length, async () => {
        const named = overlay.length ? [] : remoteTrial ? [remoteTrial.host] : (input.remote?.hosts ?? await shardHosts());
        // GY-5449, GY-5749: a local lane (no build machine named) sends every case with no local-only reason, smoke and browser cases too, to the ready compute hosts whatever this machine's load; it stays here only when none is ready.
        const lanes = !overlay.length && !remoteTrial && (!named.length || runProofs.includes(smokeProof)) ? await computeLaneHosts({ run, cores: cpu.cores(), ...(named.length ? { hosts: named } : {}), read: input.remote?.read, transport: input.remote?.transport, hostsFile: input.remote?.hostsFile })
          .catch(error => { log.push(`[remote] e2e cases stay on this machine: ${errorMessage(error)}`); return []; }) : [];
        // GY-5712: a lane sent to compute hosts holds one of a build machine's heavy-job slots while its cases run there; a machine with none free (the
        // catalog's other lanes fill it) is not sent this lane's cases, which stay here. GY-5810: the release check is the deploy path: its hostable
        // cases go to the ready compute hosts whether or not a sweep's lane holds their heavy-job slots.
        const laneSlots = input.slotsDirectory ?? setting(slotsDirectoryVariable), label = input.localSlot ?? testMergeLabel(input.key ?? input.mergeSha.slice(0, 12));
        const releaseCheck = input.key === gateTrialKey && !input.sweep;
        const held = releaseCheck || named.length || overlay.length || !laneSlots ? [] : await Promise.all(lanes.map(async host => ({ host, slot: await takeHostLaneSlot(laneSlots, host, label, setting(projectVariable)).catch(() => null) })));
        try {
          const hosts = named.length || overlay.length ? [...named] : releaseCheck || !laneSlots ? [...lanes] : held.filter(entry => entry.slot).map(entry => entry.host);
          if (held.some(entry => !entry.slot)) log.push(`[remote] no free heavy-job slot on ${held.filter(entry => !entry.slot).map(entry => machineName(entry.host)).join(', ')}; its share of the e2e cases stays on this machine`);
          const hostable: string[] = [], stay: string[] = [];
          for (const proof of hosts.length ? runProofs : []) (await hostableTrialCase(worktree, proof.slice(4), localPrepared ? undefined : gitShow) ? hostable : stay).push(proof);
          // A lane sent to compute hosts takes smoke like any other case; with none ready smoke runs here over its step lanes (GY-4951).
          const laned = !remoteTrial && !lanes.length && hostable.includes(smokeProof) ? hostable.splice(hostable.indexOf(smokeProof), 1) : [];
          if (!hostable.length && !laned.length) return await finish(await here(runProofs));
          const [remote, local] = await Promise.all([
            !hostable.length ? Promise.resolve({ cases: [], here: [], faults: [] }) : trialE2eOnHosts({ root: input.root, commit: input.mergeSha, baseTip: input.baseTip, proofs: hostable, withHostStep: (target, body) => hostSteps.run(target, `tests: e2e on ${machineName(target)}`, body), run, deadline, image: runImage, hosts, keepGoing: casesKeepGoing(input), caseDeadline: input.caseDeadline, read: input.remote?.read, heatRereadMs: input.remote?.heatRereadMs, heatSleep: input.remote?.heatSleep, signal, onLog: onRemoteLog })
              .catch(error => { if (error instanceof HostGoneError) throw error; log.push(`[remote] e2e cases run on this machine: ${errorMessage(error)}`); return { cases: [], here: hostable, faults: [] }; }),
            here(stay),
          ]);
          // Local-only cases stay off the lanes; smoke runs after them, so one served head at a time.
          if (laned.length) local.push(...await hereOnLanes(laned, hosts));
          e2eShare = { cases: allProofs.length, remote: remote.cases.length };
          for (const entry of remote.cases) log.push(`[remote] ${entry.proof} ran on ${entry.host}`);
          for (const fault of remote.faults) log.push(`[remote] host fault: ${fault}; it runs on this machine`);
          if (signal?.aborted) throw signal.reason; else local.push(...await here(remote.here));
          return await finish([...remote.cases, ...local]);
        } finally { for (const entry of held) entry.slot?.release(); }
      });
      const ran = !runProofs.length ? await finish([]) : overlay.length ? await withLocalFallbackSlot('reproduce on base', runE2e) : await runE2e();
      // GY-5300: a case the E2E run's budget cut ran out of the trial's time; no step of it failed.
      if (!signal?.aborted && ran.some(entry => entry.failed && (entry.failingStep?.split('\n')[0] ?? '').endsWith(`: ${cancelledStep}`))) throw timeoutError('tests');
      const failures = ran.filter(entry => entry.failed);
      if (!ran.length || ran.some(entry => !entry.host)) cpu.finish(e2eStep.label, cpuBefore, failures.length > 0 && failures.every(entry => /timed?\s*out|did not answer .* within \d+s|timeout/i.test(entry.failingStep ?? '')), line => log.push(line));
      const host = ran.find(entry => entry.hostFailure);
      if (host && !ran.some(entry => entry.executed && entry.failed)) throw runnerFailure('tests', { ok: false, out: '', status: null, signal: null, cause: `e2e case ${host.case}: ${host.failingStep}` });
      e2e.push(...ran.filter(entry => !entry.hostFailure).map(entry => entry.failingStep ? { ...entry, failingStep: entry.failingStep.slice(0, casesKeepGoing(input) ? 8000 : 2000) } : entry));
      e2eDone = true;
    } };
    const sweep = async () => { const edited = kept ? proofOverlay : await editedProofFiles(localPrepared ? worktree : input.root); return !edited.length ? testChecks(checks) : withLocalFallbackSlot('reproduce on base', () => withRestoredOverlay(edited, needsExclusive, () => testChecks(checks, true))); };
    // GY-4881: the batch gate's trial runs its e2e cases lane beside its test checks — the browser suite, the selection and the sweep, in their order — so the gate takes about the longer lane, not their sum. The first lane to fail ends the other and is the attempt's own failure; a reproduce run, a trial host or a Compose check keeps the lanes one after the other, as every merge trial does.
    if (input.key !== gateTrialKey || !input.e2eProofs?.length || e2eDone || input.e2eFrom || input.trialHost || checks.some(check => check.services?.length)) return cases().then(sweep);
    const stop = new AbortController(); signal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const running = cases(); stepLabel = ''; stepClosed = true; let first: { error: unknown } | undefined;
    const watched = <T>(lane: Promise<T>): Promise<{ run: T } | { error: unknown }> => lane.then(run => ({ run }), (error: unknown) => { if (!first) { first = { error }; stop.abort(error); } return { error }; });
    const e2eLane = watched(running.finally(() => { log.push(`[step] ${e2eStep.label} took ${stepSeconds(now() - e2eStep.at)}`); input.onTiming?.(e2eStep.label, Math.max(0, now() - e2eStep.at)); })); joined = e2eLane.then(() => undefined);
    const [, swept] = await Promise.all([e2eLane, watched(sweep())]); if (first) throw first.error; if ('error' in swept) throw swept.error; return swept.run;
  };
  const testChecks = async (checks: RepositoryTrialCheck[], localOnly = false): Promise<TrialRun> => {
    if (!checks.length) {
      if (!nodePackage) return finishTests('pass', { passed: 0, failed: [], files: 0 });
      enter('tests');
      log.push(noTestCheckConfigured);
      return finishTests('pass', { passed: 0, failed: [noTestCheckConfigured], files: 0 });
    }
    enter('tests');
    const failed: string[] = [], groups: TrialGroup[] = [], checkResults: Record<string, 'pass' | 'fail'> = {};
    let passed = 0, files = 0, runnerExit: number | null = 0, detail: { failingCase?: string | null; timedOut?: boolean } | undefined, slowest: { file: string; durationMs: number } | undefined, failingOutputs: string[] = [];
    const requestedChecks = new Set((input.checkProofs ?? []).map(proof => proof.slice('check:'.length))), boundFiles = input.files ?? input.changedFiles;
    const withMeta = (verdict: TrialRun): TrialRun => ({ ...verdict, ...(slowest ? { slowest } : {}), ...(Object.keys(checkResults).length ? { checks: checkResults } : {}) });
    const covers = (check: RepositoryTrialCheck) => !!check.selection && boundFiles.some(file => new RegExp(check.selection!.pattern).test(file));
    const viaRunner = (boundFiles.length > 0 || input.boundOnly === 'tests') && !checks.some(covers);
    const failServices = (name: string, why: string) => { checkResults[name] = 'fail'; failed.push(name); detail = { failingCase: why }; runnerExit = null; };
    for (const check of checks) {
      if (check.paths && !touchesPaths(input.changedFiles, check.paths) && !requestedChecks.has(check.check)) continue;
      // A bound-only trial (GY-5144, GY-5283) runs a check that covers or is touched by its bound files alone: never the selection over its diff.
      // Only a first run — a gate revert's narrowed trial — runs a check for its bound files touching the check's paths; a rerun keeps to what covers them (GY-4417).
      if (input.boundOnly && !requestedChecks.has(check.check) && !covers(check) && !(!input.rerun && check.paths && touchesPaths(boundFiles, check.paths)) && !(viaRunner && !check.selection && (check.check === 'test' || check.argv.includes('test')))) continue;
      if (check.selection) {
        const selected = await withServices(check, () => runSelected(check, localOnly));
        if ('services' in selected) { failServices(check.check, selected.services); break; }
        passed += selected.tests.passed; files += selected.tests.files;
        failed.push(...selected.tests.failed); groups.push(...(selected.groups ?? []));
        runnerExit = selected.runnerExit ?? null;
        if (selected.slowest && selected.slowest.durationMs > (slowest?.durationMs ?? -1)) slowest = selected.slowest;
        checkResults[check.check] = selected.tests.failed.length ? 'fail' : 'pass';
        if (selected.tests.failed.length) { if (!input.keepGoing) return withMeta(await finishTests('pass', { passed, failed, files }, runnerExit, groups, selected.logTail)); failingOutputs.push(selected.logTail); }
        continue;
      }
      files++;
      const checkAt = now();
      const useRemoteCheck = !localOnly && !!remoteTrial && !check.services?.length && await remoteTrialReady(check.check);
      enterStep(stepLabelFor(`tests: ${check.check}`, localOnly || !useRemoteCheck));
      const ran = useRemoteCheck
        ? await remoteStep('tests', check.argv, undefined, { network: true })
        : (!localOnly && check.services?.length ? await onHost(check) : null) ?? await runLocalFallback(true, input.e2eFrom ? 'reproduce on base' : `local-only check ${check.check}`, () => withServices(check, () => onThisMachine(() => child('tests', check.argv[0]!, check.argv.slice(1)))));
      if ('services' in ran) { failServices(check.check, ran.services); break; }
      if (hostEnded(ran)) throw runnerFailure('tests', ran);
      selectedCases.set(check.check, { ran: 'run', durationMs: Math.max(0, now() - checkAt), ...(requestedChecks.has(check.check) ? { reason: 'bound check' } : check.paths ? { reason: 'path match' } : {}) });
      if (!ran.ok) {
        checkResults[check.check] = 'fail';
        const parsed = repositoryCheckFailure(ran.out);
        failed.push(...(parsed.files.length ? parsed.files : [check.check]));
        detail ??= { failingCase: parsed.firstCase, timedOut: parsed.timedOut };
        failingOutputs.push(log.at(-1)!); runnerExit = exitCode(ran);
        if (!input.keepGoing) break; else continue;
      }
      checkResults[check.check] = 'pass'; passed++;
    }
    // GY-5679: no failing output takes the tail once the gate's e2e lane beside it ended (finish awaits it), so its [remote] and [cpu] lines are in.
    const logTail = failingOutputs.length && log.join('\n').length > tailLength ? failureTail(failingOutputs, tailLength * (input.keepGoing ? failingOutputs.length : 1)) : undefined;
    return withMeta(await finishTests('pass', { passed, failed, files }, runnerExit, groups.length ? groups : undefined, logTail, detail));
  };
  const runSelected = async (check: RepositoryTrialCheck, localOnly = false): Promise<Pick<TrialRun, 'tests' | 'runnerExit' | 'groups' | 'logTail' | 'slowest'>> => {
    const result = (tests: TrialRun['tests'], runnerExit: number | null = null, groups?: TrialGroup[], logTail = tail()) => ({ tests, runnerExit, groups, logTail });
    const strategy = check.selection!, selector = checkCommandArgv(strategy.command)!, pattern = new RegExp(strategy.pattern);
    const select = async () => {
      const selectorArgs = selector.slice(1);
      const selectorIndex = input.baseTip && !input.selectorApproved ? selectorArgs.findIndex(arg => !arg.startsWith('-') && /\.(?:[cm]?js|ts)$/.test(arg)) : -1;
      const selectorScript = selectorIndex >= 0 ? selectorArgs[selectorIndex] : undefined;
      const narrow = input.key !== gateTrialKey && !input.rerun;
      const selectionEnv = input.baseTip ? { MAINWORKS_SELECTION_BASE: input.baseTip, ...(narrow ? { MAINWORKS_SELECTION_IMPORTERS: '1' } : {}) } : undefined;
      let baseSelectorCache: string | null | undefined;
      const readBaseSelector = async () => baseSelectorCache !== undefined ? baseSelectorCache : (baseSelectorCache = await gitShowAt(input.baseTip!, selectorScript!).catch(() => null));
      const runSelectorRemotely = !!remoteTrial && !localOnly && !(selectorScript && await (async () => {
        const baseSelector = await readBaseSelector();
        return baseSelector !== null && await gitShow(selectorScript).catch(() => null) !== baseSelector;
      })());
      const runSelectionLocally = (reason: string) => runLocalFallback(false, reason, async () => {
        let selectorDirectory: string | null = null;
        const baseSelector = selectorScript ? await readBaseSelector() : null;
        if (selectorScript && baseSelector !== null) {
          const segments = selectorScript.split('/').filter(part => part && part !== '.');
          let safeInTree = segments.length > 0;
          for (let depth = 1; safeInTree && depth <= segments.length; depth++) {
            const info = await lstat(join(worktree, ...segments.slice(0, depth))).catch(() => null);
            safeInTree = !!info && !info.isSymbolicLink() && (depth < segments.length ? info.isDirectory() : info.isFile());
          }
          if (!(safeInTree && await readFile(join(worktree, ...segments), 'utf8').catch(() => null) === baseSelector)) {
            selectorDirectory = await mkdtemp(join(temporary!, 'selector-'));
            for (let depth = 0; depth < segments.length; depth++) {
              const sourceDirectory = join(worktree, ...segments.slice(0, depth)), targetDirectory = join(selectorDirectory, ...segments.slice(0, depth));
              await mkdir(targetDirectory, { recursive: true });
              if ((await lstat(sourceDirectory).catch(() => null))?.isDirectory()) for (const entry of await readdir(sourceDirectory).catch(() => [] as string[])) if (entry !== segments[depth]) await symlink(join(sourceDirectory, entry), join(targetDirectory, entry));
            }
            await writeFile(selectorArgs[selectorIndex] = join(selectorDirectory, ...segments), baseSelector, 'utf8');
          }
        }
        try { return await child('selection', selector[0]!, [...selectorArgs, ...input.changedFiles], selectionEnv ? { wrapper: unqueued, env: { ...env, ...selectionEnv } } : { wrapper: unqueued }); }
        finally { if (selectorDirectory) await rm(selectorDirectory, { recursive: true, force: true }).catch(() => {}); }
      });
      const selectionTimeoutMs = input.remote?.selectionTimeoutMs ?? remoteSelectionTimeoutMs;
      const selection = runSelectorRemotely
        ? await remoteStep('selection', [selector[0]!, ...selectorArgs, ...input.changedFiles], selectionEnv, { network: true, timeoutMs: selectionTimeoutMs }).catch(error => {
            if (!isTimedOut(error) || now() >= deadline) throw error;
            const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown }, hostOut = `${typeof stdout === 'string' ? stdout : ''}${typeof stderr === 'string' ? stderr : ''}`.trim().slice(-1000);
            onRemoteLog(`[remote] selection on ${remoteTrial!.shortHost} did not finish within ${Math.max(1, Math.round(selectionTimeoutMs / 1000))}s; falling back to local selection${hostOut ? ` — last output:\n${hostOut}` : ' (no output)'}`);
            return runSelectionLocally('selection fallback');
          })
        : await runSelectionLocally(input.e2eFrom ? 'reproduce on base' : 'local-only selection');
      if (hostEnded(selection)) throw runnerFailure('selection', selection);
      if (!selection.ok) return null;
      let selected = selection.out.split('\n').map(line => line.trim()).filter(line => pattern.test(line));
      const cached = dependencies ? cachedPasses(caches, resultKeys(selected)) : new Set<string>();
      if (cached.size) { log.push(`test-result cache: ${cached.size} file(s) passed in an earlier trial with the same content, imports and dependencies, so they are not run again: ${[...cached].join(', ')}`); selected = selected.filter(file => !cached.has(file)); }
      return { selected, cached };
    };
    // The files given for this check run as they are, with no selection: a rerun's (`files`), or a bound-only trial's changed files (GY-5283).
    const explicit = input.files ?? (input.boundOnly ? input.changedFiles : undefined);
    const given = explicit?.filter(file => pattern.test(file));
    const reruns = given && (given.length || !explicit!.length);
    let chosen = reruns ? { selected: given, cached: new Set<string>() } : input.selections?.get(check.check);
    if (!chosen) {
      enter('selection'); enterStep(stepLabelFor('selection'));
      chosen = await select() ?? undefined;
      if (!chosen) return result({ passed: 0, failed: [strategy.command], files: 0 });
      input.selections?.set(check.check, chosen);
    }
    const { selected, cached } = chosen;
    noteCases(cached, 'reused');
    let files = selected;
    try { if (input.selectFiles && !reruns) files = await input.selectFiles(selected, remaining()); }
    catch (error) { if (isTimedOut(error)) throw timeoutError('selection'); throw runnerFailure('selection', endedOf(error, output(error))); }
    const selectedSet = new Set(selected);
    noteCases(files.filter(file => selectedSet.has(file)), 'run');
    noteCases(files.filter(file => !selectedSet.has(file)), 'run', 'bound proof');
    const counted = new Set([...files, ...cached]).size;
    if (dependencies) testCache = { cached: testCache.cached + counted - files.length, ran: testCache.ran + files.length };
    if (!files.length) return result({ passed: counted, failed: [], files: counted });
    enter('tests'); enterStep(stepLabelFor('tests'));
    const cores = cpu.cores(), wholeRemote = remoteTrial && !localOnly ? remoteTrial : null;
    const localReading = (name = hostname()): HostReading => ({ name, cores, busy: 0, steal: 0, celsius: null, limit: Infinity, away: false });
    const hosts = localOnly ? [] : wholeRemote ? [wholeRemote.host] : (input.remote?.hosts ?? await shardHosts());
    const transport = shardTransport = wholeRemote ? wholeRemote.transport : hosts.length ? shardSshSession(run) : undefined;
    const readHosts = transport ? readHostsFor(transport, cores, input.remote?.hostsFile) : null;
    if (wholeRemote) wholeRemote.reading = (await readHosts!([wholeRemote.host]))[1] ?? wholeRemote.reading;
    const initialReadings = wholeRemote ? [localReading(), wholeRemote.reading] : hosts.length ? await readHosts!(hosts) : [];
    const readings = wholeRemote || !hosts.length ? initialReadings : [initialReadings[0]!, ...(await rereadHot(readHosts!, initialReadings.slice(1)))];
    const overloaded = readings.slice(1).filter(isOverloadedHost);
    for (const reading of overloaded) { const reason = overloadedHostReason(reading); reading.reason ??= reason; log.push(`[remote] skipped ${reading.name}: ${reason}`); }
    const remoteLanes = readings.slice(1).filter(readyHost).reduce((sum, reading) => sum + Math.floor(realFreeCores(reading)), 0);
    const fileTexts = new Map<string, Promise<string>>();
    const readTestFile = (file: string) => { let text = fileTexts.get(file); if (!text) fileTexts.set(file, text = readCheckoutFile(file)); return text; };
    const split = await splitLocalOnlyTests(files, readTestFile, hosts.length ? { remoteBrowser: () => trialImageHasBrowser(runImage ?? trialImage(), run) } : {});
    if (split.browserLocalOnly) log.push('browser tests stay on this machine: the trial image lacks a browser');
    const durations = await checkoutDurations(localPrepared ? worktree : null, input.root, strategy.durations, { baseTip: input.baseTip, mergeSha: input.mergeSha, selectorApproved: input.selectorApproved, run });
    const browserSet = new Set((await Promise.all(files.map(async file => isBrowserTestFile(file, await readTestFile(file).catch(() => '')) ? file : null))).filter((file): file is string => file !== null));
    const shards: string[][] = [], pinned: boolean[] = [], load: boolean[] = [], browser: boolean[] = [];
    for (const pool of [{ files: split.remoteable, lanes: wholeRemote ? Math.max(1, remoteLanes || trialShardLanes(cores)) : trialShardLanes(cores) + remoteLanes, local: false }, { files: split.localOnly, lanes: trialShardLanes(cores), local: true }]) {
      const loadFiles = pool.files.filter(isLoadTestFile).sort((a, b) => (durations[b] ?? 0) - (durations[a] ?? 0) || a.localeCompare(b));
      const browserFiles = pool.files.filter(file => !isLoadTestFile(file) && browserSet.has(file)).sort((a, b) => (durations[b] ?? 0) - (durations[a] ?? 0) || a.localeCompare(b));
      const regularFiles = pool.files.filter(file => !isLoadTestFile(file) && !browserSet.has(file));
      for (const file of loadFiles) { shards.push([file]); pinned.push(pool.local); load.push(true); browser.push(false); }
      for (const file of browserFiles) { shards.push([file]); pinned.push(pool.local); load.push(false); browser.push(true); }
      for (const group of input.groupSize === undefined ? shardTestFiles(regularFiles, pool.lanes, durations) : groupTestFiles(regularFiles, input.groupSize)) { shards.push(group); pinned.push(pool.local); load.push(false); browser.push(false); }
    }
    const slots = await import('../master/verification-slots.js'), slotsDirectory = input.slotsDirectory ?? setting(slots.slotsDirectoryVariable);
    const { lanes, breadth } = trialShardBreadth(wholeRemote ? wholeRemote.reading.cores : cores, shards.length, wholeRemote ? null : await trialAffordableFiles(input.memory));
    const skippedOverloaded = overloaded.map(reading => `${machineName(reading.name)} (load ${reading.busy} on ${reading.cores} cores)`);
    input.onTiming?.(`tests: ${lanes} lanes, breadth ${breadth}${skippedOverloaded.length ? `; skipped overloaded ${skippedOverloaded.join(', ')}` : ''}`, 0);
    const settledShards: ({ group: TrialGroup; entries: string[]; unattributed: TrialRunnerError | null; passed: string[]; records: string; machine: string; durationMs: number; finishedAt: number } | undefined)[] = [];
    const localMachine = machineName(readings[0]?.name ?? hostname()), dropped = new Map<string, HostDroppedError>();
    let stopped: unknown = null, outputShown = false;
    const running: string[] = [];
    const session = wholeRemote ? wholeRemote.session : hosts.length
      ? openRemoteSession(transport, readings, { readHost: async target => (await readHosts!([target]))[1] ?? null, onLog: onRemoteLog })
      : null;
    const shard = async (index: number, remote?: string) => {
      const group = shards[index]!, entries: string[] = [];
      try {
        const argv = (list: string, records: string) => [...check.argv.slice(1), ...input.reporter?.args ?? [], '--files-from', list, '--durations', records, `--test-concurrency=${breadth}`, `--file-timeout=${trialFileTimeoutMs}`];
        const shardAt = now();
        let tests: Ended, recordText: string, verdictError: string | undefined, shardDurationMs = 0, shardFinishedAt = shardAt;
        try {
          if (remote) {
            const held = !wholeRemote && slotsDirectory ? await slots.takeHostSlot(slotsDirectory, remote, `${slots.testMergeLabel(input.key ?? input.mergeSha.slice(0, 12))} shard ${index + 1}`, setting(slots.projectVariable)) : null;
            if (!wholeRemote && slotsDirectory && !held) throw new HostBusyError(remote);
            const cpus = Math.max(breadth, Math.floor(readings[hosts.indexOf(remote) + 1]?.cores ?? 0));
            const ended = await session!.run(remote, index, group, (list, records) => [check.argv[0]!, ...argv(list, records)], cpus).finally(() => held?.release());
            entries.push(`$ [${remote}] ${check.argv.join(' ')} (shard ${index + 1})\n${ended.out}`);
            tests = remoteEnded(ended); recordText = ended.records; verdictError = ended.verdictError;
          } else {
            await ensureLocalReady({ build: !wholeRemote });
            const list = join(checkout!.directory, `tests-${index + 1}.txt`), records = join(checkout!.directory, `tests-${index + 1}.jsonl`);
            await writeFile(list, `${group.join('\n')}\n`);
            tests = await onThisMachine(() => child('tests', check.argv[0]!, argv(list, records), { entries }));
            recordText = await readFile(records, 'utf8').catch(() => '');
          }
        } finally {
          shardFinishedAt = now(); shardDurationMs = Math.max(0, shardFinishedAt - shardAt);
          input.onTiming?.(`tests: shard ${index + 1}${remote ? ` on ${remote}` : ''}`, shardDurationMs);
        }
        input.reporter?.output(tests.out);
        const recorded = runnerRecords(recordText), inGroup = recorded.filter(record => group.includes(record.file));
        const namedByRecords = inGroup.filter(record => !record.passed).map(record => record.file);
        const failing = verdictError ? [verdictError] : [...new Set(namedByRecords.length ? namedByRecords : tests.ok ? [] : failingFilesInLog(tests.out, group))];
        const passed = verdictError || (!tests.ok && !failing.length) ? [] : tests.ok && !failing.length ? group : inGroup.filter(record => record.passed && !failing.includes(record.file)).map(record => record.file);
        settledShards[index] = { group: { files: group, status: tests.status, signal: tests.signal, failed: failing }, entries, passed, records: recordText,
          machine: remote ? machineName(remote) : localMachine, durationMs: shardDurationMs, finishedAt: shardFinishedAt,
          unattributed: !tests.ok && !failing.length ? runnerFailure('tests', tests, group, inGroup.length) : null };
        const ended = settledShards.filter(shard => shard !== undefined), slowest = slowestFile(ended.map(shard => shard.records).join('\n'));
        const shown = !outputShown || !tests.ok; outputShown = true;
        input.onStep?.(stepLabel, { tests: { passed: cached.size + ended.reduce((sum, shard) => sum + shard.passed.length, 0), failed: new Set(ended.flatMap(shard => shard.group.failed)).size, files: counted, ...(slowest ? { slowest } : {}) },
          ...(shown ? { output: maskSecrets(entries.join('\n')).slice(-4000) } : {}) });
      } catch (error) {
        if (error instanceof HostBusyError) throw error;
        if (error instanceof HostDroppedError) { if (!dropped.has(error.host)) dropped.set(error.host, error); throw error; }
        log.push(...entries);
        if (isTimedOut(error) || error instanceof TrialTimeoutError) running.push(...runningFiles(`${entries.join('\n')}\n${output(error)}`).map(file => `${file} (shard ${index + 1} on ${remote ? machineName(remote) : localMachine})`));
        stopped ??= isTimedOut(error) ? timeoutError('tests') : error;
      }
    };
    const release = wholeRemote ? async () => {} : await declareTrialFiles(slotsDirectory, input.key ?? input.mergeSha.slice(0, 12), lanes * breadth);
    try {
      const hostShare = (host: string) => wholeRemote ? Infinity : slotsDirectory ? slots.hostShardRoom(slotsDirectory, host) : Infinity;
      const placed = trialShardHosts(readings[0] ?? localReading('local'), hosts, readings, lanes, breadth, hostShare, Boolean(wholeRemote)), local = placed[0]!;
      const placement = await (async () => {
        const weights = shards.map(group => group.reduce((sum, file) => sum + (durations[file] ?? 0), 0));
        if (!wholeRemote) return runShardsOnHosts({ count: shards.length, hosts: placed, breadth, pinned, load, browser, weights, stopped: () => stopped !== null, run: (host, index) => shard(index, host.remote) });
        const remoteIndices = shards.map((_, index) => index).filter(index => !pinned[index]);
        const localIndices = shards.map((_, index) => index).filter(index => pinned[index]);
        const ran: string[] = [], droppedHosts = new Set<string>();
        let queuedWhileIdle = 0;
        const runSubset = (indices: number[], subsetHosts: PlacedHost<string>[], useRemote: boolean) =>
          runShardsOnHosts({ count: indices.length, hosts: subsetHosts, breadth, load: indices.map(index => load[index]!), browser: indices.map(index => browser[index]!), weights: indices.map(index => weights[index]!), stopped: () => stopped !== null, run: (host, pos) => shard(indices[pos]!, useRemote ? host.remote : undefined) });
        const runLocalSubset = async (indices: number[], build: boolean, step: string) => {
          if (!indices.length) return;
          await runLocalFallback(build, step, async () => {
            const res = await runSubset(indices, [local], false);
            indices.forEach((shardIndex, pos) => { if (res.ran[pos]) ran[shardIndex] = res.ran[pos]!; });
          });
        };
        const runRemotePool = async () => {
          if (!remoteIndices.length) return;
          const res = await runSubset(remoteIndices, [{ ...local, room: 0 }, ...placed.slice(1)], true);
          queuedWhileIdle += res.queuedWhileIdle;
          for (const host of res.dropped) droppedHosts.add(host);
          const unfinished: number[] = [];
          remoteIndices.forEach((shardIndex, pos) => { if (settledShards[shardIndex]) ran[shardIndex] = res.ran[pos] ?? wholeRemote.host; else if (stopped === null) unfinished.push(shardIndex); });
          await runLocalSubset(unfinished, true, 'host-drop fallback');
        };
        await Promise.all([runRemotePool(), runLocalSubset(localIndices, false, input.e2eFrom ? 'reproduce on base' : 'local-only tests')]);
        return { ran: ran.filter(Boolean), queuedWhileIdle, dropped: [...droppedHosts] };
      })();
      const fileDurations = settledShards.flatMap(settled => settled ? durationRecords(settled.records) : []);
      // GY-5752: a file the shards recorded a run for ran; the rest of the selected files never started.
      for (const { file, durationMs } of fileDurations) { const known = selectedCases.get(file); if (known) selectedCases.set(file, { ...known, durationMs }); }
      for (const settled of settledShards) if (settled) for (const file of [...settled.passed, ...settled.group.failed]) { const known = selectedCases.get(file); if (known && known.durationMs === undefined) selectedCases.set(file, { ...known, durationMs: 0 }); }
      if (input.onMetrics) {
        const shardsPerHost: Record<string, number> = {};
        for (const host of placement.ran) { const name = host === 'local' ? hostname() : host; shardsPerHost[name] = (shardsPerHost[name] ?? 0) + 1; }
        input.onMetrics({ shardsPerHost, hostTemperatures: readings.length ? Object.fromEntries(readings.map(reading => [reading.name, reading.celsius])) : {}, fileDurations });
      }
      if (hosts.length) { await joined; // GY-4881: the run's record is written once the lane beside it ended, so its wall time and e2e share are the trial's
        const hotHosts = [...readings.slice(1).filter(reading => !reading.away && !underHeatLimit(reading)).map(reading => reading.name),
          ...[...dropped.entries()].filter(([, error]) => /CPU sensor|too hot/i.test(error.reason)).map(([name]) => name)];
        const fallbackShards = placement.ran.filter((name, index) => name === local.name && !pinned[index]).length;
        if (hotHosts.length && fallbackShards > 0) await recordHeat('shard', fallbackShards, [...new Set(hotHosts)]);
        await recordRemoteShardRun(input.root, { ...(input.localSlot ? { label: input.localSlot } : {}), at: new Date().toISOString(), wallMs: Math.max(0, now() - startedAt), shards: placement.ran.length, remote: placement.ran.filter(name => name !== local.name).length, ...(fallbackShards ? { lead: fallbackShards } : {}), ...(e2eShare ? { e2e: e2eShare } : {}),
          queuedWhileIdle: placement.queuedWhileIdle, host: local.name, celsius: local.reading.celsius,
          hosts: readings.map(reading => ({ name: reading.name, away: reading.away || placement.dropped.includes(reading.name), reason: dropped.get(reading.name)?.reason ?? reading.reason, celsius: reading.celsius, freeCores: Math.round(realFreeCores(reading) * 10) / 10 })) }).catch(() => {});
      }
    } finally { await release(); if (!wholeRemote) await session?.close(); }
    const ran = settledShards.filter(shard => shard !== undefined);
    for (const shard of ran) log.push(...shard.entries);
    log.push(...[...dropped.values()].map(error => `[remote] ${error.message}; its shard runs on another host`));
    if (stopped instanceof TrialTimeoutError) throw timeoutError('tests', tail(), running);
    if (stopped !== null) throw stopped;
    const groups = ran.map(shard => shard.group), passedFiles = ran.flatMap(shard => shard.passed);
    if (dependencies && passedFiles.length) await recordPasses(caches, [...resultKeys(passedFiles).values()]).catch(() => {});
    const failingOutput = ran.filter(shard => shard.group.failed.length).map(shard => shard.entries.at(-1)!);
    const unattributed = ran.find(shard => shard.unattributed)?.unattributed ?? null;
    const failed = [...new Set(groups.flatMap(group => group.failed))];
    if (!failed.length && unattributed) throw unattributed;
    const allRecords = ran.map(shard => shard.records).join('\n');
    if (!failed.length && strategy.durations) await refreshDurations(input.root, strategy.durations, allRecords, files).catch(() => {});
    const worst = groups.find(group => group.status !== 0), slowest = slowestFile(allRecords);
    return { ...result({ passed: Math.max(0, counted - failed.length), failed, files: counted }, worst ? exitCode({ status: worst.status, signal: worst.signal, cause: undefined }) : 0, groups,
      failingOutput.length && log.join('\n').length > tailLength ? failureTail(failingOutput) : tail()), ...(slowest ? { slowest } : {}) };
  };
  const runBody = async (): Promise<TrialRun> => {
    selectedCases.clear();
    const early = await scan() ?? await installAndBuild({ remote: remoteTrial !== null });
    if (early) return early;
    let preMerge: TrialCheckDeclaration[] | null = null;
    let declaration: string | null = null;
    for (const name of configFiles) if (!declaration && await holds(name)) declaration = name;
    if (declaration) {
      const declared = declaredPreMerge(await readCheckoutFile(declaration, remoteTrial !== null), declaration);
      if ('refusal' in declared) {
        log.push(declared.refusal);
        return finish('pass', { passed: 0, failed: [declaration], files: 0 }, null, undefined, undefined, { failingCase: declared.refusal });
      }
      preMerge = declared.preMerge;
    }
    const checks = repositoryTrialChecks({ preMerge, scripts: packageScripts, manager: { test: testArgv(manager, affected), run: manager.name === 'pnpm' ? pnpm(manager.version, 'run') : ['npm', 'run'] } });
    if (input.only === undefined) return await runChecks(checks);
    const named = checks.find(entry => entry.check === input.only);
    if (!named) throw new Error(`No pre-merge check named ${input.only}; this head declares: ${checks.map(entry => entry.check).join(', ') || 'none'}`);
    const { paths: _paths, ...only } = named;
    return await runChecks([only]);
  };
  const closeRemoteTrial = async () => {
    const activeRemote = remoteTrial as { session: ReturnType<typeof remoteShardSession> } | null;
    if (activeRemote) { await activeRemote.session.close().catch(() => {}); remoteTrial = null; }
    hostSteps.close();
  };
  const trial = async (): Promise<TrialRun> => {
    try {
      if (input.trialHost) {
        const prepared = await prepareRemote();
        if (typeof prepared === 'object') return prepared;
        if (prepared) {
          try { return await runBody(); }
          catch (error) {
            if (signal?.aborted || !(error instanceof HostDroppedError)) throw error;
            log.push(`[remote] trial host ${remoteTrial!.host} dropped (${error.reason}); falling back to this machine`);
            await closeRemoteTrial(); trialRunHost = machineName(hostname());
          }
        }
      }
      return await withLocalFallbackSlot('host-drop fallback', async () => { await prepare(); return await image() ?? await runBody(); });
    } catch (error) {
      if (error instanceof TrialTimeoutError || error instanceof TrialRunnerError || trialOverloadFault(error)) throw error;
      log.push(`trial checkout failed: ${errorMessage(error)}`);
      if (isTimedOut(error) || now() >= deadline) throw timeoutError();
      throw error;
    }
  };
  const cpu = trialCpuMonitor(input.cpu, input.cores);
  let settled: { verdict: TrialRun } | { error: unknown };
  try { settled = { verdict: await trial() }; } catch (error) { settled = { error }; } finally {
    cpu.close(); closeStep(); await closeRemoteTrial(); await shardTransport?.close().catch(() => {});
    const activeFallback = localFallbackSlot as HeldSlot | null;
    if (activeFallback) { activeFallback.release(); localFallbackSlot = null; }
  }
  const setAttemptContext = (error: unknown) => { if (typeof error === 'object' && error) { const cpuLines = trialCpuLines(log); attemptContext.set(error, { phase, phases: enter(), host: trialRunHost, ...(cpuLines.length ? { cpu: cpuLines } : {}) }); } };
  if ('error' in settled) setAttemptContext(settled.error);
  if (guarded && lookupPoisoned(guarded)) { settled = { error: new TrialEnvironmentError(guarded) }; setAttemptContext(settled.error); }
  const failures: { directory: string; cause: unknown }[] = [];
  for (const directory of [temporary, home, place]) if (directory) await clear(directory).catch(cause => { failures.push({ directory, cause }); });
  const activeCheckout = checkout as Awaited<ReturnType<typeof allocateSessionCheckout>> | null;
  if (activeCheckout) await (input.remove ?? removeSessionCheckout)(input.root, input.base, activeCheckout.directory, input.run).catch(cause => { failures.push({ directory: activeCheckout.directory, cause }); });
  await releaseKeptLock(); await releaseKeptUse();
  const withCases = (verdict: TrialRun): TrialRun => selectedCases.size
    ? { ...verdict, cases: [...selectedCases].map(([file, entry]): TrialCaseCost => ({ case: file, ...(entry.reason ? { reason: entry.reason } : {}), ran: entry.ran === 'reused' ? 'reused' : entry.durationMs === undefined ? 'not run' : 'run', seconds: entry.ran === 'run' && entry.durationMs !== undefined ? caseSeconds(entry.durationMs) : 0 })) }
    : verdict;
  const failure = failures[0];
  if (failure) {
    const verdict = 'verdict' in settled ? withCases(settled.verdict) : null;
    const outcome = verdict ? `the trial itself answered build ${verdict.build}, ${verdict.tests.failed.length} failing test file(s)` : `the trial itself failed: ${errorMessage((settled as { error: unknown }).error)}`;
    const cleanup = new TrialCleanupError(failure.directory, verdict, failure.cause, outcome);
    setAttemptContext(cleanup);
    throw cleanup;
  }
  if ('error' in settled) throw settled.error;
  return withCases(settled.verdict);
}
