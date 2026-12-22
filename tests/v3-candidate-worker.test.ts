// Runs the disposable V3 installer checks from v3/. Temporary directories only: no live paths, units, credentials or sends.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const check = (script: string) => spawnSync('python3', [script], { cwd: 'v3', encoding: 'utf8', timeout: 110_000 });

test('integration:v3-candidate-worker — install, update, refuse tampered input and roll back the trusted candidate worker', { timeout: 120_000 }, () => {
  const run = check('tests/mw-candidate-worker.py');
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /mw-candidate-worker checks passed/);
});

test('integration:v3-candidate-worker — engine-only installs keep their mw-upgrade path', { timeout: 120_000 }, () => {
  const run = check('tests/mw-upgrade.py');
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /mw-upgrade checks passed/);
});
