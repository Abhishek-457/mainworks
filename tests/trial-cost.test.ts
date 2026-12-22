import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { trialRunFiles } from '../src/merge-writer/trial-run.js';
import { trialCostSummary, type TrialCaseCost } from '../src/merge-writer/trial-cost.js';
import { batchGatePorts } from '../src/daemon/batch-gate-ports.js';

// GY-5752: unit proofs for trialCostSummary (top-5 costliest cap, ordering, tie-breaking, median vs p90,
// 24 h windowing, zero merges, in-progress/no-verdict runs) and batchGatePorts diagnostics selection reasons.

async function writeRun(runsRoot: string, id: string, startedAt: string, result: Record<string, unknown> | null) {
  const dir = join(runsRoot, id);
  await mkdir(dir, { recursive: true });
  await writeFile(trialRunFiles(dir).spec, `${JSON.stringify({ version: 1, startedAt })}\n`);
  if (result) await writeFile(trialRunFiles(dir).result, `${JSON.stringify(result)}\n`);
}

test('unit:trial-cost — trialCostSummary caps costliest at five sorted by seconds, breaks ties by selection count then name, separates median and p90, and skips old or unfinished runs', async () => {
  const runsRoot = await temporaryDirectory('trial-cost-summary');
  const now = Date.parse('2026-12-11T12:00:00.000Z');
  const recent = new Date(now - 2 * 3_600_000).toISOString();
  const stale = new Date(now - 25 * 3_600_000).toISOString();
  const c = (name: string, seconds: number, reason: string, ran: TrialCaseCost['ran'] = 'run'): TrialCaseCost => ({ case: name, reason, ran, seconds });

  // 10 verdict runs with case counts [1, 1, 1, 1, 1, 2, 2, 2, 3, 6] -> median (5th) = 1, p90 (9th) = 3.
  // 7 distinct cases total so the top-5 cap drops the 6th and 7th.
  await writeRun(runsRoot, 'r1', recent, { ok: true, cores: 4, wallMs: 1_800_000, run: { cases: [c('slowest', 120.5, 'catalog sweep')] } });
  await writeRun(runsRoot, 'r2', recent, { ok: true, cores: 4, wallMs: 1_800_000, run: { cases: [c('slowest', 79.5, 'batch gate check')] } });
  await writeRun(runsRoot, 'r3', recent, { ok: true, cores: 4, wallMs: 900_000, run: { cases: [c('second', 90, 'full suite')] } });
  await writeRun(runsRoot, 'r4', recent, { ok: true, cores: 4, wallMs: 900_000, run: { cases: [c('third', 45, 'affected tests')] } });
  await writeRun(runsRoot, 'r5', recent, { ok: true, cores: 4, wallMs: 900_000, run: { cases: [c('tie-more', 10, 'affected tests')] } });
  await writeRun(runsRoot, 'r6', recent, { ok: true, cores: 4, wallMs: 900_000, run: { cases: [c('tie-more', 0, 'affected tests', 'reused'), c('tie-less', 10, 'batch gate check')] } });
  await writeRun(runsRoot, 'r7', recent, { ok: true, cores: 4, wallMs: 900_000, run: { cases: [c('sixth', 5, 'full suite'), c('seventh', 1, 'full suite')] } });
  await writeRun(runsRoot, 'r8', recent, { ok: true, cores: 2, wallMs: 900_000, run: { cases: [c('sixth', 0, 'affected tests', 'reused'), c('seventh', 0, 'affected tests', 'reused')] } });
  await writeRun(runsRoot, 'r9', recent, { ok: true, cores: 2, wallMs: 900_000, run: { cases: [c('slowest', 0, 'batch gate rerun', 'not run'), c('second', 0, 'batch gate rerun', 'not run'), c('third', 0, 'batch gate rerun', 'not run')] } });
  await writeRun(runsRoot, 'r10', recent, { ok: true, cores: 2, wallMs: 900_000, run: { cases: [c('sixth', 0, 'affected tests', 'reused'), c('seventh', 0, 'affected tests', 'reused'), c('tie-more', 0, 'affected tests', 'reused'), c('tie-less', 0, 'affected tests', 'reused'), c('second', 0, 'affected tests', 'reused'), c('third', 0, 'affected tests', 'reused')] } });
  // One no-verdict run (counts toward trials, withoutVerdict and coreHours, not casesPerTrial), one still running, one older than 24 h.
  await writeRun(runsRoot, 'r-fail', recent, { ok: false, cores: 4, wallMs: 1_800_000, error: { name: 'TrialTimeoutError', message: 'timeout', attempts: [] } });
  await writeRun(runsRoot, 'r-live', recent, null);
  await writeRun(runsRoot, 'r-old', stale, { ok: true, cores: 8, wallMs: 3_600_000, run: { cases: [c('ancient', 999, 'full suite')] } });

  // Total recent core-hours: (4*1.8e6*3 + 4*0.9e6*5 + 2*0.9e6*3) / 3.6e6 = (21.6 + 18 + 5.4) / 3.6 = 12.5 core-hours.
  const summary = trialCostSummary(runsRoot, [recent, recent, stale], now);
  assert.ok(summary);
  assert.equal(summary.trials, 11, 'counts all 11 finished runs in the 24 h window (skips live and stale)');
  assert.equal(summary.withoutVerdict, 1);
  assert.equal(summary.merges, 2, 'skips stale merge');
  assert.equal(summary.coreHours, 12.5);
  assert.equal(summary.coreHoursPerMergedItem, 6.3, '12.5 / 2 rounded to one decimal');
  assert.deepEqual(summary.casesPerTrial, { median: 1, p90: 3 }, 'nearest-rank median (5th of 10) and p90 (9th of 10) over verdict runs only');
  assert.deepEqual(summary.costliest, [
    { case: 'slowest', seconds: 200, selected: 3, reasons: { 'catalog sweep': 1, 'batch gate check': 1, 'batch gate rerun': 1 } },
    { case: 'second', seconds: 90, selected: 3, reasons: { 'full suite': 1, 'batch gate rerun': 1, 'affected tests': 1 } },
    { case: 'third', seconds: 45, selected: 3, reasons: { 'affected tests': 2, 'batch gate rerun': 1 } },
    { case: 'tie-more', seconds: 10, selected: 3, reasons: { 'affected tests': 3 } },
    { case: 'tie-less', seconds: 10, selected: 2, reasons: { 'batch gate check': 1, 'affected tests': 1 } },
  ], 'top five by seconds descending, tie-broken by selection count, dropping sixth, seventh and ancient');
});

test('unit:trial-cost — batchGatePorts passes distinct selection reasons for affected tests, full suite, catalog sweep and diagnostics reruns', async () => {
  const seen: { reason?: string; files: readonly string[]; e2e: string[] }[] = [];
  const reads = {
    baseBranch: 'main', now: () => 1_700_000_000_000, fetch: async () => 'b'.repeat(40), merge: async () => { throw new Error('unused'); },
    push: async () => 'pushed' as const, holds: async () => false, record: async () => {},
    git: async (args: string[]) => args[0] === 'diff' ? 'src/a.ts\n' : args[0] === 'ls-tree' ? 'alpha.json\n' : '',
    trial: async (_sha: string, files: readonly string[], item: { reason?: string; criteria: { proofs: string[] }[] }) => {
      seen.push({ reason: item.reason, files, e2e: item.criteria.flatMap(criterion => criterion.proofs) });
      return { build: 'pass' as const, tests: { passed: 0, failed: [], files: 0 }, durationMs: 10, logTail: '', files: [], proofs: {}, e2e: [] };
    },
  };
  const ports = batchGatePorts(reads as never, []);
  await ports.diagnose('b'.repeat(40), 'a'.repeat(40));
  await ports.diagnose('b'.repeat(40));
  await ports.run('b'.repeat(40), ['e2e:alpha'], [], 60_000, undefined, undefined, true);
  assert.deepEqual(seen.map(entry => entry.reason), ['affected tests', 'catalog sweep', 'full suite', 'catalog sweep', 'diagnostics rerun']);
});
