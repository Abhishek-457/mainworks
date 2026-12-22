import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { withDatabase } from './helpers/postgres.js';
import { databaseDropsOn } from './helpers/database-drops.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { listen } from './helpers/http-server.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { until } from './helpers/until.js';
import { api as request } from './helpers/api.js';
import { verificationQueue } from '../src/server/worker-verification-queue.js';
import type { Store } from '../src/store.js';
import type { Work } from '../src/model.js';

// GY-5811: a Builder check is a stored record, so a control-plane restart keeps each queued check in its place
// and the item's status shows one record per check: when it was requested, started and ended, where it ran and its outcome.
// GY-5840: a take that fails hands out nothing, so every check it claimed is back in the queue, in its place.

const operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
const builders = ['a', 'b', 'c'].map(name => ({ id: `builder-${name}`, role: 'worker' as const, token: `builder-${name}-test-token` }));
const loop = { id: 'loop', role: 'coordinator' as const, token: 'loop-test-token' }, peer = { id: 'peer', role: 'coordinator' as const, token: 'peer-test-token' };
const principals = [operator, ...builders, loop, peer];
const heads = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];

async function fixture(t: TestContext) {
  const store = await withDatabase('builder-check-survives-restart'); await store.init(); t.after(() => store.close());
  const items: Work[] = [];
  const first = new Engine(store, 600, 'owner/project'); first.principals = principals;
  for (const [index, builder] of builders.entries())
    items.push(await lifecycle(first, operator, { type: 'chore', title: `Check ${index}`, criteria: [{ id: 'AC-1', text: 'Fixture', proofs: ['integration:fixture', 'e2e:fixture'] }] },
      { claim: builder, workspace: { host: 'build-host' } }));
  // One control-plane process: its own engine and HTTP server over the same database, as a deploy starts it.
  let plane = await start(store, t);
  const api = async (path: string, body?: unknown, token = loop.token) => {
    const result = await request(plane.url, token, path, { body });
    if (result.status >= 300) throw new Error(`${result.status}: ${JSON.stringify(result.body)}`);
    return result.body;
  };
  /** A Builder's `check trial` or `verify`: resent, as the CLI resends it, while the control plane restarts. */
  const ask = (index: number, mode: 'trial' | 'verify'): Promise<any> => api(`work/${items[index]!.id}/worker-verification`, { mode, head: heads[index], epoch: items[index]!.epoch }, builders[index]!.token)
    .catch(error => String(error).includes('fetch failed') ? until(() => plane.up, 'plane back', 10_000, 20).then(() => ask(index, mode)) : Promise.reject(error));
  const restart = async () => { await plane.close(); plane = await start(store, t); };
  /** GY-5840: who owns each check, oldest first, and whether it started, as the control plane's memory says and as its records say. */
  const ownership = async () => {
    const keyOf = new Map(items.map(item => [item.id, item.key]));
    return {
      memory: ((await api('status')).workerVerifications as any[]).map(entry => [entry.key, entry.executor]),
      records: (await store.pool.query('SELECT work_id, executor, started_at FROM worker_checks ORDER BY requested_at')).rows.map(row => [keyOf.get(row.work_id), row.executor, row.started_at !== null]),
    };
  };
  return { store, items, api, check: (index: number) => ask(index, 'trial'), verify: (index: number) => ask(index, 'verify'), restart, ownership };
}

async function start(store: Store, t: TestContext) {
  const engine = new Engine(store, 600, 'owner/project'); engine.principals = principals;
  const plane = { ...await listen(server(engine, [...builders, loop, peer])), up: true };
  const close = plane.close;
  plane.close = async () => { plane.up = false; await close(); };
  t.after(() => plane.up ? plane.close() : undefined);
  return plane;
}

const result = (head: string, passed: boolean) => ({ head, host: 'build-1', passed, failures: passed ? [] : ['tests/fixture.test.ts'], output: passed ? 'all passed' : 'one failed' });
/** A verify that ran nothing: its record says so, and its outcome is a fail. */
const verification = { record: { key: 'GY-0', head: '', clean: true, at: new Date().toISOString(), ran: [], outstanding: [] }, rerun: { flaked: [], baseFailures: [] } };
const take = (f: Awaited<ReturnType<typeof fixture>>, token = loop.token) => f.api('worker-verifications/take', { host: 'build-host' }, token);
const claim = /^UPDATE worker_checks SET executor = \$2/, release = /^UPDATE worker_checks SET executor = NULL, started_at = NULL, host/;

test('unit:tests/builder-check-survives-restart.test.ts — a queued check keeps its place across a control-plane restart', async t => {
  const f = await fixture(t), keys = f.items.slice(0, 2).map(item => item.key);
  // Empty state: an item with no checks yet reports an empty builderChecks list.
  assert.deepEqual((await f.api(`work/${f.items[0]!.key}`, undefined, builders[0]!.token)).builderChecks, []);
  const waiting = [f.check(0)];
  await until(async () => (await f.api('status')).workerVerifications.length === 1, 'first check queued', 5_000, 20);
  waiting.push(f.check(1));
  await until(async () => (await f.api('status')).workerVerifications.length === 2, 'second check queued', 5_000, 20);
  await f.restart();
  // The very first status read after a restart already shows both adopted checks in order.
  assert.deepEqual((await f.api('status')).workerVerifications.map((entry: any) => entry.key), keys);
  // The loop's restart of its own runs leaves queued checks where they were.
  assert.deepEqual(await f.api('worker-verifications/restart', { host: 'build-host' }), { requeued: 0 });
  const taken = await f.api('worker-verifications/take', { host: 'build-host' });
  assert.deepEqual(taken.map((job: any) => job.work.key), keys, 'each check keeps its place');
  // Each Builder's resent request joined its check: neither runs twice.
  await until(async () => (await f.store.pool.query(`SELECT count(*)::int AS n FROM worker_checks`)).rows[0].n === 2, 'one record each', 2_000, 20);
  assert.deepEqual(await f.api('worker-verifications/take', { host: 'build-host' }), []);
  await f.api('worker-verifications/finish', { id: taken[0].id, result: result(heads[0]!, true) });
  await f.api('worker-verifications/finish', { id: taken[1].id, result: result(heads[1]!, false) });
  assert.deepEqual(await Promise.all(waiting), [result(heads[0]!, true), result(heads[1]!, false)]);
});

test('unit:tests/builder-check-survives-restart.test.ts — a running check that fails across a restart before the Builder reconnects still returns its real fail verdict', async t => {
  const f = await fixture(t);
  // Start without auto-retry so we control when the Builder reconnects after the restart.
  const firstRequest = f.api(`work/${f.items[0]!.id}/worker-verification`, { mode: 'trial', head: heads[0], epoch: f.items[0]!.epoch }, builders[0]!.token).catch(() => null);
  await until(async () => (await f.api('status')).workerVerifications.length === 1, 'check queued', 5_000, 20);
  const [running] = await f.api('worker-verifications/take', { host: 'build-host' });
  await f.api('worker-verifications/progress', { id: running.id, host: 'build-1' });
  await f.restart();
  await firstRequest;
  // An unknown id is refused on the new plane; the adopted running check accepts its real fail verdict.
  await assert.rejects(f.api('worker-verifications/finish', { id: '00000000-0000-4000-8000-000000000000', result: result(heads[0]!, false) }), /409/);
  await f.api('worker-verifications/finish', { id: running.id, result: result(heads[0]!, false) });
  // The Builder's resent request arrives after finish and receives the real fail verdict without running again.
  const verdict = await f.api(`work/${f.items[0]!.id}/worker-verification`, { mode: 'trial', head: heads[0], epoch: f.items[0]!.epoch }, builders[0]!.token);
  assert.deepEqual(verdict, result(heads[0]!, false));
  assert.deepEqual(await f.api('worker-verifications/take', { host: 'build-host' }), []);
  const status = await f.api(`work/${f.items[0]!.key}`, undefined, builders[0]!.token);
  assert.equal(status.builderChecks.length, 1);
  assert.equal(status.builderChecks[0].outcome, 'fail');
  assert.equal(status.builderChecks[0].host, 'build-1');
  assert.ok(status.builderChecks[0].started && status.builderChecks[0].ended);
});

test('unit:tests/builder-check-survives-restart.test.ts — a loop restart puts its running check back in its place; each check leaves one record on the item status', async t => {
  const f = await fixture(t);
  const first = f.check(0);
  await until(async () => (await f.api('status')).workerVerifications.length === 1, 'first queued', 5_000, 20);
  const [running] = await f.api('worker-verifications/take', { host: 'build-host' });
  await f.api('worker-verifications/progress', { id: running.id, host: 'build-1' });
  const second = f.check(1).catch(error => error);
  await until(async () => (await f.api('status')).workerVerifications.length === 2, 'second queued', 5_000, 20);
  // The loop restarts: its running check goes back ahead of the one queued after it.
  assert.deepEqual(await f.api('worker-verifications/restart', { host: 'build-host' }), { requeued: 1 });
  await f.restart();
  const taken = await f.api('worker-verifications/take', { host: 'build-host' });
  assert.deepEqual(taken.map((job: any) => job.id), [running.id, (taken[1] as any).id]);
  assert.equal(taken[1].work.key, f.items[1]!.key);
  await f.api('worker-verifications/progress', { id: running.id, host: 'build-2' });
  await f.api('worker-verifications/finish', { id: running.id, result: { ...result(heads[0]!, true), host: 'build-2' } });
  await f.api('worker-verifications/progress', { id: taken[1].id, host: 'build-1' });
  await f.api('worker-verifications/finish', { id: taken[1].id, error: 'Build machine refused the check' });
  assert.equal((await first).passed, true);
  assert.match(String(await second), /Build machine refused the check/);

  const status = await f.api(`work/${f.items[0]!.key}`, undefined, builders[0]!.token);
  assert.equal(status.builderChecks.length, 1, 'one record per check');
  const [record] = status.builderChecks;
  assert.deepEqual(Object.keys(record).sort(), ['ended', 'head', 'host', 'mode', 'outcome', 'requested', 'started'].sort());
  assert.equal(record.mode, 'trial'); assert.equal(record.head, heads[0]); assert.equal(record.host, 'build-2'); assert.equal(record.outcome, 'pass');
  assert.ok(Date.parse(record.requested) <= Date.parse(record.started) && Date.parse(record.started) <= Date.parse(record.ended), JSON.stringify(record));
  const [failed] = (await f.api(`work/${f.items[1]!.key}`, undefined, builders[1]!.token)).builderChecks;
  assert.equal(failed.outcome, 'error'); assert.equal(failed.error, 'Build machine refused the check'); assert.equal(failed.host, 'build-1');
  assert.ok(failed.started && failed.ended, JSON.stringify(failed));
});

test('unit:tests/builder-check-survives-restart.test.ts — GY-5840: a take that loses its database claims nothing: the Builder check is back in the queue and the next take delivers it', async t => {
  const f = await fixture(t);
  const waiting = f.check(0);
  await until(async () => (await f.api('status')).workerVerifications.length === 1, 'check queued', 5_000, 20);
  const { id } = (await f.store.pool.query('SELECT id FROM worker_checks')).rows[0]!;
  // The database drops while the take claims the check, as a lost connection does.
  await databaseDropsOn(f.store, claim);
  await assert.rejects(take(f), /500/, 'the take fails');
  // The loop received nothing: neither the control plane nor the record says it owns the check, and the Builder still waits on a queued one.
  assert.deepEqual(await f.ownership(), { memory: [[f.items[0]!.key, null]], records: [[f.items[0]!.key, null, false]] });
  assert.deepEqual((await f.api(`work/${f.items[0]!.key}/worker-verification`, undefined, builders[0]!.token)).waiting, [{ epoch: 1, mode: 'trial', state: 'queued' }]);
  // The next take delivers the same check, and from then on it is owned as any delivered claim is.
  const jobs = (await Promise.all([take(f), take(f)])).flat();
  assert.deepEqual(jobs.map((job: any) => job.id), [id], 'overlapping takes deliver the claim exactly once');
  assert.deepEqual(await f.ownership(), { memory: [[f.items[0]!.key, 'loop']], records: [[f.items[0]!.key, 'loop', false]] });
  assert.deepEqual(await take(f), []);
  assert.deepEqual(await take(f, peer.token), [], 'a check the loop holds is not handed out twice');
  await assert.rejects(f.api('worker-verifications/finish', { id, result: result(heads[0]!, false) }, peer.token), /409/);
  await f.api('worker-verifications/progress', { id, host: 'build-1' });
  await f.api('worker-verifications/finish', { id, result: result(heads[0]!, false) });
  assert.deepEqual(await waiting, result(heads[0]!, false));
  const [record] = (await f.api(`work/${f.items[0]!.key}`, undefined, builders[0]!.token)).builderChecks;
  assert.deepEqual([record.mode, record.head, record.host, record.outcome], ['trial', heads[0], 'build-1', 'fail']);
  assert.ok(Date.parse(record.requested) <= Date.parse(record.started) && Date.parse(record.started) <= Date.parse(record.ended), JSON.stringify(record));
});

test('unit:tests/builder-check-survives-restart.test.ts — GY-5840: a take that fails on a later check returns every claim it made and keeps the claim the loop already holds; a restart adopts the same ownership', async t => {
  const f = await fixture(t);
  const keys = f.items.map(item => item.key);
  // A verify's time limit counts from its start: one that was started by the failed take and never ran would run out here.
  const waitMs = verificationQueue.waitMs; verificationQueue.waitMs = 2_000; t.after(() => { verificationQueue.waitMs = waitMs; });
  const held = f.check(0);
  await until(async () => (await f.api('status')).workerVerifications.length === 1, 'first check queued', 5_000, 20);
  const [first] = await take(f);
  assert.equal(first.work.key, keys[0], 'the first check was delivered to the loop');
  await f.api('worker-verifications/progress', { id: first.id, host: 'build-1' });
  // Two more requests queue behind it. The later one's claim loses the database after the earlier one was claimed in the same take.
  const earlier = f.verify(1);
  await until(async () => (await f.api('status')).workerVerifications.length === 2, 'earlier check queued', 5_000, 20);
  const later = f.check(2).catch(error => error);
  await until(async () => (await f.api('status')).workerVerifications.length === 3, 'three checks queued', 5_000, 20);
  await databaseDropsOn(f.store, claim, 2);
  await assert.rejects(take(f), /500/, 'the take fails');
  // Nothing the failed take claimed is owned, not even the verify whose row was already claimed and started; the delivered claim stays the loop's.
  const returned = { memory: [[keys[0], 'loop'], [keys[1], null], [keys[2], null]], records: [[keys[0], 'loop', true], [keys[1], null, false], [keys[2], null, false]] };
  assert.deepEqual(await f.ownership(), returned);
  // Recovery needs no restart: both withheld checks keep their place behind the delivered one.
  assert.deepEqual((await f.api('status')).workerVerifications.map((entry: any) => [entry.key, entry.state]), [[keys[0], 'running'], [keys[1], 'queued'], [keys[2], 'queued']]);
  const retry = await take(f);
  assert.deepEqual(retry.map((job: any) => job.work.key), keys.slice(1), 'the retry delivers both withheld checks in queue order, and not the delivered one');
  assert.deepEqual(await f.ownership(), { memory: keys.map(key => [key, 'loop']), records: [[keys[0], 'loop', true], [keys[1], 'loop', true], [keys[2], 'loop', false]] });
  assert.deepEqual(await take(f), []);
  assert.deepEqual(await take(f, peer.token), []);
  // A subsequent restart adopts all three delivered claims without handing any out again.
  await f.restart();
  assert.deepEqual(await f.ownership(), { memory: keys.map(key => [key, 'loop']), records: [[keys[0], 'loop', true], [keys[1], 'loop', true], [keys[2], 'loop', false]] });
  assert.deepEqual(await take(f, peer.token), []);
  await assert.rejects(f.api('worker-verifications/finish', { id: first.id, result: result(heads[0]!, true) }, peer.token), /409/, 'only the loop that holds a claim returns its verdict');
  await f.api('worker-verifications/finish', { id: first.id, result: result(heads[0]!, true) });
  await f.api('worker-verifications/finish', { id: retry[0].id, result: { ...verification, record: { ...verification.record, key: keys[1], head: heads[1] } } });
  await f.api('worker-verifications/progress', { id: retry[1].id, host: 'build-2' });
  await f.api('worker-verifications/finish', { id: retry[1].id, error: 'Build machine refused the check' });
  assert.deepEqual(await held, result(heads[0]!, true));
  assert.equal((await earlier).record.head, heads[1]);
  assert.match(String(await later), /Build machine refused the check/);
  // Each leaves one record naming when it was requested, started and ended, where it ran and how it ended.
  const records = async (index: number) => (await f.api(`work/${f.items[index]!.key}`, undefined, builders[index]!.token)).builderChecks as any[];
  const [trial, ...extra0] = await records(0), [verify, ...extra1] = await records(1), [refused, ...extra2] = await records(2);
  assert.deepEqual([extra0, extra1, extra2], [[], [], []], 'one record per check');
  assert.deepEqual([trial.mode, trial.outcome, trial.host], ['trial', 'pass', 'build-1']);
  assert.deepEqual([verify.mode, verify.head, verify.outcome, verify.host], ['verify', heads[1], 'fail', 'build-host']);
  assert.deepEqual([refused.outcome, refused.error, refused.host], ['error', 'Build machine refused the check', 'build-2']);
  for (const record of [trial, verify, refused]) assert.ok(Date.parse(record.requested) <= Date.parse(record.started) && Date.parse(record.started) <= Date.parse(record.ended), JSON.stringify(record));
});

test('unit:tests/builder-check-survives-restart.test.ts — GY-5840: a loop restart that loses its database leaves the running check owned as it was, and the next restart releases it', async t => {
  const f = await fixture(t), key = f.items[0]!.key;
  const waiting = f.check(0);
  await until(async () => (await f.api('status')).workerVerifications.length === 1, 'check queued', 5_000, 20);
  const [{ id }] = await take(f);
  await f.api('worker-verifications/progress', { id, host: 'build-1' });
  // The database drops while the loop's restart releases its running check, as a lost connection does.
  await databaseDropsOn(f.store, release);
  await assert.rejects(f.api('worker-verifications/restart', { host: 'build-host' }), /500/, 'the restart fails');
  // The check is owned exactly as before: the loop's, started on its machine, in the control plane and in its record.
  assert.deepEqual(await f.ownership(), { memory: [[key, 'loop']], records: [[key, 'loop', true]] });
  assert.equal((await f.api('status')).workerVerifications[0].host, 'build-1');
  // The loop's next restart releases it in its place, and the loop takes the same check again.
  assert.deepEqual(await f.api('worker-verifications/restart', { host: 'build-host' }), { requeued: 1 });
  assert.deepEqual(await f.ownership(), { memory: [[key, null]], records: [[key, null, false]] });
  const [again] = await take(f);
  assert.equal(again.id, id);
  await f.api('worker-verifications/progress', { id, host: 'build-2' });
  const verdict = { ...result(heads[0]!, true), host: 'build-2' };
  await f.api('worker-verifications/finish', { id, result: verdict });
  assert.deepEqual(await waiting, verdict);
  const [record] = (await f.api(`work/${key}`, undefined, builders[0]!.token)).builderChecks;
  assert.deepEqual([record.host, record.outcome, record.started !== null, record.ended !== null], ['build-2', 'pass', true, true], 'the record names where the check that passed ran');
});
