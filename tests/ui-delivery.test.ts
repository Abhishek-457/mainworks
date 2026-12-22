import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deliveryStatus } from '../src/model/delivery-status.js';
import { bootstrapGate, runGate } from '../src/batch-gate.js';
import { observedServing } from '../src/deploy-watch.js';
import { gatePortsFixture } from './helpers/gate-world.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { listen } from './helpers/http-server.js';

// Complements the bound browser entrypoint: verify the sources cannot borrow one another's truth.
test('e2e:ui-delivery — a health observation and an actual release check must name the same revision', async () => {
  const base = 'a'.repeat(40), next = 'b'.repeat(40), later = 'c'.repeat(40);
  const gate = bootstrapGate('owner/project', base);
  const serving = { main: next, pending: 1 };
  const at = new Date().toISOString();
  const observed = { commit: base, at, stale: false };
  assert.equal(deliveryStatus(serving, observed, gate).verified, null, 'bootstrap does not count as a passed release check');
  await runGate(gatePortsFixture({ fetch: async () => next, catalog: async () => ['test:release'], run: async () => [] }), gate);
  assert.equal(deliveryStatus(serving, observed, gate).verified, null, 'a passed check cannot verify another serving revision');
  assert.equal(deliveryStatus(serving, { ...observed, commit: next }, gate).verified?.commit, next);
  assert.equal(deliveryStatus(serving, { ...observed, commit: next, stale: true }, gate).verified, null);
  assert.equal(deliveryStatus(serving, null, gate).verified, null, 'a deploy record is not an observation');
  await runGate(gatePortsFixture({ fetch: async () => later, catalog: async () => ['test:release'], run: async commit => commit === later ? ['test:release'] : [] }), gate);
  assert.equal(deliveryStatus({ main: later, pending: 1 }, { ...observed, commit: next }, gate).verified?.commit, next, 'a failed successor does not erase the old verified live revision');
  assert.notEqual(deliveryStatus(serving, observed, gate).check.state, 'Passed');
});

test('e2e:ui-delivery — failed health refresh keeps its observation age and marks it stale without a deploy fallback', async () => {
  const commit = 'd'.repeat(40);
  let healthy = true;
  const app = await listen((_req, res) => { res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ commit })); });
  const root = await temporaryDirectory('delivery-health-observation');
  const now = Date.now();
  try {
    await writeFile(join(root, 'mainworks.json'), JSON.stringify({ app: { healthUrl: app.url } }));
    const first = await observedServing(root, now);
    assert.deepEqual(first, { commit, at: new Date(now).toISOString(), stale: false });
    healthy = false;
    await observedServing(root, now + 61_000);
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await observedServing(root, now + 61_000))?.stale) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await observedServing(root, now + 61_000), { ...first, stale: true });
    await writeFile(join(root, 'mainworks.json'), '{}');
    assert.equal(await observedServing(root), null, 'no endpoint means no endpoint observation');
  } finally { await app.close(); }
});
