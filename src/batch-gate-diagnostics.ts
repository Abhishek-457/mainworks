// Concern: the batch gate's diagnostics (GY-5402): the daily full run and the post-verify sweep of a newly verified
// commit, which rerun failing checks once and file what still fails without blocking the gate.
import { cpus, hostname, loadavg } from 'node:os';
import type { FlakeBurstMachine } from './model/flake-burst.js';
import { machineName } from './model/machine-load.js';
import { trialAssertionBound } from './model/merge-ledger.js';
import { neverRan, neverRanStep } from './merge-writer/e2e-trial.js';
import { cancelledStep } from './e2e/runner.js';
import type { PreviewCaseRun } from './merge-writer/served-previews.js';
import { onboardingFailure, type OnboardingRun } from './onboarding-time.js';
import {
  checkBase, checkFailure, diagnosticsIntervalMs, fileWithHostCauses, gateLimitMs, isDiagnosticNote, iso, partitionChecks, pushBounded,
  sharedAssertionKey, sharedBuildKey, sharedBuildStep, sharedTestKey, type CatalogShard, type GatePorts, type GateRecord,
} from './batch-gate.js';

const onboardingCheck = 'onboarding:first-merge';

/** A host's 1-minute load average sampled when a diagnostics check fails (GY-5101). */
export interface HostLoad { host: string; cores: number | null; load: number | null }

/** The host's load from `machines`, or this machine's own reading when `host` is local/absent (GY-5101). */
export function hostLoadFor(host: string | undefined, machines: readonly FlakeBurstMachine[] | undefined, fallback?: { cores?: number | null; load?: number | null }): HostLoad {
  const local = !host || host === 'local';
  const match = local
    ? machines?.find(machine => machine.local)
    : machines?.find(machine => machine.host === host || machineName(machine.host) === machineName(host));
  if (match) return { host: machineName(match.host), cores: match.cores ?? (local ? cpus().length : null), load: match.busy ?? (local ? (loadavg()[0] ?? 0) : null) };
  if (local) return { host: hostname(), cores: cpus().length, load: loadavg()[0] ?? 0 };
  return { host: machineName(host), cores: fallback?.cores ?? null, load: fallback?.load ?? null };
}

/** `since`: a post-verify sweep, running the tests the change from that commit affects and the catalog; without it, the daily full run.
 * Aborting `stop` ends a sweep's running trials and answers what its finished ones found (GY-5448). */
export type DiagnosePort = (commit: string, since?: string, stop?: AbortSignal) => Promise<{ failed: string[]; passed?: string[]; catalogMs: number; shards?: CatalogShard[]; previewCases?: PreviewCaseRun[]; onboarding?: OnboardingRun; details?: Record<string, string>; outputs?: Record<string, string[]>; loads?: Record<string, HostLoad> }>;

/**
 * Runs the daily full run, else the post-verify sweep of a newly verified commit, and files failures without blocking the gate.
 * GY-5448: aborting `superseded` (a newer commit verified) stops a sweep, never the daily run: what it already found is filed,
 * and `swept` stays put so the next sweep covers its change.
 */
export async function runDiagnostics(ports: Pick<GatePorts, 'now' | 'file' | 'faultDedup' | 'open'> & Partial<Pick<GatePorts, 'run' | 'machines' | 'seen' | 'fetch' | 'landings'>> & { diagnose: DiagnosePort }, record: GateRecord, paused = false, superseded?: AbortSignal): Promise<string[] | null> {
  const verified = record.verified;
  if (!verified) return null;
  // GY-5165: paused schedules hold the daily full run; a verified commit's sweep still runs.
  const daily = !paused && (!record.diagnosticsAt || ports.now() - Date.parse(record.diagnosticsAt) >= diagnosticsIntervalMs);
  const since = !daily && record.swept && record.swept !== verified ? record.swept : null;
  if (!daily && !since) return null;
  const started = ports.now();
  const { failed: firstFailed, passed = [], catalogMs, shards, previewCases = [], onboarding, details: found = {}, outputs = {}, loads: firstLoads = {} } = await (since ? ports.diagnose(verified, since, superseded) : ports.diagnose(verified));
  const stopped = !!since && !!superseded?.aborted;
  const elapsed = ports.now() - started, at = iso(ports.now()), defaultFirstLoad = hostLoadFor(undefined, ports.machines?.());
  // GY-5101: a failing test or case reruns once, as the batch gate's do; only a second failure is filed, with each case's host and load in both runs.
  // GY-5325: the rerun is on newest main, so a case a later merge fixed is not filed; one that passes on the same commit is a flake.
  const rerun = ports.run ? firstFailed.filter(check => /^(test|e2e):/.test(check)) : [];
  const newest = rerun.length && ports.fetch ? (await ports.fetch().catch(() => verified)).toLowerCase() : verified;
  let rerunCompleted = true;
  if (ports.seen?.loads) for (const check of rerun) delete ports.seen.loads[check];
  const again = rerun.length ? await ports.run!(newest, rerun, [], gateLimitMs, undefined, undefined, true).catch(() => { rerunCompleted = false; return rerun; }) : [];
  const defaultRerunLoad = rerun.length && rerunCompleted ? hostLoadFor(undefined, ports.machines?.()) : null;
  // GY-5808 / GY-5853: a case the run never started or cancelled mid-step failed nothing of its own, so it is no failure and no
  // flake; when the rerun did start it and failed, the rerun's own step names the failure that is filed.
  const inconclusive = (detail: string | null | undefined) => neverRan(detail) || (detail?.split('\n')[0] ?? '').endsWith(`: ${cancelledStep}`);
  const rerunDetail = (check: string) => ports.seen?.failures?.[`${newest} ${check}`]?.detail ?? null;
  const failureDetail = (check: string) => inconclusive(found[check]) ? rerunDetail(check) ?? found[check] : found[check];
  const unrun = new Set(firstFailed.filter(check => inconclusive(failureDetail(check))));
  const cleared = rerun.filter(check => !again.includes(check)), checks = firstFailed.filter(check => !cleared.includes(check) && !unrun.has(check));
  const flaked = (newest === verified ? cleared : []).filter(check => !unrun.has(check));
  record.flakes = pushBounded(record.flakes, flaked.map(check => ({ file: check.startsWith('test:') ? check.slice(5) : check, tip: verified, at, assertion: found[check]?.slice(0, trialAssertionBound) ?? null })), 200);
  const fmtLoad = (reading: HostLoad, withCores = true) =>
    reading.load === null ? 'unknown' : `${reading.load.toFixed(1)}${withCores && reading.cores !== null ? ` on ${reading.cores} cores` : ''}`;
  const loadFor = (check: string) => {
    const first = firstLoads[check] ?? defaultFirstLoad;
    if (!rerunCompleted) return ` It failed on ${first.host} at load ${fmtLoad(first)} during the first run; the rerun did not complete.`;
    const second = ports.seen?.loads?.[check] ?? defaultRerunLoad!;
    return first.host === second.host
      ? ` It failed on ${first.host} at load ${fmtLoad(first)} during the first run and ${fmtLoad(second, false)} during the rerun.`
      : ` It failed on ${first.host} at load ${fmtLoad(first)} during the first run and on ${second.host} at load ${fmtLoad(second)} during the rerun.`;
  };
  const loadLine = (hit: readonly string[]) => rerun.length && hit.every(check => rerun.includes(check))
    ? [...new Set(hit.map(loadFor))].join('') : '';
  const slowOnboarding = onboarding && onboardingFailure(onboarding), details = slowOnboarding ? { ...found, [onboardingCheck]: slowOnboarding } : found;
  const failed = [...new Set([...checks, ...previewCases.filter(run => run.verdict !== 'passed').map(run => `e2e:${run.case}`), ...(slowOnboarding ? [onboardingCheck] : [])])];
  const previous = record.diagnosticFailures ?? {};
  // A sweep adds its failures to the daily run's; the daily run replaces them all.
  record.diagnosticFailures = { ...since ? record.diagnosticFailures : {}, ...Object.fromEntries(failed.map(check => [check, { commit: verified, detail: (check === onboardingCheck ? details[check] : failureDetail(check))?.slice(0, trialAssertionBound) ?? null, at }])) };
  // GY-5289: a check this run, or the batch gate that verified this commit, passed on it is no longer failing.
  const gated = record.lastOutcome?.outcome === 'verified' && record.lastOutcome.tip === verified ? Object.entries(record.lastOutcome.cases ?? {}).filter(([, verdict]) => verdict === 'pass').map(([id]) => `e2e:${id}`) : [];
  for (const check of [...passed, ...gated, ...cleared]) if (!failed.includes(check)) delete record.diagnosticFailures[check];
  if (!stopped) record.swept = verified;
  // A failing E2E case is one of the main journeys: one that fails again on its rerun wakes the Lead.
  record.journeysRed = checks.filter(check => check.startsWith('e2e:') && again.includes(check)).map(check => ({ check, commit: verified }));
  if (!since && record.notes?.length) record.notes = record.notes.filter(note => !isDiagnosticNote(note));
  const outputBlock = (whose: string, output: readonly string[] | undefined) => output?.length ? `\n\nThe last lines of ${whose}:\n\n\`\`\`\n${output.join('\n').slice(-12_000)}\n\`\`\`` : '';
  const formatOutput = (check: string) => outputBlock('its output', outputs[check]);
  // GY-5731: an item for a check that failed again carries the rerun's failing step and output after the first run's.
  const failedAgain = (check: string) => {
    if (!rerunCompleted || !again.includes(check)) return '';
    const failure = ports.seen?.failures?.[`${newest} ${check}`];
    return `\n\nIt failed again in the rerun at ${newest}${failure?.detail ? `: ${failure.detail}` : ''}.${outputBlock('the rerun\'s output', failure?.output)}`;
  };
  const detailOf = (check: string) => record.diagnosticFailures![check]!.detail;
  const context = since ? `The post-verify sweep of the verified commit ${verified}` : `The scheduled full run against the verified commit ${verified}`;
  const isOpen = (key: string) => {
    const item = record.filed?.[key]?.item;
    return !!item && (!ports.open || ports.open(item));
  };
  // Only a member of the previous group can inherit its repair when it reports alone.
  const ongoingRepair = (check: string) => {
    const prior = previous?.[check], detail = detailOf(check);
    if (!prior || !detail) return;
    const step = sharedBuildStep(detail);
    const key = step ? sharedBuildKey(step) : sharedAssertionKey(detail);
    // Older gate records stored build groups only in filed, without a per-check key.
    const matches = prior.filedKey ? prior.filedKey === key
      : step && !record.filed?.[`diagnostic:${check}`] && sharedBuildStep(prior.detail) === step;
    if (matches && isOpen(key)) return key;
  };
  // GY-5824: a browser spec and its e2e case are one test, so they reuse the diagnostic test key even when only one reports in a sweep;
  // an item the record already holds under either key is reused while it is open.
  const browserBases = new Set(failed.filter(check => check.startsWith('test:browser-tests/')).map(checkBase).filter((base): base is string => !!base));
  const e2eBases = new Set(failed.filter(check => check.startsWith('e2e:')).map(checkBase).filter((base): base is string => !!base));
  const pairedKey = (check: string): string | null => {
    const base = checkBase(check), browser = check.startsWith('test:browser-tests/'), e2e = check.startsWith('e2e:');
    if (!base || (!browser && !e2e)) return null;
    const shared = sharedTestKey(base), sibling = browser ? `diagnostic:e2e:${base}` : `diagnostic:test:browser-tests/${base}.spec.ts`;
    const paired = browser ? e2eBases.has(base) : browserBases.has(base);
    if (!paired && !record.filed?.[shared] && !record.filed?.[sibling]) return null;
    const candidates = browser ? [shared, sibling, `diagnostic:${check}`] : [shared, `diagnostic:${check}`, sibling];
    return candidates.find(isOpen) ?? shared;
  };
  await fileWithHostCauses(ports, record, () => at, failed, check => [detailOf(check) ?? '', ...(outputs[check] ?? [])].join('\n'), context,
    rest => {
      const { groups, rest: individual } = partitionChecks(rest, check => { const step = sharedBuildStep(detailOf(check)); return step ? { key: step, value: step } : null; }, 2);
      // GY-5824: a browser spec and its e2e case are one item, even when only one of them reports.
      const { groups: paired, rest: afterPaired } = partitionChecks(individual, check => { const key = pairedKey(check), base = checkBase(check); return key && base ? { key, value: { base, key } } : null; }, 1);
      // GY-5594: a test, its -pinned copies and its e2e case are one item, whatever each of them reported.
      const { groups: tests, rest: unalike } = partitionChecks(afterPaired, check => { const base = checkBase(check); return base ? { key: base, value: { base, key: sharedTestKey(base) } } : null; }, 2);
      // GY-5101: cases failing on the same assertion share one item.
      const { groups: shared, rest: alone } = partitionChecks(unalike, check => detailOf(check) ? { key: detailOf(check)!, value: detailOf(check)! } : null, 2);
      const repairs = alone.map(check => {
        const detail = detailOf(check);
        const failure = checkFailure('diagnostic', check, `${context} failed ${check}${detail ? `: ${detail}` : ''}. It never blocks a gate or a merge; fix it at its cause.${loadLine([check])}${formatOutput(check)}${failedAgain(check)}`);
        const key = ongoingRepair(check);
        if (key) {
          record.diagnosticFailures![check].filedKey = key;
          failure.key = key;
        }
        return failure;
      });
      const group = (key: string, hit: string[], title: string, description: string) => {
        for (const check of hit) record.diagnosticFailures![check].filedKey = key;
        repairs.push({ key, title: `Diagnostic failure on main: ${title}`, description: `${context} ${description}${loadLine(hit)}${formatOutput(hit[0])}${failedAgain(hit[0]!)}` });
      };
      for (const { value: step, checks: hit } of groups) {
        group(sharedBuildKey(step), hit, `${step} (${hit.length} cases)`,
          `failed at ${step}, stopping ${hit.length} cases: ${hit.join(', ')}. ${detailOf(hit[0])}. It never blocks a gate or a merge; fix it at its cause.`);
      }
      for (const { value: { base, key }, checks: hit } of [...paired, ...tests]) {
        const count = `${hit.length} ${hit.length === 1 ? 'check' : 'checks'}`;
        const detail = detailOf(hit[0]);
        group(key, hit, `${base} (${count})`,
          `failed ${count} of one test, ${base}: ${hit.join(', ')}.${detail ? ` First failure: ${detail}.` : ''} It never blocks a gate or a merge; one fix at its cause repairs them all.`);
      }
      for (const { value: assertion, checks: hit } of shared) {
        group(sharedAssertionKey(assertion), hit, `${hit.length} cases fail one assertion`,
          `failed ${hit.length} cases on one assertion: ${hit.join(', ')}: ${assertion}. It never blocks a gate or a merge; fix it at its cause.`);
      }
      return repairs;
    },
    hit => `${detailOf(hit[0]!) ? ` First failure: ${detailOf(hit[0]!)}.` : ''}${loadLine(hit)}${formatOutput(hit[0]!)}`,
  );
  const passedPreview = previewCases.filter(run => run.verdict === 'passed').map(run => `e2e:${run.case}`);
  await recordFixedOnMain(ports, record, previous, new Set([...passed, ...gated, ...passedPreview, ...(onboarding && !slowOnboarding ? [onboardingCheck] : [])]), at);
  if (since) return failed;
  record.catalogMs = checks.length ? Math.max(catalogMs, elapsed) : catalogMs;
  record.diagnosticsAt = at;
  // GY-5731: the run's record says which checks passed on their re-run at main's tip, so nothing was filed for them.
  // GY-5870: it also names each check the run left without a verdict, once, with the part's context; the checks of one cause share a line.
  const causes = new Map<string, string[]>();
  for (const check of unrun) {
    const detail = found[check] ?? '', cause = detail === neverRanStep() ? 'never ran' : detail.startsWith(`${neverRanStep()}: `) ? `never ran: ${detail.slice(neverRanStep().length + 2)}` : `inconclusive: ${detail}`;
    causes.set(cause, [...causes.get(cause) ?? [], check]);
  }
  const neverRanLine = [...causes].map(([cause, hit]) => `${hit.join(', ')} ${cause}`).join('; ');
  record.diagnosticsRun = { at, outcome: failed.length ? 'failed' : 'passed', reason: failed.length ? `${failed.length} failing: ${failed.join(', ')}`.slice(0, 500) : null, ...(shards?.length ? { shards } : {}),
    ...(neverRanLine ? { neverRan: neverRanLine } : {}), ...(cleared.length ? { passedOnRerun: `${cleared.join(', ')} passed on re-run at ${newest}`.slice(-500) } : {}) };
  if (previewCases.length) record.previewCases = Object.fromEntries(previewCases.map(run => [run.case, run]));
  if (onboarding) record.onboarding = onboarding;
  return failed;
}

type Failures = NonNullable<GateRecord['diagnosticFailures']>;
/**
 * GY-5764: a filing whose failing checks all passed on the verified commit is fixed on main: it records the failing and passing
 * commits and the merges between them, read from git, so the loop closes its item before any Builder launch. A filing failing again loses it.
 */
export async function recordFixedOnMain(ports: Partial<Pick<GatePorts, 'landings'>>, record: GateRecord, previous: Failures, passed: ReadonlySet<string>, at: string, clearFailing = true) {
  const verified = record.verified;
  if (!verified) return;
  const keyOf = ([check, failure]: [string, Failures[string]]) => failure.filedKey ?? `diagnostic:${check}`;
  const failing = clearFailing ? new Set(Object.entries(record.diagnosticFailures ?? {}).map(keyOf)) : new Set<string>();
  for (const key of failing) delete record.fixedOnMain?.[key];
  const byKey = new Map<string, [string, Failures[string]][]>();
  for (const entry of Object.entries(previous)) byKey.set(keyOf(entry), [...byKey.get(keyOf(entry)) ?? [], entry]);
  for (const [key, entries] of byKey) {
    if (failing.has(key) || !entries.every(([check, failure]) => passed.has(check) && failure.commit !== verified)) continue;
    const failed = entries.reduce((earliest, [, failure]) => failure.at < earliest.at ? failure : earliest, entries[0]![1]).commit;
    if (record.fixedOnMain?.[key]?.passed === verified && record.fixedOnMain[key]!.failed === failed) continue;
    const landings = ports.landings ? await ports.landings(failed, verified).catch(() => []) : [];
    (record.fixedOnMain ??= {})[key] = { failed, passed: verified, merges: landings.map(landing => landing.item ? `${landing.item.key} (${landing.sha.slice(0, 12)})` : landing.sha.slice(0, 12)), at };
  }
  const fixedEntries = Object.entries(record.fixedOnMain ?? {});
  if (fixedEntries.length > 200) record.fixedOnMain = Object.fromEntries(fixedEntries.sort((a, b) => a[1].at.localeCompare(b[1].at)).slice(-200));
}
