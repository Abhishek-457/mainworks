import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// GY-5129: tests/merge-queue-ages.test.ts failed on main. Its queued-head case hand-wrote an acceptance refusal for an e2e: proof,
// which the real acceptance gate no longer gives a control-plane head (the batch gate judges e2e: proofs on main), so the head read
// as stuck on a proof no producer may run. The case now takes its acceptance gate from evaluate(); this pin runs the whole file.
test('unit:merge-queue-ages-pinned — tests/merge-queue-ages.test.ts passes, its queued head waiting on the merge writer under the real acceptance gate', () => {
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', 'tests/merge-queue-ages.test.ts'], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^# fail 0$/m);
  assert.match(run.stdout, /^ok \d+ - unit:merge-queue-ages — a queued head/m);
});
