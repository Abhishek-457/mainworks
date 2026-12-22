import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import type { Work } from '../src/model.js';
import { gatePortsFixture, gateRecord } from './helpers/gate-world.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5071: a gate check that also fails on the verified tip is a base break (known-red): file one
// repair, keep verifying and deploying, and never send other Builders back for it. A tip-only fail
// is still bisected and reverted.

const sha = (n: number) => n.toString(16).padStart(2, '0').repeat(20);
const item = (key: string, proofs: string[]): Work => workFixture({
  id: `work-${key}`, key, title: `${key} change`, description: `${key} change`,
  criteria: [{ id: 'AC-1', text: `${key} works`, proofs }], mergeLedger: null,
});
const landing = (n: number, proofs: string[]): ServeLanding => ({
  sha: sha(n), before: sha(n - 1), subject: `Merge GY-${n}`, item: item(`GY-${n}`, proofs),
});

test('unit:base-break-never-blocks — a core case red on tip and verified tip is filed once as a base break, the batch verifies and deploys, other merges proceed, a Builder that fails only that check merges, and a tip-only fail is still reverted', async () => {
  const verified = sha(1);
  const builder = landing(2, ['e2e:create-work-item']);
  const breaker = landing(3, ['e2e:create-work-item']);
  const tip = breaker.sha;
  const coreRed = 'e2e:create-work-item';
  const tipOnly = 'e2e:smoke';
  const filed: string[] = [];
  const reverted: string[] = [];
  const published: string[] = [];
  const runs: { commit: string; checks: string[] }[] = [];
  const ports = gatePortsFixture({
    now: () => 0,
    fetch: async () => tip,
    landings: async () => [builder, breaker],
    catalog: async () => ['create-work-item', 'smoke'],
    core: async () => ['create-work-item', 'smoke'],
    publish: async commit => { published.push(commit); },
    run: async (commit, checks) => {
      runs.push({ commit, checks: [...checks] });
      return checks.filter(check => {
        if (check === coreRed) return true; // red on every commit: a base break
        if (check === tipOnly) return commit === tip; // only the tip broke smoke; still bisected
        return false;
      });
    },
    revert: async culprit => { reverted.push(culprit.item.key); return { revertSha: 'e'.repeat(40) }; },
    file: async input => { filed.push(input.key); return { item: `GY-${100 + filed.length}` }; },
  });
  const record = gateRecord(verified);
  const outcome = await runGate(ports, record);

  // AC-1: base break recorded once with a repair item while the tip-only check is still handled.
  assert.ok(runs.some(run => run.commit === verified && run.checks.includes(coreRed)), 'the core case is probed on the verified tip');
  assert.equal(filed.filter(key => key === `known-red:${coreRed}`).length, 1, `one repair for the base break: ${JSON.stringify(filed)}`);
  assert.ok(record.filed?.[`known-red:${coreRed}`]?.item, 'the repair item is recorded on the gate');

  // AC-3: tip-only failure is still bisected and reverted; AC-2: the Builder that only shares the base break is not sent back.
  assert.equal(outcome.outcome, 'reverted', JSON.stringify(outcome));
  assert.equal(outcome.outcome === 'reverted' && outcome.check, tipOnly);
  assert.deepEqual(reverted, ['GY-3'], 'only the tip-only breaker is reverted');
  assert.ok(!reverted.includes('GY-2'), 'the Builder whose only shared fail is the base break is not sent back');
  assert.deepEqual(outcome.outcome === 'reverted' && outcome.knownRed, [coreRed], 'the verdict names the base break');

  // After the revert, a tip that fails only the recorded base break verifies, deploys, and reuses the repair.
  const cleanTip = sha(4);
  const cleanLanding = landing(4, ['e2e:create-work-item']);
  published.length = 0;
  reverted.length = 0;
  const filedBefore = filed.length;
  const cleanPorts = gatePortsFixture({
    now: () => 0,
    fetch: async () => cleanTip,
    landings: async () => [cleanLanding],
    catalog: async () => ['create-work-item', 'smoke'],
    core: async () => ['create-work-item', 'smoke'],
    publish: async commit => { published.push(commit); },
    run: async (_commit, checks) => checks.filter(check => check === coreRed),
    revert: async culprit => { reverted.push(culprit.item.key); return { revertSha: 'f'.repeat(40) }; },
    file: async input => { filed.push(input.key); return { item: `GY-${100 + filed.length}` }; },
  });
  const after = gateRecord(tip, { filed: record.filed, merges: record.merges });
  const second = await runGate(cleanPorts, after);
  assert.equal(second.outcome, 'verified', JSON.stringify(second));
  assert.deepEqual(second.outcome === 'verified' && second.knownRed, [coreRed], 'the verdict names them as base breaks');
  assert.deepEqual(reverted, [], 'no Builder is sent back for the recorded base break');
  assert.deepEqual(published, [cleanTip], 'other merges and the deploy proceed');
  assert.equal(filed.length, filedBefore, 'the base break reuses its one repair item');
  assert.deepEqual(after.merges.filter(merge => merge.item === 'GY-4').map(merge => merge.reverted), [false], 'the head merges');
});

test('unit:base-break-never-blocks — a feature-map check already red on the verified tip is filed as a base break and the batch still verifies', async () => {
  const verified = sha(1), tip = sha(2), check = 'e2e:mainworks-feature-map';
  const filed: string[] = [];
  const reverted: string[] = [];
  const ports = gatePortsFixture({
    now: () => 0, fetch: async () => tip,
    landings: async () => [landing(2, ['unit:x'])],
    catalog: async () => ['mainworks-feature-map'],
    core: async () => ['mainworks-feature-map'],
    run: async (_commit, checks) => checks.filter(name => name === check),
    revert: async culprit => { reverted.push(culprit.item.key); return { revertSha: 'e'.repeat(40) }; },
    file: async input => { filed.push(input.key); return { item: 'GY-99' }; },
  });
  const record = gateRecord(verified);
  const outcome = await runGate(ports, record);
  assert.equal(outcome.outcome, 'verified', JSON.stringify(outcome));
  assert.deepEqual(outcome.outcome === 'verified' && outcome.knownRed, [check]);
  assert.deepEqual(filed, [`known-red:${check}`]);
  assert.equal(record.held, null, 'a base break never holds the gate');
  assert.deepEqual(reverted, []);
  assert.equal(record.verified, tip);
});
