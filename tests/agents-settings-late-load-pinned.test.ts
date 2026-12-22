import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// Run the real Playwright spec, including its secret refusal and subsequent role write.
// The seam finishes the GET before open() starts waiting: no host load or retry is needed.
test('integration:agents-settings-late-load-pinned — an already answered late registry load passes every Settings assertion', { timeout: 90_000 }, async () => {
  const result = await runTests({
    browser: true,
    args: ['browser-tests/agents-settings.spec.ts', '--reporter=line', '--retries=0'],
    environment: { ...process.env, BROWSER_BURST_LATE_LOAD_MS: '5500', AGENTS_SETTINGS_RESPONSE_BEFORE_WAIT: '1' },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /agents-settings: late load 5500 ms/, output);
  assert.match(output, /agents-settings: registry answered before wait/, output);
  assert.equal(result.code, 0, output);
  assert.match(output, /\b1 passed\b/, output);
});
