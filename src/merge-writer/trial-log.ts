// Concern: a merge trial's runner output — failing-file and failing-case parsing, log tails, test durations, the trial's error classes and no-verdict outcomes.
// A trial keeps FORCE_COLOR, so the runner's summary may carry ANSI escapes before every line it prints.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { type ChildRun } from '../child-runner.js';
import { parseFailedTests } from '../model/base-failure.js';
import { readOnlyTrialBlocker } from '../model/merge-queue.js';
import { trialAssertionBound } from '../model/merge-ledger.js';
import { addressPoolsSpent, dockerEnvironment, previewNetworkCount } from '../compose-preview.js';
import { trialAppArmorFix } from './trial-apparmor.js';
import { maskSecrets } from '../redaction.js';
import { stateDirectory } from '../install/layout.js';
import type { TrialRun } from './trial.js';

export type Ended = { ok: boolean; out: string; status: number | null; signal: string | null; cause: unknown };
export const ansiEscape = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
/**
 * The line a trial's log tail puts where it cut a failing group's output (GY-1639): what follows may
 * be the middle of a `failing tests:` summary whose heading was cut, so it reopens summary reading.
 */
const trialCutLine = "… (this group's earlier output was cut)";
/**
 * The runner's last `failing tests:` summary in one group's output (GY-1645): its heading through
 * the last line of its entries (each `test at` line, its `✖` test and the indented error), or null
 * when the output carries none. ANSI escapes are ignored when reading where it starts and ends.
 */
function failingSummary(output: string): string | null {
  const lines = output.split('\n'), plain = lines.map(line => line.replace(ansiEscape, ''));
  // Only the runner's own heading, at column zero: a child run's summary a failing test printed is indented under it.
  const start = plain.findLastIndex(line => /^✖ failing tests:\s*$/.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (!plain[end]!.trim() || /^\s/.test(plain[end]!) || /^(test at |✖ )/.test(plain[end]!))) end++;
  return lines.slice(start, end).join('\n').replace(/\n+$/, '');
}
export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
export const trialPhases = ['install', 'build', 'selection', 'tests'] as const;
export type TrialPhase = typeof trialPhases[number];
export type TrialPhaseDurations = Record<TrialPhase, number>;
export type TrialNoVerdictOutcome = 'timeout' | 'cancelled' | 'host-failure';
export interface TrialNoVerdict { outcome: TrialNoVerdictOutcome; phase: TrialPhase; reason: string; phases: TrialPhaseDurations }
const trialCancelSignals: readonly string[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
export class TrialCancelledError extends Error {
  constructor(readonly reason: string) { super(`The trial was cancelled: ${reason}`); this.name = 'TrialCancelledError'; }
}
export const refreshedDurationsPath = (root: string, path: string) => join(stateDirectory(root), basename(path));
const durationsIn = (text: string): Record<string, number> => { try { const files = (JSON.parse(text) as { files?: unknown } | null)?.files; return files && typeof files === 'object' ? files as Record<string, number> : {}; } catch { return {}; } };
export function durationRecords(records: string): { file: string; durationMs: number }[] {
  const entries: { file: string; durationMs: number }[] = [];
  for (const line of records.split('\n')) {
    try { const record = JSON.parse(line) as { file?: unknown; durationMs?: unknown }; if (typeof record.file === 'string' && typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)) entries.push({ file: record.file, durationMs: record.durationMs }); } catch { /* not a record */ }
  }
  return entries;
}
export const checkoutDurations = async (worktree: string | null, root: string, path?: string, options?: { baseTip?: string; mergeSha?: string; selectorApproved?: boolean; run?: ChildRun }): Promise<Record<string, number>> => {
  if (!path) return {};
  const gitRev = options?.baseTip && !options.selectorApproved ? options.baseTip : !worktree ? options?.mergeSha : undefined;
  const baselinePromise = gitRev && options?.run
    ? Promise.resolve(options.run('git', ['-C', root, 'show', `${gitRev}:${path}`])).then(text => durationsIn(String(text)), () => ({}))
    : worktree ? readFile(join(worktree, path), 'utf8').then(durationsIn, () => ({})) : Promise.resolve({});
  const refreshedPromise = readFile(refreshedDurationsPath(root, path), 'utf8').then(durationsIn, () => ({}));
  return Object.assign({}, ...await Promise.all([baselinePromise, refreshedPromise]));
};
export async function refreshDurations(root: string, path: string, records: string, ran: readonly string[]): Promise<void> {
  const file = refreshedDurationsPath(root, path), files = durationsIn(await readFile(file, 'utf8').catch(() => ''));
  for (const record of durationRecords(records)) if (ran.includes(record.file)) files[record.file] = record.durationMs;
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID().slice(0, 8)}`;
  await writeFile(temporary, `${JSON.stringify({ files }, null, 2)}\n`);
  await rename(temporary, file);
}
export function slowestFile(records: string): { file: string; durationMs: number } | null {
  let slowest: { file: string; durationMs: number } | null = null;
  for (const record of durationRecords(records)) {
    if (record.durationMs > (slowest?.durationMs ?? -1)) slowest = { file: record.file.slice(0, 300), durationMs: Math.round(record.durationMs) };
  }
  return slowest;
}
interface TrialCounts { passed: number; failed: number; files: number; slowest?: { file: string; durationMs: number } }
export interface TrialStepReport { output?: string; tests?: TrialCounts }
export const runnerDiagnosticTailLength = 1200;
/** GY-4773: the test files a per-file runner's output (tests/helpers/bounded-tests.mjs) shows started and not ended. */
export function runningFiles(out: string): string[] {
  const running = new Set<string>();
  for (const line of out.split('\n')) {
    const mark = /^mainworks: test file (started|ended): (.+)$/.exec(line.trim());
    if (mark?.[1] === 'started') running.add(mark[2]!); else if (mark) running.delete(mark[2]!);
  }
  return [...running];
}
export class TrialTimeoutError extends Error {
  /** `running`: each test file still running at the deadline, as `file (shard N on host)` (GY-4773). */
  constructor(readonly phase: 'install' | 'build' | 'selection' | 'tests', readonly durationMs: number, readonly logTail: string, readonly running: readonly string[] = []) {
    super(`The trial timed out during its ${phase} after ${Math.round(durationMs / 1000)}s${running.length ? `; still running at the deadline: ${running.join(', ')}` : ''}`); this.name = 'TrialTimeoutError';
  }
}
const runnerErrorLine = /\b(?:[A-Z]\w*)?Error(?:\s+\[[A-Z0-9_]+\])?:|\b(?:ERR_[A-Z0-9_]+|E(?:ACCES|ADDRINUSE|ADDRNOTAVAIL|AGAIN|AI_[A-Z0-9_]+|BADF|BUSY|CANCELED|CONN[A-Z]+|EXIST|FAULT|FBIG|HOST[A-Z]+|INTR|INVAL|IO|ISDIR|LOOP|MFILE|NAMETOOLONG|NET[A-Z]+|NFILE|NOENT|NOMEM|NOSPC|NOSYS|NOTCONN|NOTDIR|NOTEMPTY|NOTFOUND|NOTSUP|OVERFLOW|PERM|PIPE|PROTO[A-Z]*|RANGE|ROFS|TIMEDOUT|TXTBSY|WOULDBLOCK|XDEV)):/;
const firstRunnerErrorLine = (outputTail: string): string | null => {
  for (const raw of outputTail.replace(ansiEscape, '').split('\n')) {
    const line = maskSecrets(raw).trim();
    if (line && runnerErrorLine.test(line)) return line.slice(0, 300);
  }
  return null;
};
export class TrialRunnerError extends Error {
  constructor(readonly phase: 'install' | 'build' | 'selection' | 'tests', readonly status: number | null, readonly signal: string | null, readonly files: string[], readonly finished: number, readonly outputTail: string, readonly mergeSha: string, readonly durationMs: number) {
    const cause = phase === 'tests' && finished === 0 ? firstRunnerErrorLine(outputTail) : null;
    super(`The trial's ${phase} runner exited (${signal ? `signal ${signal}` : `status ${status ?? 'unknown'}`}) naming no failing test${files.length ? `; ${finished} of its ${files.length} file(s) finished` : ''}${cause ? `: ${cause}` : ''}`); this.name = 'TrialRunnerError';
  }
}
export class TrialReadOnlyError extends Error {
  constructor(phase: string, readonly path: string) {
    super(`${readOnlyTrialBlocker}: the trial's ${phase} could not write ${path}. This is a host or checkout-layout fault, not the head's: make it writable, then unblock the item`); this.name = 'TrialReadOnlyError';
  }
}
export const trialHostFaultPrefix = 'Trial-host fault';
export class TrialHostFaultError extends Error {
  constructor(readonly phase: string, readonly host: string | null, reading?: string) {
    super(host ? `${trialHostFaultPrefix}: the trial's ${phase} step could not fetch from ${host}, rerun included; this is the trial host's network, not the head's`
      : `${trialHostFaultPrefix}: the trial's ${phase} step could not start its container: ${reading}; this is the trial host's load, not the head's`); this.name = 'TrialHostFaultError';
  }
}
const trialSandboxFaultLead = `${trialHostFaultPrefix}: a nested sandbox could not start in the trial container`;
export class TrialSandboxFaultError extends Error {
  constructor(readonly phase: string, readonly line: string) {
    super(`${trialSandboxFaultLead} during the ${phase} step (${line}); this is the trial host's AppArmor, not the head's: ${trialAppArmorFix}`); this.name = 'TrialSandboxFaultError';
  }
}
export const trialHostFaultHost = (error: unknown): string | null =>
  new RegExp(`^${trialHostFaultPrefix}: .* could not fetch from (\\S+), rerun included`).exec(error instanceof Error ? error.message : '')?.[1] ?? null;
export class TrialNetworkPoolError extends Error {
  constructor(readonly networks: number | null) {
    super(`${trialHostFaultPrefix}: Docker could not create the trial's network (${addressPoolsSpent}); ${networks ?? 'an unknown number of'} Mainworks preview networks are on the trial host`); this.name = 'TrialNetworkPoolError';
  }
}
export const networkPoolFault = async (error: unknown, env: Record<string, string>) => (error instanceof Error ? error.message : String(error)).includes(addressPoolsSpent)
  ? new TrialNetworkPoolError((error as { previewNetworks?: number | null }).previewNetworks ?? await previewNetworkCount(dockerEnvironment(env, { DOCKER_HOST: 'unix:///var/run/docker.sock' }))) : null;
const localHost = /^(?:localhost|127\.[\d.]+|0\.0\.0\.0|::1|\[::1\])$/i;
export function networkFaultHost(out: string): string | null {
  const flat = out.replace(ansiEscape, '');
  const marker = /\b(?:ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED)\b|Failed to fetch|An error occurred in `next\/font`\.[^]{0,120}?\bTypeError:/.exec(flat);
  if (!marker) return null;
  const named = /\b(?:ENOTFOUND|EAI_AGAIN)\s+([\w.-]+)|\b(?:ECONNREFUSED|ETIMEDOUT|ECONNRESET)\s+([\w.-]+|\[[\da-f:]+\]):\d+/i.exec(flat);
  const nearest = [...flat.matchAll(/https?:\/\/([\w.-]+)/g)].sort((a, b) => Math.abs(a.index! - marker.index) - Math.abs(b.index! - marker.index))[0]?.[1];
  const host = named?.[1] ?? named?.[2] ?? (/Google Fonts|next\/font/.test(flat) ? 'fonts.googleapis.com' : nearest);
  return host && !localHost.test(host) ? host : null;
}
export function readOnlyPath(out: string): string | null {
  const flat = out.replace(ansiEscape, '').replace(/\n[ \t]*[|`]?(?:->)?[ \t]*/g, '');
  const at = flat.search(/read-only file system/i);
  if (at < 0) return null;
  const from = Math.max(0, at - 600), phraseFrom = at - from, phraseTo = phraseFrom + 'read-only file system'.length;
  return [...flat.slice(from, at + 300).matchAll(/[`'"](\/[^`'"\s]+)[`'"]/g)]
    .map(match => ({ path: match[1]!, distance: match.index! + match[0].length <= phraseFrom ? phraseFrom - (match.index! + match[0].length) : match.index! - phraseTo }))
    .sort((a, b) => a.distance - b.distance)[0]?.path ?? null;
}
export class TrialCleanupError extends Error {
  constructor(readonly directory: string, readonly verdict: TrialRun | null, readonly cause: unknown, outcome: string) {
    super(`The trial checkout ${directory} was not removed (${cause instanceof Error ? cause.message : String(cause)}); ${outcome}`); this.name = 'TrialCleanupError';
  }
}
export class TrialEnvironmentError extends Error {
  constructor(readonly root: string) {
    super(`The trial's temporary root ${root} gained a node_modules, .git or package.json in or above it during the trial, so the trial's answer is no verdict`); this.name = 'TrialEnvironmentError';
  }
}
export const tailLength = 4000;
/**
 * The log tail of a trial whose test groups named failing files and whose whole log outgrew the
 * tail (GY-1639): each failing group's own output, its command line and the end of what it printed
 * (the runner's `failing tests:` summary and the exit) after `trialCutLine`, sharing `tailLength` evenly. The whole
 * log's last characters are the last group's, and in a full selection that group passed, so they
 * named no failing cause. A group whose output carries a summary keeps that summary and its exit
 * line, not whatever it printed after (GY-1645), and a summary cut to its share starts at a whole
 * entry, its `test at` line, so the first test it names keeps its file whatever the command's length.
 */
export function failureTail(outputs: readonly string[], length = tailLength): string {
  const share = Math.floor((length - (outputs.length - 1)) / Math.max(1, outputs.length)), cut = `${trialCutLine}\n`;
  return outputs.map(output => {
    if (output.length <= share) return output;
    const line = output.slice(0, output.indexOf('\n') + 1), command = line.length < share / 2 ? line : '';
    const summary = failingSummary(output), exit = /\n(\[exit [^\n]*\])\s*$/.exec(output)?.[1];
    const end = exit ? `\n${exit}` : '', room = Math.max(0, share - command.length - cut.length - end.length);
    if (summary && summary.length <= room) return `${command}${cut}${summary}${end}`;
    // Keep each test's name and first assertion/child error, before its long stack.
    // Taking the end of the summary loses exactly the asset-startup diagnosis we need.
    if (summary) {
      const entries = summary.replace(ansiEscape, '').split(/(?=^test at )/m).filter(entry => /^test at /m.test(entry));
      const perEntry = Math.floor((room - Math.max(0, entries.length - 1)) / Math.max(1, entries.length));
      return `${command}${cut}${entries.map(entry => {
        // node's spec reporter prints ChildProcessError's entire invocation before its
        // stderr, then repeats the arguments in inspected properties after the stack.
        // Read the stderr property independently so inline scripts cannot consume the share.
        const childAt = entry.search(/\n  (?:ChildProcessError|Error \[ChildProcessError\]):/);
        const stderr = /^    stderr: (?!'',?$)([\s\S]*?)(?=^    \w+:|^  }\s*$)/m.exec(entry)?.[1];
        const useful = childAt >= 0 && stderr
          ? `${entry.slice(0, childAt)}\n  ChildProcessError stderr: ${stderr.trim()}`
          : entry;
        return useful.slice(0, Math.max(0, perEntry)).trimEnd();
      }).join('\n')}${end}`;
    }
    // GY-3305: a Playwright run keeps each failing test's heading, its error's first line and the
    // run's counts — never the end of its output, which the web server's teardown noise owns. Whole
    // entries in failure order, the earliest cut only when it alone outgrows the share.
    const browser = playwrightFailures(output);
    if (browser.length) {
      const counts = output.split('\n').map(line => line.replace(ansiEscape, '')).findLast(line => playwrightCounts.test(line))?.trim() ?? '';
      const entries = browser.map(failure => `${failure.file}:${failure.line} › ${failure.title}${failure.error ? `\n  ${failure.error.replace(/\n/g, '\n  ')}` : ''}`);
      const roomForEntries = share - command.length - cut.length - end.length - (counts ? counts.length + 1 : 0);
      const kept: string[] = [];
      let used = 0;
      for (const entry of entries) {
        const left = roomForEntries - used - kept.length;
        if (left <= 0) break;
        kept.push(entry.length <= left ? entry : entry.slice(0, left - 1).trimEnd());
        used += Math.min(entry.length, left);
        if (entry.length > left) break;
      }
      return `${command}${cut}${kept.join('\n')}${counts ? `\n${counts}` : ''}${end}`;
    }
    const errorAt = output.search(/^.*(?:Error(?: \[[^\]]+\])?:|error:|bwrap:).*$/m);
    if (errorAt >= 0) {
      const first = output.slice(errorAt, errorAt + Math.floor(room / 2));
      const last = output.slice(-Math.max(0, room - first.length - 1));
      return `${command}${cut}${first}\n${last}`;
    }
    const kept = output.slice(-room), whole = kept.slice(kept.indexOf('\n') + 1);
    return `${command}${cut}${whole}${end}`;
  }).join('\n').slice(-length);
}
const testFile = /[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?/g;
/** A Playwright failure summary heading: `  2) [chromium] › browser-tests/x.spec.ts:10:1 › title`. */
const playwrightHeading = /^\s*\d+\)\s+(?:\[[^\]]+\]\s+›\s+)?([\w./-]+\.(?:spec|test)\.[cm]?[jt]sx?):(\d+):\d+\s+›\s+(.+?)\s*$/;
/** Playwright's end-of-run count line: `  89 passed, 2 failed (2.1m)`. */
const playwrightCounts = /^\s*\d+ (?:passed|failed|flaky|skipped|interrupted|did not run)\b/;
/**
 * One failure a Playwright run's output names (GY-3305): the spec file and line its summary heading
 * carries, the test title, and the first line of the error block that follows the heading — the
 * identity a browser run must keep in its verdict and records when its teardown noise (web-server
 * shutdown warnings, pool-end errors) crowds the log's tail. Only the numbered summary headings
 * name the file; the run's `✘` progress lines carry the title alone.
 */
interface PlaywrightFailure { file: string; line: number; title: string; error: string | null }
/** Every failure a Playwright run's output names, in log order, deduplicated by file, line and title. */
export function playwrightFailures(log: string): PlaywrightFailure[] {
  const lines = log.split('\n').map(line => line.replace(ansiEscape, ''));
  const failures: PlaywrightFailure[] = [];
  for (let at = 0; at < lines.length; at++) {
    const heading = playwrightHeading.exec(lines[at]!);
    if (!heading) continue;
    // The error block sits between the heading and the next heading or the counts line; keep the
    // full multiline assertion message (Error, Locator, Expected, Received, spec line) up to the cap (GY-4089).
    const block: string[] = [];
    for (let next = at + 1; next < lines.length; next++) {
      const line = lines[next]!;
      if (playwrightHeading.test(line) || playwrightCounts.test(line)) break;
      block.push(line.trimEnd());
    }
    const first = block.findIndex(line => line.trim().length > 0);
    let error: string | null = null;
    if (first >= 0) {
      let last = block.length - 1;
      while (last > first && !block[last]!.trim()) last--;
      const slice = block.slice(first, last + 1);
      const baseIndent = Math.min(...slice.filter(line => line.trim()).map(line => line.length - line.trimStart().length));
      error = slice.map(line => (line ? line.slice(baseIndent) : '')).join('\n').slice(0, trialAssertionBound).trimEnd();
    }
    const failure = { file: heading[1]!, line: Number(heading[2]), title: heading[3]!, error };
    if (!failures.some(seen => seen.file === failure.file && seen.line === failure.line && seen.title === failure.title)) failures.push(failure);
  }
  return failures;
}
/**
 * The failing files a runner log names, for a runner whose records are missing. A file-level
 * failure is a `not ok`/`✖` line carrying the path; a failing case inside a file is reported as
 * `✖ <case title>` and its file only on the `test at example.test.ts:line:col` line that follows,
 * so both are read (GY-1549: reading only the first kind counted every such file as passed). Given
 * the files the runner ran, only those count (GY-1645): a name printed inside a test's own output,
 * such as a fixture's `test at example.test.ts:1:1` in an assertion message, is no failing file.
 */
export function failingFilesInLog(out: string, ran?: readonly string[]): string[] {
  const files = new Set<string>();
  for (const line of out.split('\n')) {
    if (/not ok|✖|FAIL/.test(line)) for (const file of line.match(testFile) ?? []) files.add(file);
    const located = /^\s*test at ([\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?):\d+:\d+/.exec(line);
    if (located) files.add(located[1]!);
  }
  return [...new Set([...files].flatMap(file => ran ? ran.filter(path => file === path || file.endsWith(`/${path}`)) : [file]))];
}
const fileLevelFailure = /^[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const timeoutFailure = /timed?\s*out|Timeout of \d+m?s exceeded/i;
/**
 * GY-2960: the failing files and cases a repository check's node:test / TAP output names — up to
 * ten files (`test at file:line`, `✖`/`not ok` carrying a path), the first failing case in log
 * order, and whether every named case's nearby output is only a time-out (load, not a regression).
 */
export function repositoryCheckFailure(log: string): { files: string[]; cases: string[]; firstCase: string | null; timedOut: boolean } {
  // GY-3305: a browser run's failures arrive as Playwright's summary headings, each with its error
  // block — read as test identities, so the failing spec and its error ride in the verdict's own
  // fields and survive whatever the log's tail ends up holding.
  const browser = playwrightFailures(log);
  const files = [...new Set([...failingFilesInLog(log), ...browser.map(failure => failure.file)])].slice(0, 10);
  const node = parseFailedTests(log).filter(name => !fileLevelFailure.test(name));
  const cases = [...new Set([...node, ...browser.map(failure => `${failure.file}:${failure.line} › ${failure.title}`)])];
  let firstCase: string | null = null;
  for (const raw of log.split('\n')) {
    const line = raw.replace(ansiEscape, '').trimEnd();
    const spec = /^\s*✖ (.+?) \(\d+(?:\.\d+)?m?s\)(?:\s+#.*)?$/.exec(line);
    const tap = /^\s*not ok \d+ - (.+?)(\s+#\s+(?:TODO|SKIP)\b.*)?$/i.exec(line);
    const name = (spec?.[1] ?? (tap && !tap[2] ? tap[1] : null))?.trim() ?? null;
    if (name && name.length <= 500 && !fileLevelFailure.test(name)) { firstCase = name; break; }
  }
  if (firstCase === null && browser.length) {
    const first = browser[0]!;
    firstCase = `${first.file}:${first.line} › ${first.title}${first.error ? `: ${first.error}` : ''}`.slice(0, trialAssertionBound);
  }
  // A browser failure is a time-out only when its own error block says so: an assertion whose call
  // log merely mentions a wait timeout is a failure, not load.
  const timedOut = (node.length > 0 || browser.length > 0)
    && node.every(name => {
      const at = log.indexOf(name);
      return timeoutFailure.test(at < 0 ? name : log.slice(Math.max(0, at - 80), at + 400));
    })
    && browser.every(failure => failure.error !== null && timeoutFailure.test(failure.error.split('\n')[0]!));
  return { files, cases, firstCase, timedOut };
}
/** The runner's per-file records (`--durations FILE`, the runner records): one JSON line per file that ran, with whether it passed. */
export function runnerRecords(text: string): { file: string; passed: boolean }[] {
  return text.split('\n').flatMap(line => {
    try { const record = JSON.parse(line) as { file?: unknown; passed?: unknown }; return typeof record.file === 'string' ? [{ file: record.file, passed: record.passed !== false }] : []; }
    catch { return []; }
  });
}

/** What a failed attempt's error was, beyond its own fields: the phase it ended in and every phase's time so far (GY-1832). */
export const attemptContext = new WeakMap<object, { phase: TrialPhase; phases: TrialPhaseDurations; attempts?: TrialNoVerdict[]; host?: string; cpu?: string[] }>();
/**
 * The outcome of a trial attempt that rejected (GY-1832): a timeout, a cancelled runner child or a
 * host failure, with the phase it was in, the reason and the phases' times. A runner child ended
 * by `trialCancelSignals` is cancelled; every other rejection, whatever its class, is the host's.
 */
export function trialNoVerdict(error: unknown): TrialNoVerdict {
  const context = typeof error === 'object' && error ? attemptContext.get(error) : undefined;
  const phases = context?.phases ?? { install: 0, build: 0, selection: 0, tests: 0 }, reason = errorMessage(error).slice(0, 900);
  if (error instanceof TrialTimeoutError) return { outcome: 'timeout', phase: error.phase, reason, phases };
  if (error instanceof TrialCancelledError) return { outcome: 'cancelled', phase: context?.phase ?? 'tests', reason, phases };
  if (error instanceof TrialRunnerError) return { outcome: error.signal && trialCancelSignals.includes(error.signal) ? 'cancelled' : 'host-failure', phase: error.phase, reason, phases };
  return { outcome: 'host-failure', phase: context?.phase ?? 'install', reason, phases };
}
/** Every attempt of a trial that ended with `error` and reached no verdict, oldest first (GY-1832); one entry for an error no retry wrapped. */
export const trialAttempts = (error: unknown): TrialNoVerdict[] => (typeof error === 'object' && error ? attemptContext.get(error)?.attempts : undefined) ?? [trialNoVerdict(error)];
export const trialErrorDiagnostics = (error: unknown): { host?: string; cpu?: string[] } => { const ctx = typeof error === 'object' && error ? attemptContext.get(error) : undefined; return { ...(ctx?.host ? { host: ctx.host } : {}), ...(ctx?.cpu?.length ? { cpu: ctx.cpu } : {}) }; };
/** Attaches `attempts` (and any host/cpu diagnostics) to a trial error so its record carries every attempt the run made (GY-3159, GY-4621). */
export function setTrialAttempts(error: unknown, attempts: TrialNoVerdict[], diagnostics?: { host?: string; cpu?: string[] }): void {
  if (typeof error !== 'object' || !error || !attempts.length) return;
  const last = attempts.at(-1)!;
  attemptContext.set(error, { ...(attemptContext.get(error) ?? { phase: last.phase, phases: last.phases }), attempts, ...(diagnostics?.host ? { host: diagnostics.host } : {}), ...(diagnostics?.cpu?.length ? { cpu: diagnostics.cpu } : {}) });
}
