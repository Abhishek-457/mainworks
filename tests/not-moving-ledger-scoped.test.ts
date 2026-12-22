import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { planAsRows } from './helpers/postgres.js';
import { useTestStore } from './helpers/test-store.js';
import { workTables } from '../src/store/tables/work.js';
import { flowItems, flowKinds, flowLedgerSql, forgetFlow } from '../src/server/flow.js';
import { deriveNotMoving } from '../src/daemon/stall-alarm.js';
import type { Store } from '../src/store.js';
import type { Work } from '../src/model.js';
import { api, apiOk } from './helpers/api.js';

// GY-5329: GET /api/not-moving read the flow's whole 7-day ledger (every item's rows, 5 to 25 s on
// the live 9.5 GB table) to judge a few dozen open items. It now reads only the rows of the items
// the alarm judges — open items and the last 50 finished — each through an index on work_id.
const adminToken = `operator-${'a'.repeat(32)}`;
const coordinatorToken = `coordinator-${'c'.repeat(32)}`;
const OPEN = 40, DONE = 1500, EVENTS = 60_000;
let store: Store, url: string, fixture: pg.Client;

after(async () => { await fixture?.end(); });
useTestStore('not-moving-ledger-scoped', { credentials: [{ id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken }, { id: 'master', role: 'coordinator', token: coordinatorToken }] }, async ctx => {
  ({ store, url } = ctx); ctx.engine.gitRunner = null;
  const { id } = (await api(url, adminToken, 'work', { body: { title: 'Template', why: 'Stalls are seen.', simplest: 'Read them.', type: 'feature', criteria: [{ id: 'AC-1', text: 'It works', proofs: ['e2e:fixture'] }] } })).body as { id: string };
  fixture = new pg.Client({ connectionString: (store.pool as unknown as { options: { connectionString: string } }).options.connectionString });
  fixture.on('error', () => {}); await fixture.connect();
  const template = (await fixture.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document;
  // Open items: some held with a reason, every stage the alarm judges, entered 1 to 40 hours ago.
  await fixture.query(`INSERT INTO work_items(id, document) SELECT g, $1::jsonb || jsonb_build_object('id', g::text, 'key', 'GY-' || (n + 100), 'title', 'Open ' || n, 'ready', true,
      'stage', (ARRAY['ready','build','review','test','merge'])[1 + n % 5], 'stageEnteredAt', to_char((now() - make_interval(hours => n)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
      || CASE WHEN n % 7 = 0 THEN jsonb_build_object('hold', true, 'holdReason', 'Waiting on ' || n) ELSE '{}'::jsonb END
    FROM (SELECT n, gen_random_uuid() AS g FROM generate_series(1, ${OPEN}) n) s`, [template]);
  // Finished items merged across the last 7 days.
  await fixture.query(`INSERT INTO work_items(id, document) SELECT g, $1::jsonb || jsonb_build_object('id', g::text, 'key', 'GY-' || (n + 1000), 'title', 'Done ' || n, 'stage', 'done',
      'stageEnteredAt', m.at, 'delivery', jsonb_build_object('mergedAt', m.at, 'mergeSha', md5(n::text) || 'abcdefab', 'authorizationRevision', 1))
    FROM (SELECT n, gen_random_uuid() AS g FROM generate_series(1, ${DONE}) n) s, LATERAL (SELECT to_char((now() - make_interval(secs => n * 400)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at) m`, [template]);
  // The ledger: across 9 days, every item's saves (whole documents through each stage), trials, intents, refusals and, mostly, heartbeats and observations.
  await fixture.query(`INSERT INTO events(work_id, actor, kind, payload, created_at)
    SELECT w.ids[1 + (d / 10) % array_length(w.ids, 1)], 'fixture', k.kind,
      CASE WHEN k.kind IN ('work.saved', 'rework') THEN jsonb_build_object('work', jsonb_build_object('stage', (ARRAY['ready','build','review','test','merge','done'])[1 + (d / 7) % 6]), 'details', jsonb_build_object('reason', 'Rework ' || d))
        WHEN k.kind IN ('merge.trial', 'merge.intent', 'merge.refused') THEN jsonb_build_object('head', md5(d::text), 'baseTip', md5('base:' || d), 'durationMs', 600000, 'reason', 'Refused ' || d)
        ELSE '{}'::jsonb END,
      now() - interval '9 days' + make_interval(secs => d * (9 * 86400 - 600)::float8 / ${EVENTS})
    FROM (SELECT array_agg(id) AS ids FROM work_items WHERE id <> $1) w, generate_series(1, ${EVENTS}) d,
      LATERAL (SELECT CASE d % 10 WHEN 0 THEN 'work.saved' WHEN 1 THEN 'rework' WHEN 2 THEN 'merge.trial' WHEN 3 THEN 'merge.intent' WHEN 4 THEN 'merge.refused' WHEN 5 THEN 'message'
        ELSE (ARRAY['heartbeat','github.observed'])[1 + d % 2] END AS kind) k`, [id]);
  await fixture.query(workTables.find(table => table.name === 'events')!.ddl);
  await fixture.query('VACUUM ANALYZE events'); await fixture.query('ANALYZE work_items'); await fixture.query('ANALYZE work_index');
  await planAsRows(fixture, 'events', 20_000_000);
});

type Node = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Index Cond'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: Node[] };
const flatten = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(flatten)];
const scanned = (nodes: Node[]) => nodes.filter(node => node['Relation Name'] === 'events')
  .reduce((sum, node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 1), 0);
async function plan(sql: string, values: unknown[]) {
  const { rows } = await fixture.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, values);
  return flatten((rows[0]['QUERY PLAN'] as { Plan: Node }[])[0].Plan);
}

test('integration:not-moving-ledger-scoped — GET /api/not-moving reads events only through work_id index probes of the items it judges, with the same payload as the whole-ledger read', { timeout: 600_000 }, async () => {
  forgetFlow(store);
  const pool = store.pool as unknown as { query: (...args: any[]) => Promise<any> };
  const original = pool.query, issued: { text: string; values: unknown[] }[] = [];
  pool.query = function (this: unknown, ...args: any[]) {
    const [text, values] = typeof args[0] === 'string' ? args : [args[0]?.text, args[0]?.values];
    if (typeof text === 'string' && /\bFROM events\b/.test(text)) issued.push({ text, values: values ?? [] });
    return (original as any).apply(this, args);
  };
  let body: any;
  try { body = await apiOk(url, coordinatorToken, 'not-moving'); } finally { pool.query = original; }

  // The same payload the whole 7-day ledger gives at the same instant.
  const now = Date.parse(body.asOf), work = await store.fleet();
  const whole = (await fixture.query(flowLedgerSql, [new Date(now - 7 * 86_400_000), flowKinds])).rows;
  const items = flowItems(work, whole, new Map(), new Map(), now);
  const expected = deriveNotMoving(work as Work[], now, new Map(work.map((item, i) => [item.id, items[i]!.events])));
  assert.ok(expected.notMoving.length > 3 && expected.held.length > 3, `the fixture raises the alarm: ${JSON.stringify(expected).slice(0, 400)}`);
  assert.ok(expected.notMoving.length < OPEN - expected.held.length, 'and some open items are still moving');
  assert.deepEqual({ notMoving: body.notMoving, waitingOnPerson: body.waitingOnPerson, held: body.held }, expected);

  assert.ok(issued.length > 0, 'the route reads the ledger');
  const before = scanned(await plan(flowLedgerSql, [new Date(now - 7 * 86_400_000), flowKinds]));
  for (const { text, values } of issued) {
    const nodes = await plan(text, values), probes = nodes.filter(node => node['Index Name']?.startsWith('events'));
    const shown = JSON.stringify(nodes.filter(node => node['Relation Name'] === 'events' || node['Index Name']).map(node => ({ type: node['Node Type'], index: node['Index Name'], cond: node['Index Cond'] })));
    assert.ok(!nodes.some(node => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'events'), `events is never scanned whole: ${shown}`);
    assert.ok(probes.length > 0, `events is read through an index: ${shown}`);
    for (const node of probes) assert.match(node['Index Cond'] ?? '', /work_id = ANY/, `each events probe is keyed by the judged items' work_id: ${shown}`);
    assert.ok(scanned(nodes) * 4 < before, `reads ${scanned(nodes)} event rows, against ${before} for the whole ledger: ${shown}`);
  }
});
