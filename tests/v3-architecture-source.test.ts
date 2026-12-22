// The generated component map script tests are plain node:test files under v3/.
// This wrapper puts them in the repository suite so the pre-merge gate runs them.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';

test('unit:v3-architecture-source — the component map script tests pass', { timeout: 300_000 }, () => {
  const run = spawnSync(process.execPath, ['--test', 'v3/tests/architecture-source.mjs'], { encoding: 'utf8', timeout: 280_000 });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});
