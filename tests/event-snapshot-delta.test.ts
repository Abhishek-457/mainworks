import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import type { Observation, Principal, Work } from '../src/model.js';

// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { itemObservation } from './helpers/observation-fixture.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

/**
 * The event ledger grew by a full work document for every reconciliation pass and every lease
 * renewal. Such a row is now a delta on the item's last full snapshot, and every reader
 * reconstructs the record (tests/event-ledger-delta.test.ts covers every other kind).
 */
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'implementer', role: 'worker' };
const base = 'b'.repeat(40);
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
let store: Store, engine: Engine;
let serial = 0;

useTestStore('event-snapshot-delta', {}, ctx => { ({ store, engine } = ctx); });

const reload = async (id: string) => (await store.list()).find(item => item.id === id)!;
const rows = async (id: string) => (await store.pool.query('SELECT seq, kind, payload, created_at, pg_column_size(payload) AS bytes FROM events WHERE work_id=$1 ORDER BY seq', [id])).rows as { seq: string; kind: string; payload: any; created_at: Date; bytes: number }[];
const observation = (work: Work, extra: Partial<Observation> = {}) => itemObservation(work, sha(work.key), base,
  { clockOffset: { min: 0, max: 5 }, checks: [{ name: 'test', result: 'success', appId: 15368 }], files: ['src/a.ts'], baseTree: '7e'.repeat(20), ...extra });

const submitted = () => lifecycle(engine, operator, { type: 'chore',  title: `Delta ${++serial}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['integration:x', 'e2e:fixture'] }] }, { claim: worker, workspace: { host: 'test' } });

test('unit:routine-observation-delta — a re-observation that changes only its clock appends a small delta on the last full snapshot, and the delta reconstructs the record exactly', async () => {
  let w = await submitted();
  w = await engine.execute(worker, 'submit', w.id, { epoch: 1, pr: 700 + serial }, randomUUID());
  w = await engine.observe(w.id, w.revision, observation(w));
  w = await engine.observe(w.id, w.revision, observation(w));
  const steady = await reload(w.id);
  const records: Work[] = [steady];
  for (let pass = 0; pass < 3; pass++) {
    w = await engine.observe(w.id, w.revision, observation(w, { clockOffset: { min: pass, max: pass + 4 } }));
    records.push(await reload(w.id));
  }
  const ledger = await rows(w.id);
  const observed = ledger.filter(row => row.kind === 'github.observed');
  const deltas = observed.filter(row => row.payload.delta);
  assert.ok(deltas.length >= 3, `the clock-only passes were stored as deltas: ${observed.map(row => Object.keys(row.payload).join('+')).join(', ')}`);
  for (const row of deltas) {
    assert.equal(row.payload.work, undefined, 'a delta row embeds no work snapshot');
    const baseRow = ledger.find(entry => Number(entry.seq) === row.payload.delta.base)!;
    assert.ok(baseRow?.payload.work, 'the delta names a full snapshot of the same item');
    assert.ok(row.bytes * 4 < baseRow.bytes, `the delta (${row.bytes} B) is a fraction of the snapshot it extends (${baseRow.bytes} B)`);
  }
  // Reconstruction: the base with the delta applied is the document the save wrote.
  const last = deltas.at(-1)!;
  const rebuilt = (await store.pool.query('SELECT mainworks_event_work($1, $2::jsonb) AS work', [w.id, JSON.stringify(last.payload)])).rows[0].work;
  assert.deepEqual(JSON.parse(JSON.stringify(rebuilt)), JSON.parse(JSON.stringify(records.at(-1))));
  // A pass that changes a check result carries that change too, and reconstructs it.
  w = await engine.observe(w.id, w.revision, observation(w, { checks: [{ name: 'test', result: 'failure', appId: 15368 }] }));
  const after = (await store.events(w.id)).find(row => row.kind === 'github.observed')!;
  assert.equal(after.payload.work.observation.checks[0].result, 'failure');
});

test('unit:routine-heartbeat-delta — a lease renewal is a delta carrying the renewed lease, and the timeline replay reads the renewed deadline from it', async () => {
  let w = await submitted();
  for (let beat = 0; beat < 3; beat++) w = await engine.execute(worker, 'heartbeat', w.id, { epoch: 1 }, randomUUID());
  const ledger = await rows(w.id);
  const beats = ledger.filter(row => row.kind === 'heartbeat');
  assert.equal(beats.length, 3);
  assert.ok(beats.slice(1).every(row => row.payload.delta && !row.payload.work), `renewals after the first are deltas: ${beats.map(row => Object.keys(row.payload).join('+')).join(', ')}`);
  const latest = await reload(w.id);
  assert.equal(beats.at(-1)!.payload.delta.lease.expiresAt, latest.lease!.expiresAt);
  assert.deepEqual(beats.at(-1)!.payload.details, { epoch: 1 }, 'the command details stay on the row');
});

test('unit:lifecycle-rows-keep-snapshots — the first save and every stage change keep the whole document, and the ledger stays append-only', async () => {
  let w = await submitted();
  w = await engine.execute(worker, 'heartbeat', w.id, { epoch: 1 }, randomUUID());
  w = await engine.execute(worker, 'heartbeat', w.id, { epoch: 1 }, randomUUID());
  w = await engine.execute(worker, 'submit', w.id, { epoch: 1, pr: 800 + serial }, randomUUID());
  w = await engine.observe(w.id, w.revision, observation(w));
  w = await engine.observe(w.id, w.revision, observation(w));
  const all = (await store.pool.query("SELECT kind, payload ? 'work' AS full, payload ? 'delta' AS delta FROM events WHERE work_id IS NOT NULL")).rows as { kind: string; full: boolean; delta: boolean }[];
  assert.ok(all.some(row => row.delta), 'the ledger holds delta rows');
  for (const kind of ['create', 'submit']) {
    const kept = all.filter(row => row.kind === kind);
    assert.ok(kept.length && kept.every(row => row.full && !row.delta), `${kind} rows keep their full snapshot`);
  }
  await assert.rejects(store.pool.query("UPDATE events SET payload='{}'::jsonb WHERE work_id=$1", [w.id]), /append-only/);
  await assert.rejects(store.pool.query("DELETE FROM events WHERE work_id=$1 AND payload ? 'delta'", [w.id]), /append-only/);
});
