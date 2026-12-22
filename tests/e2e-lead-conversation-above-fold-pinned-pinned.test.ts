import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { recordMergeEvent } from '../src/server/merge-record.js';
import type { Services } from '../src/server/routes.js';
import { withDatabase } from './helpers/postgres.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { fixtureMergeSha, mergeDelivered, mergeIntent } from './helpers/merge-ledger.js';
import { lifecycle } from './helpers/work-lifecycle.js';

// GY-5519: the scheduled full run on 00b23de41bc7 failed e2e:lead-conversation-above-fold with
// "Workload server exited: 1". GY-5364 made a 'pushed' merge record resolve its landing branch
// through a checkout it demanded, so a plane with no checkout (the viewport workload's engine) was
// refused 503 "has no checkout to read the base branch from" at its first delivery. A pushed
// record's only checkout read (first-parent recovery) already answers "not held" without one.
// Pin it through the plane's merge-record handler: pushed records without a checkout, and a
// reconciliation, whose held read has no fallback, is still refused without one.
test('unit:e2e-lead-conversation-above-fold-pinned-pinned — a pushed merge record lands on a plane with no checkout', async () => {
  const store = await withDatabase('gy-5519-pushed-no-checkout');
  await store.init();
  try {
    const engine = new Engine(store, 120, 'owner/project');
    engine.gitRunner = null;
    const owner: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
    const worker: Principal = { id: 'worker', role: 'worker' };
    const writer: Principal = { id: 'merge-writer', role: 'coordinator', sessionKind: 'ai' };
    const scope = { source: 'control-plane' as const, files: ['src/app.ts'], scopeFiles: [{ path: 'src/app.ts', status: 'modified' as const, sha: null, additions: 1, deletions: 0, binary: false }] };
    const deliverable = async (title: string): Promise<Work> => {
      const work = await lifecycle(engine, owner, { type: 'chore', title, criteria: [{ id: 'AC-1', text: 'Fixture delivery', proofs: ['e2e:fixture'] }] }, { claim: worker, submit: {} });
      return engine.observe(work.id, work.revision, itemObservation(work, 'a'.repeat(40), 'b'.repeat(40), scope));
    };

    // The viewport workload's own path: intent, push and reconciliation through the handler.
    const delivered = await mergeDelivered(engine, await deliverable('Delivered without a checkout'));
    assert.equal(delivered.stage, 'done');
    assert.equal(delivered.mergeLedger?.state, 'reconciled');
    assert.equal(engine.gitRunner, null);

    // The inverse: a reconciliation reads whether the base branch holds the merge, so with no checkout it is still refused.
    let work = await mergeIntent(engine, await deliverable('Reconciled without a checkout'));
    const mergeSha = fixtureMergeSha(work);
    await recordMergeEvent({ engine } as unknown as Services, writer, work.id, { kind: 'pushed', mergeSha, pushedAt: new Date().toISOString() }, randomUUID());
    work = (await store.workItem(work.id))!;
    assert.equal(work.mergeLedger?.state, 'pushed');
    await assert.rejects(recordMergeEvent({ engine } as unknown as Services, writer, work.id, { kind: 'reconciled', mergeSha, observedTip: mergeSha }, randomUUID()),
      (error: Error & { status?: number }) => error.status === 503 && /has no checkout to read the base branch from/.test(error.message));
    assert.equal((await store.workItem(work.id))!.stage, 'merge');
  } finally { await store.close(); }
});
