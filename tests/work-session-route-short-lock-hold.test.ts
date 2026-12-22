import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { startSeededPostgres } from '../src/e2e/realistic-seed.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { advisoryLocks } from '../src/store/locks.js';
import type { Principal, Work } from '../src/model.js';
import { api } from './helpers/api.js';
import { listen } from './helpers/http-server.js';

// GY-5499: every loop cycle records sessions through POST /api/work/:id/session, and on the live install the route held the
// coordination lock 5-7 s, so claims, completes and dashboard writes queued behind it for up to 17 s. A session record changes
// one item's handles and reads nothing another item's decision depends on, so it takes that item's lock alone, as a lease
// renewal does. Over the realistic seed, with the route's evaluation slowed by 1.5 s through a test seam, another writer takes
// the coordination lock in under 250 ms while the route is mid-transaction, and the route still records the session.

const day = 86_400_000, slowMs = 1_500, boundMs = 250;
const loop: Principal = { id: 'seed-loop', role: 'coordinator' };

test('unit:work-session-route-short-lock-hold — over the realistic seed, recording a session holds the coordination lock under 250 ms while its slow step runs, and the session is recorded', { timeout: 900_000 }, async () => {
  const postgres = await startSeededPostgres();
  let store: Store | undefined, close: (() => Promise<void>) | undefined;
  let other: pg.Client | undefined;
  try {
    const url = await postgres.restore('work_session_short_lock');
    store = new Store(url); await store.init();
    const engine = new Engine(store, 365 * day / 1000, 'shopfloor/storefront-platform');
    engine.gitRunner = null;
    const token = `loop-${randomUUID()}`;
    const builder: Principal = { id: 'seed-stray-builder', role: 'worker' }, builderToken = `builder-${randomUUID()}`;
    const listening = await listen(server(engine, [{ ...loop, token }, { ...builder, token: builderToken }]));
    close = listening.close;
    const served = listening.url;
    const item = (await store.pool.query("SELECT document FROM work_items w JOIN work_index i USING (id) WHERE i.stage = 'build' ORDER BY i.number LIMIT 1")).rows[0]?.document as Work;
    assert.ok(item?.lease, 'the seed holds an item in build under a lease');

    // The test seam: the route's decision read (decision-read.ts), slowed as a loaded host slows it, and the moment it starts.
    // Every connection the main pool hands out runs it 1.5 s late; the server answers in this process, so the delay is async.
    let entered: () => void = () => {};
    const seamed = new WeakSet<pg.PoolClient>();
    store.pool.on('acquire', client => {
      if (seamed.has(client)) return; seamed.add(client);
      const query = client.query.bind(client) as (...args: any[]) => any;
      (client as unknown as { query: (...args: any[]) => any }).query = (...args: any[]) => {
        const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
        if (typeof text !== 'string' || !text.includes("peers->'bootstrap'")) return query(...args);
        entered();
        return new Promise(resolve => setTimeout(resolve, slowMs)).then(() => query(...args));
      };
    });

    const handles = [
      { id: `review-${randomUUID()}`, kind: 'review', runtime: 'claude', host: 'build-2', subject: `Review ${item.key}`, state: 'running' },
      { id: `impl-${randomUUID()}`, kind: 'implementation', principal: item.lease!.owner, runtime: 'codex', host: 'build-2', subject: `Implement ${item.key}`, state: 'running' },
    ];
    other = new pg.Client({ connectionString: url }); await other.connect();
    for (const handle of handles) {
      const slowStarted = new Promise<void>(resolve => { entered = resolve; });
      const recorded = api(served, token, `work/${item.id}/session`, { body: handle, signal: AbortSignal.timeout(30_000) });
      await slowStarted;
      // Another writer asks for the coordination lock while the route is inside its transaction, mid-step.
      const asked = performance.now();
      await other.query('BEGIN');
      await other.query('SELECT pg_advisory_xact_lock($1)', [advisoryLocks.coordination]);
      const waited = performance.now() - asked;
      await other.query('ROLLBACK');
      const { status, body } = await recorded;
      assert.equal(status, 200, JSON.stringify(body).slice(0, 300));
      assert.ok(waited < boundMs, `${handle.kind}: another writer waited ${Math.round(waited)} ms for the coordination lock while the session was recorded`);
      const stored = (await store.pool.query('SELECT document FROM work_items WHERE id = $1', [item.id])).rows[0].document as Work;
      const kept = stored.sessions?.find(session => session.id === handle.id);
      assert.equal(kept?.state, 'running', `${handle.kind}: the session is recorded on ${item.key}`);
      assert.equal(kept?.subject, handle.subject);
    }
    // A worker that holds no lease on the item is still refused, and records nothing.
    const stray = { id: `stray-${randomUUID()}`, kind: 'implementation', runtime: 'codex', host: 'build-2', subject: `Implement ${item.key}`, state: 'running' };
    const refused = await api(served, builderToken, `work/${item.id}/session`, { body: stray });
    assert.equal(refused.status, 409, JSON.stringify(refused.body).slice(0, 300));
    assert.ok(!((await store.pool.query('SELECT document FROM work_items WHERE id = $1', [item.id])).rows[0].document as Work).sessions?.some(session => session.id === stray.id), 'a refused record leaves no handle');
    // Ending the handle goes through the same route and is recorded too.
    const ended = await api(served, token, `work/${item.id}/session`, { body: { ...handles[0], state: 'finished', outcome: 'Verdict posted' } });
    assert.equal(ended.status, 200, JSON.stringify(ended.body).slice(0, 300));
    const stored = (await store.pool.query('SELECT document FROM work_items WHERE id = $1', [item.id])).rows[0].document as Work;
    assert.equal(stored.sessions?.find(session => session.id === handles[0]!.id)?.state, 'finished');
  } finally { await other?.end().catch(() => {}); await close?.(); await store?.close(); await postgres.stop(); }
});
