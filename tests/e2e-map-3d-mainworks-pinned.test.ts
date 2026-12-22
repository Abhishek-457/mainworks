import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5379: the batch gate's e2e:map-3d-mainworks failed on 2b171332fb17 at clickBuilding(page, tallest.id)
// (`expect(panel).toHaveAttribute('data-building', tallest.id)` timed out at 5000ms with the previous
// selection still shown) and passed on its re-run. MapScene3D deferred every single-click pick() behind
// window.setTimeout(..., DOUBLE_CLICK_MS) even though single-click and double-click both call pick().
// When that timer is delayed on a loaded host, the panel still holds the previous building while the
// assertion polls. Selecting synchronously on pointerup (and ignoring the second click of a double-click
// within DOUBLE_CLICK_MS) removes the timer race completely.
// The injected condition, through a seam in the spec: any setTimeout scheduled with DOUBLE_CLICK_MS is
// delayed past the 5s assertion window. Neither the host nor any wait bound changes.
test('unit:e2e-map-3d-mainworks-pinned — clicking a building selects it immediately without waiting on a DOUBLE_CLICK_MS timer', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/map-3d-mainworks.spec.ts', '--reporter=line'],
    environment: { ...process.env, MAP_3D_CLICK_TIMER_DELAYED: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /map-3d-mainworks: click timers delayed via MAP_3D_CLICK_TIMER_DELAYED/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

// GY-5631: the batch gate's e2e:map-3d-mainworks failed on 6a847f8ed9d1 at open3D ([data-map-canvas][data-view="3d"]
// not found in 30 s) and passed on its re-run. The dashboard opens on its first snapshot (GY-5423), but MainPage kept
// the Map at 'Loading…' until /api/status answered — and on a loaded plane that is the slow read (GY-5423, GY-5275: past
// this spec's own 30 s wait). The base needs none of the status: the Map now reads its knowledge base and draws while
// the status is still on its way. The injected condition, through a seam in the spec: every read of /api/status waits at
// a gate until the 3D scene is on the page. Neither the host nor any wait bound changes.
test('unit:e2e-map-3d-mainworks-pinned — the 3D Map draws while the status read is still on its way', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/map-3d-mainworks.spec.ts', '--reporter=line'],
    environment: { ...process.env, MAP_3D_STATUS_HELD: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.equal(suite.code, 0, output);
  assert.match(output, /map-3d-mainworks: the 3D scene came with [1-9]\d* status read\(s\) held via MAP_3D_STATUS_HELD/, `seam must be active:\n${output}`);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});
