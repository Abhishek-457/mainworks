import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseRefreshNeeded, pendingBaseRefresh } from '../src/model/base-refresh.js';
import { evaluate } from '../src/model-boundary/gates.js';
import { type Evidence, type Observation, type Work } from '../src/model.js';
import { refusalAction } from '../src/model/next-action.js';
import { checkStates, prSteps } from '../src/model/pr-steps.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';

// GY-292: a merge moves main under every open candidate. Only a candidate that conflicts with the
// new base is brought onto it; the rest keep their head, CI, review, proofs and stage. Each test is
// named for the proof it produces.

const commit = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);
const now = new Date('2026-09-25T09:00:00.000Z');
const main = commit('a0'), moved = commit('a1');

function evidence(item: Work): Evidence {
  return { id: `e-${item.key}`, proof: 'unit:policy', sha: item.candidate!.sha, baseSha: item.candidate!.baseSha,
    policyRevision: item.policyRevision, producer: 'ci-runner', trusted: true, result: 'pass', executed: 4, skipped: 0, at: now.toISOString() } as Evidence;
}
/** The merge writer's record of a head (GY-2010: the test and merge gates read it): `intent` trialled it, `reconciled` pushed it, `refused` failed its trial. */
type Ledger = 'intent' | 'reconciled' | 'refused' | null;
function work(key: string, head: string, overrides: Partial<Observation> = {}, ledger: Ledger = 'intent'): Work {
  const item = workFixture({ id: key.toLowerCase(), key, criteria: [{ id: 'AC-1', text: 'Proven', proofs: ['unit:policy'] }],
    stage: 'review', revision: 4, createdAt: now.toISOString(), updatedAt: now.toISOString(), stageEnteredAt: now.toISOString(), epoch: 1,
    workspaces: [{ host: 'machine', path: `/tmp/${key}`, branch: `mainworks/${key}`, epoch: 1, owner: 'agent' }],
    candidate: { sha: head, baseSha: main, pr: 1, branch: `mainworks/${key}`, author: 'agent' }, submission: { epoch: 1, pr: 1 }, gates: [] });
  item.observation = observationFixture(item.candidate!, { checks: [{ name: 'test', result: 'success', appId: 15368 }], reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }],
    files: ['src/engine.ts'], at: now.toISOString(), ...overrides });
  item.evidence = [evidence(item)];
  if (ledger) item.mergeLedger = { key, state: ledger, head, baseTip: main, mergeSha: ledger === 'reconciled' ? commit('d0') : null, risk: null, intentAt: now.toISOString(),
    pushedAt: ledger === 'reconciled' ? now.toISOString() : null, observedTip: null, refusal: ledger === 'refused' ? { kind: 'merge', reason: 'trial failed: tests/policy.test.ts' } : null, events: 2 };
  return item;
}
/** The evaluation the engine stores after every observation. */
function evaluated(item: Work, all: Work[]): Work {
  const result = evaluate(item, all, now);
  return { ...item, stage: result.stage, gates: result.gates };
}
const gate = (item: Work, name: string) => item.gates.find(entry => entry.name === name)!;

// GitHub delivery is the only delivery (GY-1235): no candidate enters a Mainworks merge queue, so
// nothing is republished as a speculative tip; GitHub merges each passing head on its own protection.
test('unit:refresh-only-head-and-conflicts — main moving under three candidates rebuilds only the conflicting one; the clean ones keep their head, CI, review, proofs and stage', () => {
  // Before the merge: one candidate passes every gate; two others are in review on main.
  let ready = work('GY-1', commit('c1'));
  let clean = work('GY-2', commit('c2'), { reviews: [] });
  let conflicting = work('GY-3', commit('c3'), { reviews: [] });
  let all = [ready, clean, conflicting];
  [ready, clean, conflicting] = all.map(item => evaluated(item, all));
  all = [ready, clean, conflicting];
  assert.deepEqual([ready.stage, clean.stage, conflicting.stage], ['merge', 'review', 'review']);
  const snapshot = (item: Work) => ({ candidate: { ...item.candidate! }, gates: item.gates.map(entry => [entry.name, entry.passed]), evidence: item.evidence.map(entry => entry.id), stage: item.stage });
  const before = { ready: snapshot(ready), clean: snapshot(clean) };

  // Another item merges: main moves to `moved`. Every candidate still holds the base it was built
  // on and is behind the new tip; GitHub reports two clean and the third conflicting.
  const behind = { baseTip: moved, baseTree: commit('b1'), baseTipContained: false };
  ready = { ...ready, observation: { ...ready.observation!, ...behind } };
  clean = { ...clean, observation: { ...clean.observation!, ...behind } };
  conflicting = { ...conflicting, observation: { ...conflicting.observation!, ...behind, mergeable: false, conflicting: true } };
  all = [ready, clean, conflicting];
  [ready, clean, conflicting] = all.map(item => evaluated(item, all));
  all = [ready, clean, conflicting];

  // The conflicting one: the control plane tries the merge, which records the conflict for its worker.
  assert.deepEqual(baseRefreshNeeded(conflicting), { head: commit('c3'), boundBase: main, baseTip: moved });
  // The clean ones: nothing is rebuilt, and nothing about them changes.
  for (const [item, recorded] of [[ready, before.ready], [clean, before.clean]] as const) {
    assert.equal(baseRefreshNeeded(item), null, `${item.key}: no refresh`);
    assert.equal(pendingBaseRefresh(item), null);
    assert.deepEqual(snapshot(item), recorded, `${item.key} keeps its head, bound base, CI, review, proofs and stage`);
  }
  const rebuilt = all.filter(item => baseRefreshNeeded(item)).map(item => item.key);
  assert.deepEqual(rebuilt, ['GY-3'], 'only the conflicting candidate is refreshed');

  // Mergeability GitHub has not computed yet is not a conflict: the candidate waits for the next reading.
  const unknown = { ...clean, observation: { ...clean.observation!, mergeable: false, conflicting: undefined } };
  assert.equal(baseRefreshNeeded(unknown), null);
});

test('unit:queue-validation-is-merge-substate — a candidate the merge writer has not trialled is Checking (at test), passes merge once the writer pushed it, and returns to test when its trial fails; no queue validation substate remains', () => {
  const running = evaluated(work('GY-1', commit('c1'), { checks: [{ name: 'test', result: 'in_progress', appId: 15368 }] }, null), []);
  assert.equal(running.stage, 'test', 'stage comes from the candidate\'s own gates');
  assert.equal(prSteps(running, now.getTime()).current, 'checking');
  assert.equal(prSteps(running, now.getTime()).label, 'Testing · 0 of 1 checks done');
  assert.deepEqual(checkStates(running), [{ name: 'test', state: 'running' }]);

  const passed = evaluated(work('GY-1', commit('c1'), {}, 'reconciled'), []);
  assert.deepEqual([passed.stage, gate(passed, 'merge').passed, gate(passed, 'merge').reasons], ['merge', true, []]);

  const failed = evaluated(work('GY-1', commit('c1'), {}, 'refused'), []);
  assert.equal(failed.stage, 'test');
  assert.deepEqual(gate(failed, 'test').reasons, [`merge writer has not trialled ${commit('c1').slice(0, 12)} on ${main.slice(0, 12)}`]);
  assert.equal(refusalAction(failed, 'test', gate(failed, 'test').reasons[0], undefined, new Date()), 'merge', 'the merge writer answers it: its refused trial requests the rework itself');
});
