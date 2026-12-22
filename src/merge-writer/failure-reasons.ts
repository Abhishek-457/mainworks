// Concern: trial failure diagnostics — the refusal reasons a failed or base-failing trial records and the TAP assertion parsing they quote (moved out of executor.ts, GY-5408).
import type { Work } from '../model.js';
import { trialAssertionBound } from '../model/merge-ledger.js';
import { proofPassesOnBasePrefix } from '../model/rework-ground.js';
import { parseFailedTests } from '../model/base-failure.js';
import { maskSecrets } from '../redaction.js';
import { smokeProof } from '../model/proof.js';
import type { TrialRun } from './trial.js';
import { ansiEscape, playwrightFailures } from './trial-log.js';
import type { MergeTrialRun } from './executor.js';

/** GY-3150: the failing test names a trial step's output reports: node:test's spec and TAP entries (`parseFailedTests`, file-level entries left out) and Playwright's `✘ … › FILE:L:C › title` and `1)
 * [project] › FILE:L:C › title` lines, as `FILE › title`. */
function failingTestNames(log: string): string[] {
  const names = new Set(parseFailedTests(log).filter(name => !/^[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name)));
  for (const raw of log.split('\n')) {
    const line = raw.replace(ansiEscape, '').trim();
    const spec = /^(?:[✘×]\s+\d+\s+|\d+\)\s+)(?:\[[^\]]+\]\s+›\s+)?([\w./-]+\.(?:spec|test)\.[cm]?[jt]sx?):\d+:\d+\s+›\s+(.+?)(?:\s+\(retry #\d+\))?(?:\s+\(\d+(?:\.\d+)?m?s\))?(?:\s+─+)?$/.exec(line);
    if (spec && spec[2]!.length <= 500) names.add(`${spec[1]} › ${spec[2]}`);
  }
  return [...names];
}
const reasonBound = 2000;
export const testPath = /^tests\/[\w./-]+\.test\.ts$/;
const indentOf = (line: string) => line.length - line.trimStart().length;
/** GY-3150: a failed step's refusal carries what its output names — the failing test names not already in the reason, then a credential-masked tail of the step's log — within the ledger's 2,000
 * characters. The first line stays the reason itself, which `trialFailureTests` reads. */
function withStepDetail(reason: string, logTail: string | undefined): string {
  const log = logTail?.trim() ?? '';
  const names = failingTestNames(log).filter(name => !reason.includes(name));
  const head = `${reason}${names.length ? `\nfailing tests: ${boundedList(names, '; ', 600)}` : ''}`.slice(0, reasonBound);
  const room = reasonBound - head.length - '\nlog tail:\n'.length;
  const masked = maskSecrets(log);
  const tail = room > 1 ? (masked.length > room ? `…${masked.slice(-(room - 1)).trim()}` : masked.trim()) : '';
  return tail ? `${head}\nlog tail:\n${tail}` : head;
}
/** The refusal a failed trial records: the conflicting paths, the secret scan's leaks, the failing build step, the failing test files, or a bound E2E case that is missing or failed a step (AC-3), with the step's failing test names and log tail (GY-3150). */
export function trialFailureReason(trial: { conflict?: readonly string[]; run?: Pick<TrialRun, 'build' | 'tests' | 'failingCase' | 'timedOut' | 'e2e'> & Partial<Pick<TrialRun, 'logTail'>> & Pick<MergeTrialRun, 'notReproduced'> | null }): string | null {
  if (trial.conflict?.length) return `trial failed: the merge conflicts in ${trial.conflict.slice(0, 20).join(', ')}`;
  const run = trial.run;
  if (!run) return 'trial failed: the trial reached no verdict';
  // GY-2965: a head whose bound case is absent, or whose case failed a step, is refused naming the proof's case and the path or step.
  const missing = run.e2e?.find(entry => entry.missing);
  if (missing) return `trial failed: ${missing.proof} has no case at e2e/cases/${missing.case}.json`;
  const failedCase = run.e2e?.find(entry => entry.failingStep), files = run.tests.failed.slice(0, 20).join(', ');
  // GY-3171: the trial's secret scan fails as the test `secret-scan` before any build runs. GY-2960: a repository
  // check names its failing files; timed-out-only failures say so, else the first case rides after the files.
  const step = failedCase ? `e2e case ${failedCase.case}: ${failedCase.failingStep}`
    : run.tests.failed[0] === 'secret-scan' ? 'secret scan (gitleaks) found leaks'
    : run.build === 'fail' ? 'build step npm run build'
    : files ? `tests ${files}${run.timedOut ? ' timed out' : run.failingCase ? `: ${run.failingCase}` : ''}` : null;
  if (step) return withStepDetail(`trial failed: ${step}`, run.logTail);
  // GY-2984, GY-3167: a feature or bug fix whose proofs already pass on the base proves nothing it changed.
  // GY-3423: said plainly, so nobody reads it as a flaky failure: the proof shows nothing the change does.
  if (run.notReproduced) {
    const { proofs, tip, files } = run.notReproduced;
    return `${proofPassesOnBasePrefix}: ${proofs.join(', ')} already ${proofs.length > 1 ? 'pass' : 'passes'} on the base tip ${tip} without this change, so ${proofs.length > 1 ? 'they show' : 'it shows'} nothing the change does. `
      + `Change ${files.length ? files.join(', ') : 'the proof\'s test'} so a case fails on the base tip and passes with the change.`;
  }
  return null;
}
export const proofPassed = (counts?: { executed: number; failed: number }) => !!counts && counts.executed > 0 && counts.failed === 0;
/** The declared executable proofs must satisfy the acceptance rule before main can change. */
export function requiredProofFailure(work: Pick<Work, 'criteria'>, run: Pick<MergeTrialRun, 'proofs'>): string | null {
  for (const criterion of work.criteria.filter(entry => !entry.bootstrap)) for (const proof of criterion.proofs) {
    if (!/^(unit|integration|e2e|check):/.test(proof)) continue;
    const counts = run.proofs[proof];
    // GY-4900: smoke a trial left to the batch gate (it counted none) is judged there, on the merged batch.
    if (proof === smokeProof && !counts) continue;
    if (proofPassed(counts)) continue;
    const seen = counts ? `the trial ran ${counts.executed} and ${counts.failed} failed${counts.reason ? `: ${counts.reason}` : ''}` : 'the trial counted none of its cases';
    return `trial failed: ${criterion.id}: ${proof} needs executed > 0 and failed = 0; ${seen}`;
  }
  return null;
}
/** Up to 20 of `entries` joined by `separator` within `budget` characters: whole entries only, the first cut to the budget when it alone exceeds it. */
function boundedList(entries: readonly string[], separator: string, budget: number): string {
  const kept: string[] = [];
  let length = 0;
  for (const entry of entries.slice(0, 20)) {
    const next = length + (kept.length ? separator.length : 0) + entry.length;
    if (next > budget) break;
    kept.push(entry); length = next;
  }
  return kept.length || !entries.length ? kept.join(separator) : entries[0]!.slice(0, budget);
}
/** How much of the crashed-process line and the assertion text the reason carries: enough to read the cause, small enough that the files and tests keep their share of the 2,000 characters. */
const crashDetailBound = 240;
/** The line in a base run's output that names the process whose crash took the run's database down (GY-2954): systemd-coredump's `Process <pid> (postgres) of user 1000 dumped core` as the journal
 * words it, or the database's own PANIC — a journal or log timestamp ahead of it does not ride, nor any line that merely starts `Process 123`. Null when the output names none: the base failed its
 * cases some other way. */
export function crashedProcessLine(output: string | null | undefined): string | null {
  for (const raw of (output ?? '').split('\n')) {
    const line = raw.replace(ansiEscape, '').replace(/^\S+\s+\d+\s+\d+:\d+:\d+\s+\S+\s+/, '').replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*/, '').trim();
    const at = line.search(/\bProcess \d+ \([^)]*\) of user \d+ dumped core\b|\bPANIC:/);
    if (at >= 0) return line.slice(at).slice(0, crashDetailBound);
  }
  return null;
}
/** First failing case's assertion text from TAP (single-line when `multiline` is false, full block scalar otherwise; GY-2954, GY-4089). */
function failingAssertionMessage(tap: string, bound = trialAssertionBound, multiline = true): string | null {
  const lines = tap.split('\n'), strip = (index: number) => lines[index]!.replace(ansiEscape, '');
  for (let index = 0; index < lines.length; index++) {
    const entry = /^not ok \d+ - (.+?)(?:\s+#\s+(?:TODO|SKIP)\b.*)?$/i.exec(strip(index).trim());
    if (!entry || testPath.test(entry[1]!)) continue;
    for (let next = index + 1; next < lines.length && lines[next]!.trim() !== '...'; next++) {
      const raw = strip(next), field = /^\s*(?:error|message): (.*?)\s*$/.exec(raw);
      if (!field) continue;
      const inline = field[1]!.replace(/^'(.*)'$/, '$1');
      if (inline && !/^[|>][-+]?$/.test(inline)) return inline.replace(/\\'/g, "'").slice(0, bound);
      const collected: string[] = [];
      for (let block = next + 1; block < lines.length; block++) {
        const line = strip(block);
        if (!line.trim()) { collected.push(''); continue; }
        if (indentOf(line) <= indentOf(raw)) break;
        if (!multiline) return line.trim().slice(0, bound);
        collected.push(line.trimEnd());
      }
      // The block scalar without its leading and trailing blank lines, dedented to its least-indented line.
      const kept = collected.join('\n').replace(/^\n+|\n+$/g, '').split('\n');
      if (!kept[0]) continue;
      const baseIndent = Math.min(...kept.filter(Boolean).map(indentOf));
      return kept.map(line => line.slice(baseIndent)).join('\n').slice(0, bound).trimEnd();
    }
  }
  return null;
}
export const firstFailingAssertion = (tap: string) => failingAssertionMessage(tap, crashDetailBound, false);
/** GY-3849, GY-4089: the failing assertion message (with newlines) of each of `files` a run's TAP names, by file: each failing entry's file is its `location`. */
export function assertionsByFile(tap: string, files: readonly string[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [entry] of tap.matchAll(/^[ \t]*not ok \d+ - [^\n]*\n[ \t]*---\n[\s\S]*?^[ \t]*\.\.\.$/gm)) {
    const location = /^\s*location: ["']?(.+?):\d+:\d+["']?\s*$/m.exec(entry)?.[1];
    const file = location && files.find(path => location === path || location.endsWith(`/${path}`));
    const text = file && failingAssertionMessage(entry);
    if (text) found[file] ??= text;
  }
  // GY-5550: a browser run's failing spec keeps its own first test and error, not only the run's first failure.
  for (const failure of playwrightFailures(tap)) {
    const file = files.find(path => failure.file === path || failure.file.endsWith(`/${path}`));
    if (file) found[file] ??= `${failure.file}:${failure.line} › ${failure.title}${failure.error ? `: ${failure.error}` : ''}`.slice(0, trialAssertionBound);
  }
  return found;
}
/** The reason's segment introducing the base run's own report (GY-2954), which `parseBaseFailureReason` cuts the tests at. */
const baseFailureDetailLead = ' — base run: ';
const crashDetailLead = 'crashed process: ';
const assertionDetailLead = 'first failing case: ';
/** The reason stays within 2,000 characters by bounding its file and test lists, never by cutting the whole string: the base tip and the `too` that `parseBaseFailureReason` reads always survive. The
 * base run's own report rides after the tests, each part labeled for what it is — the crashed process line only when the run's output names a crash, the first failing case's assertion only when the
 * TAP names one (GY-2954) — and the lists make room for them. */
export const baseFailureReason = (base: { tip: string; files: readonly string[]; tests: readonly string[]; crash?: string | null; assertion?: string | null }) => {
  const detail = [base.crash ? `${crashDetailLead}${base.crash}` : null, base.assertion ? `${assertionDetailLead}${base.assertion}` : null].filter(Boolean).join('; ');
  const budget = detail ? 550 : 900;
  const files = boundedList(base.files, ', ', budget), tests = boundedList(base.tests, '; ', budget);
  return `base failure: tests ${files} fail on the base tip ${base.tip} too${tests ? `: ${tests}` : ''}${detail ? `${baseFailureDetailLead}${detail}` : ''}`;
};
/** The base tip, failing files and test names a `baseFailureReason` names, with the labeled crash and assertion detail when it rides, or null for any other reason. */
export function parseBaseFailureReason(reason: string): { tip: string; files: string[]; tests: string[]; crash?: string; assertion?: string } | null {
  const match = /^base failure: tests (.+?) fail on the base tip ([0-9a-f]{40}) too(?:: (.*))?$/s.exec(reason);
  if (!match) return null;
  const all = match[3] ?? '', at = all.indexOf(baseFailureDetailLead);
  const tests = at < 0 ? all : all.slice(0, at);
  const detail = at < 0 ? '' : all.slice(at + baseFailureDetailLead.length);
  const atAssertion = detail.indexOf(`; ${assertionDetailLead}`);
  const crash = detail.startsWith(crashDetailLead)
    ? atAssertion < 0 ? detail.slice(crashDetailLead.length) : detail.slice(crashDetailLead.length, atAssertion)
    : undefined;
  const assertion = atAssertion < 0
    ? detail.startsWith(assertionDetailLead) ? detail.slice(assertionDetailLead.length) : undefined
    : detail.slice(atAssertion + `; ${assertionDetailLead}`.length);
  return { tip: match[2]!, files: match[1]!.split(', '), tests: tests ? tests.split('; ') : [], ...(crash ? { crash } : {}), ...(assertion ? { assertion } : {}) };
}
/** GY-1834: whether a trial's failure is the base's: build and merge passed, every failing test file failed again on its rerun and on the base tip, and every case that failed the rerun failed on the
 * base tip too: a file whose rerun fails case A while the base fails only case B of it is the head's. A failing proof file never is: it is always the head's. */
export const failureIsBase = (run: Pick<MergeTrialRun, 'build' | 'tests' | 'base'>) =>
  run.build === 'pass' && run.tests.failed.length > 0 && !!run.base && run.tests.failed.every(file => run.base!.files.includes(file))
  && run.base.cases.length > 0 && run.base.cases.every(test => run.base!.tests.includes(test));

/** GY-3545, GY-3693: the open flaky-check item a batch gate check's failure belongs to, matched by faultKey or title. */
export const openFlakyItem = (work: readonly Work[], check: string) =>
  work.find(item => item.stage !== 'done' && (item.faultKey === `flake:${check}` || item.title === `Flaky check on main: ${check}`)) ?? null;

/** The refusal of a push the remote rejected while the base tip stood still: not a moved tip, so no re-merge; the head stays queued for a later cycle. */
export const unmovedTipReason = (base: string, baseTip: string) => `push rejected though ${base} still stood at ${baseTip.slice(0, 12)}`;
/** The refusal of an intent a crash left open whose merge commit the base does not hold: the head is queued again (AC-5). */
export const unpushedIntentReason = (mergeSha: string, base: string) => `intent ${mergeSha.slice(0, 12)} was never pushed: ${base} does not hold it, so the head is queued again`;
/** The refusal of an intent on a head the item has since resubmitted (GY-3039): the old head's merge settles nothing, whatever the base holds, and the current head is queued again without being delivered. */
export const supersededIntentReason = (key: string, head: string, candidate: string | null) => `${key}'s intent for ${head.slice(0, 12)} is superseded by submitted head ${candidate ? candidate.slice(0, 12) : 'none'}: the old head is refused and the current head queued again`;
