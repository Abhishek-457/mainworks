import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';
import { WEBGL_ATTRIBUTES, webglAvailable } from '../web/pages/map-town.js';

// GY-5293: the batch gate's e2e:map-3d-generic-repos failed on d45a99e22ee9 (both tests at open3D: the 3D canvas never
// came) and passed on its re-run. The Map asked the browser for WebGL once, the moment it opened, while the page was at its
// busiest; a browser whose 3D was not ready at that one ask (its GPU process still starting, on a loaded trial host) was
// told it could never draw 3D and stayed in 2D until a reload. Only the cases that need WebGL ask for it, so only they failed.
// The Map now asks again until the browser answers. The injected condition, through a seam in the spec: the browser refuses
// the Map's first WebGL ask; every later ask is the browser's own. Neither the host nor any wait bound changes.
test('unit:e2e-map-3d-generic-repos-pinned — the 3D canvas comes once the browser refused WebGL at the Map\'s first ask', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/map-3d-generic-repos.spec.ts', '--reporter=line'],
    environment: { ...process.env, MAP_3D_WEBGL_REFUSED_AT_FIRST_ASK: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.equal((output.match(/the browser refused the Map's first WebGL ask/g) ?? []).length, 2, `each test must meet the refusal once:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b2 passed\b/, output);
});

test('unit:e2e-map-3d-generic-repos-pinned — webglAvailable requires WebGL 2 with the renderer attributes so WebGL 1 browsers stay in 2D', () => {
  const previous = globalThis.document;
  const calls: Array<{ type: string; attrs: unknown }> = [];
  let lost = 0;
  const makeContext = () => ({ getExtension: (name: string) => name === 'WEBGL_lose_context' ? { loseContext: () => { lost += 1; } } : null });
  const withCanvas = (getContext: (type: string, attrs?: unknown) => unknown) => {
    (globalThis as unknown as { document: unknown }).document = { createElement: () => ({ getContext }) };
    return webglAvailable();
  };
  try {
    // WebGL 1 only: Three.js 0.187 requires WebGL 2, so webglAvailable must return false.
    assert.equal(withCanvas((type, attrs) => {
      calls.push({ type, attrs });
      return type === 'webgl' ? makeContext() : null;
    }), false);
    assert.deepEqual<unknown>(calls, [{ type: 'webgl2', attrs: WEBGL_ATTRIBUTES }]);

    // WebGL 2 with the renderer's attributes succeeds and releases the probe context.
    calls.length = 0;
    assert.equal(withCanvas((type, attrs) => {
      calls.push({ type, attrs });
      return type === 'webgl2' && attrs === WEBGL_ATTRIBUTES ? makeContext() : null;
    }), true);
    assert.equal(lost, 1);
  } finally {
    if (previous === undefined) delete (globalThis as unknown as { document?: unknown }).document;
    else (globalThis as unknown as { document: unknown }).document = previous;
  }
});
