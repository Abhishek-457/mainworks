import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// GY-5053: the Lead prompt's "bypass gates" became "bypass a gate unasked" (two words more) while
// master-mission-line's word counts stayed put, so the batch gate's e2e:master-mission-line sweep
// failed on main. Run the case's own command so the pin fails whenever tests/master-mission-line.test.ts drifts.
const root = new URL('..', import.meta.url);

test('unit:e2e-master-mission-line-pinned — the master-mission-line case command passes on this checkout', () => {
  const testCase = JSON.parse(readFileSync(new URL('e2e/cases/master-mission-line.json', root), 'utf8'));
  const [step] = testCase.steps;
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const run = spawnSync('sh', ['-c', step.run], { cwd: root, env, encoding: 'utf8', timeout: step.timeoutSeconds * 1000 });
  assert.equal(run.status, 0, `${step.run} exited ${run.status}:\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /ℹ fail 0/);
});
