import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';

// GY-4813: ux-first-screens.spec.ts failed on main when its #setup landed before the app listened for hash changes.
test('unit:test-browser-tests-ux-first-screens-spec-ts-pinned — a hash change before the app listens still opens its page', async () => {
  await ensureDashboardBuilt(process.cwd());
  const environment = { ...process.env, MAINWORKS_BROWSER_DIST: resolve('dist') };
  const [suite, regression] = await Promise.all([
    runTests({ browser: true, args: ['browser-tests/ux-first-screens.spec.ts', '--workers=2'], environment, stdio: 'pipe' }),
    runTests({ browser: true, args: ['--config', 'tests/browser/playwright.config.ts', 'ux-first-screens-missed-hash'], environment, stdio: 'pipe' }),
  ]);
  assert.equal(suite.code, 0, `${suite.stdout}\n${suite.stderr}`);
  assert.equal(regression.code, 0, `${regression.stdout}\n${regression.stderr}`);
  assert.match(regression.stdout, /1 passed/);
});
