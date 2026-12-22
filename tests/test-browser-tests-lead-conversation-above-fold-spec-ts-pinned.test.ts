import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';
import { withDatabase } from './helpers/postgres.js';
import { explainAnalyzeBuffers } from './helpers/query-plan.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { mergeDelivered } from './helpers/merge-ledger.js';
import { lifecycle } from './helpers/work-lifecycle.js';

// GY-5060: browser-tests/lead-conversation-above-fold.spec.ts timed out at 900s seeding 4,030 items
// through real commands because every decisionWork call sequentially scanned all settled rows in
// work_index (bootstrap, active peers, submissionPr) and every create scanned every settled item
// through lockedWork. Pin both: decisionWork's queries use partial indexes on work_index with zero
// seq scans at 4,000 settled rows, and create/claim/submit/merge stay O(1) in settled rows while
// preserving duplicate-title refusal, dependency resolution, and claim refusals.

test('unit:test-browser-tests-lead-conversation-above-fold-spec-ts-pinned', async () => {
  const store = await withDatabase('lead-viewport-scale');
  await store.init();
  try {
    const engine = new Engine(store, 120, 'owner/project');
    engine.gitRunner = null;
    const owner: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
    const worker: Principal = { id: 'worker', role: 'worker' };

    // Build one real delivered item and one open blocked item, then expand settled history to 4,000 rows.
    let tmpl = await lifecycle(engine, owner, { type: 'chore', title: 'Delivered template', criteria: [{ id: 'AC-1', text: 'Fixture delivery', proofs: ['e2e:fixture'] }] }, { claim: worker, submit: {} });
    tmpl = await engine.observe(tmpl.id, tmpl.revision, itemObservation(tmpl, 'a'.repeat(40), 'b'.repeat(40), { source: 'control-plane', files: ['src/app.ts'], scopeFiles: [{ path: 'src/app.ts', status: 'modified', sha: null, additions: 1, deletions: 0, binary: false }] }));
    tmpl = await mergeDelivered(engine, tmpl);
    assert.equal(tmpl.stage, 'done');

    const open = await lifecycle(engine, owner, { type: 'chore', title: 'Open blocked task', criteria: [{ id: 'AC-1', text: 'Stay open', proofs: ['e2e:fixture'] }] }, { claim: worker });
    await engine.execute(worker, 'blocked', open.id, { epoch: open.epoch, reason: 'Waiting on repair' }, randomUUID());

    await store.pool.query(`
      INSERT INTO work_items(id, document)
      SELECT g.id, $1::jsonb || jsonb_build_object('id', g.id::text, 'key', 'GY-' || (g.n + 10), 'title', 'Settled item ' || g.n)
      FROM (SELECT gen_random_uuid() AS id, n FROM generate_series(1, 4000) n) g
    `, [JSON.stringify(tmpl)]);
    await store.pool.query('ANALYZE work_items; ANALYZE work_index;');

    // 1. Every decisionWork lookup on work_index must use an index, never sequentially scan 4,000 settled rows.
    const bootstrapPlan = await explainAnalyzeBuffers(store.pool, "SELECT id::text AS id FROM work_index WHERE peers->'bootstrap' = 'true'::jsonb ORDER BY number", []);
    assert.equal(bootstrapPlan.seqScans.length, 0, `decisionWork bootstrap must not seq-scan work_index: ${bootstrapPlan.summary}`);

    const activePeersPlan = await explainAnalyzeBuffers(store.pool, `SELECT id::text AS id, key, stage, peers FROM work_index
      WHERE jsonb_typeof(peers->'lease') = 'object'
        OR (stage <> 'done' AND jsonb_typeof(peers->'submission') = 'object') ORDER BY number`, []);
    assert.equal(activePeersPlan.seqScans.length, 0, `decisionWork active peers must not seq-scan work_index: ${activePeersPlan.summary}`);

    const submissionPrPlan = await explainAnalyzeBuffers(store.pool, "SELECT id::text AS id FROM work_index WHERE peers->'submissionPr' = to_jsonb($1::int)", [99999]);
    assert.equal(submissionPrPlan.seqScans.length, 0, `decisionWork submissionPr must not seq-scan work_index: ${submissionPrPlan.summary}`);

    // 2. Real create, ready, claim, submit, observe and mergeDelivered on a 4,000-row board must not
    //    sequentially scan work_items or work_index, while still enforcing duplicate-title and dependency rules.
    const seqScans = async () => {
      const { rows } = await store.pool.query("SELECT relname, seq_scan::int AS scans FROM pg_stat_user_tables WHERE relname IN ('work_items', 'work_index')");
      return Object.fromEntries(rows.map((r: { relname: string; scans: number }) => [r.relname, r.scans])) as Record<string, number>;
    };
    const before = await seqScans();

    // Duplicate open title is still refused; unknown dependency is still refused.
    await assert.rejects(() => engine.execute(owner, 'create', null, { type: 'chore', title: 'Open blocked task', criteria: [{ id: 'AC-1', text: 'Dup', proofs: ['e2e:fixture'] }] }, randomUUID()), /already has this title/i);
    await assert.rejects(() => engine.execute(owner, 'create', null, { type: 'chore', title: 'Bad dep task', dependencies: ['GY-999999'], criteria: [{ id: 'AC-1', text: 'Dep', proofs: ['e2e:fixture'] }] }, randomUUID()), /Unknown dependency/i);

    // Valid create with a settled dependency, then ready and claim: zero seq scans.
    let created = await engine.execute(owner, 'create', null, { type: 'chore', title: 'Fresh task at 4k', dependencies: [tmpl.key], criteria: [{ id: 'AC-1', text: 'Fixture delivery', proofs: ['e2e:fixture'] }] }, randomUUID());
    created = await engine.execute(owner, 'ready', created.id, {}, randomUUID());
    created = await engine.execute(worker, 'claim', created.id, {}, randomUUID());
    const afterClaim = await seqScans();
    assert.equal((afterClaim.work_index ?? 0) - (before.work_index ?? 0), 0, `create/ready/claim at 4,000 rows triggered ${(afterClaim.work_index ?? 0) - (before.work_index ?? 0)} work_index seq scans`);
    assert.equal((afterClaim.work_items ?? 0) - (before.work_items ?? 0), 0, `create/ready/claim at 4,000 rows triggered ${(afterClaim.work_items ?? 0) - (before.work_items ?? 0)} work_items seq scans`);

    created = await engine.execute(worker, 'workspace', created.id, { epoch: created.epoch, host: 'machine-a', path: `/tmp/gy/${created.id}`, branch: `mainworks/${created.key.toLowerCase()}-${created.epoch}` }, randomUUID());

    // Submit, observe and mergeDelivered: zero seq scans.
    const beforeSubmit = await seqScans();
    created = await engine.execute(worker, 'submit', created.id, { epoch: created.epoch, pr: 50001 }, randomUUID());
    created = await engine.observe(created.id, created.revision, itemObservation(created, 'a'.repeat(40), 'b'.repeat(40), { source: 'control-plane', files: ['src/app.ts'], scopeFiles: [{ path: 'src/app.ts', status: 'modified', sha: null, additions: 1, deletions: 0, binary: false }] }));
    created = await mergeDelivered(engine, created);
    assert.equal(created.stage, 'done');

    const after = await seqScans();
    assert.equal((after.work_index ?? 0) - (beforeSubmit.work_index ?? 0), 0, `submit/observe/merge at 4,000 rows triggered ${(after.work_index ?? 0) - (beforeSubmit.work_index ?? 0)} work_index seq scans`);
    assert.equal((after.work_items ?? 0) - (beforeSubmit.work_items ?? 0), 0, `submit/observe/merge at 4,000 rows triggered ${(after.work_items ?? 0) - (beforeSubmit.work_items ?? 0)} work_items seq scans`);
  } finally {
    await store.close();
  }
});
