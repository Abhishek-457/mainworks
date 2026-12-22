// V3 validators run proofs from v3/. This runs the repository suite tests/v3-candidate-gate.test.ts with its own loader from the repository root.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('integration:v3-candidate-gate — the repository candidate gate suite passes when started from v3', { timeout: 900_000 }, () => {
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', 'tests/v3-candidate-gate.test.ts'], { cwd: root, encoding: 'utf8', timeout: 880_000 });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
});
