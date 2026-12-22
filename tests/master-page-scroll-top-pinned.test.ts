import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

test('unit:master-page-scroll-top-pinned — terminal text arriving before initial history completion cannot start the scroll assertions', { timeout: 300_000 }, async () => {
  const result = await runTests({ browser: true,
    args: ['browser-tests/master-page-scroll-top.spec.ts', '--retries=0', '--workers=1', '--reporter=line'],
    environment: { ...process.env, MASTER_SCROLL_LATE_HISTORY: '1' }, stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /master-scroll: late initial history completion/);
  assert.equal(result.code, 0, output);
  assert.match(output, /1 passed/);
});
