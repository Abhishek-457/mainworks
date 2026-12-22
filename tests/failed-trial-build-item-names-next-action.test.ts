import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import type { Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-4692: on 12-02 seven reworked items whose merge trial failed e2e:smoke sat 1.5-2.5 h with
// nextAction null: the master made each wait for the item fixing smoke on main, which cancelled
// its dispatch, and nothing on the item said what it waited for.

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
let store: Store, engine: Engine;
useTestStore('failed-trial-build-item', { principals: [operator, worker] }, ctx => { ({ store, engine } = ctx); });

const base = 'b'.repeat(40);
const run = (actor: Principal, command: Parameters<Engine['execute']>[1], id: string, body: unknown) => engine.execute(actor, command, id, body, randomUUID());
const criteria = [{ id: 'AC-1', text: 'Works', proofs: ['integration:works'] }, { id: 'AC-2', text: 'The smoke case passes', proofs: ['e2e:smoke'] }];
const stored = async (id: string) => (await store.list()).find(item => item.id === id)!;

/** A released item whose submitted attempt's merge trial ran e2e:smoke once and failed it, returned to its worker, with no lease. */
async function failedTrialItem(title: string, head: string): Promise<Work> {
  let item = await lifecycle(engine, operator, { type: 'bug', title, criteria }, { claim: worker, submit: {} });
  item = await engine.observe(item.id, item.revision, itemObservation(item, head, base, { source: 'control-plane' } as never));
  item = await run(operator, 'evidence', item.id, { proof: 'e2e:smoke', sha: head, baseSha: base, policyRevision: item.policyRevision, result: 'fail', executed: 1, skipped: 0 });
  return run(operator, 'rework', item.id, { reason: `${item.key}: the merge writer's trial of candidate ${head.slice(0, 12)} failed: trial failed: e2e case smoke: step 20 failed`, previousWorkerStopped: true });
}

test('integration:failed-trial-build-item-names-next-action — a released, unleased build item whose trial failed e2e:smoke names a dispatch or what it waits for, never a null next action', { timeout: 120_000 }, async () => {
  // Nothing else holds it: the worker is dispatched again.
  const plain = await stored((await failedTrialItem('Plain', 'a'.repeat(40))).id);
  assert.equal(plain.stage, 'build');
  assert.equal(plain.lease, null);
  assert.equal(plain.submission?.epoch, 1, 'the prior attempt was submitted');
  assert.equal(plain.nextAction?.kind, 'dispatch', JSON.stringify(plain.nextAction));

  // The master makes it wait for the item fixing smoke on main, as on 12-02: the dispatch is
  // cancelled, and the next action names the item it waits for instead of going null.
  const fixer = await lifecycle(engine, operator, { type: 'bug', title: 'Fix smoke on main', criteria });
  const waiting = await failedTrialItem('Waits for the fix', 'c'.repeat(40));
  await run(operator, 'requirements', waiting.id, { why: 'w', simplest: 's', expectedPolicyRevision: waiting.policyRevision, reason: `Smoke is red on main; wait for ${fixer.key}`, criteria, dependencies: [fixer.id], exclusiveResources: [] });
  const held = await stored(waiting.id);
  assert.equal(held.stage, 'build');
  assert.equal(held.lease, null);
  assert.ok(!held.actionQueue?.actions.some(row => row.kind === 'dispatch'), 'no worker is dispatched while it waits');
  assert.notEqual(held.nextAction, null, 'the next action is never null');
  assert.equal(held.nextAction!.kind, 'wait');
  assert.match(held.nextAction!.reason, new RegExp(`waits on ${fixer.key}`));

  // The wait ends with the fix: the dispatch it cancelled comes back.
  await engine.execute(operator, 'requirements', waiting.id, { why: 'w', simplest: 's', expectedPolicyRevision: held.policyRevision, reason: `${fixer.key} no longer holds it`, criteria, dependencies: [], exclusiveResources: [] }, randomUUID());
  const resumed = await stored(waiting.id);
  assert.equal(resumed.nextAction?.kind, 'dispatch', JSON.stringify(resumed.nextAction));
});
