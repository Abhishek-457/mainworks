import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runTrial, trialAffordableFiles, trialShardBreadth } from '../src/merge-writer/trial.js';
import * as writer from '../src/daemon/cycle-merge-writer.js';
const { trialShareAllowance } = writer;
import { timingsFixtureRepo } from './helpers/merge-writer-cycle.js';

const ample = async () => ({ totalBytes: 128 * 2 ** 30, availableBytes: 100 * 2 ** 30 });
const small = async () => ({ totalBytes: 8 * 2 ** 30, availableBytes: 7 * 2 ** 30 });
const files = Array.from({ length: 24 }, (_, i) => `tests/file-${i}.test.ts`);

const repository = () => timingsFixtureRepo('share-cores', files);
const commands: ChildRun = async (command, args, options) => {
  if (command === 'npm') return '';
  if (command === 'node' && args[0] === 'scripts/select.mjs') return files.join('\n');
  if (command === 'node' && args[0] === 'scripts/run-tests.mjs') return '';
  return defaultChildRun(command, args, options);
};

// The same allocation and shard runner used by both detached and in-process trials.
test('e2e:trial-lanes-share-cores — real trial sizing shares 24 cores and retains the memory cap', { timeout: 120_000 }, async () => {
  const fixture = await repository();
  for (const [busy, expected] of [[1, 24], [4, 6], [12, 2], [24, 2]]) {
    const timings: string[] = [];
    const allowance = trialShareAllowance(busy, 60_000, 24);
    const result = await runTrial({ ...fixture, changedFiles: files, cores: 24, ...allowance, memory: ample, run: commands, onTiming: step => timings.push(step) });
    assert.equal(result.build, 'pass', result.logTail);
    assert.equal(result.tests.passed, 24, result.logTail);
    assert.deepEqual(timings.filter(step => step.includes('lanes')), [`tests: ${expected} lanes, breadth 1`]);
  }
  const budget = await trialAffordableFiles(small);
  assert.equal(trialShardBreadth(24, 24, budget).lanes, 2);
});
