// Concern: the batch gate on main (GY-3119). Merged work is verified together, one batch at a time,
// in the private trial container before anything serves it. Passing commits are recorded in
// .mainworks/main-gate.json; failing checks are re-run once (passes file flakes; open flaky items
// exempt without rerun, and spare smoke its rerun, GY-4950), every failing check is probed on the verified
// commit (GY-5071: core and bound cases too — a fail there is a known-red / base break that never holds
// Builders), and tip-only confirmed failures bisect by halving prefixes (GY-5583: a failing test the dependency map links to one landing names it outright, GY-5589: as does a build whose tsc errors name files one landing changed; an e2e case bisects over web/ or browser-tests/ landings when any) and revert the culprit
// (preferring a forward fix on newest main, GY-4337; GY-4900: smoke is judged by its failing step against
// the verified commit and never excused as flaky). A revert that times out keeps its culprit: the next run
// on a tip that still holds that merge starts with the revert (GY-5284). A run that settles no verdict keeps
// the steps it finished: the next check on the same tip starts at its first unfinished step, and a case whose
// probe already failed on the verified commit is known red at once, with no re-run (GY-5592). The kept steps belong to the verified commit, not
// the tip: a check on a newer tip reads every case the last one judged on each commit, so a bisect resumes where it timed out, and the failing case runs on newest main once a round (GY-5607). A loop restart adopts the in-flight batch as cut (GY-3135).
// The verdict blocks only on the build and the core and bound cases (smoke among them); after each verified
// commit a sweep runs its affected tests and the E2E catalog, and a daily run the full suite, as diagnostics that file items without blocking.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { cpus, hostname, loadavg } from 'node:os';
import { flakeBurstFiling, flakeBurstThreshold, type FlakeBurstMachine } from './model/flake-burst.js';
import { smokeProof } from './model/proof.js';
import { dirname, join } from 'node:path';
import { EnvironmentFault } from './app-environments.js';
import { failingStepName, judgeSmoke, type SmokeFailure } from './model/smoke-failure.js';
import type { Work } from './model.js';
import { baseStillFails, buildErrorFiles, type ServeLanding } from './merge-writer/serve-revert.js';
import type { PreviewCaseRun } from './merge-writer/served-previews.js';
import { neverRan } from './merge-writer/e2e-trial.js';
import type { OnboardingRun } from './onboarding-time.js';
import { TrialHeatError, trialFileTimeoutMs } from './merge-writer/trial-load.js';
import { hostCause } from './dispatch/host-cause.js';
import { TrialTimeoutError } from './merge-writer/trial-log.js';
import { stateDirectory } from './install/layout.js';
import { maskSecrets } from './redaction.js';
import { gatedCases, rerunKey, stepKey, type CaseFailure, type CaseVerdict } from './model/gate-steps.js';
import { gateInFlightSummary, gateTimeout, recordCodeSize, timeoutHold, type CodeSizeReading } from './batch-gate-status.js';

import { recordFixedOnMain, type HostLoad } from './batch-gate-diagnostics.js';
import { backfillBreakages, forgetInnocent, recordBreakage, recordNamedBreakage, revertedLanding, type Breakage } from './breakages.js';

export { codeSizeSummary, diagnosticsAttention, gateHoldAttention, gateTimeoutAttention, mainRed, mergesPaused, waitsForGreenMain } from './batch-gate-status.js';
export { hostLoadFor, runDiagnostics, type DiagnosePort, type HostLoad } from './batch-gate-diagnostics.js';

export const gateLimitMs = 45 * 60_000;
export const gateNoTestRetryMs = 15 * 60_000;
export const gateCeilingMs = 90 * 60_000;
export const diagnosticsIntervalMs = 24 * 60 * 60_000;

const gateRunsWindow = 5;
/** GY-5661: release check outcomes kept, more than a week of checks. */
const releaseOutcomesKept = 500;
const revertRateWindow = 20;
const revertRateLimit = 1 / 5;
const filingNotesWindow = 5;

const short = (sha: string) => sha.slice(0, 12);
export const iso = (ms: number) => new Date(ms).toISOString();
const minutes = (ms: number) => Math.round(ms / 60_000);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export const pushBounded = <T>(list: readonly T[] | undefined, items: readonly T[], limit: number) => [...(list ?? []), ...items].slice(-limit);
/** GY-5607: each of `checks`' result on `commit` from the last finished step that ran it there, with the steps read; null unless every check has one. */
const judgedAt = (finished: Record<string, string[]>, commit: string, checks: readonly string[]) => {
  const failed: string[] = [], from: string[] = [];
  for (const check of checks) {
    const key = Object.keys(finished).findLast(entry => { const [at, ...ran] = entry.split(' '); return at === commit && ran.includes(check); });
    if (!key) return null;
    from.push(key);
    if (finished[key]!.includes(check)) failed.push(check);
  }
  return { failed, from };
};
const revertedShas = (record: Pick<GateRecord, 'merges'>) => new Set(record.merges.filter(merge => merge.reverted).map(merge => merge.sha));

/** Whether the gate's last settled outcome on `tip` was an error naming no failing test (GY-4159). */
export const gateFailedNamingNoTest = (record: Pick<GateRecord, 'lastOutcome'> | null | undefined, tip: string): boolean =>
  record?.lastOutcome?.outcome === 'error'
  && record.lastOutcome.tip?.toLowerCase() === tip.toLowerCase()
  && /naming no failing test/i.test(record.lastOutcome.reason ?? '');

/** One gate run's bound: 2x recent verified median, floored at max(45m, 1.5x catalogMs) and capped at 90m (GY-3507, GY-3523). */
export function gateBoundMs(record: Pick<GateRecord, 'verifiedRuns'> & Partial<Pick<GateRecord, 'catalogMs'>>): number {
  const runs = (record.verifiedRuns ?? []).map(run => run.ms).sort((a, b) => a - b), middle = runs.length >> 1;
  const catalog = record.catalogMs ?? 0, floor = catalog <= gateCeilingMs ? Math.max(gateLimitMs, Math.ceil(1.5 * catalog)) : gateLimitMs;
  const median = !runs.length ? 0 : runs.length % 2 ? runs[middle]! : (runs[middle - 1]! + runs[middle]!) / 2;
  return Math.min(gateCeilingMs, Math.max(floor, Math.ceil(2 * median)));
}

interface GateMerge { sha: string; item: string; reverted: boolean }
interface GateLastOutcome {
  tip: string | null;
  outcome: 'verified' | 'reverted' | 'timeout' | 'retry' | 'held' | 'error';
  reason: string | null;
  finishedAt: string;
  cases?: Record<string, CaseVerdict>;
}
/** GY-5600: the detail a failing case carries, from its runner's failure with credentials masked. */
function caseFailure(failure: CheckFailure): CaseFailure {
  const reason = failure.step?.reason ?? failure.detail;
  return { step: failure.step ? { index: failure.step.index, name: maskSecrets(failure.step.name) } : null, reason: reason ? maskSecrets(reason) : null, output: failure.output.slice(-20).map(maskSecrets) };
}
interface ReleaseOutcome { tip: string; outcome: 'verified' | 'reverted' | 'held'; at: string; items?: string[] }
interface ReleaseFlake { file: string; tip: string; at: string; assertion: string | null }
/** GY-5870: `neverRan` names the checks the run left without a verdict, each once with their part's context; such a check files nothing. */
interface DiagnosticsRun { at: string; outcome: 'passed' | 'failed' | 'threw'; reason: string | null; shards?: CatalogShard[]; /** GY-5731: the checks that failed on the verified commit, passed their one re-run at main's tip and filed nothing. */ passedOnRerun?: string; neverRan?: string }
export interface CatalogShard { host: string; cases: number; ms?: number }
interface DiagnosticFailure { commit: string; detail: string | null; at: string; filedKey?: string }
/** A check's failing step and the tail of its output, as one run reported them. */
/** `step` (GY-5600): the e2e case's failing step as its runner named it; `steps` (GY-5608): its failing steps with the test files each runs. */
export interface CheckFailure { detail: string | null; output: string[]; step?: { index: number; name: string; reason: string }; steps?: { index: number; name: string; files: string[] }[] }
/** A check's failing step and output as one text. */
export const failureLines = (failure: CheckFailure | undefined) => [failure?.detail ?? '', ...failure?.output ?? []].join('\n');
/** How a gate filing shows a failure, a few KB at most, so its Builder sees exactly what failed. */
const failureText = (failure: CheckFailure | undefined) => !failure ? '' : `${failure.detail ? ` The failing run reported: ${failure.detail.slice(0, 2000)}.` : ''}${failure.output.length ? `\n\nThe last lines of its output:\n\n\`\`\`\n${failure.output.join('\n').slice(-3000)}\n\`\`\`` : ''}`;
type OwnedLanding = ServeLanding & { item: Work };
/** GY-5626: a culprit's revert that conflicted on `at` at `paths`: no revert commit exists, so the gate files its hotfix before it holds. */
export interface UnappliedRevert { key: string; mergeSha: string; at: string; paths: string[] }

/** GY-3840: a release check's items and the test files it caught failing (that failed again and pass on the verified commit). */
export interface ReleaseSweep { at: string; /** The batch tip the check ran on. */ tip?: string; items: string[]; failed: string[] }
/** The gate's persisted state in `.mainworks/main-gate.json`. */
export interface GateRecord {
  repository: string | null;
  verified: string | null;
  verifiedAt: string | null;
  inFlight: {
    tip: string; startedAt: string; files?: string[]; checks?: string[]; results?: Record<string, string[]>;
    step?: string; progress?: string; waitedMs?: number; seenAt?: string;
    /** GY-5600: each case's last failure in this flight — batch run, re-run or bisect probe — by case id. */
    failures?: Record<string, CaseFailure>;
    run?: { commit: string; input: string; directory: string }; smokeOff?: boolean; // GY-4960: cut with the shared smoke left out by the owner's gateSmoke=off, so the outcome says so however the setting stands when the batch settles
  } | null;
  lastOutcome: GateLastOutcome | null;
  /** `timeouts` counts the timed-out runs since the last verified, reverted or held one; `longest` is the last timed-out run's longest step (GY-5610). */
  attempt: { recuts: number; timeouts: number; longest?: { step: string; ms: number } };
  published?: string | null;
  releaseTagged?: string | null;
  held: { tip: string; reason: string; at: string } | null;
  results: Record<string, Record<string, boolean>>;
  merges: GateMerge[];
  reverts?: { item: string; at: string }[];
  /** GY-5284: the culprit whose revert was running when the run timed out, by its merge sha and the check it failed; the next run on a tip that still holds that merge and still gates that check starts with the revert, and a reverted, held or verified outcome ends it. */
  culprit?: { sha: string; check: string };
  /** GY-5592: the steps a run that settled no verdict finished past `verified` (its last tip `tip`), keyed as `inFlight.results` keys them. GY-5607: the next check past that same verified commit, on any tip, reads each case's result on each commit before running it; a reverted, held or verified outcome ends it. GY-5600: `failures` keeps the failing-step detail of each case that failed beside them, so a check that reuses a result still names the step. */
  kept?: { tip: string; verified: string; results: Record<string, string[]>; failures?: Record<string, CaseFailure> };
  catalogMs: number | null;
  verifiedRuns?: { ms: number; at: string }[];
  /** GY-5661: each release check that verified, reverted or held, oldest first, with the items a revert named; red-main minutes are read from it. */
  outcomes?: ReleaseOutcome[];
  diagnosticsAt: string | null;
  /** The verified commit the last post-verify sweep (or daily run) covered. */
  swept?: string;
  diagnosticsRun?: DiagnosticsRun;
  diagnosticsTrials?: { commit: string; input: string; directory: string }[];
  diagnosticFailures?: Record<string, DiagnosticFailure>;
  /** GY-5764: each diagnostic filing whose failing checks all passed on a later verified commit, by filing key: the failing and passing commits and the merges between them. The loop closes its item before any Builder launch. */
  fixedOnMain?: Record<string, { failed: string; passed: string; merges: string[]; at: string }>;
  /** E2E cases (main journeys) the last diagnostics run found failing on the verified commit, again on their rerun: each wakes the Lead to decide on a rollback. */
  journeysRed?: { check: string; commit: string }[];
  previewCases?: Record<string, PreviewCaseRun>;
  onboarding?: OnboardingRun;
  filed?: Record<string, { item: string | null; at: string }>;
  notes?: string[];
  flaky?: Record<string, { check: string; tip: string; at: string }[]>;
  /** GY-5699: each case's failing step on the tip over consecutive rounds (`tip` the last round's); a round that passes it ends the run. */
  repeats?: Record<string, { step: string; tip: string; rounds: number }>;
  flakes?: ReleaseFlake[];
  sweeps?: ReleaseSweep[];
  codeSize?: CodeSizeReading[];
  deploy?: import('./deploy-commands.js').DeployAttempt;
  /** GY-5662: main's breakages, each with its culprit, failing case and whether the culprit's own Builder check would have caught it. */
  breakages?: Breakage[];
  /** GY-5662: the 12-10 breakages were judged; a revert recorded before that verified commit does not skip them. */
  breakagesBackfilled?: boolean;
  at: string;
}

export const gateRecordPath = (root: string) => join(stateDirectory(root), 'main-gate.json');
export function readGateRecord(file: string): GateRecord | null {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')) as GateRecord; } catch { return null; }
}
export async function writeGateRecord(file: string, record: GateRecord) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, `${JSON.stringify({ ...record, at: new Date().toISOString() }, null, 2)}\n`);
  await rename(`${file}.tmp`, file);
}

/** At rollout, the currently served commit is the first verified commit. */
export const bootstrapGate = (repository: string | null, served: string): GateRecord => ({
  repository, verified: served, verifiedAt: new Date().toISOString(), inFlight: null, attempt: { recuts: 0, timeouts: 0 }, held: null, lastOutcome: null,
  results: {}, merges: [], catalogMs: null, diagnosticsAt: null, filed: {}, notes: [], at: new Date().toISOString(),
});

/** The reads and runs one gate goes through. */
export interface GatePorts {
  now(): number;
  fetch(): Promise<string>;
  landings(from: string, to: string): Promise<ServeLanding[]>;
  files(from: string, to: string): Promise<string[]>;
  /** GY-5583: the files the dependency map links to `test` at `commit` (scripts/ci-tests.mjs edges, followed transitively), the test itself included. */
  testScope?(commit: string, test: string): Promise<ReadonlySet<string>>;
  /** GY-5662: the checkout's git, to find and judge a breakage's culprit. */
  git?(args: string[]): Promise<string>;
  /** GY-5662: an item's current document by key. */
  item?(key: string): Work | undefined;
  catalog(commit: string): Promise<string[]>;
  core(commit: string): Promise<string[]>;
  run(commit: string, checks: readonly string[], files: readonly string[], timeoutMs: number, signal?: AbortSignal, onStep?: (step: string) => void, rerun?: boolean, reason?: string): Promise<string[]>;
  waiting?(): boolean;
  without?(commit: string, reverted: readonly ServeLanding[]): Promise<string | null>;
  /** `alreadyRevertedAt` (GY-5046): main's tip already reverts this landing; the gate records it and verifies that tip. */
  /** `knownRed` (GY-5058): which of the revert trial's failing checks also fail on the verified commit; only those never fail the revert, and it reports them beside it. `unapplied` (GY-5626): the revert conflicted, so the gate files its hotfix before it holds. */
  revert(landing: OwnedLanding, tip: string, check: string, prior?: readonly OwnedLanding[], onStep?: (step: string) => void,
    knownRed?: (failing: readonly string[], output: string) => Promise<readonly string[]>): Promise<{ revertSha: string; knownRed?: string[] } | { held: string; unapplied?: UnappliedRevert } | { retry: string; revertSha?: string } | { alreadyRevertedAt: string }>;
  /** `assertions`: each failing test file's assertion; `flaked`: the files a rerun cleared. `steps` (GY-4900): each e2e check's failing step at the commit it ran on, keyed `COMMIT CHECK`, null when it passed there. `failures`: each check's last failure there, kept when a re-run passes, so a filing names what failed. `loads` (GY-5101): each failing check's host and load reading from its last run. */
  seen?: { assertions: Record<string, string>; flaked: Set<string>; steps?: Record<string, string | null>; failures?: Record<string, CheckFailure>; loads?: Record<string, HostLoad> };
  /** `host`: the host cause a filing is for — the operator's fix and the sentence saying where it was hit — which the port routes as a Mainworks fault (GY-5085). `hotfix` (GY-5626): the check a culprit's revert does not apply for, which the port builds as the priority-0 hotfix. */
  file(input: { title: string; description: string; key: string; refile?: string; hotfix?: string; host?: { fix: string; found: string } }): Promise<{ item: string | null } | void>;
  faultDedup?(key: string): boolean;
  open?(item: string): boolean;
  flaky?(check: string): string | null;
  /** GY-4436: current machine load and reachability readings for flake-burst reporting. */
  machines?(): readonly FlakeBurstMachine[];
  runsSmoke?(): boolean; // GY-4960: `runsSmoke` is false while the owner's `lead config gateSmoke=off` stands
  publish?(commit: string): Promise<void>;
  codeSize?(commit: string): Promise<{ source: number; tests: number } | null>;
  checkpoint?(): Promise<void>;
  log?(line: string): void;
}

const withoutNote = (notes: readonly string[] | undefined, source: string) => (notes ?? []).filter(note => !note.startsWith(`${source}: `));
export const isDiagnosticNote = (note: string) => note.startsWith('diagnostic:');
const isSkippedCaseNote = (note: string) => /: .+ bound this case; it is gone from the catalog/.test(note);

function setGateNote(record: Pick<GateRecord, 'notes'>, source: string, text: string) {
  record.notes = pushBounded(withoutNote(record.notes, source), [`${source}: ${text}`.slice(0, 200)], filingNotesWindow);
}

export function clearGateNote(record: Pick<GateRecord, 'notes'>, source: string) {
  if (record.notes?.length) record.notes = withoutNote(record.notes, source);
}

async function noteFailure(record: Pick<GateRecord, 'notes'>, source: string, action: () => Promise<void>) {
  try { await action(); clearGateNote(record, source); } catch (error) { setGateNote(record, source, errorText(error)); }
}

type Failure = Parameters<GatePorts['file']>[0];
export const checkFailure = (kind: 'flake' | 'known-red' | 'diagnostic', check: string, description: string): Failure => ({
  key: `${kind}:${check}`, title: `${{ flake: 'Flaky check', 'known-red': 'Known red', diagnostic: 'Diagnostic failure' }[kind]} on main: ${check}`, description,
});

/**
 * Files the item owning one gate failure once per key, refiling when the recorded item is closed (GY-3147, GY-3973).
 * `again` (GY-5626) asks the port on a repeat too, so an item still open is noted on, never filed twice.
 * Answers the item, or `error` when nothing was filed.
 */
async function fileFailure(ports: Pick<GatePorts, 'file' | 'faultDedup' | 'open'>, record: Pick<GateRecord, 'filed' | 'notes'>, at: string, input: Failure, again = false): Promise<{ item: string | null; error?: string }> {
  const recorded = record.filed?.[input.key]?.item, refile = recorded && ports.open && !ports.open(recorded) ? recorded : null;
  if (!again && !refile && !ports.faultDedup?.(input.key) && input.key in (record.filed ?? {})) { clearGateNote(record, input.key); return { item: recorded ?? null }; }
  let item: string | null = null;
  try { item = (await ports.file(refile ? { ...input, refile } : input))?.item ?? null; }
  catch (error) {
    const text = errorText(error);
    // The plane already took a filing under this key: nothing is owed, though it names no item here.
    if (!/Idempotency key reused with different input/.test(text)) { setGateNote(record, input.key, text); return { item: null, error: text }; }
  }
  (record.filed ??= {})[input.key] = { item, at };
  clearGateNote(record, input.key);
  return { item };
}

/**
 * GY-5626: the hotfix's line in the hold reason. A culprit's revert that does not apply leaves main red with
 * nothing scheduled, so the hotfix is filed before the gate holds — once per culprit and failing check, noted
 * on a later hold while it stays open, filed again once it closes. An item the record knows is open still
 * stands when the port fails to note the new tip on it.
 */
async function fileHeldRevert(ports: Pick<GatePorts, 'file' | 'faultDedup' | 'open'>, record: Pick<GateRecord, 'filed' | 'notes'>, at: string, filing: Failure): Promise<string> {
  const before = record.filed?.[filing.key]?.item, filed = await fileFailure(ports, record, at, filing, true);
  const hotfix = filed.item ?? (before && (!ports.open || ports.open(before)) ? before : null);
  if (!hotfix) return `; the hotfix was not filed${filed.error ? ` (${filed.error})` : ''}`;
  return `; hotfix ${hotfix} ${filed.item && filed.item !== before ? 'is filed' : 'is already filed'}${filed.error ? `; this tip was not noted on it (${filed.error})` : ''}`;
}

export function partitionChecks<T>(checks: readonly string[], match: (check: string) => { key: string; value: T } | null, minGroup = 1) {
  const byKey = new Map<string, { value: T; checks: string[] }>();
  for (const check of checks) {
    const hit = match(check), group = hit && (byKey.get(hit.key) ?? { value: hit.value, checks: [] });
    if (hit && group) { group.checks.push(check); byKey.set(hit.key, group); }
  }
  const groups = [...byKey.values()].filter(group => group.checks.length >= minGroup);
  const taken = new Set(groups.flatMap(group => group.checks));
  return { groups, rest: checks.filter(check => !taken.has(check)) };
}

/** Files ordinary failures before host causes, once per cause (GY-4121). */
export async function fileWithHostCauses(
  ports: Pick<GatePorts, 'file' | 'faultDedup' | 'open'>, record: Pick<GateRecord, 'filed' | 'notes'>, at: () => string, checks: readonly string[], textFor: (check: string) => string, context: string,
  failures: (rest: readonly string[]) => Failure[], hostTail: (hit: readonly string[]) => string = () => '',
) {
  const { groups, rest } = partitionChecks(checks, check => { const cause = hostCause(textFor(check)); return cause ? { key: cause.key, value: cause } : null; });
  for (const input of [...failures(rest), ...groups.map(({ value: cause, checks: hit }) => {
    const found = `${context} hit one host cause (${cause.key}) across ${hit.length} case${hit.length === 1 ? '' : 's'}: ${hit.join(', ')}.`;
    return {
      key: `host-cause:${cause.key}`, title: `Host cause: ${cause.key}`, host: { fix: cause.fix, found },
      description: `next: operator — ${cause.fix}\n\n${found} This is a host fault, not a code bug; do not dispatch to a worker.${hostTail(hit)}`,
    };
  })]) await fileFailure(ports, record, at(), input);
}

export const sharedBuildStep = (detail: string | null | undefined): string | null =>
  /^(the (?:(?:build|install) step .+?|node application's `[^`]+`)) failed(?:\s*\([^)]*\))?:/i.exec(detail?.trim() ?? '')?.[1]?.trim() ?? null;
export const sharedBuildKey = (step: string) => `diagnostic:build:${createHash('sha256').update(step).digest('hex').slice(0, 12)}`;
export const sharedAssertionKey = (assertion: string) => `diagnostic:assertion:${createHash('sha256').update(assertion).digest('hex').slice(0, 12)}`;
/** GY-5594: the test a failing check is a copy of, whatever it reported: `test:tests/X-pinned-pinned.test.ts`, `test:tests/e2e-X-pinned.test.ts`, `test:tests/test-browser-tests-X-spec-ts-pinned.test.ts`, `test:browser-tests/X.spec.ts` and `e2e:X` are all `X`; null for any other check. */
export const checkBase = (check: string): string | null => {
  const name = check.startsWith('test:tests/') ? check.slice('test:tests/'.length).replace(/\.test\.ts$/, '').replace(/-spec-ts$/, '')
    : check.startsWith('test:browser-tests/') ? check.slice('test:browser-tests/'.length).replace(/\.spec\.ts$/, '')
      : check.startsWith('e2e:') ? check.slice(4) : null;
  return name?.replace(/^(?:e2e-|test-browser-tests-)/, '').replace(/(-pinned)+$/, '') || null;
};
export const sharedTestKey = (base: string) => `diagnostic:test:${base}`;

/** Merges flakes of concurrent gate and diagnostics writers so neither drops the other's flakes (GY-5101). */
export function mergeFlakes(latest: readonly ReleaseFlake[] | undefined, mine: readonly ReleaseFlake[] | undefined): ReleaseFlake[] | undefined {
  if (!latest?.length && !mine?.length) return undefined;
  const seen = new Set((latest ?? []).map(flake => `${flake.file}\0${flake.tip}\0${flake.at}`));
  const added = (mine ?? []).filter(flake => !seen.has(`${flake.file}\0${flake.tip}\0${flake.at}`));
  return pushBounded(latest, added, 200);
}

/** Merges filings of concurrent gate and diagnostics writers so neither resurrects the other's cleared notes. */
export function mergeFilings(latest: Pick<GateRecord, 'filed' | 'notes'> | null, mine: Pick<GateRecord, 'filed' | 'notes'>, writer: 'gate' | 'diagnostics' = 'gate'): Pick<GateRecord, 'filed' | 'notes'> {
  const own = (note: string) => (writer === 'diagnostics') === isDiagnosticNote(note);
  const kept = [...(latest?.notes ?? []).filter(note => !own(note)), ...(mine.notes ?? []).filter(own)];
  return { filed: { ...latest?.filed, ...mine.filed }, notes: [...new Set(kept)].slice(-filingNotesWindow) };
}

/** GY-5764: merges fixedOnMain across concurrent gate and diagnostics writers so a gate's newly verified pass survives a concurrent older diagnostics write and a diagnostics re-failure stays cleared. */
export function mergeFixedOnMain(latest: Pick<GateRecord, 'fixedOnMain' | 'diagnosticFailures' | 'verified'> | null, mine: Pick<GateRecord, 'fixedOnMain' | 'diagnosticFailures' | 'verified'>, writer: 'gate' | 'diagnostics' = 'gate'): GateRecord['fixedOnMain'] {
  const base = writer === 'gate' ? latest?.fixedOnMain : mine.fixedOnMain;
  const extra = writer === 'gate' ? mine.fixedOnMain : latest?.fixedOnMain;
  if (!base && !extra) return undefined;
  const out = { ...base };
  const failures = new Map<string, string>();
  for (const [check, failure] of Object.entries((writer === 'gate' ? latest?.diagnosticFailures : mine.diagnosticFailures) ?? {})) {
    const key = failure.filedKey ?? `diagnostic:${check}`;
    if (!failures.has(key) || failure.at > failures.get(key)!) failures.set(key, failure.at);
  }
  for (const [key, entry] of Object.entries(extra ?? {})) {
    if (writer === 'gate' ? entry.passed !== mine.verified : entry.passed === mine.verified) continue;
    const failedAt = failures.get(key);
    if (failedAt && failedAt >= entry.at) continue;
    if (!out[key] || entry.at > out[key]!.at) out[key] = entry;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => a[1].at.localeCompare(b[1].at)).slice(-200));
}

/** `resumed` (GY-5592): the finished steps of the previous run past the same verified commit that this run read instead of running, named in its outcome. */
/** `repeats` (GY-5699): a case that failed the same way twice on the tip or three rounds running, named in the outcome. */
interface Resumed { resumed?: string; repeats?: string[] }
export type GateOutcome =
  | ({ outcome: 'idle' } & Resumed)
  | ({ outcome: 'verified'; tip: string; checks: string[]; flakes: string[]; knownRed: string[]; knownFlaky?: { check: string; item: string }[]; smokeOff?: true } & Resumed)
  | ({ outcome: 'reverted'; tip: string; check: string; culprit: string; revertSha: string; fallback?: string; knownRed?: string[]; /** GY-5608: each failing step of the e2e case, its test files and its culprit candidate. */ steps?: string[] } & Resumed)
  | ({ outcome: 'timeout'; tip: string; boundMs: number } & Resumed)
  | ({ outcome: 'retry'; tip: string; reason: string } & Resumed)
  | ({ outcome: 'held'; tip: string; reason: string } & Resumed);

class GateTimeout extends Error {}
class SwitchTip extends Error { constructor(readonly tip: string) { super(tip); } }

function boundCases(record: Pick<GateRecord, 'merges'>, landings: readonly ServeLanding[]): { id: string; item: string }[] {
  const reverted = revertedShas(record);
  return landings.filter(landing => !reverted.has(landing.sha)).flatMap(landing => {
    const item = landing.item;
    if (!item) return [];
    const bound = (proof: string) => ({ id: proof.slice(4), item: item.key });
    // GY-5786: beside the cases its criteria bind, a landing owes the e2e cases its Builder check deferred for that head to its merge trial.
    const deferred = item.passedTrialCheck && (!item.candidate?.sha || item.passedTrialCheck.head === item.candidate.sha)
      ? (item.passedTrialCheck.deferred ?? []).filter(proof => proof.startsWith('e2e:')).map(bound)
      : [];
    return [...item.criteria.flatMap(criterion => criterion.proofs.filter(proof => proof.startsWith('e2e:')).map(bound)), ...deferred];
  });
}

const pageGuardCase = 'page-guard';

/** Checks one batch's verdict waits for: the build, the bound and core E2E cases, and page-guard when the batch changes web/, skipping deleted bound cases with one note; the rest is the post-verify sweep's. */
export async function gateChecks(ports: Pick<GatePorts, 'catalog' | 'core'>, record: Pick<GateRecord, 'merges' | 'notes'>, tip: string, landings: readonly ServeLanding[], files: readonly string[] = []): Promise<string[]> {
  const catalog = await ports.catalog(tip), bound: string[] = [];
  if (record.notes?.length) record.notes = record.notes.filter(note => !isSkippedCaseNote(note));
  for (const { id, item } of boundCases(record, landings)) {
    if (catalog.includes(id)) bound.push(id);
    else setGateNote(record, id, `${item} bound this case; it is gone from the catalog, so the gate skips it`);
  }
  const webGuard = files.some(file => file.startsWith('web/')) && catalog.includes(pageGuardCase) ? [pageGuardCase] : [];
  const cases = [...new Set([...bound, ...await ports.core(tip), ...webGuard])];
  return ['build', ...cases.map(id => `e2e:${id}`)];
}

export function gateOutcomeReason(outcome: GateOutcome): string | null {
  // GY-5592: a run that read the previous check's finished steps names them.
  const reused = [...outcome.repeats ?? [], ...outcome.resumed ? [`reused ${outcome.resumed} from the previous check`] : []].join('; ') || null;
  if (outcome.outcome === 'reverted') return `reverted ${outcome.culprit} for failing ${outcome.check}${outcome.steps?.length ? ` (${outcome.steps.join('; ')})` : ''}${outcome.fallback ? ` (${outcome.fallback})` : ''}${outcome.knownRed?.length ? `; ${outcome.knownRed.join(', ')} ${outcome.knownRed.length === 1 ? 'fails' : 'fail'} on the verified commit too` : ''}${reused ? `; ${reused}` : ''}`;
  if (outcome.outcome === 'timeout') return `past ${minutes(outcome.boundMs)} minutes${reused ? `; ${reused}` : ''}`;
  if (outcome.outcome === 'verified') return [outcome.knownFlaky?.length ? `kept the batch: ${outcome.knownFlaky.map(flaky => `${flaky.check} failed and has the open flaky item ${flaky.item}`).join('; ')}` : null, outcome.smokeOff ? `${smokeProof} skipped by the owner setting (mainworks lead config gateSmoke=off)` : null, reused].filter(Boolean).join('; ') || null;
  return 'reason' in outcome ? [outcome.reason, reused].filter(Boolean).join('; ') : null;
}

/** GY-5699: the step a case's failure names, `step N NAME`, or null when it names none. */
const stepLabel = (detail: string | null | undefined) => /^(step \d+ .+?)(?:: |$)/.exec(detail ?? '')?.[1] ?? null;
/** GY-5626: the hotfix filed before the gate holds on a revert that does not apply on `tip`, one per culprit and failing check; the port builds the item. */
const heldRevertFiling = (ports: Pick<GatePorts, 'seen'>, tip: string, check: string, unapplied: UnappliedRevert): Failure => {
  const failure = ports.seen?.failures?.[`${tip} ${check}`];
  const step = stepLabel(ports.seen?.steps?.[`${tip} ${check}`]) ?? sharedBuildStep(failure?.detail) ?? null;
  return {
    key: `held-revert:${unapplied.key}:${check}`, title: `Hotfix: main fails ${check} since ${unapplied.key}`, hotfix: check,
    description: [
      `Main's tip ${short(tip)} fails ${check} since ${unapplied.key}'s merge ${short(unapplied.mergeSha)}, and the batch gate cannot take that merge back out: its revert does not apply cleanly on ${short(unapplied.at)}, conflicting at ${unapplied.paths.join(', ')}.${step ? ` It failed at ${step}.` : ''}`,
      `Fix main so ${check} passes on its tip again: resolve the conflict on those paths and take the merge back out, or fix the failure forward. Until then the batch gate holds every release.${failureText(failure)}`,
    ].join('\n\n'),
  };
};
/** GY-5592: the steps a run that settled no verdict finished past `verified`, for the next check past it (GY-5607: on any tip); null when it finished none. */
const keptSteps = (flight: GateRecord['inFlight'], verified: string | null): NonNullable<GateRecord['kept']> | null =>
  flight?.results && verified && Object.keys(flight.results).length ? { tip: flight.tip, verified, results: flight.results, ...(flight.failures ? { failures: flight.failures } : {}) } : null;

/** Runs one gate from the last verified commit to main's tip (or adopts an in-flight batch), updating `record` in place. */
export async function runGate(ports: GatePorts, record: GateRecord): Promise<GateOutcome> {
  let keepInFlight = false, idle = false, settled = false;
  const reused: string[] = [];
  // GY-5284: the culprit a timed-out revert kept ends with the outcome that acted on it (reverted, held or verified); a run that failed or waits to retry leaves it for the next.
  const settle = (tip: string | null, outcome: GateLastOutcome['outcome'], reason: string | null, cases = gatedCases(record.inFlight)) => {
    record.lastOutcome = { tip, outcome, reason, finishedAt: iso(ports.now()), ...(cases ? { cases } : {}) };
    if (outcome === 'reverted' || outcome === 'held' || outcome === 'verified') { delete record.culprit; settled = true; record.attempt = { recuts: record.attempt.recuts, timeouts: 0 }; }
  };
  try {
    const flight = await gateFlight(ports, record, () => { keepInFlight = true; }, reused);
    // GY-5592: the outcome names the finished steps of the previous check that it read instead of running.
    const outcome = reused.length ? { ...flight, resumed: reused.join(' and ') } as GateOutcome : flight;
    idle = outcome.outcome === 'idle';
    if (outcome.outcome !== 'idle') settle(outcome.tip, outcome.outcome, gateOutcomeReason(outcome));
    if (outcome.outcome === 'verified' || outcome.outcome === 'reverted' || outcome.outcome === 'held')
      record.outcomes = pushBounded(record.outcomes, [{ tip: outcome.tip, outcome: outcome.outcome, at: iso(ports.now()), ...(outcome.outcome === 'reverted' ? { items: outcome.culprit.split(', ') } : {}) }], releaseOutcomesKept);
    return outcome;
  } catch (error) { settle(record.inFlight?.tip ?? null, 'error', errorText(error), null); keepInFlight = false; throw error; }
  finally {
    if (!keepInFlight) {
      // GY-5592: a run that settled no verdict keeps the steps it finished for the next check past the same verified commit, as a kept culprit is kept; a reverted, held or verified outcome ends them.
      // A run that failed before it started leaves what the last one kept.
      if (settled) delete record.kept;
      else if (!idle && record.inFlight) { const steps = keptSteps(record.inFlight, record.verified); if (steps) record.kept = steps; else delete record.kept; }
      record.inFlight = null;
    }
  }
}

async function gateFlight(ports: GatePorts, record: GateRecord, keepInFlight: () => void, reused: string[], overrideTip?: string, visitedTips = new Set<string>()): Promise<GateOutcome> {
  const verified = record.verified;
  if (!verified) return { outcome: 'idle' };
  const adopted = !overrideTip && record.inFlight && record.inFlight.tip !== verified ? record.inFlight : null;
  const tip = overrideTip ?? adopted?.tip ?? (await ports.fetch()).toLowerCase();
  visitedTips.add(tip);
  if (tip === verified) return { outcome: 'idle' };
  const held = record.held;
  if (held && held.tip === tip && !timeoutHold(held)) return { outcome: 'idle' };
  if (held) { record.held = null; record.attempt = { recuts: 0, timeouts: 0 }; }
  if (!adopted && gateFailedNamingNoTest(record, tip) && ports.now() - Date.parse(record.lastOutcome!.finishedAt) < gateNoTestRetryMs) return { outcome: 'idle' };
  const at = () => iso(ports.now());
  const landings = await ports.landings(verified, tip), files = adopted?.files?.length ? adopted.files : await ports.files(verified, tip);
  let reverting: NonNullable<GateRecord['culprit']> | null = null;
  const cut = adopted?.checks?.length ? adopted.checks : await gateChecks(ports, record, tip, landings, files);
  // GY-4960: with the owner's gateSmoke=off, the shared smoke is left out of the batch's checks, and the outcome says so; a batch adopted after a restart keeps the list it was cut with.
  const smokeOff = adopted ? !!adopted.smokeOff : ports.runsSmoke?.() === false && cut.includes(smokeProof), checks = smokeOff && !adopted ? cut.filter(id => id !== smokeProof) : cut;
  // GY-5284: a revert that timed out keeps its verdict — a run on a tip that still holds the culprit's merge starts with that revert.
  const timedOut = record.culprit;
  const named = timedOut && checks.includes(timedOut.check) && landings.some(landing => landing.sha === timedOut.sha && !!landing.item && !revertedShas(record).has(landing.sha)) ? timedOut : null;
  // GY-5592: a run that settled no verdict past the same verified commit keeps its finished steps; each is read before it runs.
  // GY-5607: on a newer tip too, so a bisect a timeout cut short resumes instead of starting over; a new verified commit drops them.
  const kept = !adopted && record.kept?.verified === verified ? record.kept : null;
  const finished: Record<string, string[]> = { ...(adopted?.results ?? kept?.results ?? {}) };
  const patchFlight = (patch: Partial<NonNullable<GateRecord['inFlight']>>) => { record.inFlight = { ...record.inFlight!, ...patch }; };
  record.inFlight = { ...(adopted ?? { tip, startedAt: at() }), files, checks, results: finished, ...(kept?.failures ? { failures: kept.failures } : {}), ...(smokeOff ? { smokeOff: true } : {}), step: undefined, progress: undefined };
  if (adopted?.seenAt) patchFlight({ seenAt: at(), waitedMs: (adopted.waitedMs ?? 0) + Math.max(0, ports.now() - Date.parse(adopted.seenAt)) });
  await ports.checkpoint?.();
  const step = async (label: string) => { patchFlight({ step: label.slice(0, 200) }); await ports.checkpoint?.(); };
  // GY-5546: the batch run's deadline counts from the flight's start (a restart keeps it); every re-run, probe and bisect step gets the same bound from its own launch.
  const bound = gateBoundMs(record), waited = () => record.inFlight!.waitedMs ?? 0;
  const mainKey = stepKey(tip, checks);
  const noteFlake = (file: string) => { if (!record.flakes?.some(flake => flake.file === file && flake.tip === tip))
    record.flakes = pushBounded(record.flakes, [{ file, tip, at: at(), assertion: ports.seen?.assertions[file] ?? null }], 200); };
  // GY-4900: smoke is judged by its failing step at each commit, which a batch adopted after a restart did not keep; such a cached smoke failure runs again, the whole batch run aside.
  const stepAt = (commit: string, check: string) => ports.seen?.steps?.[`${commit} ${check}`];
  const failureAt = (commit: string, check: string) => failureText(ports.seen?.failures?.[`${commit} ${check}`]);
  const stepless = (commit: string, failed: readonly string[]) => !!ports.seen?.steps && failed.includes(smokeProof) && stepAt(commit, smokeProof) === undefined;
  const run = async (commit: string, runChecks: readonly string[], perFile = false, batchRun = false) => {
    const key = batchRun || commit !== tip ? stepKey(commit, runChecks) : rerunKey(commit, runChecks, checks);
    // GY-5607: off the tip, a commit whose every check some finished step already judged is not run again (the latest step judging a check decides it).
    const hit = key in finished ? { failed: finished[key]!, from: [key] } : commit !== tip ? judgedAt(finished, commit, runChecks) : null;
    if (hit && (batchRun || !stepless(commit, hit.failed))) {
      // GY-5592: a step the previous check finished is named in the outcome.
      if (kept && hit.from.some(from => from in kept.results)) { const name = batchRun ? 'the batch run' : commit === tip ? 'the re-run' : commit === verified ? 'the verified-commit probe' : 'bisect steps'; if (!reused.includes(name)) reused.push(name); }
      return hit.failed;
    }
    const from = batchRun ? Date.parse(record.inFlight!.startedAt) : ports.now(), waitedBefore = batchRun ? 0 : waited();
    const deadline = () => from + bound + waited() - waitedBefore, left = deadline() - ports.now();
    if (left <= 0) throw new GateTimeout();
    let last = ports.now(), saved = last, timer: NodeJS.Timeout | undefined, testsAt: number | null = null;
    let setupMs = 0, reachedRunner = false, waitingSlot = false;
    const probe = perFile && commit === verified, testFiles = runChecks.filter(check => check.startsWith('test:')).length, fileBound = trialFileTimeoutMs * testFiles;
    const onStep = probe || (perFile && testFiles) ? (line: string) => {
      waitingSlot = line.startsWith('waiting ');
      if (line === 'tests' || line.startsWith('tests:')) reachedRunner = true;
      if (testsAt === null && testFiles && line === 'tests') testsAt = ports.now();
    } : undefined;
    const tick = () => {
      const now = ports.now(), delta = Math.max(0, now - last), waiting = !!ports.waiting?.();
      patchFlight({ seenAt: iso(now), ...(waiting ? { waitedMs: (record.inFlight!.waitedMs ?? 0) + delta } : {}) });
      if (probe && !reachedRunner && !waiting && !waitingSlot) setupMs += delta;
      last = now;
      if (now - saved >= 30_000) { saved = now; void ports.checkpoint?.(); }
    };
    const stop = new AbortController();
    const reason = batchRun ? 'batch gate check' : commit === tip ? 'batch gate rerun' : commit === verified ? 'verified probe' : 'bisect';
    try {
      const failed = await Promise.race([ports.run(commit, runChecks, files, left, stop.signal, onStep, undefined, reason), new Promise<string[]>((resolve, reject) => { timer = setInterval(() => {
        tick();
        if (ports.now() > deadline()) { reject(new GateTimeout()); stop.abort(new GateTimeout()); }
        else if (probe && !reachedRunner && setupMs > trialFileTimeoutMs) { resolve([...runChecks]); stop.abort(new Error(`the verified-commit probe setup ran past the ${minutes(trialFileTimeoutMs)}-minute per-step timeout`)); }
        else if (testsAt !== null && ports.now() - testsAt > fileBound) { resolve([...runChecks]); stop.abort(new Error(`a test file ran past the ${minutes(trialFileTimeoutMs)}-minute per-file timeout`)); }
      }, 1000); })]);
      tick();
      const caseFails = failed.filter(check => check.startsWith('e2e:') && ports.seen?.failures?.[`${commit} ${check}`]);
      if (caseFails.length) patchFlight({ failures: { ...record.inFlight!.failures, ...Object.fromEntries(caseFails.map(check => [check.slice(4), caseFailure(ports.seen!.failures![`${commit} ${check}`]!)])) } });
      for (const file of ports.seen?.flaked ?? []) noteFlake(file);
      ports.seen?.flaked.clear();
      if (ports.now() > deadline()) throw new GateTimeout();
      finished[key] = failed;
      await ports.checkpoint?.();
      return failed;
    } finally { clearInterval(timer); }
  };
  // GY-5610: the run's longest step, named when it times out.
  let longest: { step: string; ms: number } | null = null;
  const inStep = async <T>(label: string, action: () => Promise<T>) => {
    const text = label.slice(0, 200), from = ports.now();
    await step(text);
    const result = await action().finally(() => { const ms = ports.now() - from; if (!longest || ms > longest.ms) longest = { step: text, ms }; });
    if (record.inFlight && (record.inFlight.step === text || record.inFlight.step?.startsWith(`${text}: `))) {
      patchFlight({ step: undefined, progress: undefined }); await ports.checkpoint?.();
    }
    return result;
  };
  // GY-5699: why the round ended early or blamed a flaky case, named in its outcome.
  const repeats: string[] = [];
  const hold = (held: string): GateOutcome => { const reason = [held, ...repeats].join('; '); record.held = { tip, reason, at: at() }; return { outcome: 'held', tip, reason }; };
  const knownFlaky: { check: string; item: string }[] = [];
  const recordFlaky = (check: string, flakyItem: string) => {
    const { [flakyItem]: earlier = [], ...others } = record.flaky ?? {};
    record.flaky = Object.fromEntries([...Object.entries(others), [flakyItem, pushBounded(earlier, [{ check, tip, at: at() }], filingNotesWindow)]].slice(-10));
  };
  const noteFlaky = (check: string, flakyItem: string | null | undefined) => {
    if (!flakyItem) return false;
    knownFlaky.push({ check, item: flakyItem });
    recordFlaky(check, flakyItem);
    return true;
  };
  const exemptFlaky = async (check: string, description: string) => {
    await fileFailure(ports, record, at(), checkFailure('flake', check, `${description}${failureAt(tip, check)}`));
    noteFlaky(check, record.filed?.[`flake:${check}`]?.item);
  };
  try {
    const failed = named ? [] : await inStep(`running ${checks.length} check(s) on ${short(tip)}`, () => run(tip, checks, false, true));
    // GY-5699: a case failing at one step round after round; a round that passes it ends the run, one whose step is unknown (an adopted batch) leaves it.
    if (!named) for (const check of checks.filter(id => id.startsWith('e2e:'))) {
      const step = failed.includes(check) ? stepLabel(stepAt(tip, check)) : null, last = record.repeats?.[check];
      if (failed.includes(check) && stepAt(tip, check) === undefined) continue;
      if (!step) { if (last) delete record.repeats![check]; continue; }
      (record.repeats ??= {})[check] = { step, tip, rounds: last?.step !== step ? 1 : last.tip === tip ? last.rounds : last.rounds + 1 };
    }
    const confirmed: string[] = named ? [named.check] : [], knownRed: string[] = [];
    let flakes: string[] = [];
    const skipped: string[] = [];
    const probe = async (probed: readonly string[]) => {
      const needed = probed.filter(check => record.results[verified]?.[check] === undefined);
      if (!needed.length) return;
      const failsThere = await inStep(`probing ${needed.join(', ')} on the verified commit`, () => run(verified, needed, true));
      for (const check of needed) (record.results[verified] ??= {})[check] = failsThere.includes(check);
      await ports.checkpoint?.();
    };
    // GY-4900: smoke is judged against the verified commit by its failing step: one that fails there too is a known red that reverts nothing and is filed once; any other is the batch's.
    let smoke: SmokeFailure | null = null;
    if (failed.length) {
      // GY-4900: smoke is never excused by an open flaky item; GY-4950: one keeps its failure and, once its failing step is known (not after a restart adopted the batch), skips the re-run and is judged below as if it failed again.
      const smokeItem = failed.includes(smokeProof) ? ports.flaky?.(smokeProof) : null, skipSmoke = !!smokeItem && !stepless(tip, failed);
      if (smokeItem) recordFlaky(smokeProof, smokeItem);
      // GY-5592: a case whose probe already failed on the verified commit is known red at once: not re-run on the tip, not probed again and not bisected. Smoke keeps its own rule by failing step (GY-4900).
      const knownAlready = failed.filter(check => check !== smokeProof && record.results[verified]?.[check] === true);
      // GY-5699: an open flaky item no longer excuses a case that failed at the same step three rounds running; it is judged as any failing case.
      const stuck = (check: string, item: string | null | undefined) => {
        const repeat = record.repeats?.[check];
        if (!item || !repeat || repeat.tip !== tip || repeat.rounds < 3) return false;
        repeats.push(`${check} failed the same way three rounds running (${repeat.step}) despite its open flaky item ${item}`);
        return true;
      };
      const rerun = failed.filter(check => check === smokeProof ? !skipSmoke : !knownAlready.includes(check) && (stuck(check, ports.flaky?.(check)) || !noteFlaky(check, ports.flaky?.(check))));
      // GY-5699: each case re-runs alone; one failing at its batch-run step again ends the round, and the rest wait for the next.
      const batchSteps = new Map(rerun.map(check => [check, stepLabel(stepAt(tip, check))]));
      const reran: string[] = [];
      let repeated: string | null = null;
      // GY-3620: test files rerun in a step of their own, so a hanging one never takes other checks' results with it.
      const again = [...skipSmoke ? [smokeProof] : [], ...rerun.length ? await inStep(`re-running ${rerun.join(', ')}`, async () => {
        const testChecks = rerun.filter(check => check.startsWith('test:')), failedAgain: string[] = [];
        for (const check of rerun.filter(check => !check.startsWith('test:'))) {
          reran.push(check);
          if (!(await run(tip, [check])).includes(check)) continue;
          failedAgain.push(check);
          const step = batchSteps.get(check);
          if (step && step === stepLabel(stepAt(tip, check))) { repeated = `${check} failed twice at ${step}, so the round ended early`; return failedAgain; }
        }
        reran.push(...testChecks);
        return [...failedAgain, ...testChecks.length ? await run(tip, testChecks, true) : []];
      }) : []];
      skipped.push(...rerun.filter(check => !reran.includes(check)));
      if (repeated && skipped.length) repeats.unshift(repeated);
      // A test file's assertion, else an E2E case's failing step on the tip (GY-5085), is the text that names a failure the host's.
      const seenAssertion = (check: string) => ports.seen?.assertions[check] ?? (check.startsWith('test:') ? ports.seen?.assertions[check.slice(5)] : stepAt(tip, check)) ?? '';
      // GY-5301: a case the first run never started (its budget ran out, or another required case stopped it) failed nothing of its own, so passing its re-run is no flake.
      flakes = reran.filter(check => !again.includes(check) && !neverRan(ports.seen?.failures?.[`${tip} ${check}`]?.detail));
      for (const check of flakes) if (check.startsWith('test:')) noteFlake(check.slice(5));
      await fileWithHostCauses(ports, record, at, flakes, seenAssertion, `The batch gate on ${short(tip)}`, rest => {
        const machines = rest.length >= flakeBurstThreshold ? ports.machines?.() : undefined;
        return rest.length >= flakeBurstThreshold ? [flakeBurstFiling({
          trial: `batch gate on ${short(tip)}`, checks: rest,
          machines: machines?.length ? machines : [{ host: hostname(), local: true, away: false, cores: cpus().length, busy: loadavg()[0] ?? null, celsius: null }],
        })] : rest.map(check => checkFailure('flake', check, `The batch gate's check ${check} failed on ${short(tip)} and passed on its re-run. Make it deterministic.${failureAt(tip, check)}`));
      });
      // GY-5071: every confirmed fail (except smoke, judged by its failing step) is probed on the
      // verified tip — core and bound cases included — so an unchanged-base fail is a base break,
      // not a hold or a blamed Builder.
      if (again.includes(smokeProof)) {
        const failsThere = await inStep(`probing ${smokeProof} on the verified commit`, () => run(verified, [smokeProof], true));
        (record.results[verified] ??= {})[smokeProof] = failsThere.includes(smokeProof);
        await ports.checkpoint?.();
        smoke = judgeSmoke(failsThere.includes(smokeProof) ? stepAt(verified, smokeProof) : null, stepAt(tip, smokeProof));
      }
      const probed = again.filter(check => check !== smokeProof);
      await probe(probed);
      knownRed.push(...knownAlready);
      for (const check of again) ((check === smokeProof ? !!smoke?.known : probed.includes(check) && !!record.results[verified]![check]) ? knownRed : confirmed).push(check);
      await fileWithHostCauses(ports, record, at, knownRed, seenAssertion, `The batch gate on ${short(tip)} and verified commit ${short(verified)}`, rest =>
        rest.map(check => checkFailure('known-red', check, `${check.startsWith('test:') ? `The test ${check.slice(5)}` : `The E2E case ${check.slice(4)}`} fails on the verified commit ${short(verified)} and on ${short(tip)}. The batch gate exempts it until it is fixed.${failureAt(tip, check)}`)));
    }
    const verifiedPasses = async (check: string): Promise<boolean> => { await probe([check]); return !record.results[verified]![check]; };
    if (!named) record.sweeps = pushBounded((record.sweeps ?? []).filter(sweep => sweep.tip !== tip), [{
      at: at(), tip, items: landings.flatMap(landing => landing.item ? [landing.item.key] : []), failed: confirmed.filter(check => check.startsWith('test:')).map(check => check.slice(5)),
    }], 20);
    // GY-4337: a check that passes on newest main switches the gate there. GY-5429: one still failing there means the culprit is still in main, so the bisect goes on to revert it.
    // GY-5607: the case runs on newest main once a round: re-running it after every halving step on each new landing spent the round's bound.
    let checkedNewest = false;
    const checkNewestTip = async () => {
      if (checkedNewest) return;
      const latest = (await ports.fetch()).toLowerCase();
      if (latest === tip || latest === verified || visitedTips.has(latest)) return;
      checkedNewest = true;
      const stillFailing = await inStep(`re-checking ${confirmed.join(', ')} on newest main ${short(latest)}`, () => run(latest, confirmed));
      ports.log?.(`Batch gate on ${short(tip)}: ${stillFailing.length ? `${stillFailing.join(', ')} still failed on newest main ${short(latest)}; continuing bisect` : `${confirmed.join(', ')} passed on newest main ${short(latest)}; stopping bisect to verify ${short(latest)}`}`);
      if (!stillFailing.length) throw new SwitchTip(latest);
    };
    if (confirmed.length && !named) await checkNewestTip();
    if (confirmed.length && record.attempt.recuts >= 1) await probe(confirmed);
    for (const check of confirmed) {
      const reverted = revertedShas(record), withItem = landings.filter((landing): landing is OwnedLanding => !!landing.item);
      const alreadyReverted = withItem.filter(landing => reverted.has(landing.sha)), owned = withItem.filter(landing => !reverted.has(landing.sha));
      // GY-4900: a smoke the batch newly fails is never kept as flaky: with nothing left to revert for it, or behind its known step, the gate holds.
      const smokeHold = (why: string) => hold(`${short(tip)} fails ${smokeProof} at a step that passes on ${short(verified)}${why}; ${short(verified)} stays served until a merge moves main off this batch`);
      if (check !== smokeProof && record.attempt.recuts >= 1 && !(await verifiedPasses(check))) return hold(`the recut batch ${short(tip)} still fails ${check}; ${short(verified)} stays served`);
      if (!owned.length) {
        if (!(record.attempt.recuts >= 1)) return hold(`${short(tip)} fails ${check} and no merged item in the batch is left to revert`);
        if (check === smokeProof) return smokeHold(' with every merged item in the batch reverted');
        await exemptFlaky(check, `The batch gate's check ${check} passes on ${short(verified)} and still fails on ${short(tip)} with every culprit reverted. The batch gate exempts it; make it deterministic.`);
        continue;
      }
      if (smoke?.masked) return smokeHold(` behind ${smoke.knownStep!.name}, which already fails on ${short(verified)}, and no re-run of smoke on the batch's prefixes can show which merge introduced it`);
      // GY-3409: start bisect at the landing that introduced a new e2e case, and use it as revert fallback.
      const id = check.startsWith('e2e:') ? check.slice(4) : null;
      let introduced: OwnedLanding | undefined;
      if (id && !(await ports.catalog(verified)).includes(id))
        for (const landing of owned) if ((await ports.catalog(landing.sha)).includes(id)) { introduced = landing; break; }
      // GY-4900: a smoke step that already fails on the verified commit fails every prefix, so it is not the failure bisected.
      const failsHere = async (commit: string) => (await run(commit, [check])).includes(check) && (check !== smokeProof || smoke?.knownStep?.name !== failingStepName(stepAt(commit, check)));
      const bisect = async (candidates: readonly OwnedLanding[], priorReverts: readonly OwnedLanding[], tipCommit: string, testLast: boolean) => {
        if (!candidates.length) return null;
        let lo = 0, hi = testLast ? candidates.length : candidates.length - 1;
        while (lo < hi) {
          const middle = (lo + hi - 1) >> 1, landing = candidates[middle]!;
          const commit = middle === candidates.length - 1 ? tipCommit
            : priorReverts.length && ports.without ? (await ports.without(landing.sha, priorReverts)) ?? landing.sha
            : landing.sha;
          if (await inStep(`bisecting ${check} over the batch's prefixes`, () => failsHere(commit))) hi = middle; else lo = middle + 1;
          await checkNewestTip();
        }
        return candidates[lo] ?? null;
      };
      const pendingReverts: OwnedLanding[] = [];
      // GY-5284: the kept culprit is reverted as the bisect named it; without one the bisect finds it here.
      let remaining = introduced ? owned.slice(owned.indexOf(introduced)) : owned, mapped: OwnedLanding | undefined;
      // GY-5583: a failing test whose dependency map links exactly one landing names it without a bisect; a failing e2e case bisects over the landings touching web/ or browser-tests/ while any are left.
      const changed = new Map<string, Promise<string[]>>();
      const touching = async (match: (file: string) => boolean) => {
        const found = new Set<string>();
        for (const landing of remaining) {
          if (!changed.has(landing.sha)) changed.set(landing.sha, ports.files(landing.before, landing.sha));
          if ((await changed.get(landing.sha)!).some(match)) found.add(landing.sha);
        }
        return found;
      };
      let web = new Set<string>();
      // GY-5589: a failing build is mapped by the files tsc's error lines name, as a failing test is by its dependency map.
      const scope = named ? null : check.startsWith('test:') && ports.testScope ? await ports.testScope(tip, check.slice(5))
        : check === 'build' ? buildErrorFiles(failureLines(ports.seen?.failures?.[`${tip} build`])) : null;
      if (scope?.size) {
        const linked = await touching(file => scope.has(file));
        if (linked.size === 1) mapped = remaining.find(landing => linked.has(landing.sha));
      } else if (!named && id) web = await touching(file => file.startsWith('web/') || file.startsWith('browser-tests/'));
      // GY-5608: every failing step of an e2e case is reported; one that runs test files names as its culprit candidate the last landing changing
      // them or a file they import, and the candidates are reverted together without a bisect. A case none of whose steps maps bisects as above.
      const steps: string[] = [], stepped: OwnedLanding[] = [], failedSteps: { label: string; files: string[]; candidate?: OwnedLanding }[] = [];
      if (!named && id) for (const failedStep of ports.seen?.failures?.[`${tip} ${check}`]?.steps ?? []) {
        const reach = new Set<string>();
        if (ports.testScope) for (const file of failedStep.files) for (const reached of await ports.testScope(tip, file)) reach.add(reached);
        const linked = reach.size ? await touching(file => reach.has(file)) : new Set<string>(), candidate = remaining.findLast(landing => linked.has(landing.sha));
        steps.push(`step ${failedStep.index + 1} ${failedStep.name}${failedStep.files.length ? ` (${failedStep.files.join(', ')})` : ''}${candidate ? `: culprit ${candidate.item.key}` : ''}`);
        failedSteps.push({ label: `step ${failedStep.index + 1} ${failedStep.name}`, files: failedStep.files, ...(candidate ? { candidate } : {}) });
        if (candidate && !stepped.includes(candidate)) stepped.push(candidate);
      }
      if (steps.length) ports.log?.(`Batch gate on ${short(tip)}: ${check} failed at ${steps.join('; ')}`);
      stepped.sort((a, b) => remaining.indexOf(a) - remaining.indexOf(b));
      if (stepped.length) { mapped = stepped.at(-1); pendingReverts.push(...stepped.slice(0, -1)); }
      let guessedWith = pendingReverts.length;
      // A landing named from the web/browser-tests landings alone, or by the map, is a guess: the landings left out never ran.
      let bisected = { prior: alreadyReverted as readonly OwnedLanding[], tipCommit: tip, testLast: false };
      const pick = async () => {
        const touched = remaining.filter(landing => web.has(landing.sha));
        const found = touched.length > 0 && touched.length < remaining.length ? await bisect(touched, bisected.prior, bisected.tipCommit, bisected.testLast) : null;
        return found ? { culprit: found, guessed: true } : { culprit: await bisect(remaining, bisected.prior, bisected.tipCommit, bisected.testLast), guessed: false };
      };
      let { culprit, guessed } = mapped ? { culprit: mapped, guessed: true } : { culprit: named ? owned.find(landing => landing.sha === named.sha) ?? null : null, guessed: false };
      if (!culprit) ({ culprit, guessed } = await pick());
      // GY-5058: a check the revert's trial fails that also fails on the verified commit never holds the revert; it is filed once as known red.
      const reportKnownRed = async (failing: readonly string[], output: string) => {
        await probe(failing);
        const known = failing.filter(entry => record.results[verified]![entry]);
        await fileWithHostCauses(ports, record, at, known, () => output, `The revert trial on ${short(tip)} and verified commit ${short(verified)}`, rest =>
          rest.map(entry => checkFailure('known-red', entry, `${entry.startsWith('test:') ? `The test ${entry.slice(5)}` : `The E2E case ${entry.slice(4)}`} fails on the verified commit ${short(verified)} and on the revert of ${check}'s culprit on ${short(tip)}. The batch gate exempts it until it is fixed.\n\n${output}`)));
        return known;
      };
      const tryRevert = (target: OwnedLanding, label: string) => inStep(label, async () => {
        let active = true;
        reverting = { sha: target.sha, check };
        try { const out = await ports.revert(target, tip, check, pendingReverts, line => { if (active) void step(`${label}: ${line}`).catch(() => undefined); }, reportKnownRed); reverting = null; return out; }
        finally { active = false; }
      });
      while (culprit) {
        let revertedOut = await tryRevert(culprit, `reverting ${culprit.item.key} for ${check}`), fallback: string | undefined;
        if ('held' in revertedOut && introduced && introduced !== culprit && !pendingReverts.length) {
          fallback = `${revertedOut.held}; reverted ${introduced.item.key}, which added ${check}, instead`;
          culprit = introduced; guessed = false;
          revertedOut = await tryRevert(culprit, `reverting ${culprit.item.key}, which added ${check}`);
        }
        if ('held' in revertedOut && revertedOut.unapplied)
          return hold(`${revertedOut.held}${await fileHeldRevert(ports, record, at(), heldRevertFiling(ports, tip, check, revertedOut.unapplied))}`);
        if ('held' in revertedOut) return hold(revertedOut.held);
        // GY-5046: main already carries a revert of this culprit — record only it, then verify that tip.
        if ('alreadyRevertedAt' in revertedOut) {
          const found = culprit!;
          record.merges = pushBounded(record.merges.filter(merge => merge.sha !== found.sha), [{ sha: found.sha, item: found.item.key, reverted: true }], revertRateWindow);
          record.reverts = pushBounded(record.reverts, [{ item: found.item.key, at: at() }], 50);
          record.attempt = { ...record.attempt, recuts: record.attempt.recuts + 1 };
          throw new SwitchTip(revertedOut.alreadyRevertedAt);
        }
        if ('retry' in revertedOut && revertedOut.retry === baseStillFails) {
          await checkNewestTip();
          if (check !== smokeProof && !(await verifiedPasses(check))) return hold(`${short(tip)} fails ${check} on the verified commit too and its revert proved nothing`);
          // GY-5583: a guess whose own revert still fails the check is dropped, never kept to be reverted with the culprit found next;
          // when the bisect over every landing names it too, its failed trial stands and it stays pending.
          // GY-5608: the other steps' candidates reverted with a guess are dropped with it.
          if (guessed) pendingReverts.splice(0, guessedWith);
          guessedWith = 0;
          const shown = guessed ? await bisect(remaining, bisected.prior, bisected.tipCommit, bisected.testLast) : culprit;
          guessed = false;
          if (shown !== culprit) {
            ports.log?.(`Batch gate on ${short(tip)}: ${check} still fails with ${culprit.item.key} reverted; no run showed it the culprit, so the batch is bisected`);
            culprit = shown;
          } else {
            pendingReverts.push(culprit);
            remaining = remaining.filter(landing => landing.sha !== culprit!.sha);
            bisected = { prior: [...alreadyReverted, ...pendingReverts], tipCommit: revertedOut.revertSha ?? tip, testLast: true };
            ({ culprit, guessed } = await pick());
          }
          if (!culprit) {
            if (check === smokeProof) return smokeHold(' with every culprit reverted');
            await exemptFlaky(check, `The batch gate's check ${check} failed on ${short(tip)} and still failed with its culprit reverted, while no prefix of the reverted tip failed. The batch gate exempts it; make it deterministic.`);
          }
          continue;
        }
        if ('retry' in revertedOut) return { outcome: 'retry', tip, reason: revertedOut.retry };
        const revertedAll = [...pendingReverts, culprit], revertedSet = new Set(revertedAll.map(entry => entry.sha));
        record.merges = pushBounded(record.merges.filter(merge => !revertedSet.has(merge.sha)), revertedAll.map(entry => ({ sha: entry.sha, item: entry.item.key, reverted: true })), revertRateWindow);
        record.reverts = pushBounded(record.reverts, revertedAll.map(entry => ({ item: entry.item.key, at: at() })), 50);
        record.attempt = { ...record.attempt, recuts: record.attempt.recuts + 1 };
        // GY-5071: the revert verdict also names base breaks already filed for this batch.
        const reported = [...new Set([...(revertedOut.knownRed ?? []), ...knownRed])];
        // GY-5662: each reverted culprit is recorded with the failing case, its failing step and the tests that step runs.
        const git = ports.git;
        if (git && /^(?:e2e|test):/.test(check)) await noteFailure(record, 'breakages', async () => {
          const when = at();
          for (const landing of revertedAll) {
            const failing = failedSteps.find(entry => entry.candidate === landing) ?? failedSteps[0];
            await recordBreakage({ ...ports, git }, record, { landing: await revertedLanding({ git }, { item: landing.item.key, sha: landing.sha, before: landing.before }),
              check, step: failing?.label ?? null, tests: check.startsWith('test:') ? [check.slice(5)] : failing?.files ?? [], at: when, via: 'release check revert' });
          }
        });
        return { outcome: 'reverted', tip, check, culprit: revertedAll.map(entry => entry.item.key).join(', '), revertSha: revertedOut.revertSha, ...(fallback ? { fallback } : {}), ...(reported.length ? { knownRed: reported } : {}), ...(steps.length ? { steps } : {}), ...(repeats.length ? { repeats } : {}) };
      }
    }
    // GY-5699: a round that ended early with nothing to revert left failures unjudged; the next round re-runs them.
    if (skipped.length) return { outcome: 'retry', tip, reason: [...repeats, `nothing was reverted, so the next round re-runs ${skipped.join(', ')}`].join('; ') };
    // Publish before the record names the commit verified: a mid-flight checkpoint writes the shared record, so readers never see a verified commit the ref does not yet carry.
    await noteFailure(record, 'verified-ref', async () => { await ports.publish?.(tip); record.published = tip; });
    const reverted = revertedShas(record);
    // GY-5662: a culprit landing again with the very change the release check reverted is shown innocent once a run passes its case, and its record goes
    // (a case kept as known red or flaky passed nothing); a merged 'Main red' or hotfix item records the culprit and case it names.
    const git = ports.git;
    if (git) await noteFailure(record, 'breakages', async () => {
      const landed = landings.filter((landing): landing is OwnedLanding => !!landing.item && !reverted.has(landing.sha));
      await forgetInnocent({ git }, record, landed, checks.filter(check => !knownRed.includes(check) && !knownFlaky.some(entry => entry.check === check)));
      for (const landing of landed) await recordNamedBreakage({ ...ports, git }, record, landing.item, tip, at());
      await backfillBreakages({ ...ports, git }, record, tip);
    });
    record.merges = pushBounded(record.merges, landings.filter(landing => landing.item && !reverted.has(landing.sha) && !record.merges.some(merge => merge.sha === landing.sha))
      .map(landing => ({ sha: landing.sha, item: landing.item!.key, reverted: false })), revertRateWindow);
    record.verifiedRuns = pushBounded(record.verifiedRuns, [{ ms: ports.now() - Date.parse(record.inFlight!.startedAt) - (record.inFlight!.waitedMs ?? 0), at: at() }], gateRunsWindow);
    record.swept ??= verified; // the first verified commit after an upgrade sweeps from its predecessor
    record.verified = tip; record.verifiedAt = at(); record.attempt = { recuts: 0, timeouts: 0 };
    record.results = Object.fromEntries(Object.entries(record.results).filter(([commit]) => commit === tip));
    const gatePassed = checks.filter(check => !knownRed.includes(check) && !knownFlaky.some(entry => entry.check === check) && !flakes.includes(check));
    await recordFixedOnMain(ports, record, record.diagnosticFailures ?? {}, new Set(gatePassed), record.verifiedAt, false);
    if (ports.codeSize) await noteFailure(record, 'code-size', async () => {
      const reading = await ports.codeSize!(tip);
      if (reading) record.codeSize = recordCodeSize(record.codeSize, { day: record.verifiedAt!.slice(0, 10), commit: tip, ...reading });
    });
    return { outcome: 'verified', tip, checks, flakes, knownRed, ...(knownFlaky.length ? { knownFlaky } : {}), ...(smokeOff ? { smokeOff: true } : {}) };
  } catch (error) {
    if (error instanceof SwitchTip) { record.inFlight = null; return gateFlight(ports, record, keepInFlight, reused, error.tip, visitedTips); }
    // GY-5284: a run on a kept culprit ran no batch of its own, so it keeps none to adopt: the next run starts with the revert again.
    if (error instanceof TrialHeatError && error.files.length && !named) {
      const rerunChecks = [...new Set(error.files.map(file => `test:${file}`))];
      record.inFlight = { tip, startedAt: at(), files, ...(smokeOff ? { smokeOff: true } : {}), ...(mainKey in finished ? { checks, results: finished } : { checks: rerunChecks, results: {} }) };
      keepInFlight();
    }
    if (error instanceof EnvironmentFault || (error instanceof TrialHeatError && error.files.length)) return { outcome: 'retry', tip, reason: error.message };
    if (!(error instanceof GateTimeout) && !(error instanceof TrialTimeoutError)) throw error;
    record.attempt = { recuts: record.attempt.recuts, timeouts: record.attempt.timeouts + 1, ...(longest ? { longest } : {}) };
    // GY-5284: a timeout while reverting keeps that culprit for the next run; one anywhere else names none.
    if (reverting) record.culprit = reverting; else delete record.culprit;
    return { outcome: 'timeout', tip, boundMs: bound };
  }
}

/** Reverted items over merged items in the last 20 merges. */
export function revertRate(record: Pick<GateRecord, 'merges'> | null) {
  const merges = (record?.merges ?? []).slice(-revertRateWindow), reverted = merges.filter(merge => merge.reverted).length;
  return { reverted, merges: merges.length, rate: merges.length ? reverted / merges.length : 0 };
}

/** What master status shows of the gate; GY-4960: `gateSmoke` is the install's setting, shown with who last changed it and when, and the earlier changes. */
export function gateSummary(record: GateRecord | null, gateSmoke?: { enabled: boolean; by: string; at: string; history?: { enabled: boolean; by: string; at: string }[] }) {
  if (!record) return null;
  const rate = revertRate(record);
  return {
    smoke: { on: gateSmoke?.enabled !== false, ...(gateSmoke ? { by: gateSmoke.by, at: gateSmoke.at, ...(gateSmoke.history?.length ? { history: gateSmoke.history } : {}) } : {}) },
    verified: record.verified ? short(record.verified) : null, verifiedAt: record.verifiedAt,
    inFlight: record.inFlight ? { ...gateInFlightSummary(record.inFlight)!, cases: gatedCases(record.inFlight) ?? {} } : null,
    lastOutcome: record.lastOutcome ? { ...record.lastOutcome, tip: record.lastOutcome.tip ? short(record.lastOutcome.tip) : null } : null,
    held: record.held, revertRate: `${rate.reverted}/${rate.merges}`, diagnosticsAt: record.diagnosticsAt, diagnostics: record.diagnosticsRun ?? null, catalogMs: record.catalogMs,
    previewCases: Object.values(record.previewCases ?? {}).map(run => ({ ...run, commit: short(run.commit) })),
    onboarding: record.onboarding ? {
      minutes: record.onboarding.minutes, result: record.onboarding.result, at: record.onboarding.at, commit: short(record.onboarding.commit), handFixes: record.onboarding.handFixes,
      ...(record.onboarding.realBuilder ? { realBuilder: { minutes: record.onboarding.realBuilder.minutes, result: record.onboarding.realBuilder.result, at: record.onboarding.realBuilder.at, failedStep: record.onboarding.realBuilder.handFixes[0] ?? null } } : {}),
    } : null,
    diagnosticFailures: Object.entries(record.diagnosticFailures ?? {}).map(([check, failure]) => {
      const cause = failure.detail ? hostCause(failure.detail) : null, step = sharedBuildStep(failure.detail);
      return { check, ...failure, item: (failure.filedKey ? record.filed?.[failure.filedKey]?.item ?? null : null) ?? record.filed?.[`diagnostic:${check}`]?.item ?? (step ? record.filed?.[sharedBuildKey(step)]?.item ?? null : null) ?? (failure.detail ? record.filed?.[sharedAssertionKey(failure.detail)]?.item ?? null : null) ?? (cause ? record.filed?.[`host-cause:${cause.key}`]?.item ?? null : null) };
    }),
    notes: record.notes ?? [],
    knownFlaky: Object.entries(record.flaky ?? {}).map(([item, failures]) => ({ item, check: failures.at(-1)!.check, failures: failures.length, lastTip: short(failures.at(-1)!.tip) })),
  };
}

/** The causes that wake the master: a held batch, a revert rate above 1 in 5, and two timed-out runs in a row, which wake once until a run passes (`subject`). */
export function gateCauses(record: GateRecord | null): { key: string; detail: string; subject?: string }[] {
  if (!record) return [];
  const rate = revertRate(record), timedOut = gateTimeout(record);
  return [
    ...(timedOut ? [{ key: 'release-timeouts', detail: `${timedOut.text}. ${timedOut.next}`, subject: `release-timeouts:${record.verified}` }] : []),
    ...(record.held ? [{ key: 'batch-gate', detail: `Batch gate held: ${record.held.reason}` }] : []),
    ...(rate.rate > revertRateLimit ? [{ key: 'revert-rate', detail: `Revert rate ${rate.reverted}/${rate.merges} over the last ${revertRateWindow} merges is above 1 in 5` }] : []),
    ...(record.journeysRed ?? []).filter(red => red.commit === record.verified).map(red => ({ key: `journey:${red.check}`, detail: `Main journey ${red.check} fails on the verified commit ${short(red.commit)}, again on its rerun: decide whether to roll back` })),
  ];
}

/** The commit the deploy watch serves for `owner`: the verified one, or null when no gate record matches. */
export function servedVerified(file: string, owner: string | null): string | null {
  const record = readGateRecord(file);
  return record && owner && record.repository?.toLowerCase() === owner.toLowerCase() ? record.verified : null;
}
