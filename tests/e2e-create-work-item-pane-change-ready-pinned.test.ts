import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { startMasterUxServers } from './helpers/master-ux-harness.js';

// Match opensDashboard's `playwright` pattern in code so cold trial shards prebuild dist/ before timing this file.
let engine: Engine;
useTestStore('e2e_create_work_item_pane_change_ready_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

/** Delays the first request matching `pathname` by `delayMs` via an idle timer (no CPU load). */
function delayFirstRequest(http: Server, pathname: string, delayMs: number): { count: () => number } {
  const listeners = http.listeners('request') as Array<(req: IncomingMessage, res: ServerResponse) => void>;
  http.removeAllListeners('request');
  let delayed = 0;
  http.on('request', (req, res) => {
    const reqPath = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (reqPath !== pathname || delayed > 0) {
      for (const listener of listeners) listener(req, res);
      return;
    }
    delayed++;
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      for (const listener of listeners) listener(req, res);
    }, delayMs);
    res.on('close', () => clearTimeout(timer));
  });
  return { count: () => delayed };
}

// GY-5089: e2e:create-work-item step 17 (tests/master-page-ux-pane-change-under-load-pinned.test.ts)
// flaked with `AssertionError: hold exactly the null-pane reconnect hello (0 !== 1)` because
// tests/browser/master-page-ux-pane-change-under-load.spec.ts raced its 15 s Lead heading assertion
// against the initial /api/status, /api/work-snapshot and /api/board startup responses (unlike
// browser-tests/master-page-ux.spec.ts, which waits via gotoDashboardReady per GY-4423). When those
// responses took > 15 s under batch-gate load, the spec failed before the second drop-terminals,
// leaving held === 0. This seam delays the first /api/work-snapshot by 16 s via an idle timer
// (no host load, no lengthened timeouts) so base tip fails on every run while the fixed spec passes.
test('unit:e2e-create-work-item-pinned — pane-change workload waits for initial dashboard-ready responses before asserting Lead heading', async () => {
  const specSource = await readFile(resolve('tests/browser/master-page-ux-pane-change-under-load.spec.ts'), 'utf8');
  assert.match(specSource, /const settled = \{ timeout: 15_000 \};/, 'settled timeout must not be lengthened');
  assert.match(specSource, /test\.setTimeout\(60_000\);/, 'test timeout must not be lengthened');
  assert.match(specSource, /waitForTimeout\(300\);/, 'offline wait must not be lengthened');

  await ensureDashboardBuilt(process.cwd());
  let held = 0;
  let seam!: { count: () => number };
  const shared = await startMasterUxServers(engine, {
    tempPrefix: 'e2e-cwi-pin',
    onServer: http => { seam = delayFirstRequest(http, '/api/work-snapshot', 16_000); },
    streamOptions: {
      skipScrollbackPanes: new Set(['w1:returned']),
      beforeHello: async pane => {
        if (pane !== null) return;
        held++;
        await new Promise(resolve => setTimeout(resolve, 6_000));
      },
    },
  });

  try {
    const finished = await runTests({
      browser: true,
      args: ['--config', 'tests/browser/playwright.config.ts', '--workers=1', 'master-page-ux-pane-change-under-load'],
      environment: {
        ...process.env,
        MAINWORKS_BROWSER_DIST: resolve('dist'),
        MAINWORKS_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: shared.config,
        MASTER_UX_REPEAT: '1',
      },
      stdio: 'pipe',
    });
    assert.equal(finished.code, 0, `spec failed when initial /api/work-snapshot was delayed by 16 s (seam=${seam.count()}, held=${held}):\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
    assert.equal(seam.count(), 1, 'the test seam must delay the initial /api/work-snapshot response');
    assert.equal(held, 1, 'hold exactly the null-pane reconnect hello');
  } finally {
    await shared.close();
  }
});
