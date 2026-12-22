import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { withDatabase } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { api, apiOk } from './helpers/api.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server/index.js';

// The status and board handlers read fleet(), not the dashboard snapshot's already-cached summaries.
test('integration:dashboard-fleet-reads — status and board reuse unchanged settled rows and immediately see real writes', async () => {
  const store = await withDatabase('dashboard-fleet');
  let summaryReads = 0;
  store.pool.on('connect', client => {
    const query = client.query.bind(client);
    client.query = ((...args: any[]) => {
      if (typeof args[0] === 'string' && /summary AS document/.test(args[0])) summaryReads++;
      return (query as any)(...args);
    }) as typeof client.query;
  });
  await store.init();
  const owner = { id: 'owner', role: 'admin' } as const;
  const engine = new Engine(store, 120, 'owner/project'); engine.gitRunner = null;
  const http = await listen(server(engine, [{ ...owner, token: 'owner-token' }]));
  try {
    const items = [];
    for (let i = 0; i < 20; i++) {
      const work = await apiOk(http.url, 'owner-token', 'work', { body: { type: 'chore', why: 'Keep dashboard reads fast.', simplest: 'Reuse unchanged summaries.', title: `Closed ${i}`, description: randomBytes(4096).toString('hex'), criteria: [{ id: 'AC-1', text: 'Fixture', proofs: ['e2e:fixture'] }] } });
      await engine.execute(owner, 'session', work.id, { id: `session-${i}`, kind: 'implementation', runtime: 'fixture', host: 'test', subject: 'Recorded runtime', state: 'running' }, randomUUID());
      await apiOk(http.url, 'owner-token', `work/${work.id}/close`, { body: { kind: 'obsolete', reason: 'No longer needed' } });
      items.push(work);
    }
    const cold = await store.fleet();
    assert.equal(cold.length, 20); assert.ok(cold.every(work => work.stage === 'done'));
    summaryReads = 0;
    for (const path of ['status', 'board']) assert.equal((await api(http.url, 'owner-token', path)).status, 200);
    assert.equal(summaryReads, 0, 'warm dashboard reads must not transfer every settled summary again');
    assert.deepEqual(await store.fleet(), cold, 'the cache preserves every field');
    cold[0].title = 'caller-local change';
    assert.notEqual((await store.fleet())[0].title, cold[0].title, 'callers retain independent work documents');
    const changed = await engine.execute(owner, 'session', items[0].id, { id: 'session-0', kind: 'implementation', runtime: 'fixture', host: 'test', subject: 'Recorded runtime', state: 'finished', outcome: 'Final runtime report' }, randomUUID());
    summaryReads = 0;
    assert.equal((await store.fleet()).find(work => work.id === changed.id)!.revision, changed.revision);
    assert.equal(summaryReads, 1, 'a real write reloads the changed summary');
    assert.equal((await api(http.url, 'owner-token', `work/${items[0].id}/close`, { body: { kind: 'obsolete', reason: 'Already closed' } })).status, 409);
    summaryReads = 0; await store.fleet(); assert.equal(summaryReads, 0, 'a refused write leaves the cache valid');
    assert.deepEqual((await store.fleet({ limit: 1 })).map(work => work.id), [items[0].id]);
    const fresh = await apiOk(http.url, 'owner-token', 'work', { body: { type: 'chore', why: 'Keep dashboard reads fast.', simplest: 'Reuse unchanged summaries.', title: 'New live work', criteria: [{ id: 'AC-1', text: 'Fixture', proofs: ['e2e:fixture'] }] } });
    assert.equal((await store.fleet()).find(work => work.id === fresh.id)?.stage, 'backlog');
    await apiOk(http.url, 'owner-token', `work/${fresh.id}/close`, { body: { kind: 'obsolete', reason: 'Finished fixture' } });
    assert.equal((await store.fleet()).find(work => work.id === fresh.id)?.stage, 'done');
  } finally { await http.close(); await store.close(); }
});
