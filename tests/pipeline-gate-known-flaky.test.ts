import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapGate, gateRecordPath, gateSummary, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { deployRecordPath, readDeployRecord } from '../src/deploy-watch.js';
import { adminToken, commandCase, cycleUntil, deployPass, git, pipelineWorld, repository, worldLoop } from './helpers/pipeline-world.js';
import { apiOk } from './helpers/api.js';

// GY-3431: the real loop's batch gate over real trials. A batch whose only failure is a check with
// an open "Flaky check on main" item reverts nothing: the failure is recorded on that item, the
// batch verifies and is deployed, and master status names the flaky item. GY-4900: smoke is the one
// check an open flaky item never excuses, so the check here is a gate.core case no item binds.

test('e2e:gate-known-flaky-no-revert — a batch whose only failure is a check with an open flaky item is verified and deployed, not reverted, and master status names the flaky item', { timeout: 280_000 }, async () => {
  const world = await pipelineWorld('gate-known-flaky', { 'e2e/cases/flaky-core.json': commandCase('flaky-core', 'test ! -e flaky-broken') });
  const gateFile = gateRecordPath(world.checkout), gate = () => readGateRecord(gateFile)!;
  try {
    // The daily diagnostics have not run, so the loop runs them first.
    await writeGateRecord(gateFile, bootstrapGate(repository, world.base));
    const loop = worldLoop(world, { gate: true });
    await cycleUntil(loop, 'the diagnostics measure the catalog', () => gate().diagnosticsAt !== null);
    const flaky = await apiOk(world.url, adminToken, 'work', { key: 'flake:e2e:flaky-core',
      body: { title: 'Flaky check on main: e2e:flaky-core', why: 'w', simplest: 's', type: 'bug', criteria: [{ id: 'AC-1', text: 'Deterministic', proofs: ['unit:flaky-core-pinned', 'e2e:fixture'] }] } }) as { key: string };

    // The change fails the gate.core case on the tip; its own trial runs only its bound case, so it lands.
    const change = await world.submit('A change the flaky check fails', { 'flaky-broken': 'yes\n' });
    await cycleUntil(loop, `${change.key} lands and the gate keeps it`, async () => (await world.work()).find(item => item.id === change.id)?.stage === 'done' && gate().verified === world.main());
    const tip = world.main(), record = gate();
    assert.deepEqual(git(world.origin, 'log', '--format=%s', 'main').split('\n').filter(subject => subject.startsWith('Revert')), [], 'nothing is reverted');
    assert.equal(record.lastOutcome?.outcome, 'verified');
    assert.equal(record.lastOutcome?.reason, `kept the batch: e2e:flaky-core failed and has the open flaky item ${flaky.key}`);
    assert.deepEqual(record.flaky?.[flaky.key]?.map(failure => [failure.check, failure.tip]), [['e2e:flaky-core', tip]], 'the failure is recorded on the flaky item');
    assert.deepEqual(record.merges.map(merge => [merge.item, merge.reverted]), [[change.key, false]]);

    // The deploy watch serves the kept batch, and master status names the flaky item.
    assert.equal(await deployPass(world), 'deployed');
    assert.equal(readDeployRecord(deployRecordPath(world.checkout))?.tip, tip);
    assert.deepEqual(gateSummary(record)!.knownFlaky.map(entry => [entry.item, entry.check]), [[flaky.key, 'e2e:flaky-core']], 'master status names the flaky item');
  } finally { await world.close(); }
});
