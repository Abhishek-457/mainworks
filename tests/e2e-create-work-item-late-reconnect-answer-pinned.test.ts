import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, Server } from 'node:http';
import { resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { startMasterUxServers } from './helpers/master-ux-harness.js';

// Match opensDashboard's `playwright` pattern in code so cold trial shards prebuild dist/ before timing this file.
let engine: Engine;
useTestStore('e2e_create_work_item_late_reconnect_answer_pinned', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

/** Holds the server's own upgrade handler for the first /api/terminal upgrade `hold` names until the page hangs that socket up: the server then answers an attempt its client has abandoned. */
function answerAfterHangUp(http: Server, hold: () => boolean): { held: () => number } {
  const listeners = http.listeners('upgrade') as ((req: IncomingMessage, socket: Duplex, head: Buffer) => void)[];
  http.removeAllListeners('upgrade');
  let count = 0;
  http.on('upgrade', (req, socket, head) => {
    if (!req.url?.startsWith('/api/terminal?') || count > 0 || !hold()) { for (const listener of listeners) listener(req, socket, head); return; }
    count++;
    socket.once('end', () => { for (const listener of listeners) listener(req, socket, head); });
  });
  return { held: () => count };
}

// GY-5473: e2e:create-work-item step 18 (tests/master-page-ux-pane-change-under-load-pinned.test.ts) flaked with
// `AssertionError: hold exactly the null-pane reconnect hello (2 !== 1)`. Under batch-gate load the server answered the
// page's reconnect upgrade later than the page's 1 s unanswered-upgrade deadline (web/components/live-terminal.tsx,
// GY-4404): the page hung up and opened a replacement, and the server still accepted the abandoned attempt and opened
// a second stream, a takeover of the Lead's pane nobody reads. This seam holds the server's answer to that one upgrade
// until the page has given up on it (no host load, no lengthened deadline, wait or poll), so base tip fails on every
// run (held=2) while the fixed server opens only the replacement's stream (held=1).
test('unit:e2e-create-work-item-pinned — a reconnect upgrade the page abandons at its unanswered deadline opens no terminal stream once the server answers it', async () => {
  const page = await readFile(resolve('web/components/live-terminal.tsx'), 'utf8');
  assert.match(page, /\}, Math\.max\(1000, delay \* 2\)\);/, 'the unanswered-upgrade deadline stays 1 s');

  await ensureDashboardBuilt(process.cwd());
  let held = 0, reconnectUpgrades = 0;
  let seam!: { held: () => number };
  let shared!: Awaited<ReturnType<typeof startMasterUxServers>>;
  shared = await startMasterUxServers(engine, {
    tempPrefix: 'e2e-cwi-late-answer',
    onServer: http => { seam = answerAfterHangUp(http, () => shared.drops() === 2); },
    onTerminalUpgrade: ({ drops }) => { if (drops === 2) reconnectUpgrades++; },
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
    assert.equal(finished.code, 0, `spec failed with the reconnect's answer held until the page gave up (held answer=${seam.held()}, upgrades=${reconnectUpgrades}, held=${held}):\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
    assert.equal(seam.held(), 1, 'the seam must hold the reconnect upgrade after the second drop-terminals');
    assert.equal(reconnectUpgrades, 2, 'the page abandons its unanswered attempt at its deadline and opens one replacement');
    assert.equal(held, 1, "only the replacement's hello is held: the abandoned attempt's late answer opens no stream");
  } finally {
    await shared.close();
  }
});
