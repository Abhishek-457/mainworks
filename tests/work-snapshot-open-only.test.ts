import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import WorkPage from '../web/pages/work.js';
import { dashboard } from './helpers/dashboard-fixture.js';
import assert from 'node:assert/strict';
import { recordReviewLaunch, recordReviewVerdict, tokenHashOf } from '../src/server/review-verdict.js';
import { recordMergeEvent } from '../src/server/merge-record.js';
import type { Services } from '../src/server/routes.js';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import { api, apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { withDatabase } from './helpers/postgres.js';
import { insertInto } from './helpers/locked-read-bench.js';
import { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'builder', role: 'worker' };
const token = 'snapshot-owner-' + 'x'.repeat(32);
let engine: Engine, url: string;
useTestStore('work-snapshot-open-only', { credentials: [{ ...operator, token }] }, ctx => { ({ engine, url } = ctx); });
const head = 'a'.repeat(40), base = 'b'.repeat(40), merge = 'c'.repeat(40);
const review = 'AC-1 met — the workload passes.\n' + Array.from({ length: 150 }, (_, line) => `tests/workload.test.ts:${line + 1} — kept meaning`).join('\n') + '\n' + 'Detailed independent review. '.repeat(1900);
const trialFiles = Array.from({ length: 1500 }, (_, n) => `tests/${'workload-'.repeat(20)}${n}.test.ts`);

test('integration:work-snapshot-open-only — first load stays below 2 MB with 4,000 deliveries and 20 open items; details and subsequent reads remain complete', async t => {
  const root = await temporaryDirectory('snapshot-workload');
  let delivered!: Work;
  const open: Work[] = [];
  // Real creation, claim, submission, independent observation and ledger delivery writes.
  // Only the external checkout ancestry read is doubled by deliverThroughLedger.
  async function createItem(engine: Engine, n: number) {
    const workspace = await temporaryDirectory(`item-${n}`, root);
    let item = await lifecycle(engine, operator, { type: 'chore', title: `Snapshot workload ${n}`, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] }, { claim: worker, workspace: { path: workspace }, submit: { pr: n + 1 } });
    item = await engine.observe(item.id, item.revision, itemObservation(item, head, base, { files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED', body: n >= 3999 ? review : 'Reviewed and approved.' }], ...(n >= 3999 ? { source: 'control-plane' as const } : {}) }));
    if (n >= 3999) {
      const services = { engine } as Services, coordinator: Principal = { id: 'loop', role: 'coordinator' }, reviewToken = 'e'.repeat(64);
      await recordReviewLaunch(services, coordinator, item.id, { reviewer: 'independent', head, baseTip: base, tokenHash: tokenHashOf(reviewToken), expiresAt: new Date(Date.now() + 60_000).toISOString(),
        changedAssertions: Array.from({ length: 150 }, (_, line) => ({ path: 'tests/workload.test.ts', line: line + 1, before: 'assertion '.repeat(90), after: 'new assertion '.repeat(70) })) }, randomUUID());
      await recordReviewVerdict(services, { id: 'independent', role: 'reader' }, item.id, { sha: head, event: 'APPROVE', body: review, token: reviewToken }, randomUUID());
      await recordMergeEvent(services, coordinator, item.id, { kind: 'intent', head, baseTip: base, mergeSha: merge, risk: 'normal', at: new Date().toISOString() }, randomUUID());
      await recordMergeEvent(services, coordinator, item.id, { kind: 'trial', head, baseTip: base, mergeSha: merge, outcome: 'verdict', build: 'pass', tests: { passed: 1500, failed: [], files: 1500 }, files: trialFiles,
        proofs: { 'e2e:fixture': { executed: 1, failed: 0 } }, durationMs: 100, attempts: [] }, randomUUID());
      item = (await engine.store.workDocument(item.id))!;
    }
    return n < 4000 ? deliverThroughLedger(engine, item.id, merge) : item;
  }
  delivered = await createItem(engine, 3999);
  for (let n = 4000; n < 4020; n++) open.push(await createItem(engine, n));
  // Produce every remaining delivery through the same real lifecycle in small databases.
  // Copy their persisted documents unchanged with the existing workload loader. This avoids
  // quadratic create/workspace scans during setup; no lifecycle state is fabricated.
  let batch = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (true) {
      const start = batch++ * 250;
      if (start >= 3999) return;
      const store = await withDatabase(`snapshot-batch-${start}`, { migrated: true });
      try {
        await store.init();
        await store.pool.query("SELECT setval(pg_get_serial_sequence('work_items', 'number'), $1, false)", [22 + start]);
        const batchEngine = new Engine(store, 120, 'owner/project');
        const documents: Work[] = [];
        for (let n = start; n < Math.min(start + 250, 3999); n++) documents.push(await createItem(batchEngine, n));
        await insertInto(engine.store, documents);
      } finally { await store.close(); }
    }
  }));
  const read = async (suffix = '') => {
    const response = await fetch(`${url}/api/work-snapshot${suffix}`, { headers: { Authorization: `Bearer ${token}`, 'X-Mainworks-View': 'dashboard' } });
    const text = await response.text(); assert.equal(response.status, 200, text.slice(0, 300));
    return { bytes: Buffer.byteLength(text), body: JSON.parse(text) };
  };
  const first = await read();
  t.diagnostic(`First dashboard snapshot: ${first.bytes} bytes, ${first.body.work.length} open items`);
  const legacy = await read('?view=bounded');
  t.diagnostic(`Unchanged bounded snapshot: ${legacy.bytes} bytes`);
  assert.ok(legacy.bytes > 2_000_000, `the unchanged base read is ${legacy.bytes} bytes`);
  assert.ok(first.bytes < 2_000_000, `first snapshot is ${first.bytes} bytes`);
  assert.deepEqual(first.body.work.map((w: Work) => w.id).sort(), open.map(w => w.id).sort());
  assert.equal(first.body.counts.delivered, 4000);
  const board = await apiOk(url, token, 'board');
  assert.deepEqual(Object.values(board.groups).flat().map((w: any) => w.id).sort(), open.map(w => w.id).sort());
  const detail = await apiOk(url, token, `work/${delivered.key}`);
  assert.equal(detail.stage, 'done');
  assert.equal(detail.observation.reviews[0].body, review);
  assert.equal(detail.mergeLedger.state, 'reconciled');
  assert.deepEqual(detail.mergeLedger.trial.files, trialFiles);
  assert.equal(detail.reviewLaunch.changedAssertions.length, 150);
  assert.ok(first.body.work.every((w: any) => !w.reviewLaunch && !w.reviewLaunches && !w.mergeLedger?.trial?.files && !w.observation?.reviews));
  for (const item of first.body.work) {
    assert.equal(item.mergeLedger.trial.head, head, 'queue rendering retains the trial head without its records');
    assert.equal(item.observation.merged, false);
  }
  assert.equal((await api(url, token, 'work/GY-999999')).status, 404);
  const target = open[0]!;
  const priority = (target.priority + 1) % 4;
  await apiOk(url, token, `work/${target.id}/priority`, { body: { priority, source: 'dashboard' } });
  assert.equal((await read(`?since=${encodeURIComponent(first.body.cursor)}`)).body.work.find((w: Work) => w.id === target.id).priority, priority);
  await apiOk(url, token, `work/${target.id}/priority`, { body: { priority: target.priority, source: 'dashboard' } });
  assert.equal((await read(`?since=${encodeURIComponent(first.body.cursor)}`)).body.work.find((w: Work) => w.id === target.id).priority, target.priority);
  assert.equal((await api(url, token, `work/${target.id}/priority`, { body: { priority: 99, source: 'dashboard' } })).status, 400);
  const history = await apiOk(url, token, `events?work=${delivered.id}&kind=merge-writer.delivered&payload=details`);
  assert.equal(history.length, 1, 'the full details still have their actual delivery history');
  await apiOk(url, token, `work/${target.id}/close`, { body: { kind: 'obsolete', reason: 'No longer needed' } });
  assert.equal((await api(url, token, `work/${target.id}/close`, { body: { kind: 'obsolete', reason: 'Again' } })).status, 409);
  const next = await read(`?since=${encodeURIComponent(first.body.cursor)}`);
  assert.ok(next.bytes < 2_000_000);
  assert.equal(next.body.work.length, 19);
  assert.ok(!next.body.work.some((w: Work) => w.id === target.id));
  assert.equal(next.body.counts.closed, 1);
  const closed = await read('?view=closed');
  assert.equal(closed.body.work.length, 4001);
  assert.ok(closed.body.work.some((w: Work) => w.id === delivered.id));
  const rendered = renderToStaticMarkup(createElement(WorkPage, dashboard({ work: [...next.body.work, ...closed.body.work], observedAt: Date.parse(next.body.now), counts: next.body.counts, query: delivered.title })));
  assert.ok(rendered.includes(delivered.title), 'the real closed-items response renders shipped rows');
  const context = await read('?view=details');
  // GY-5348: an opened item's context is the open items and the deliveries inside the recent-changes window; the item closed as obsolete is neither.
  assert.equal(context.body.work.length, 4019);
  assert.ok(!context.body.work.some((w: Work) => w.id === target.id));
  assert.ok(context.body.work.every((w: Work) => !w.reviewLaunch && !w.mergeLedger?.trial?.files && !w.observation?.reviews));
  assert.ok(context.body.work.find((w: Work) => w.id === delivered.id).evidence.length, 'details retain cross-item proof context without full trial and review records');
  assert.equal((await read('?since=expired-cursor')).body.work.length, 19);
});

test('integration:work-snapshot-open-only — the dashboard declares counts and contains no terminal items', async () => {
  const snapshot = await apiOk(url, token, 'work-snapshot?view=dashboard');
  assert.equal(typeof snapshot.counts.delivered, 'number');
  assert.equal(typeof snapshot.counts.closed, 'number');
  assert.ok(snapshot.work.every((item: Work) => item.stage !== 'done'));
});
