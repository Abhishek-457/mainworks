import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';

// GY-5278: the post-verify sweep of 94083481b767 and the full run of eb5b18730118 failed
// e2e:home-since-last-visit because the spec expected '0 live-verified' for 'Six merges an hour'.
// Since GY-5174, verifiedLive() counts a merged item the serving release already holds (absent from
// status.live.waiting); GY-1 is merged and waiting holds only GY-5, so Overview rightly shows
// '1 of 3 merged · 1 live-verified'. Run the real browser spec so a stale expectation fails here.
test('unit:e2e-home-since-last-visit-pinned — e2e:home-since-last-visit counts the serving release as live-verified', async () => {
  await ensureDashboardBuilt(process.cwd());
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/home-since-last-visit.spec.ts', '--workers=1', '--reporter=line'],
    environment: { ...process.env, MAINWORKS_BROWSER_DIST: resolve('dist') },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});
