import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5688: e2e:map-knowledge-mainworks failed on main at "district signs at 390" with 10.645 px.
// A sign is a <g data-tag="district"> whose text carries its own scaled font size; the group inherits
// the stylesheet's 12 px, so measuring the group and multiplying by the SVG's scale reports the sign
// smaller the more the view is scaled. The spec now measures the text each sign draws. The injected
// condition is the real 390 px viewport in the spec; nothing about the host or its waits changes.
test('unit:e2e-map-knowledge-mainworks-pinned — the Map spec measures each sign\'s rendered text, not its group\'s inherited size', { timeout: 600_000 }, async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/map-knowledge-mainworks.spec.ts', '--reporter=line'],
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});
