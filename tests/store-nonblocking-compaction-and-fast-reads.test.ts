import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { databaseUrl, withDatabase } from './helpers/postgres.js';
import { explainAnalyzeBuffers } from './helpers/query-plan.js';
import { api, apiOk } from './helpers/api.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { useTestStore } from './helpers/test-store.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { Engine } from '../src/engine.js';
import { Store } from '../src/store.js';
import { dashboardSnapshot } from '../src/store/dashboard-snapshot.js';
import { compactLedger, lastCompaction } from '../src/store/compaction.js';
import { lastLargestEventKinds, measureLargestEventKinds, sampledAboveRows } from '../src/store/event-kind-sizes.js';
import { main } from '../src/server/main.js';
import type { Principal, Work } from '../src/model.js';

// GY-4918: three reads scaled with the ledger. The hourly event-kind measurement ran an exact
// aggregate on events into its 4.5 s bound on every pass before sampling; a large compaction
// round rewrote events under an ACCESS EXCLUSIVE lock; and every dashboard poll detoasted each
// done item's whole document to read one pipeline field.

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const exactAggregate = /FROM events GROUP BY kind/;
const vacuum = /\bVACUUM\b/i;
const closedRead = /i\.stage = 'done'/;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Every SQL text `pool` runs while `run` executes, in order. */
async function statements<T>(pool: pg.Pool, run: () => Promise<T>): Promise<{ result: T; sql: string[] }> {
  const sql: string[] = [], hooked = new WeakSet<object>();
  const text = (args: any[]) => (typeof args[0] === 'string' ? args[0] : String(args[0]?.text ?? ''));
  const record = (own: (...args: any[]) => unknown) => function (this: unknown, ...args: any[]) { sql.push(text(args)); return own.apply(this, args); };
  const target = pool as any, ownQuery = target.query, ownConnect = target.connect;
  const restore: (() => void)[] = [];
  target.query = record(ownQuery);
  target.connect = function (...args: any[]) {
    if (typeof args[0] === 'function') return ownConnect.apply(this, args);
    return ownConnect.apply(this, args).then((client: any) => {
      if (!hooked.has(client)) { hooked.add(client); const own = client.query; client.query = record(own); restore.push(() => { client.query = own; }); }
      return client;
    });
  };
  try { return { result: await run(), sql }; }
  finally { target.query = ownQuery; target.connect = ownConnect; for (const undo of restore) undo(); }
}

test('integration:store-nonblocking-compaction-and-fast-reads — a large events ledger is measured by sampling blocks directly, never by the exact aggregate; a small one exactly', { timeout: 300_000 }, async t => {
  const store = await withDatabase('fast-reads-event-kinds');
  t.after(() => store.close());
  await store.init();
  // Three kinds in the ratio 6:3:1, as a ledger's writers differ in volume.
  const share = `(ARRAY['kind.big','kind.big','kind.big','kind.big','kind.big','kind.big','kind.mid','kind.mid','kind.mid','kind.small'])[1 + g % 10]`;
  const seed = (rows: number) => store.pool.query(`INSERT INTO events(work_id, actor, kind, payload)
    SELECT NULL, 'fixture', ${share}, jsonb_build_object('n', g) FROM generate_series(1, $1) g`, [rows]);

  // A small ledger is measured exactly, as before.
  await seed(10);
  const small = await statements(store.pool, () => measureLargestEventKinds(store.pool));
  assert.equal(small.result.sampled, false, 'a small ledger is measured exactly');
  assert.deepEqual(small.result.kinds.map(kind => [kind.kind, kind.rows]), [['kind.big', 6], ['kind.mid', 3], ['kind.small', 1]]);
  assert.ok(small.sql.some(sql => exactAggregate.test(sql)), 'a small ledger runs the exact aggregate');
  assert.ok(!small.sql.some(sql => /TABLESAMPLE/.test(sql)), 'a small ledger is not sampled');

  // A large ledger, written row by row past the threshold, goes straight to TABLESAMPLE.
  await seed(sampledAboveRows);
  await store.pool.query('ANALYZE events');
  const large = await statements(store.pool, () => measureLargestEventKinds(store.pool));
  assert.equal(large.result.sampled, true, 'a large ledger is measured by sampling');
  assert.deepEqual(large.result.kinds.map(kind => kind.kind), ['kind.big', 'kind.mid', 'kind.small'], `the sample keeps the kinds in order: ${JSON.stringify(large.result)}`);
  const expected = 0.6 * (sampledAboveRows + 10);
  assert.ok(large.result.kinds[0]!.rows > 0.5 * expected && large.result.kinds[0]!.rows < 1.5 * expected, `the sample estimates kind.big near ${expected} rows, not ${large.result.kinds[0]!.rows}`);
  assert.ok(large.sql.some(sql => /TABLESAMPLE SYSTEM\(1\)/.test(sql)), `the large ledger is sampled: ${large.sql.join('\n')}`);
  assert.ok(!large.sql.some(sql => exactAggregate.test(sql)), `the exact aggregate never ran on the large ledger: ${large.sql.join('\n')}`);
});

test('integration:store-nonblocking-compaction-and-fast-reads — compaction vacuums events online: no statement takes an exclusive lock on it, and the round finishes while a writer holds the table', { timeout: 120_000 }, async t => {
  assert.doesNotMatch(readFileSync('src/store/compaction.ts', 'utf8'), /VACUUM\s*\([^)]*\bFULL\b/i, 'compaction names no VACUUM FULL');
  const url = await databaseUrl('fast-reads-compaction');
  const store = new Store(url);
  t.after(() => store.close());
  await store.init();
  // Last week's registry observations have expired; this week's stay.
  await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
    SELECT NULL, 'agent-registry', 'agent-registry.observed', jsonb_build_object('change', jsonb_build_object('revision', g)), now() - interval '10 days' FROM generate_series(1, 1_200) g`);
  await store.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
    SELECT NULL, 'agent-registry', 'agent-registry.observed', jsonb_build_object('change', jsonb_build_object('revision', g)), now() - interval '1 day' FROM generate_series(1, 40) g`);
  // A writer's transaction holds events open, as an events write in flight does.
  const writer = new pg.Client({ connectionString: url });
  await writer.connect();
  t.after(() => writer.end());
  await writer.query('BEGIN');
  await writer.query(`INSERT INTO events(work_id, actor, kind, payload) VALUES(NULL, 'writer', 'heartbeat', '{"n":1}')`);

  // Every backend that waits for a lock on events while the round runs.
  const waits: { pid: number; mode: string }[] = [];
  let watching = true;
  const watcher = (async () => {
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    try { while (watching) { waits.push(...(await db.query(`SELECT pid, mode FROM pg_locks WHERE relation = 'events'::regclass AND NOT granted`)).rows); await sleep(25); } }
    finally { await db.end(); }
  })();
  const round = await statements(store.pool, () => compactLedger(store.pool, { pauseMs: 0 }));
  watching = false;
  await watcher;

  assert.deepEqual(round.result.removed, { 'agent-registry.observed': 1_200 }, 'the round removed exactly the expired observations');
  assert.equal(round.result.vacuumed, true, 'the round vacuumed events');
  assert.deepEqual(round.sql.filter(sql => vacuum.test(sql)), ['VACUUM (ANALYZE) events'], `one online vacuum, no rewrite: ${round.sql.filter(sql => vacuum.test(sql)).join('; ')}`);
  assert.deepEqual(waits, [], `no statement waited for a lock on events: ${JSON.stringify(waits)}`);
  const lastVacuum = (await store.pool.query(`SELECT last_vacuum IS NOT NULL AS vacuumed FROM pg_stat_user_tables WHERE relname = 'events'`)).rows[0].vacuumed;
  assert.equal(lastVacuum, true, 'Postgres recorded the vacuum on events');
  // The writer's transaction was open through the round: its row stays invisible until it commits.
  const written = async () => Number((await store.pool.query(`SELECT count(*)::int AS n FROM events WHERE actor = 'writer'`)).rows[0].n);
  assert.equal(await written(), 0, "the writer's transaction is still open after the round");
  await writer.query('COMMIT');
  assert.equal(await written(), 1, 'the writer commits');
  // A round with nothing to remove vacuums nothing.
  const idle = await statements(store.pool, () => compactLedger(store.pool, { pauseMs: 0 }));
  assert.equal(idle.result.total, 0);
  assert.equal(idle.result.vacuumed, false, 'an empty round does not vacuum');
  assert.deepEqual(idle.sql.filter(sql => vacuum.test(sql)), []);
});

const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'builder', role: 'worker' };
const head = 'a'.repeat(40), base = 'b'.repeat(40), merge = 'c'.repeat(40);
const adminToken = `fast-reads-${'x'.repeat(32)}`;
let engine: Engine, url: string;
useTestStore('fast-reads-dashboard', { credentials: [{ ...operator, token: adminToken }] }, ctx => { ({ engine, url } = ctx); });

test('integration:store-nonblocking-compaction-and-fast-reads — the dashboard reads done items from the work index alone: no poll reads a work_items row or detoasts a done document, and the closed view answers while work_items is locked', { timeout: 300_000 }, async t => {
  const root = await temporaryDirectory('fast-reads-dashboard');
  const criteria = (title: string) => ({ type: 'chore', title, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] });
  // Real writes: filed, claimed, submitted, independently reviewed and delivered through the merge writer's ledger.
  const delivered: Work[] = [];
  for (let n = 0; n < 20; n++) {
    let item = await lifecycle(engine, operator, criteria(`Fast reads ${n}`), { claim: worker, workspace: { path: await temporaryDirectory(`item-${n}`, root) }, submit: { pr: n + 1 } });
    item = await engine.observe(item.id, item.revision, itemObservation(item, head, base, { files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED', body: 'Reviewed and approved.' }] }));
    delivered.push(await deliverThroughLedger(engine, item.id, merge));
  }
  // One item is closed instead of delivered, and one stays open.
  const obsolete = await lifecycle(engine, operator, criteria('Fast reads obsolete'));
  assert.equal((await apiOk(url, adminToken, `work/${obsolete.id}/close`, { body: { kind: 'obsolete', reason: 'No longer needed' } })).stage, 'done');
  const open = await lifecycle(engine, operator, criteria('Fast reads open'));
  // One delivered item carries a session that ended an hour ago and one that ended three days ago.
  const at = Date.now();
  const session = (id: string, endedAt: number) => ({ id, kind: 'implementation', principal: 'builder', epoch: 1, runtime: 'terminal', host: 'machine-a', workspace: null, tab: null, pane: null, agentName: null, role: null, head, attach: null, transcript: null, subject: 'Fast reads 0',
    startedAt: new Date(endedAt - 60_000).toISOString(), updatedAt: new Date(endedAt).toISOString(), endedAt: new Date(endedAt).toISOString(), state: 'finished', outcome: 'done' });
  await engine.store.pool.query(`UPDATE work_items SET document = document || jsonb_build_object('sessions', $2::jsonb) WHERE id = $1`, [delivered[0]!.id, JSON.stringify([session('hours-ago', at - 3_600_000), session('days-ago', at - 3 * 86_400_000)])]);
  // Production documents are heavy (evidence, review and trial records): an 80 kB description none of the board renders.
  const done = (await engine.store.pool.query(`SELECT id::text AS id, document FROM work_items WHERE id IN (SELECT id FROM work_index WHERE stage = 'done') ORDER BY number`)).rows as { id: string; document: Work }[];
  assert.equal(done.length, 21, 'twenty delivered and one closed item are done');
  await engine.store.pool.query(`UPDATE work_items SET document = document || jsonb_build_object('description', $2::text) WHERE id = ANY($1::uuid[])`, [done.map(row => row.id), randomBytes(40_000).toString('hex')]);
  const documents = new Map((await engine.store.pool.query(`SELECT id::text AS id, document FROM work_items WHERE id = ANY($1::uuid[])`, [done.map(row => row.id)])).rows.map((row: any) => [row.id, row.document as Work]));
  const toastBlocks = Math.ceil(Number((await engine.store.pool.query(`SELECT pg_relation_size(c.reltoastrelid) AS bytes FROM pg_class c WHERE c.oid = 'work_items'::regclass`)).rows[0].bytes) / 8_192);

  for (const options of [{}, { closed: true }, { closed: true, sessions: true }]) {
    const { result, sql } = await statements(engine.store.pool, () => dashboardSnapshot(engine.store.pool, options));
    const plan = await explainAnalyzeBuffers(engine.store.pool, sql.find(sql => closedRead.test(sql))!, [null]);
    assert.equal(plan.rowsScanned('work_items'), 0, `${JSON.stringify(options)}: the closed read scans no work_items row: ${plan.summary}`);
    assert.ok(plan.buffers < toastBlocks, `${JSON.stringify(options)}: the closed read touched ${plan.buffers} buffers, under the ${toastBlocks} TOAST blocks of the done documents: ${plan.summary}`);
    assert.equal(result.counts.open, options.closed ? 0 : 1, 'only the dashboard view loads open items');
    assert.equal(result.counts.delivered, 20);
    assert.equal(result.counts.closed, 1);
    if (!options.closed) { assert.deepEqual(result.work.map(item => item.id), [open.id]); continue; }
    assert.deepEqual(result.work.map(item => item.id).sort(), done.map(row => row.id).sort());
    for (const item of result.work) {
      const document = documents.get(item.id)!;
      assert.equal(item.summary, true);
      assert.deepEqual(item.gates, []);
      assert.deepEqual(item.evidence, []);
      assert.equal(item.description, undefined, 'no prose leaves the database');
      assert.equal(item.title, document.title);
      assert.deepEqual(item.pipeline, { submittedAt: document.pipeline?.submittedAt ?? null, reworkRounds: document.pipeline?.reworkRounds ?? null }, 'the two pipeline fields the counts derive figures from');
      const observation = document.observation;
      assert.deepEqual(item.observation, { source: observation?.source ?? null, mergedAt: observation?.mergedAt ?? null, mergeSha: observation?.mergeSha ?? null });
      for (const field of ['id', 'key', 'revision', 'stage', 'title', 'goal', 'closure', 'delivery', 'candidate', 'submission', 'createdAt', 'updatedAt', 'stageEnteredAt', 'criteria', 'policy'] as const) assert.deepEqual(item[field], document[field] ?? null, `${item.key}: the board's ${field} is the document's`);
      if (!options.sessions) { assert.equal(item.sessions, undefined, 'sessions are read only on request'); continue; }
      assert.deepEqual(item.sessions, (document.sessions ?? []).filter(handle => at - Date.parse(handle.endedAt!) < 86_400_000), 'the sessions that ended within a day');
    }
    // The recent-deliveries window.
    assert.deepEqual((await dashboardSnapshot(engine.store.pool, { closed: true, after: new Date(at + 60_000).toISOString() })).work, []);
  }

  // While another session holds work_items exclusively, the closed view still answers: it reads no work_items row.
  const database = engine.store.pool.options.connectionString!;
  const locker = new pg.Client({ connectionString: database });
  await locker.connect();
  const bounded = new pg.Pool({ connectionString: database, max: 1, lock_timeout: 2_000 });
  try {
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE work_items IN ACCESS EXCLUSIVE MODE');
    const snapshot = await dashboardSnapshot(bounded, { closed: true });
    assert.deepEqual(snapshot.work.map(item => item.id).sort(), done.map(row => row.id).sort(), 'the closed view answers while work_items is locked');
  } finally { await locker.query('ROLLBACK'); await locker.end(); await bounded.end(); }
});

test('e2e:store-nonblocking-compaction-and-fast-reads — on a running install the maintenance tick samples a large ledger directly, compaction vacuums events online, and the dashboard answers while work_items is locked', { timeout: 600_000 }, async t => {
  const admin = 'a'.repeat(32), workerToken = 'w'.repeat(32);
  process.env.DATABASE_URL = await databaseUrl('fast-reads-install');
  process.env.MAINWORKS_PRINCIPALS = JSON.stringify([{ id: 'admin', role: 'admin', token: admin }, { id: 'worker', role: 'worker', token: workerToken }]);
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  process.env.GITHUB_CI_APP_IDS = '15368';
  // The ledger an install accumulates: a large events table, last week's expired registry observations and this week's.
  const seed = new Store(process.env.DATABASE_URL);
  await seed.init();
  try {
    await seed.pool.query(`INSERT INTO events(work_id, actor, kind, payload) SELECT NULL, 'fixture', 'heartbeat', jsonb_build_object('n', g) FROM generate_series(1, $1) g`, [sampledAboveRows + 1]);
    await seed.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
      SELECT NULL, 'agent-registry', 'agent-registry.observed', jsonb_build_object('change', jsonb_build_object('revision', g)), now() - interval '10 days' FROM generate_series(1, 1_200) g`);
    await seed.pool.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
      SELECT NULL, 'agent-registry', 'agent-registry.observed', jsonb_build_object('change', jsonb_build_object('revision', g)), now() - interval '1 day' FROM generate_series(1, 40) g`);
    await seed.pool.query('ANALYZE events');
  } finally { await seed.close(); }
  const instance = await main({ port: 0 });
  t.after(() => instance.close());
  const installUrl = `http://127.0.0.1:${(instance.http.address() as { port: number }).port}`;
  // Every statement the install runs from its first maintenance tick on.
  const sql: string[] = [];
  instance.store.pool.on('acquire', (client: any) => {
    if (client.fastReadsHooked) return;
    client.fastReadsHooked = true;
    const query = client.query.bind(client);
    client.query = (...args: any[]) => { sql.push(typeof args[0] === 'string' ? args[0] : String(args[0]?.text ?? '')); return query(...args); };
  });
  // The first tick measures the event kinds and compacts the ledger.
  const kindsBefore = lastLargestEventKinds(), compactionBefore = lastCompaction();
  await until(() => lastLargestEventKinds() !== kindsBefore && lastCompaction() !== compactionBefore, 'the first maintenance tick measured the event kinds and compacted the ledger', 180_000, 100);
  assert.equal(lastLargestEventKinds()!.sampled, true, `the tick sampled the large ledger: ${JSON.stringify(lastLargestEventKinds())}`);
  assert.ok(sql.some(statement => /TABLESAMPLE SYSTEM\(1\)/.test(statement)), 'the tick issued the TABLESAMPLE read');
  assert.ok(!sql.some(statement => exactAggregate.test(statement)), `the tick never ran the exact aggregate: ${sql.filter(statement => /FROM events/.test(statement)).join('\n')}`);
  assert.equal(lastCompaction()!.removed['agent-registry.observed']?.rows, 1_200, 'the tick removed exactly the expired observations');
  assert.equal(lastCompaction()!.vacuumed, true, 'the tick vacuumed events');
  const vacuums = sql.filter(statement => vacuum.test(statement));
  assert.ok(vacuums.length >= 2, `the start-up vacuum and the round's ran: ${vacuums.join('; ')}`);
  assert.ok(vacuums.every(statement => statement === 'VACUUM (ANALYZE) events'), `every vacuum is the online one: ${vacuums.join('; ')}`);
  const healthResponse = await fetch(`${installUrl}/healthz`);
  assert.equal(healthResponse.status, 200, 'health answers');
  const health = await healthResponse.json();
  assert.equal(health.largestEventKinds.sampled, true, 'health carries the sampled measurement');
  assert.equal(health.compaction.vacuumed, true, 'health carries the round that vacuumed');
  const lines = await apiOk(installUrl, admin, 'database-bound');
  assert.match(lines.largestEventKinds, /, sampled\)/, lines.largestEventKinds);
  assert.match(lines.compaction, /vacuumed events/, lines.compaction);

  // A delivery through the install's own engine, then the dashboard over HTTP.
  const install = instance.http.services.engine as Engine;
  const installWorker: Principal = { id: 'worker', role: 'worker' };
  const operator: Principal = { id: 'admin', role: 'admin' };
  let item = await lifecycle(install, operator, { type: 'chore', title: 'Fast reads on a running install', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] }, { claim: installWorker, workspace: { path: await temporaryDirectory('fast-reads-install-item') }, submit: { pr: 1 } });
  item = await install.observe(item.id, item.revision, itemObservation(item, head, base, { files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED', body: 'Reviewed and approved.' }] }));
  item = await deliverThroughLedger(install, item.id, merge);
  assert.equal(item.stage, 'done');

  const before = sql.length;
  const dashboard = await apiOk(installUrl, admin, 'work-snapshot', { headers: { 'X-Mainworks-View': 'dashboard' } });
  assert.equal(dashboard.view, 'dashboard');
  assert.equal(dashboard.counts.delivered, 1, 'the dashboard counts the delivery');
  const pollPlan = await explainAnalyzeBuffers(instance.store.pool, sql.slice(before).find(statement => closedRead.test(statement))!, [null]);
  assert.equal(pollPlan.rowsScanned('work_items'), 0, `the poll's closed read scans no work_items row: ${pollPlan.summary}`);

  // Another session holds work_items exclusively: the browser's closed view still answers.
  const locker = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await locker.connect();
  try {
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE work_items IN ACCESS EXCLUSIVE MODE');
    const closed = await api(installUrl, admin, 'work-snapshot?view=closed', { headers: { 'X-Mainworks-View': 'dashboard' }, signal: AbortSignal.timeout(10_000) });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.deepEqual(closed.body.work.map((work: Work) => work.id), [item.id], 'the closed view lists the delivery while work_items is locked');
    assert.deepEqual(closed.body.work[0].pipeline, { submittedAt: item.pipeline?.submittedAt ?? null, reworkRounds: item.pipeline?.reworkRounds ?? null });
  } finally { await locker.query('ROLLBACK'); await locker.end(); }
});
