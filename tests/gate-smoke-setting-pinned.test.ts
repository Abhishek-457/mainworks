import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchGateFlights } from '../src/daemon/trial-slots.js';
import { cycles, gateSmokeSettingScenario } from './helpers/gate-smoke-setting-scenario.js';

// GY-5005: the gate-smoke-setting scenario closed its plane while the post-verify diagnostics sweep
// was still running its trial. Holding that one trial until teardown begins makes the race certain.

test('unit:e2e-gate-smoke-setting-pinned — the full setting scenario drains a pending diagnostics sweep before closing its plane', { timeout: 280_000 }, async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started = 0, finished = 0;
  await gateSmokeSettingScenario({
    finalDiagnostics: async run => {
      started++;
      await held;
      try { return await run(); } finally { finished++; }
    },
    beforeClose: async loop => {
      await cycles(loop, 'the final diagnostics sweep starts', () => started > 0);
      release();
    },
    close: async (loop, close) => {
      const flights = batchGateFlights.get(loop.state);
      try {
        assert.ok(started > 0, 'the final post-verify sweep reached its real trial');
        assert.equal(finished, started, 'all diagnostics trials finish before the plane closes');
        assert.equal(flights?.diagnostics, null, 'the diagnostics flight has settled');
      } finally {
        // Even a failing regression must drain before closing its real HTTP server and database.
        await Promise.all([flights?.gate, flights?.diagnostics]);
        await close();
      }
    },
  });
});
