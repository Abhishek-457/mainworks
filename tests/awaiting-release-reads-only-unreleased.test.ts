import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Engine } from '../src/engine.js';
import { observedServing } from '../src/deploy-watch.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import type { Principal, Work } from '../src/model.js';
import { apiOk } from './helpers/api.js';
import { listen } from './helpers/http-server.js';
import { delivered, insertInto } from './helpers/locked-read-bench.js';
import { filedAndDelivered } from './helpers/merge-ledger.js';
import { withDatabase } from './helpers/postgres.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { servedReleaseWorld } from './helpers/served-release.js';

// GY-5510: Overview › Details › Awaiting release must not download the whole closed ledger. Over a real served
// release (one merge live, two merged after it) and 5,000 more closed items, the panel's read returns only the two
// merged-not-live items, under 200 KB, while the full closed read stays the multi-megabyte history it always was.
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };

test('unit:awaiting-release-reads-only-unreleased — Awaiting release reads only merged-not-live items, under 200 KB on 5,000 closed items', async () => {
  const world = await servedReleaseWorld('awaiting-release-unreleased');
  const restore = pointRepositoryRoot(world.repo.root);
  const store = await withDatabase('awaiting-release-unreleased');
  try {
    await store.init();
    const engine = new Engine(store, 120, 'owner/project');
    engine.gitRunner = gitRunnerFor(world.repo.root);
    const token = `awaiting-release-${randomUUID()}`;
    const { server } = await import('../src/server.js');
    const plane = await listen(server(engine, [{ ...operator, token }]));
    try {
      const items: Work[] = [];
      for (const [n, mergeSha] of [world.first, world.second, world.third].entries())
        items.push(await filedAndDelivered(engine, operator, worker, { type: 'chore', title: `Change ${n + 1}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:works', 'e2e:fixture'] }] }, mergeSha));
      for (let from = 0; from < 5000; from += 500) await insertInto(store, Array.from({ length: 500 }, (_, n) => delivered(items[0]!, from + n)));
      const [live, waitingA, waitingB] = items.map(item => item.key);

      const response = await fetch(`${plane.url}/api/work-snapshot?view=closed&unreleased=1`, { headers: { Authorization: `Bearer ${token}` } });
      const text = await response.text();
      assert.equal(response.status, 200, text.slice(0, 300));
      const keys = (JSON.parse(text).work as Work[]).map(item => item.key).sort();
      assert.deepEqual(keys, [waitingA, waitingB].sort(), `only the two merges past the served commit, not ${live} (live, merged before the release) nor any of 5,000 live items`);
      assert.ok(Buffer.byteLength(text) < 200_000, `the Awaiting release read is ${Buffer.byteLength(text)} bytes`);

      // The full closed read every other page uses is unchanged: every done item.
      const full = await apiOk(plane.url, token, 'work-snapshot?view=closed');
      assert.equal(full.work.length, 5003, 'the unfiltered closed read still returns every done item');

      // Inverse: once the release serves main, nothing waits and the read is empty.
      world.answer(world.third);
      await observedServing(world.repo.root, Date.now() + 61_000);
      const after = await apiOk(plane.url, token, 'work-snapshot?view=closed&unreleased=1');
      assert.deepEqual(after.work, [], 'nothing waits when the served release holds every merge');
    } finally { await plane.close(); }

    // The Overview panel asks for the narrow read, never the whole closed history.
    const home = readFileSync(new URL('../web/pages/home.tsx', import.meta.url), 'utf8');
    assert.match(home, /work-snapshot\?view=closed&unreleased=1/, 'Awaiting release requests the unreleased filter');
    assert.doesNotMatch(home, /'work-snapshot\?view=closed'/, 'Awaiting release no longer loads the whole closed history');
  } finally { await store.close(); restore(); await world.close(); }
});
