import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5746: the batch gate's e2e:map-view-stays-put failed on the verified commit e4c58817d194 and on 3521b79fa8a6 at
// its first read of the Map's line: expected "The 3D view could not load yet, so the map is shown from above.", got
// "This browser cannot draw 3D, so the map is shown from above.". The spec read the line as soon as the view from above
// and its overlays stood, taking for granted that the browser had granted WebGL by then. On a loaded trial host the GPU
// process is still starting at that moment: the browser refuses the Map's ask and grants it seconds later (GY-5293: the
// Map asks again each second meanwhile and shows the view from above). No 3D code had been asked for, so the scenario
// the case describes had not begun. The spec now waits for the code's first ask, which is the browser's grant, before it
// reads the line; every window and bound after it is as it was.
// The injected condition, through a seam in the spec: the browser refuses the page's asks for WebGL for its first
// 20 seconds. Neither the host nor any existing wait bound changes; the grant's wait is the one addition, bounded at 60 s.
test('unit:e2e-map-view-stays-put-pinned — the Map stays put behind a browser that grants WebGL 20 seconds late', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/map-view-stays-put.spec.ts', '--reporter=line'],
    environment: { ...process.env, MAP_VIEW_STAYS_PUT_WEBGL_REFUSED_FOR_MS: '20000' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /the browser refused the page's asks for WebGL for its first 20000 ms/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});
