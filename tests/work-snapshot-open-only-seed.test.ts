import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { startSeededPostgres, type SeedSize } from '../src/e2e/realistic-seed.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Work } from '../src/model.js';

/**
 * GY-5616 AC-1: the read every client starts from, `GET /api/work-snapshot` with no view, is the open items and nothing
 * of the ledger's history. The stores are the realistic seed (src/e2e/realistic-seed.ts: one delivered item, one closed
 * item and every open item written by the engine's own commands, the other closed items copies of those two) at two
 * sizes over the same fifteen open items, so the second read shows the first does not grow with history.
 *
 * unit:work-snapshot-open-only — on 2,000 done items and 15 open ones the no-view read returns exactly the 15 open
 * items under 1 MB; view=closed with after= returns the done items inside its window and none outside; the fifteen open
 * items read the same over 20 done items as over 2,000.
 */
const sizes: SeedSize[] = [{ done: 2_000, open: 15 }, { done: 20, open: 15 }];
const token = randomUUID();
const cleanups: (() => Promise<void>)[] = [];
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });

/** A real control plane over a fresh copy of the seed at `size`. */
async function plane(size: SeedSize) {
  const postgres = await startSeededPostgres(size);
  cleanups.push(() => postgres.stop());
  const store = new Store(await postgres.restore(`seed_${randomUUID().replaceAll('-', '')}`));
  cleanups.push(() => store.close().catch(() => {}));
  await store.init();
  const engine = new Engine(store, 365 * 86_400_000 / 1000, 'shopfloor/storefront-platform');
  engine.gitRunner = null;
  const http = server(engine, [{ id: 'seed-owner', role: 'admin', sessionKind: 'human', token }]);
  cleanups.push(async () => { http.closeAllConnections(); await new Promise<void>(resolve => http.close(() => resolve())); });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const read = async (path: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${url}/api/${path}`, { headers: { Authorization: `Bearer ${token}`, ...headers } });
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text.slice(0, 300)}`);
    return { bytes: Buffer.byteLength(text), body: JSON.parse(text) as { work: Work[]; counts?: Record<string, number>; now: string } };
  };
  return { read, store };
}

/** The open items with what differs between two seeds left out: item and action ids, keys (each action id derives from its item's key) and instants keep their length. */
const sameItems = (work: Work[]) => JSON.stringify(work)
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'id').replace(/\b[0-9a-f]{32}\b/g, 'action').replace(/gy-\d+/gi, 'key').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'instant');
const settledAt = (item: Work) => Date.parse(item.delivery?.mergedAt ?? item.closure?.at ?? item.updatedAt);

test('unit:work-snapshot-open-only — on 2,000 done items and 15 open ones GET /api/work-snapshot with no view returns exactly the 15 open items under 1 MB, view=closed with after= keeps its window, and the 15 open items read the same over 20 done items', async () => {
  const large = await plane(sizes[0]!), small = await plane(sizes[1]!);
  const first = await large.read('work-snapshot');
  assert.equal(first.body.work.length, 15, `the no-view read lists ${first.body.work.length} items, done ones among them`);
  assert.ok(first.body.work.every(item => item.stage !== 'done'), 'no done item is in the no-view read');
  assert.ok(first.bytes < 1_000_000, `the no-view read is ${first.bytes} bytes`);
  // They are exactly the store's open items, in the ledger's order, each its whole document: one blocked, five with a live builder session.
  const open = (await large.store.pool.query(`SELECT i.key, i.stage FROM work_index i WHERE i.stage <> 'done' ORDER BY i.number`)).rows as { key: string; stage: string }[];
  assert.deepEqual(first.body.work.map(item => [item.key, item.stage]), open.map(row => [row.key, row.stage]));
  assert.equal(first.body.work.filter(item => item.blocker).length, 1);
  assert.equal(first.body.work.filter(item => item.sessions?.some(session => session.state === 'running')).length, 5);
  assert.ok(first.body.work.every(item => item.id && item.title && item.description && item.createdAt), 'each open item is its whole document');
  // Done items come through the closed view, inside the window `after` names.
  const days = (n: number) => new Date(Date.parse(first.body.now) - n * 86_400_000).toISOString();
  const all = await large.read('work-snapshot?view=closed');
  const week = await large.read(`work-snapshot?view=closed&after=${encodeURIComponent(days(7))}`);
  const day = await large.read(`work-snapshot?view=closed&after=${encodeURIComponent(days(1))}`);
  assert.equal(all.body.work.length, 2_000);
  assert.ok(week.body.work.length > day.body.work.length && day.body.work.length > 0, `a week holds ${week.body.work.length} done items and a day ${day.body.work.length}`);
  for (const [name, page, from] of [['week', week, days(7)], ['day', day, days(1)]] as const) {
    assert.ok(page.body.work.every(item => item.stage === 'done' && settledAt(item) >= Date.parse(from)), `every done item in the ${name}'s read settled inside that window`);
    assert.equal(page.body.work.length, all.body.work.filter(item => settledAt(item) >= Date.parse(from)).length, `the ${name}'s read holds every done item settled inside it`);
  }
  // The figure the dashboard counts for the week from the same ledger is what the closed view returned for it.
  const board = await large.read('work-snapshot', { 'X-Mainworks-View': 'dashboard' });
  assert.equal(board.body.work.length, 15);
  assert.equal(board.body.counts?.mergedWeek, week.body.work.filter(item => !item.closure).length);
  assert.equal(board.body.counts?.delivered, all.body.work.filter(item => !item.closure).length);
  // The same fifteen open items over twenty done items: the same read.
  const second = await small.read('work-snapshot');
  assert.equal(second.body.work.length, 15);
  assert.equal(sameItems(second.body.work), sameItems(first.body.work), 'the open items do not depend on how many done items the ledger holds');
  assert.ok(Math.abs(second.bytes - first.bytes) <= first.bytes / 100, `${second.bytes} bytes over 20 done items beside ${first.bytes} over 2,000`);
});
