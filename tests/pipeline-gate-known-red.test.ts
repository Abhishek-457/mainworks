import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapGate, gateRecordPath, mergesPaused, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { deployRecordPath, readDeployRecord } from '../src/deploy-watch.js';
import { commandCase, cycleUntil, deployPass, git, pipelineWorld, repository, worldLoop } from './helpers/pipeline-world.js';

// GY-3152 AC-2 (GY-3147): the real loop's batch gate over real trials. An E2E case only the
// catalog runs, red on the verified commit and on the tip, never blocks the verdict: the diagnostics
// file it once, nothing is reverted and the tip verifies. A smoke case (gate.core) red only on the
// tip reverts the landing that broke it. GY-5632: until the recut verifies main, only a priority-0 head
// lands; the other approved heads wait and land once main verifies.

test('e2e:pipeline-gate-known-red — a catalog-only case red before the batch is filed by the diagnostics and reverts nothing; a smoke case the batch broke reverts its culprit, and until main verifies only a priority-0 head lands', { timeout: 280_000 }, async () => {
  const world = await pipelineWorld('pipeline-gate-known-red', { 'e2e/cases/red-case.json': commandCase('red-case', 'node --eval "process.exit(1)"') });
  const gateFile = gateRecordPath(world.checkout), gate = () => readGateRecord(gateFile)!;
  // GY-5632: the release check's trials wait while `recut` stands, so main stays red until the test lets the recut run.
  let recut: Promise<void> | null = null, release = () => {};
  const reverts = () => git(world.origin, 'log', '--format=%s', 'main').split('\n').filter(subject => subject.startsWith('Revert'));
  try {
    // The rollout serves the base. The daily diagnostics have not run, so the loop runs them first.
    await writeGateRecord(gateFile, bootstrapGate(repository, world.base));
    const loop = worldLoop(world, { gate: true, wrapMergeWriter: reads => ({ ...reads, trial: async (...args: Parameters<typeof reads.trial>) => {
      if (args[2].key === 'batch-gate') await recut;
      return reads.trial(...args);
    } }) });
    await cycleUntil(loop, 'the diagnostics measure the catalog', () => gate().diagnosticsAt !== null);
    assert.ok(gate().catalogMs !== null, 'the whole catalog\'s time is measured');
    assert.ok(gate().filed?.['diagnostic:e2e:red-case'], 'the diagnostics filed the red case');

    const benign = await world.submit('A benign change', { 'benign.txt': 'benign\n' });
    await cycleUntil(loop, `${benign.key} lands and the gate verifies it`, async () => (await world.work()).find(item => item.id === benign.id)?.stage === 'done' && gate().verified === world.main());
    let record = gate();
    assert.equal(record.lastOutcome?.outcome, 'verified');
    assert.ok(!record.filed?.['known-red:e2e:red-case'], 'the catalog-only case is no gate check');
    assert.deepEqual(reverts(), [], 'nothing is reverted');
    assert.deepEqual(record.merges.map(merge => [merge.item, merge.reverted]), [[benign.key, false]]);

    // A change that breaks smoke on the tip alone lands (its own trial runs only its bound case); the gate reverts it.
    const breaking = await world.submit('A change that breaks smoke', { broken: 'yes\n' });
    await cycleUntil(loop, `the gate reverts ${breaking.key}`, () => gate().lastOutcome?.outcome === 'reverted');
    record = gate();
    assert.equal(record.lastOutcome!.reason, `reverted ${breaking.key} for failing e2e:smoke (step 1 smoke)`);
    assert.deepEqual(record.merges.map(merge => [merge.item, merge.reverted]), [[benign.key, false], [breaking.key, true]]);
    const reverted = world.main();
    assert.equal(reverts().length, 1, 'the culprit\'s landing is reverted on main');
    assert.throws(() => git(world.origin, 'cat-file', '-e', `${reverted}:broken`), 'main no longer holds the culprit\'s change');
    assert.ok(git(world.origin, 'cat-file', '-e', `${reverted}:benign.txt`) === '', 'the benign landing stays');

    // GY-5632: stop the line. Until the recut verifies main, only a priority-0 head lands; a priority-2 head waits approved, then lands.
    recut = new Promise(resolve => { release = resolve; });
    const waiting = await world.submit('An ordinary change', { 'ordinary.txt': 'ordinary\n' }, { priority: 2 });
    const urgent = await world.submit('An urgent change', { 'urgent.txt': 'urgent\n' }, { priority: 0 });
    const stage = async (id: string) => (await world.work()).find(item => item.id === id)?.stage;
    await cycleUntil(loop, `${urgent.key} lands on the red main`, async () => await stage(urgent.id) === 'done');
    for (let cycle = 0; cycle < 3; cycle++) await loop.cycle();
    assert.notEqual(await stage(waiting.id), 'done', `${waiting.key} waits while main is red`);
    const landed = () => git(world.origin, 'log', '--first-parent', '--reverse', '--format=%s', `${reverted}..main`).split('\n').filter(Boolean).map(subject => subject.replace(/^Merge GY-\d+: /, ''));
    assert.deepEqual(landed(), [urgent.title], 'only the priority-0 head landed after the revert');
    assert.equal(mergesPaused(gate(), await world.work())?.line, 'Merges paused: main red (smoke); 1 approved heads wait');
    release();
    await cycleUntil(loop, `the recut verifies main and ${waiting.key} lands`, async () => await stage(waiting.id) === 'done' && gate().verified === world.main());
    const tip = world.main();
    assert.equal(gate().lastOutcome?.outcome, 'verified');
    assert.equal(mergesPaused(gate(), await world.work()), null, 'merges resume once main verifies');
    assert.deepEqual(landed(), [urgent.title, waiting.title], 'the waiting head lands after main verifies');

    // The deploy watch serves the verified commit.
    assert.equal(await deployPass(world), 'deployed');
    assert.equal(readDeployRecord(deployRecordPath(world.checkout))?.tip, tip);
  } finally { release(); await world.close(); }
});
