import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

// GY-5804: GY-5709 added clearStaleMaintenanceLock (`git rev-parse --path-format=absolute --git-common-dir`)
// ahead of cycleBaseTip's fetch, and tests/master.test.ts asserted the preparation's git and CLI calls by
// positional index (`calls[0]`, `calls[2]`, `calls[3]`), so main failed on every run.
test('unit:master-pinned — tests/master.test.ts passes with the maintenance-lock probe ahead of the base fetch', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { NODE_TEST_CONTEXT: _parent, ...env } = process.env;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', '--test', '--test-reporter=tap', 'tests/master.test.ts'],
    { cwd: root, env, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
  ).catch(error => assert.fail(`tests/master.test.ts failed:\n${String(error.stdout ?? error.stderr ?? error).split('\n').filter(line => /not ok|Error|expected|actual|rev-parse|fetch/.test(line)).slice(0, 20).join('\n')}`));
  assert.match(stdout, /^# fail 0$/m);
  assert.match(stdout, /^# skipped 0$/m);
  assert.match(stdout, /^# pass [1-9]/m);
});
