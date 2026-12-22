import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gateRecordPath, readGateRecord } from '../src/batch-gate.js';
import { deployRecordPath, readDeployRecord } from '../src/deploy-watch.js';
import { cycleUntil, deployPass, pipelineWorld, rollout, worldLoop } from './helpers/pipeline-world.js';
import { until } from './helpers/until.js';

// GY-3152 AC-3 (GY-3135): a loop process gating main is killed mid-run, as a deploy's restart
// replaces it. The next loop adopts the batch it finds in main-gate.json — the same candidate tip,
// even though another merge landed since — and finishes it to verified; the newer merge rides the
// next batch.

const loopScript = fileURLToPath(new URL('./helpers/pipeline-loop.ts', import.meta.url));

test('unit:pipeline-gate-restart-pinned — restart holds a completed trial and late adoption verifies the original tip', { timeout: 280_000 }, async () => {
  const world = await pipelineWorld('pipeline-gate-restart-pinned');
  await rollout(world);
  const gate = () => readGateRecord(gateRecordPath(world.checkout));
  const { checkout, trials, url, database, config } = world;
  let output = '';
  const first = spawn(process.execPath, ['--import', 'tsx', loopScript, JSON.stringify({ checkout, trials, url, database, config })], { detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  first.stdout!.on('data', data => { output += data; }); first.stderr!.on('data', data => { output += data; });
  let heldTip: string | undefined;
  first.on('message', message => {
    if (typeof message === 'object' && message && 'heldTip' in message) heldTip = String(message.heldTip);
  });
  let release = () => {};
  const exited = new Promise<void>(resolve => first.once('exit', () => resolve()));
  try {
    const landed = await world.submit('A change the first loop lands', { 'first.txt': 'first\n' });
    await until(() => {
      assert.equal(gate()?.verified, world.base, 'the completed trial must stay pending until restart');
      return heldTip === world.main() && gate()?.inFlight?.step?.startsWith('running') && gate()?.inFlight?.tip === heldTip && world.main() !== world.base;
    }, `the first loop starts gating ${landed.key}'s landing`, 120_000, 25);
    const cut = gate()!.inFlight!;
    // The loop process is replaced: killed with its trial, its gate run unsettled.
    process.kill(-first.pid!, 'SIGKILL');
    await exited;
    assert.equal(gate()!.inFlight?.tip, cut.tip, 'the killed loop left its batch in flight');
    assert.equal(gate()!.verified, world.base);

    // The next loop: another merge lands before it gates, then it adopts the batch it finds.
    const completion = new Promise<void>(resolve => { release = resolve; });
    let completedTip: string | undefined;
    const next = worldLoop(world, { gate: false, wrapMergeWriter: reads => ({ ...reads, trial: async (...args) => {
      const result = await reads.trial(...args);
      if (args[2].key === 'batch-gate' && args[0] === cut.tip && args[8]) {
        completedTip = args[0];
        await completion;
      }
      return result;
    } }) });
    const later = await world.submit('A change that lands after the cut', { 'later.txt': 'later\n' });
    await cycleUntil(next, `${later.key} lands`, async () => (await world.work()).find(item => item.id === later.id)?.stage === 'done');
    const newer = world.main();
    assert.notEqual(newer, cut.tip);
    next.gating(true);
    // Start exactly one gate flight. Cycling while it settles could start the newer batch
    // and replace lastOutcome before this test observes the adopted batch's result.
    await next.cycle();
    await until(() => completedTip === cut.tip, 'the adopted trial completes but its result is held', 90_000, 20);
    assert.equal(gate()!.inFlight?.tip, cut.tip);
    assert.equal(gate()!.verified, world.base);
    assert.equal(world.main(), newer);
    release();
    await until(() => gate()?.lastOutcome !== null && gate()?.inFlight?.tip !== cut.tip, 'the adopted batch settles', 90_000, 20);
    assert.deepEqual(gate()!.lastOutcome && { tip: gate()!.lastOutcome!.tip, outcome: gate()!.lastOutcome!.outcome }, { tip: cut.tip, outcome: 'verified' }, 'the adopted batch finishes to verified on the tip it was cut on, never recut onto the newer one');
    assert.ok(world.trialLog.some(entry => entry.key === 'batch-gate' && entry.mergeSha === cut.tip), 'the next loop ran the adopted batch\'s checks');
    assert.ok(!world.trialLog.some(entry => entry.key === 'batch-gate' && entry.mergeSha === newer && entry.startedAt < world.trialLog.find(other => other.key === 'batch-gate' && other.mergeSha === cut.tip)!.startedAt), 'nothing gated the newer tip before the adopted batch');

    // The merge that landed meanwhile rides the next batch.
    await cycleUntil(next, 'the next batch verifies the newer tip', () => gate()?.verified === newer);
    assert.equal(await deployPass(world), 'deployed');
    assert.equal(readDeployRecord(deployRecordPath(world.checkout))?.tip, newer);
  } finally {
    release();
    try { process.kill(-first.pid!, 'SIGKILL'); } catch { /* already gone */ }
    await exited;
    await world.close();
  }
});
