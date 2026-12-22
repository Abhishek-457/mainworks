import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapGate, gateOutcomeReason, runGate } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import { gatePortsFixture } from './helpers/gate-world.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4950: smoke kept under an open flaky item is not re-run at the batch gate. Its failure is
// recorded on that item and judged at once, with the outcome and reason a re-run would have given;
// with no open flaky item smoke still gets its one re-run.

const [verified, prefix, tip] = ['a', 'b', 'c'].map(letter => letter.repeat(40)) as [string, string, string];
const known = 'step 2 smoke-second: exit 1', broken = 'step 1 smoke-health: exit 1';
const landing = (sha: string, before: string, key: string): ServeLanding => ({ sha, before, subject: `Merge ${key}`, item: workFixture({ id: key, key, title: key }) });

/** One gate over a stubbed batch whose smoke fails at `steps[commit]`; `flakyItem` is the open flaky item naming smoke, if any. */
async function gate(steps: Record<string, string | null>, flakyItem: string | null, adopted = false) {
  const checks = ['build', 'e2e:smoke', 'affected'], key = (commit: string, run: readonly string[]) => `${commit} ${[...run].sort().join(' ')}`;
  // A restarted loop adopts the batch with its run's failure cached and no failing step kept.
  const record = { ...bootstrapGate('owner/project', verified), ...adopted ? { inFlight: { tip, startedAt: new Date().toISOString(), files: ['src/a.ts'], checks, whole: false, results: { [key(tip, checks)]: ['e2e:smoke'] } } } : {} }, seen = { assertions: {}, flaked: new Set<string>(), steps: {} as Record<string, string | null> };
  const tipSmokeRuns: string[][] = [], reverted: string[] = [];
  const outcome = await runGate(gatePortsFixture({
    seen, fetch: async () => tip, catalog: async () => ['smoke'], core: async () => ['smoke'], flaky: check => check === 'e2e:smoke' ? flakyItem : null,
    landings: async () => [landing(prefix, verified, 'GY-1'), landing(tip, prefix, 'GY-2')],
    run: async (commit, run) => {
      if (commit === tip && run.includes('e2e:smoke')) tipSmokeRuns.push([...run]);
      for (const check of run) seen.steps[`${commit} ${check}`] = check === 'e2e:smoke' ? steps[commit] ?? null : null;
      return run.filter(check => check === 'e2e:smoke' && steps[commit]);
    },
    revert: async target => { reverted.push(target.item.key); return { revertSha: 'd'.repeat(40) }; },
  }), record);
  return { outcome: outcome.outcome, reason: gateOutcomeReason(outcome), tipSmokeRuns: tipSmokeRuns.length, reverted, flaky: record.flaky };
}

const knownRed = { [verified]: known, [prefix]: known, [tip]: known }, newlyBroken = { [verified]: known, [prefix]: known, [tip]: broken };

test('integration:gate-skips-rerun-of-excused-case — a failed smoke with an open flaky item runs once on the tip, is recorded on the item and reaches the outcome a re-run gives', async () => {
  const kept = await gate(knownRed, 'GY-9');
  assert.deepEqual([kept.outcome, kept.reason, kept.reverted], ['verified', null, []], 'a step already red on the verified commit verifies the batch, as today');
  assert.equal(kept.tipSmokeRuns, 1, 'smoke is not re-run on the tip');
  assert.deepEqual(kept.flaky?.['GY-9']?.map(failure => [failure.check, failure.tip]), [['e2e:smoke', tip]], 'the failure is recorded on the flaky item');

  const revert = await gate(newlyBroken, 'GY-9');
  assert.deepEqual([revert.outcome, revert.reason, revert.reverted], ['reverted', 'reverted GY-2 for failing e2e:smoke', ['GY-2']], 'a newly broken step still reverts its culprit, as today');
  assert.equal(revert.tipSmokeRuns, 1, 'smoke is not re-run on the tip');
  assert.deepEqual(revert.flaky?.['GY-9']?.map(failure => failure.check), ['e2e:smoke']);
});

test('integration:gate-skips-rerun-of-excused-case — a failed smoke with no open flaky item is still re-run and still verifies on a known red or reverts', async () => {
  const kept = await gate(knownRed, null);
  assert.deepEqual([kept.outcome, kept.reason, kept.reverted, kept.tipSmokeRuns], ['verified', null, [], 2], 'smoke is re-run once on the tip');
  assert.equal(kept.flaky, undefined, 'nothing is recorded on a flaky item');

  const revert = await gate(newlyBroken, null);
  assert.deepEqual([revert.outcome, revert.reason, revert.reverted, revert.tipSmokeRuns], ['reverted', 'reverted GY-2 for failing e2e:smoke', ['GY-2'], 2]);
});

test('integration:gate-skips-rerun-of-excused-case — after a restart adopts the batch, a cached smoke failure with an open flaky item runs again on the tip to learn its step, and is not wrongly reverted', async () => {
  const kept = await gate(knownRed, 'GY-9', true);
  assert.deepEqual([kept.outcome, kept.reason, kept.reverted], ['verified', null, []], 'a known red step reverts nothing after a restart');
  assert.equal(kept.tipSmokeRuns, 1, 'the cached batch run is not repeated; smoke runs once to learn its failing step');
  assert.deepEqual(kept.flaky?.['GY-9']?.map(failure => failure.check), ['e2e:smoke'], 'the failure is still recorded on the flaky item');

  const revert = await gate(newlyBroken, 'GY-9', true);
  assert.deepEqual([revert.outcome, revert.reason, revert.reverted], ['reverted', 'reverted GY-2 for failing e2e:smoke', ['GY-2']]);
});
