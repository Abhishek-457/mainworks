import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// GY-5677: the scheduled full run failed test:tests/previous-helper-migrates-to-signed-updates-by-itself.test.ts
// on main with "migrated host is no longer older". GY-5025's rename left the previous helper that proof
// installs on its host exporting its copy's path under the former prefix, while the rest of that script and
// its update handler read MAINWORKS_SHIM. Its update then had no path to write (KeyError: 'MAINWORKS_SHIM')
// and its probe ran no copy, so the loop left the host older. The helper exports MAINWORKS_SHIM again.
// This runs that proof itself: an update that writes no copy fails its first test, and a failed update
// that cannot name its reason fails its second.
const root = fileURLToPath(new URL('..', import.meta.url));

test('unit:previous-helper-migrates-to-signed-updates-by-itself-pinned — the previous helper\'s update writes the copy its probe runs, so the migration proof passes both its tests', () => {
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  const run = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--test', '--test-reporter=tap', 'tests/previous-helper-migrates-to-signed-updates-by-itself.test.ts'], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
  const output = `${run.stdout}${run.stderr}`;
  assert.equal(run.status, 0, `the migration proof fails:\n${output}`);
  assert.match(run.stdout, /^# pass 2$/m, `the migration proof did not run both its tests:\n${output}`);
});
