import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrapGate, gateOutcomeReason, readGateRecord, runGate, writeGateRecord } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import { gatePortsFixture } from './helpers/gate-world.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5699: a case whose re-run on the tip fails at the batch run's step ends the round: the other failing
// cases are neither re-run nor probed before blame starts, and the reason names the case and its step.
// A case with an open flaky item failing at one step three rounds running is blamed like any failing case.

const sha = (label: string) => label.padEnd(40, '0');
const landing = (at: string, before: string, key: string): ServeLanding => ({ sha: at, before, subject: `Merge ${key}`, item: workFixture({ id: key, key, title: key }) });

/** One gate round from the record on disk at `file` to `tip`; `step(commit, check, run)` is the case's failing step on its `run`th run there (1-based), null when it passes. */
async function round(file: string, tip: string, landings: ServeLanding[], step: (commit: string, check: string, run: number) => string | null, flaky: Record<string, string> = {}) {
  const record = readGateRecord(file)!, seen = { assertions: {}, flaked: new Set<string>(), steps: {} as Record<string, string | null> };
  const runs: { commit: string; checks: string[] }[] = [], counts: Record<string, number> = {}, reverted: string[] = [];
  const outcome = await runGate(gatePortsFixture({
    seen, fetch: async () => tip, catalog: async () => ['a', 'b', 'c'], core: async () => ['a', 'b', 'c'], files: async () => ['src/a.ts'], flaky: check => flaky[check] ?? null,
    landings: async () => landings,
    run: async (commit, checks) => {
      runs.push({ commit, checks: [...checks] });
      return checks.filter(check => {
        const count = counts[`${commit} ${check}`] = (counts[`${commit} ${check}`] ?? 0) + 1, failing = check === 'build' ? null : step(commit, check, count);
        seen.steps[`${commit} ${check}`] = failing;
        return !!failing;
      });
    },
    revert: async target => { reverted.push(target.item.key); return { revertSha: sha('dead') }; },
  }), record);
  await writeGateRecord(file, record);
  return { outcome: outcome.outcome, reason: gateOutcomeReason(outcome), runs, reverted, record: readGateRecord(file)! };
}

async function recordAt(verified: string) {
  const file = join(await mkdtemp(join(tmpdir(), 'gate-early-end-')), 'main-gate.json');
  await writeGateRecord(file, bootstrapGate('owner/project', verified));
  return file;
}

const [verified, prefix, tip] = [sha('a1'), sha('b2'), sha('c3')];
const batch = [landing(prefix, verified, 'GY-1'), landing(tip, prefix, 'GY-2')];
const caseSteps: Record<string, string> = { 'e2e:a': 'step 2 a-two: exit 1', 'e2e:b': 'step 1 b-one: exit 1', 'e2e:c': 'step 1 c-one: exit 1' };

test('integration:gate-early-end-and-flaky-limit — a case failing twice the same way on the tip ends the round before the others re-run, and its culprit is reverted', async () => {
  const file = await recordAt(verified);
  const ended = await round(file, tip, batch, (commit, check) => commit === tip ? caseSteps[check]! : null);
  assert.deepEqual([ended.outcome, ended.reverted], ['reverted', ['GY-2']], 'blame starts on the repeated case and reverts its culprit');
  assert.equal(ended.reason, 'reverted GY-2 for failing e2e:a; e2e:a failed twice at step 2 a-two, so the round ended early', 'the reason names the case and its failing step');
  const afterBatch = ended.runs.slice(1);
  assert.deepEqual(afterBatch.filter(run => run.commit === tip).map(run => run.checks), [['e2e:a']], 'only the repeated case re-ran on the tip');
  assert.deepEqual(afterBatch.filter(run => run.commit === verified).map(run => run.checks), [['e2e:a']], 'only the repeated case was probed on the verified commit');
  assert.ok(!afterBatch.some(run => run.checks.includes('e2e:b') || run.checks.includes('e2e:c')), 'the remaining failing cases did not run before blame');
  assert.equal(ended.record.lastOutcome?.reason, ended.reason, 'the round\'s recorded reason is the same');

  // A re-run failing at another step is no repeat: the round goes on to re-run the remaining cases.
  const other = await round(await recordAt(verified), tip, batch, (commit, check, run) => commit !== tip ? null : check === 'e2e:a' ? run === 1 ? caseSteps[check]! : 'step 1 a-one: exit 1' : run === 1 ? caseSteps[check]! : null);
  assert.deepEqual(other.runs.slice(1).filter(run => run.commit === tip).map(run => run.checks), [['e2e:a'], ['e2e:b'], ['e2e:c']], 'every failing case is re-run');
  assert.deepEqual([other.outcome, other.reason], ['reverted', 'reverted GY-2 for failing e2e:a'], 'no early end is named');
});

/** Rounds on one record, each landing GY-1N on the last verified tip; `steps[n]` is e2e:a's failing step on round n's tip, null when it passes. */
async function rounds(steps: (string | null)[]) {
  let last = verified;
  const file = await recordAt(verified), results: Awaited<ReturnType<typeof round>>[] = [];
  for (const [index, step] of steps.entries()) {
    const at = sha(`d${index}`);
    const result = await round(file, at, [landing(at, last, `GY-1${index}`)], (commit, check) => commit === at && check === 'e2e:a' ? step : null, { 'e2e:a': 'GY-9' });
    results.push(result);
    if (result.outcome === 'verified') last = at;
  }
  return results;
}

test('integration:gate-early-end-and-flaky-limit — a case with an open flaky item failing at one step three rounds running is blamed and reverted', async () => {
  const same = await rounds([caseSteps['e2e:a']!, caseSteps['e2e:a']!, caseSteps['e2e:a']!]);
  assert.deepEqual(same.slice(0, 2).map(result => [result.outcome, result.reverted]), [['verified', []], ['verified', []]], 'the first two rounds are kept under the flaky item');
  const third = same[2]!;
  assert.deepEqual([third.outcome, third.reverted], ['reverted', ['GY-12']], 'the third round blames and reverts the case\'s culprit');
  assert.match(third.reason ?? '', /e2e:a failed the same way three rounds running \(step 2 a-two\) despite its open flaky item GY-9/);
  assert.ok(third.runs.some(run => run.commit === sha('d1') && run.checks.includes('e2e:a')), 'the case is probed on the verified commit as any failing case is');
});

test('integration:gate-early-end-and-flaky-limit — a flaky case failing at different steps, or passing between, stays flaky', async () => {
  const varied = await rounds(['step 1 a-one: exit 1', caseSteps['e2e:a']!, 'step 3 a-three: exit 1']);
  assert.deepEqual(varied.map(result => [result.outcome, result.reverted]), [['verified', []], ['verified', []], ['verified', []]], 'different steps stay flaky');
  assert.deepEqual(varied[2]!.record.flaky?.['GY-9']?.map(failure => failure.check), ['e2e:a', 'e2e:a', 'e2e:a'], 'each failure is recorded on the flaky item');

  const broken = await rounds([caseSteps['e2e:a']!, caseSteps['e2e:a']!, null, caseSteps['e2e:a']!]);
  assert.deepEqual(broken.map(result => result.outcome), ['verified', 'verified', 'verified', 'verified'], 'a passing round breaks the run of rounds');
});
