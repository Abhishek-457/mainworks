// Concern: one merge-trial attempt's lifted state (TrialAttempt) and its child runs, output, failures and recorded verdicts (trialAttemptLog).
import { trialCpuLines, type TrialCpuReading } from './trial-cpu.js';
import { constants, hostname } from 'node:os';
import { benchHost, localBenchKey } from '../hosts.js';
import { type ChildRun } from '../child-runner.js';
import { allocateSessionCheckout } from '../install/worktree-root.js';
import { type PackageManager } from '../package-manager.js';
import { gitleaksIgnorePath, runSecretScan, secretScanArgv, secretScanCacheDirectory } from './secret-scan.js';
import { type TrialE2eCase } from './e2e-trial.js';
import { underTestRunner } from '../runtime-environment.js';
import { trialContainerBoundary } from './trial-container.js';
import { type HeldSlot } from '../master/verification-slots.js';
import { HostBusyError, type ShardSshSession, remoteShardSession, type HostReading } from './remote-shards.js';
import { containerWaitSteps, heatWaitSeconds, TrialHeatError, trialContainerFault, missingImageFault } from './trial-load.js';
import { nestedSandboxDenied } from './trial-apparmor.js';
import { wrapReport } from '../proof-runner.js';
import { type Ended, type TrialPhase, ansiEscape, failureTail, networkFaultHost, readOnlyPath, repositoryCheckFailure, runnerDiagnosticTailLength, TrialHostFaultError, TrialReadOnlyError, TrialRunnerError, TrialSandboxFaultError, TrialTimeoutError } from './trial-log.js';
import type { TrialRun, RunTrialInput, TrialGroup } from './trial.js';

/** What one trial attempt's lifted steps read and write of runTrialAttempt's own state (GY-5079). */
export interface TrialAttempt {
  readonly input: RunTrialInput;
  readonly run: ChildRun;
  readonly now: () => number;
  readonly startedAt: number;
  readonly deadline: number;
  signal: AbortSignal | undefined;
  joined: Promise<void> | undefined;
  readonly log: string[];
  readonly e2e: TrialE2eCase[];
  testCache: { cached: number; ran: number; };
  readonly remaining: () => number;
  readonly tail: () => string;
  readonly isTimedOut: (error: unknown) => boolean;
  readonly enter: (next?: TrialPhase) => { install: number; build: number; selection: number; tests: number; };
  readonly timeoutError: (targetPhase?: TrialPhase, detail?: string, running?: readonly string[]) => TrialTimeoutError;
  readonly hostSteps: { setStep: (step: string) => void; run<T>(target: string, step: string, body: () => Promise<T>): Promise<T>; close(): void; };
  stepLabel: string;
  stepAt: number;
  e2eStep: { label: string; at: number; };
  readonly e2eDone: boolean;
  readonly closeStep: () => void;
  readonly stepSeconds: (ms: number) => string;
  readonly imageWait: (reason: string | null) => void;
  readonly enterStep: (label: string) => void;
  checkout: Awaited<ReturnType<typeof allocateSessionCheckout>> | null;
  readonly roots: readonly string[];
  home: string | null;
  temporary: string | null;
  place: string | null;
  worktree: string;
  guarded: string | null;
  env: Record<string, string>;
  wrapper: string[];
  unqueued: string[] | undefined;
  boundary: ReturnType<typeof trialContainerBoundary>;
  runImage: string | undefined;
  dependencies: string | null;
  warm: string | null;
  caches: string;
  localPrepared: boolean;
  localDepsReady: boolean;
  localBuilt: boolean;
  readonly slotGate: (fn: () => Promise<void>) => Promise<void>;
  readonly readyGate: (fn: () => Promise<void>) => Promise<void>;
  localFallbackSlot: HeldSlot | null;
  localFallbackSlotDepth: number;
  localFallbackPreviousStep: string;
  hostYielded: boolean;
  readonly firstRemoteStepIndex: number;
  remoteTrial: { host: string; shortHost: string; reading: HostReading; transport: ShardSshSession; session: ReturnType<typeof remoteShardSession>; stepIndex: number } | null;
  trialRunHost: string;
  readonly stepLabelFor: (label: string, localOnly?: boolean) => string;
  readonly onRemoteLog: (line: string) => void;
  readonly gitAt: (cwd: string, args: string[], signal?: AbortSignal) => Promise<string>;
  readonly gitRoot: (args: string[], signal?: AbortSignal) => Promise<string>;
  readonly gitShow: (path: string) => Promise<string>;
  readonly readCheckoutFile: (path: string, fromGit?: boolean) => Promise<string>;
  readonly keptSha: string | null;
  readonly keptEntry: string | null;
  kept: string | null;
  reused: boolean;
  releaseKeptLock: () => Promise<void>;
  releaseKeptUse: () => Promise<void>;
  e2eOverlay: string[];
  proofOverlay: string[];
  needsExclusive: boolean;
  readonly diffFromE2e: (cwd: string, paths: readonly string[], filter?: string) => Promise<string[]>;
  readonly editedProofFiles: (cwd: string) => Promise<string[]>;
  readonly nearCheckoutRoot: () => Promise<string | null>;
  readonly child: (phase: TrialTimeoutError["phase"], command: string, args: string[], options?: { env?: NodeJS.ProcessEnv; entries?: string[]; wrapper?: string[]; imageResent?: boolean; }) => Promise<Ended>;
  readonly hostEnded: (ended: Ended) => boolean;
  readonly toolchainStartFailed: (ended: Ended) => boolean;
  readonly readOnly: (phase: string, ended: Ended) => void;
  readonly fetching: (phase: string, step: () => Promise<Ended>) => Promise<Ended>;
  readonly runnerFailure: (phase: TrialRunnerError["phase"], ended: Ended, files?: string[], finished?: number) => TrialRunnerError;
  readonly failBuild: (failed?: string[], detail?: { failingCase?: string | null; timedOut?: boolean; }) => Promise<TrialRun>;
  readonly holds: (path: string) => Promise<boolean>;
  readonly remoteEnded: (ended: { ok: boolean; out: string; status: number | null; }) => Ended;
  readonly remoteStep: (stepPhase: TrialTimeoutError["phase"], argv: readonly string[], extraEnv?: Record<string, string>, options?: { network?: boolean; timeoutMs?: number; }) => Promise<Ended>;
  packageScripts: Record<string, unknown> | undefined;
  nodePackage: boolean;
  manager: PackageManager;
  affected: string[] | null;
  readonly ensureLocalReady: (options?: { build?: boolean; }) => Promise<void>;
  readonly cpu: { sample: () => TrialCpuReading | null; cores: () => number; finish: (step: string, before: TrialCpuReading | null, timedOut: boolean, log: (line: string) => void) => void; close: () => void; };
}

/** runTrialAttempt's child runs, their output and failures, and the verdicts it records. */
export function trialAttemptLog(a: TrialAttempt) {
  const output = (error: unknown) => { const f = error as { stdout?: unknown; stderr?: unknown; message?: string }; return `${typeof f.stdout === 'string' ? f.stdout : ''}${typeof f.stderr === 'string' ? f.stderr : ''}` || String(f.message ?? error); };
  const ending = (error: unknown) => { const f = error as { status?: number | null; signal?: string | null; cause?: unknown }; const cause = f.cause instanceof Error ? f.cause.message : f.cause === undefined ? null : String(f.cause); return `[exit ${f.signal ? `signal ${f.signal}` : `status ${f.status ?? 'unknown'}`}${cause ? `: ${cause}` : ''}]`; };
  const exitCode = (ended: { status: number | null; signal: string | null; cause: unknown }) =>
    ended.cause !== undefined ? -1 : typeof ended.status === 'number' ? ended.status : ended.signal ? 128 + (constants.signals[ended.signal as NodeJS.Signals] ?? 0) : -1;
  const endedOf = (error: unknown, out: string): Ended => {
    const failed = error as { status?: number | null; signal?: string | null; cause?: unknown };
    let status = typeof failed.status === 'number' ? failed.status : null, signal: string | null = failed.signal ?? null;
    if (signal === null && status !== null && status > 128 && status < 160) {
      const name = (Object.entries(constants.signals) as [string, number][]).find(([, value]) => value === status! - 128)?.[0] ?? null;
      if (name) { signal = name; status = null; }
    }
    return { ok: false, out, status, signal, cause: failed.cause };
  };
  const child = async (phase: TrialTimeoutError['phase'], command: string, args: string[], options: { env?: NodeJS.ProcessEnv; entries?: string[]; wrapper?: string[]; imageResent?: boolean } = {}): Promise<Ended> => {
    const entries = options.entries ?? a.log, cpuBefore = a.cpu.sample();
    let out: string;
    if (a.signal?.aborted) throw a.signal.reason;
    try { out = String(await a.run(command, args, { group: true, cwd: a.worktree, env: (options.env ?? a.env) as Record<string, string>, timeoutMs: a.remaining(), ...(options.wrapper ?? a.wrapper ? { wrapper: options.wrapper ?? a.wrapper } : {}), ...(a.signal ? { signal: a.signal } : {}), onStderr: containerWaitSteps(a.input.onStep, () => a.stepLabel) })); }
    catch (error) {
      const out = output(error), ended = endedOf(error, out);
      const timedOut = a.isTimedOut(error) || a.now() >= a.deadline || repositoryCheckFailure(out).timedOut || /Timed out waiting \d+ms from config\.webServer|file timed out|file timeout/i.test(out);
      a.cpu.finish(a.stepLabel, cpuBefore, timedOut, line => entries.push(line));
      if (timedOut && heatWaitSeconds(out) > 60) { entries.push(`$ ${command} ${args.join(' ')}\n${out}`); throw new TrialHeatError(a.stepLabel, heatWaitSeconds(out)); }
      entries.push(`$ ${command} ${args.join(' ')}\n${out}\n${ending(ended)}`);
      if (a.isTimedOut(error) || a.now() >= a.deadline) throw a.timeoutError(phase);
      const missing = missingImageFault(out);
      if (missing && !options.imageResent) {
        entries.push(`[rerun] the ${phase} step found ${missing.reason}; provisioning it and running the step once more`);
        await a.input.ensureTrialImage?.().catch(() => {});
        return child(phase, command, args, { ...options, imageResent: true });
      }
      if (missing) { const reason = `${missing.reason} on ${hostname()}`; await benchHost(localBenchKey, reason, missing.image ? { image: missing.image } : {}).catch(() => {}); throw new TrialHostFaultError(phase, null, reason); }
      const fault = trialContainerFault(out);
      if (fault) throw new TrialHostFaultError(phase, null, fault.slice(fault.indexOf(': ') + 2));
      const denied = nestedSandboxDenied.exec(out.replace(ansiEscape, ''));
      if (denied) throw new TrialSandboxFaultError(phase, denied[0]);
      return ended;
    }
    a.cpu.finish(a.stepLabel, cpuBefore, a.now() >= a.deadline, line => entries.push(line));
    entries.push(`$ ${command} ${args.join(' ')}\n${out}`);
    if (a.now() >= a.deadline) throw a.timeoutError(phase);
    return remoteEnded({ ok: true, out, status: 0 });
  };
  const hostEnded = (ended: Ended) => !ended.ok && (ended.signal !== null || ended.cause !== undefined);
  const wrapperExecFailed = /^bwrap: execvp (?:node|npm|npx): No such file or directory\s*$/m;
  const toolchainStartFailed = (ended: Ended) => !ended.ok && (() => {
    const diagnostic = ended.out.replace(ansiEscape, '');
    return wrapperExecFailed.test(diagnostic) || /^(?:mise ERROR (?:Config files in .+ are not trusted|No version is set for tool (?:node|npm|npx))\s*$|.*(?:env:|sh:)\s+(?:(?:line )?\d+:\s+)?['‘"]?(?:node|npm|npx)['’"]?:\s+(?:command not found|not found|No such file or directory)\s*$)/m.test(diagnostic);
  })();
  const readOnly = (phase: string, ended: Ended) => {
    if (ended.ok) return;
    const path = readOnlyPath(ended.out), granted = [a.checkout?.directory ?? null, a.place, a.kept, a.temporary, a.home].filter((directory): directory is string => !!directory);
    if (path && granted.some(directory => path === directory || path.startsWith(`${directory}/`))) throw new TrialReadOnlyError(phase, path);
  };
  const fetching = async (phase: string, step: () => Promise<Ended>): Promise<Ended> => {
    const first = await step();
    if (first.ok || !networkFaultHost(first.out)) return first;
    a.log.push(`[rerun] the ${phase} step failed fetching from ${networkFaultHost(first.out)}; running it once more`);
    const again = await step(), host = again.ok ? null : networkFaultHost(again.out);
    if (host) throw new TrialHostFaultError(phase, host);
    return again;
  };
  const runnerFailure = (phase: TrialRunnerError['phase'], ended: Ended, files: string[] = [], finished = 0) =>
    new TrialRunnerError(phase, ended.status, ended.signal, files, finished, failureTail([`${ended.out}\n${ending(ended)}`], runnerDiagnosticTailLength), a.input.mergeSha, Math.max(0, a.now() - a.startedAt));
  const finish = async (build: TrialRun['build'], tests: TrialRun['tests'], runnerExit: number | null = null, groups?: TrialGroup[], logTail?: string, detail?: { failingCase?: string | null; timedOut?: boolean }): Promise<TrialRun> => {
    // GY-5144: when the parallel test lane finishes (e.g. empty selection) while the e2e lane is still running, restore phase and step to the e2e lane before awaiting it.
    const last = a.stepLabel || a.e2eStep.label, line = a.stepLabel ? `[step] ${a.stepLabel} took ${a.stepSeconds(a.now() - a.stepAt)}` : ''; a.closeStep();
    if (a.joined && !a.e2eDone && a.e2eStep.label) { a.enter('tests'); a.hostSteps.setStep(a.e2eStep.label); a.input.onStep?.(a.e2eStep.label); }
    await a.joined; const closed = a.enter(); if (line) a.log.push(line); // GY-4881: the lane run beside is in before the verdict; its own last step wrote its line when it ended
    const failedE2e = a.e2e.some(entry => entry.failed > 0 || entry.missing || entry.executed === 0);
    const heat = build === 'fail' || tests.failed.length ? heatWaitSeconds(a.log.join('\n')) : 0;
    if (heat > 60) throw new TrialHeatError(last, heat, build === 'fail' || failedE2e ? [] : tests.failed);
    const cpuLines = trialCpuLines(a.log);
    return { build, tests, durationMs: Math.max(0, a.now() - a.startedAt), logTail: logTail === undefined ? a.tail() : `${logTail}${line ? `\n${line}` : ''}`, runnerExit, ...(groups ? { groups } : {}), phases: closed, host: a.remoteTrial?.shortHost ?? a.trialRunHost, ...(cpuLines.length ? { cpu: cpuLines } : {}),
      ...(detail?.failingCase ? { failingCase: detail.failingCase } : {}), ...(detail?.timedOut ? { timedOut: true } : {}), ...(a.testCache.cached + a.testCache.ran ? { testCache: a.testCache } : {}), ...(a.e2e.length ? { e2e: a.e2e } : {}) };
  };
  const failBuild = (failed: string[] = [], detail?: { failingCase?: string | null; timedOut?: boolean }) =>
    finish('fail', { passed: 0, failed, files: 0 }, null, undefined, undefined, detail);
  const holds = async (path: string) => {
    try { await a.gitRoot(['cat-file', '-e', `${a.input.mergeSha}:${path}`]); return true; }
    catch { /* absent, or unreadable: the listing below tells them apart */ }
    let listing: string;
    try { listing = await a.gitRoot(['ls-tree', '--name-only', a.input.mergeSha, '--', path]); }
    catch (error) {
      const out = output(error);
      a.log.push(`$ git ls-tree --name-only ${a.input.mergeSha} -- ${path}\n${out}\n${ending(error)}`);
      if (a.isTimedOut(error) || a.now() >= a.deadline) throw a.timeoutError('install');
      const ended = endedOf(error, out);
      throw runnerFailure('install', { ...ended, cause: ended.cause ?? `could not read ${path} from ${a.input.mergeSha.slice(0, 12)}` });
    }
    return listing.split('\n').some(line => line.trim() === path);
  };
  const remoteEnded = (ended: { ok: boolean; out: string; status: number | null }): Ended => ({ ok: ended.ok, out: ended.out, status: ended.status, signal: null, cause: undefined });
  const remoteStep = async (stepPhase: TrialTimeoutError['phase'], argv: readonly string[], extraEnv?: Record<string, string>, options?: { network?: boolean; timeoutMs?: number }): Promise<Ended> => {
    const active = a.remoteTrial!;
    const fullArgv = extraEnv && Object.keys(extraEnv).length ? ['/usr/bin/env', ...Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`), ...argv] : argv;
    for (;;) {
      if (a.signal?.aborted) throw a.signal.reason;
      try {
        const ended = await active.session.step(active.host, active.stepIndex++, fullArgv, Math.max(1, Math.floor(active.reading.cores)), options);
        a.log.push(`$ [${active.shortHost}] ${argv.join(' ')}\n${ended.out}`);
        if (ended.verdictError) throw runnerFailure(stepPhase, { ok: false, out: ended.out, status: ended.status, signal: null, cause: ended.verdictError });
        if (a.now() >= a.deadline) throw a.timeoutError(stepPhase);
        return remoteEnded(ended);
      } catch (error) {
        if (error instanceof HostBusyError) { if (a.now() >= a.deadline) throw a.timeoutError(stepPhase); await new Promise(done => setTimeout(done, 250)); continue; }
        if (a.isTimedOut(error) && options?.timeoutMs !== undefined && a.now() < a.deadline) throw error;
        if (a.isTimedOut(error) || a.now() >= a.deadline) throw a.timeoutError(stepPhase);
        throw error;
      }
    }
  };
  const scan = async (): Promise<TrialRun | undefined> => {
    const scanFn = a.input.secretScan === false ? null : a.input.secretScan ?? (underTestRunner() ? null : runSecretScan);
    if (!scanFn) return;
    a.enterStep(a.stepLabelFor('scan'));
    const badScanStatus = (ended: Ended) => runnerFailure('install', { ...ended, cause: ended.cause ?? (ended.signal ? undefined : `gitleaks exited with status ${ended.status ?? 'unknown'}, not its findings status`) });
    const secretFound = () => { a.enter('build'); return failBuild(['secret-scan']); };
    if (a.remoteTrial && scanFn === runSecretScan) {
      const args = secretScanArgv('.', 'gitleaks', await holds(gitleaksIgnorePath), a.input.baseTip);
      const remote = await remoteStep('install', ['/bin/sh', '-c', 'command -v gitleaks >/dev/null 2>&1 || exit 127; exec "$@"', 'sh', ...args]);
      if (remote.ok) return;
      if (remote.status === 1) return secretFound();
      if (remote.status !== 127) throw badScanStatus(remote);
    }
    const useRoot = !!(a.remoteTrial && !a.localPrepared), scanCwd = useRoot ? a.input.root : a.worktree;
    const scanned = await scanFn({ worktree: scanCwd, ...(useRoot ? { head: a.input.mergeSha } : {}), cacheDirectory: secretScanCacheDirectory(a.input.base), run: a.run, timeoutMs: a.remaining(), ...(a.input.baseTip ? { baseTip: a.input.baseTip } : {}) });
    if (!scanned.ok) {
      a.log.push(`$ ${secretScanArgv(scanCwd, undefined, undefined, a.input.baseTip, useRoot ? a.input.mergeSha : 'HEAD').join(' ')}\n${scanned.detail}`);
      if (scanned.unavailable) throw runnerFailure('install', { ok: false, out: scanned.detail, status: null, signal: null, cause: scanned.detail });
      if (scanned.execution) {
        if (scanned.execution.timedOut || a.now() >= a.deadline) throw a.timeoutError('install');
        throw badScanStatus(endedOf(scanned.execution, scanned.detail));
      }
      return secretFound();
    }
  };
  const finishTests = async (...verdict: Parameters<typeof finish>) => {
    if (a.input.countProofs) {
      const proofGit: ChildRun = (command, args) => a.run(command, args, { timeoutMs: a.remaining() });
      const reports = new Map<string, string>();
      await a.input.countProofs(a.remoteTrial ? {
        root: a.input.root, rev: a.input.mergeSha, scratch: '/tmp', git: proofGit,
        readReport: async report => reports.get(report) ?? null,
        runner: async (command, args) => {
          a.enterStep(a.stepLabelFor('tests: proof runner'));
          const wrapped = wrapReport(command, args), ran = await remoteStep('tests', wrapped.argv);
          const xml = wrapped.read(ran.out);
          if (wrapped.report && xml !== null) reports.set(wrapped.report, xml);
        },
      } : {
        root: a.worktree, scratch: a.temporary!, git: proofGit,
        runner: async (command, args) => { a.enterStep('tests: proof runner'); const ran = await child('tests', command, args); if (hostEnded(ran)) throw runnerFailure('tests', ran); },
      });
    }
    return finish(...verdict);
  };
  const withRestoredOverlay = async <T>(files: readonly string[], releaseLock: boolean, body: () => Promise<T>): Promise<T> => {
    if (!files.length) return body();
    await a.ensureLocalReady({ build: true });
    await a.gitAt(a.worktree, ['restore', '--source', a.input.e2eFrom!, '--staged', '--worktree', '--', ...files]);
    try { return await body(); }
    finally {
      try { await a.gitAt(a.worktree, ['restore', '--source', a.input.mergeSha, '--staged', '--worktree', '--', ...files]); }
      finally { if (releaseLock) await a.releaseKeptLock(); }
    }
  };
  return { output, exitCode, endedOf, child, hostEnded, toolchainStartFailed, readOnly, fetching, runnerFailure, finish, failBuild, holds, remoteEnded, remoteStep, scan, finishTests, withRestoredOverlay };
}
