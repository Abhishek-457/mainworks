import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { useTestStore } from './helpers/test-store.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { bootstrapObligations, deliveredProof, inheritedObligations, pathScopesOverlap, requiredProofs, type Observation, type Principal, type Work } from '../src/model.js';
import { pathScopeContains } from '../src/model/documentation-glob.js';
import { criterionSchema } from '../src/model-boundary/policy.js';
import { evaluate } from '../src/model-boundary/gates.js';
import { diagnose, obligationLedger, proofPreview } from '../src/coordination.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import { workFixture } from './helpers/work-fixture.js';
import { lifecycle } from './helpers/work-lifecycle.js';

import { defaultRepositoryPolicy } from '../src/model/repository-policy.js';
import { setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { itemObservation, observationFixture } from './helpers/observation-fixture.js';

// GY-2965: the fixtures create items carrying e2e: proofs, so this process declares the serve the trial would use.
setRepositoryPolicy({ ...defaultRepositoryPolicy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
// Time-bomb allowance (GY-1694): the 2026-09-18 declaredAt is a past fixture field of an operator declaration that evaluate and diagnose carry through unchanged; new Date()/Date.now() are the explicit now they are handed.

const operator: Principal = { id: 'operator', role: 'admin' };
const worker: Principal = { id: 'implementer', role: 'worker' };
const head = 'a'.repeat(40), base = 'b'.repeat(40);
const harnessProof = 'integration:herdr-recovery';
const contract = 'src/herdr/recovery.ts';
let store: Store, engine: Engine;
let serial = 0;
const id = () => randomUUID();

useTestStore('bootstrap-policy', {}, ctx => {
  ({ store, engine } = ctx);
  engine.operatorAuthorizer = async (_db, _now, actor) => actor;
});

const current = async (workId: string) => (await store.list()).find(item => item.id === workId)!;
const all = () => store.list();

/** An item taken through claim, workspace, submission and an observed, reviewed, green candidate. */
async function submitted(input: Record<string, unknown>, observe: Partial<Observation> = {}) {
  const criteria = input.criteria as Work['criteria'];
  if (!criteria.some(ac => ac.proofs.some(proof => proof.startsWith('e2e:'))))
    input = { ...input, criteria: [...criteria, { id: 'AC-99', text: 'The served head works', proofs: ['e2e:fixture'] }] };
  const work = await lifecycle(engine, operator, input, { claim: worker, workspace: { host: 'test' }, submit: { pr: 1000 + ++serial } });
  return engine.observe(work.id, work.revision, itemObservation(work, head, base, { reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }], files: [], ...observe }));
}
async function prove(work: Work, proof: string, overrides: Record<string, unknown> = {}) {
  const producer: Principal = { id: `producer-${proof}`, role: 'producer', proofs: [proof, 'e2e:fixture'] };
  return engine.execute(producer, 'evidence', work.id, { proof, sha: head, baseSha: base, policyRevision: work.policyRevision, result: 'pass', executed: 4, skipped: 0, exercise: { behaviour: 'the change under test', result: 'fail', executed: 1 }, ...overrides }, id());
}

// ---------------------------------------------------------------------------
// unit:bootstrap-policy-model — pure derivation over work documents.
// ---------------------------------------------------------------------------

const declaration = { reason: 'This change introduces the herdr-recovery harness', contractPaths: [contract], declaredBy: 'operator', declaredAt: '2026-09-18T00:00:00.000Z', policyRevision: 2 };
function fixture(overrides: Partial<Work> = {}): Work {
  const at = new Date().toISOString();
  return workFixture({ id: 'origin', key: 'GY-2', title: 'Introduce the harness',
    criteria: [{ id: 'AC-1', text: 'Recovery is proven', proofs: [harnessProof], bootstrap: { ...declaration } }, { id: 'AC-2', text: 'Supervisor stops cleanly', proofs: ['unit:supervisor-stop'] }],
    policy: { checks: ['test'], review: true, reviewProvider: 'github' }, stage: 'acceptance', revision: 4, policyRevision: 2,
    epoch: 1, workspaces: [{ host: 'h', path: '/p', branch: 'mainworks/gy-2-1', epoch: 1, owner: 'implementer' }],
    candidate: { sha: head, baseSha: base, pr: 7, branch: 'mainworks/gy-2-1', author: 'implementer' }, submission: { epoch: 1, pr: 7 }, gates: [],
    observation: observationFixture({ sha: head, baseSha: base, pr: 7, branch: 'mainworks/gy-2-1' }, { checks: [{ name: 'test', result: 'success', appId: 15368 }],
      reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }], files: [], at }),
    // The merge writer's passing trial of the head (GY-2010: the test gate reads the merge ledger).
    mergeLedger: { key: 'GY-2', state: 'intent', head, baseTip: base, mergeSha: null, risk: null, intentAt: at, pushedAt: null, observedTip: null, refusal: null, events: 2 },
    ...overrides });
}
/** The fixture item whose candidate was observed to change `files`. */
const touching = (files: string[], overrides: Partial<Work> = {}) => fixture({ ...overrides, observation: { ...fixture().observation!, files } });
const trusted = (proof: string, extra: Record<string, unknown> = {}) => ({ id: randomUUID(), proof, sha: head, baseSha: base, policyRevision: 2,
  producer: 'ci', trusted: true, result: 'pass' as const, executed: 3, skipped: 0, at: new Date().toISOString(), ...extra });

test('unit:bootstrap-policy-model defers only the marked criterion and keeps every other gate', () => {
  const work = fixture();
  const deferred = evaluate(work, [work], new Date());
  assert.deepEqual(requiredProofs(work, [work]), ['unit:supervisor-stop'], 'the bootstrap criterion is deferred while every other criterion still demands proof');
  assert.equal(deferred.gates.find(gate => gate.name === 'review')!.passed, true);
  assert.equal(deferred.gates.find(gate => gate.name === 'test')!.passed, true);

  // Review and the merge writer's trial are not weakened by the deferral.
  const unreviewed = fixture({ evidence: [trusted('unit:supervisor-stop')], observation: { ...fixture().observation!, reviews: [] },
    mergeLedger: { ...fixture().mergeLedger!, state: 'refused', refusal: { kind: 'merge', reason: 'trial failed: tests/supervisor.test.ts' } } });
  const gates = evaluate(unreviewed, [unreviewed], new Date()).gates;
  assert.equal(gates.find(gate => gate.name === 'review')!.passed, false);
  assert.equal(gates.find(gate => gate.name === 'test')!.passed, false);
});

test('unit:bootstrap-policy-model records the deferred proof as an obligation on the contract path', () => {
  const work = fixture();
  assert.deepEqual(bootstrapObligations([work]), [{ key: 'GY-2', workId: 'origin', criterionId: 'AC-1', proof: harnessProof, ...declaration }]);

  const next = touching(['src/herdr/recovery.ts'], { id: 'next', key: 'GY-9', criteria: [{ id: 'AC-1', text: 'Recovery is used', proofs: ['unit:next'] }], evidence: [] });
  assert.deepEqual(inheritedObligations(next, [work, next]).map(obligation => obligation.proof), [harnessProof]);
  assert.deepEqual(requiredProofs(next, [work, next]), ['unit:next', harnessProof]);

  const elsewhere = touching(['src/github.ts'], { id: 'elsewhere', key: 'GY-10', criteria: [{ id: 'AC-1', text: 'Unrelated', proofs: ['unit:elsewhere'] }] });
  assert.deepEqual(inheritedObligations(elsewhere, [work, elsewhere]), [], 'work that does not touch the contract inherits nothing');

  // The item that inherits an obligation cannot defer it a second time.
  const renewing = touching(['src/herdr/recovery.ts'], { id: 'renewing', key: 'GY-11',
    criteria: [{ id: 'AC-1', text: 'Recovery is proven later', proofs: [harnessProof], bootstrap: { ...declaration, declaredBy: 'operator-two' } }] });
  assert.deepEqual(inheritedObligations(renewing, [work, renewing]).map(obligation => obligation.proof), [harnessProof]);
  assert.deepEqual(requiredProofs(renewing, [work, renewing]), [harnessProof], 'a renewed deferral does not escape the inherited obligation');
});

test('unit:bootstrap-policy-model discharges an obligation only from delivered, trusted, complete evidence', () => {
  const work = fixture();
  const delivered = (evidence: Record<string, unknown>[], overrides: Partial<Work> = {}) => fixture({ id: 'later', key: 'GY-12', stage: 'done',
    criteria: [{ id: 'AC-1', text: 'Recovery is proven', proofs: [harnessProof] }], evidence: evidence as unknown as Work['evidence'], ...overrides });

  for (const [label, evidence] of [['untrusted worker assertion', [trusted(harnessProof, { trusted: false })]],
    ['a failing run', [trusted(harnessProof, { result: 'fail' })]],
    ['a skipped run', [trusted(harnessProof, { skipped: 2 })]],
    ['an empty run', [trusted(harnessProof, { executed: 0 })]],
    ['a superseded candidate', [trusted(harnessProof, { sha: 'c'.repeat(40) })]],
    ['a stale policy revision', [trusted(harnessProof, { policyRevision: 1 })]]] as const) {
    const item = delivered([...evidence]);
    assert.equal(deliveredProof(item, harnessProof), false, `${label} must not discharge the obligation`);
    assert.equal(bootstrapObligations([work, item]).length, 1, `${label} must not discharge the obligation`);
  }
  const undelivered = delivered([trusted(harnessProof)], { stage: 'acceptance' });
  assert.equal(bootstrapObligations([work, undelivered]).length, 1, 'an unmerged change does not discharge the obligation');
  const proven = delivered([trusted(harnessProof)]);
  assert.deepEqual(bootstrapObligations([work, proven]), [], 'a delivered change that ran the harness clears the obligation');
  assert.deepEqual(inheritedObligations(touching([contract], { id: 'after', key: 'GY-13', criteria: [{ id: 'AC-1', text: 'x', proofs: ['unit:after'] }] }), [work, proven]), []);
});

test('unit:bootstrap-policy-model scopes a contract to exact paths and directory prefixes', () => {
  assert.equal(pathScopeContains('src/herdr/', contract), true);
  assert.equal(pathScopeContains('src/herdr/*', contract), true);
  assert.equal(pathScopeContains('src/herdr/**', contract), true);
  assert.equal(pathScopeContains(contract, contract), true);
  assert.equal(pathScopeContains(contract, 'src/herdr/'), false, 'a file scope cannot contain a directory scope');
  assert.equal(pathScopeContains('src/herdrx/', contract), false);
  assert.equal(pathScopeContains('src/', 'src/herdr/'), true);
  assert.equal(pathScopesOverlap(contract, 'src/herdr/'), true);
  assert.equal(pathScopesOverlap('src/github.ts', 'src/herdr/'), false);
});

test('unit:bootstrap-policy-model schema accepts an operator declaration and refuses a forged audit trail', () => {
  const parsed = criterionSchema.parse({ id: 'AC-1', text: 'Recovery is proven', proofs: [harnessProof], bootstrap: { reason: 'Introduces the harness', contractPaths: [contract] } });
  assert.deepEqual(parsed.bootstrap, { reason: 'Introduces the harness', contractPaths: [contract] });
  assert.throws(() => criterionSchema.parse({ id: 'AC-1', text: 'x', proofs: [harnessProof], bootstrap: { reason: 'Introduces the harness', contractPaths: [contract], declaredBy: 'implementer' } }), 'a client cannot submit its own declaredBy');
  assert.throws(() => criterionSchema.parse({ id: 'AC-1', text: 'x', proofs: [harnessProof], bootstrap: { reason: '   ', contractPaths: [contract] } }), 'a bootstrap deferral requires a reason');
  assert.throws(() => criterionSchema.parse({ id: 'AC-1', text: 'x', proofs: [harnessProof], bootstrap: { reason: 'Introduces the harness', contractPaths: [] } }), 'a bootstrap deferral requires a contract');
  assert.throws(() => criterionSchema.parse({ id: 'AC-1', text: 'x', proofs: [harnessProof], bootstrap: { reason: 'Introduces the harness', contractPaths: [contract, contract] } }), 'contract paths must be unique');
});

// ---------------------------------------------------------------------------
// integration:bootstrap-policy-gate — the live gates over the store. Since GY-1235 proofs gate
// nothing (CI runs the tests, UAT the e2e); what remains is which proofs an item requires.
// ---------------------------------------------------------------------------

test('integration:bootstrap-policy-gate lands a bootstrap candidate on review and CI, requiring only its remaining proofs', async () => {
  const work = await submitted({ type: 'chore',  title: 'Introduce the recovery harness',
    criteria: [{ id: 'AC-1', text: 'Recovery is proven', proofs: [harnessProof], bootstrap: { reason: 'This candidate introduces the harness the proof needs', contractPaths: [contract] } },
      { id: 'AC-2', text: 'The supervisor stops cleanly', proofs: ['unit:supervisor-stop'] }] });

  const stamped = work.criteria[0].bootstrap!;
  assert.equal(stamped.declaredBy, 'operator', 'the declaration is attributed to the authenticated operator');
  assert.equal(stamped.policyRevision, 1);
  assert.ok(Date.parse(stamped.declaredAt) > 0, 'the declaration carries a server-stamped time');
  assert.deepEqual(stamped.contractPaths, [contract]);

  assert.deepEqual(requiredProofs(work, await all()), ['unit:supervisor-stop', 'e2e:fixture'], 'the deferred proof is not demanded of this candidate; the remaining criterion still is');
  // Deferral waives only its named proof; every other criterion still gates admission.
  assert.deepEqual(work.gates.filter(gate => !gate.passed).flatMap(gate => gate.reasons.map(reason => `${gate.name}: ${reason.replace(/ [0-9a-f]{12}/g, '')}`)),
    ['test: merge writer has not trialled on',
      'acceptance: AC-2: unit:supervisor-stop needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy',
      'acceptance: AC-99: e2e:fixture needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy',
      'merge: merge writer has not pushed'], 'undeferred proofs remain required');

  const proven = await prove(work, 'unit:supervisor-stop');

  assert.deepEqual(bootstrapObligations(await all()).filter(obligation => obligation.workId === work.id),
    [{ key: work.key, workId: work.id, criterionId: 'AC-1', proof: harnessProof, ...stamped }], 'the deferred proof is recorded as an obligation on the contract path');
  assert.ok(obligationLedger(await all()).some(entry => entry.workId === work.id && entry.proof === harnessProof));
  assert.equal(proofPreview(proven, await all(), new Date()).find(row => row.proof === harnessProof)!.status, 'deferred');
  assert.ok(diagnose(proven, await all(), Date.now()).some(entry => entry.kind === 'bootstrap-deferred'));

  const history = await store.events(work.id);
  assert.ok(history.some(event => event.kind === 'create' && event.actor === operator.id
    && JSON.stringify(event.payload.details).includes('This candidate introduces the harness the proof needs')), 'the declaration and its reason are in append-only history');
});

test('integration:bootstrap-policy-gate still refuses a bootstrap candidate without review or CI', async () => {
  const work = await submitted({ type: 'chore',  title: 'Bootstrap without review',
    criteria: [{ id: 'AC-1', text: 'Recovery is proven', proofs: ['integration:noreview-harness'], bootstrap: { reason: 'Introduces the harness', contractPaths: ['src/noreview/engine.ts'] } }] },
  { reviews: [], checks: [{ name: 'test', result: 'failure', appId: 15368 }] });
  assert.deepEqual(requiredProofs(work, await all()), ['e2e:fixture'], 'the harness criterion is deferred; the E2E case still runs');
  assert.equal(work.gates.find(gate => gate.name === 'review')!.passed, false);
  assert.equal(work.gates.find(gate => gate.name === 'test')!.passed, false);
  assert.equal(work.stage, 'review', 'a deferred proof never advances a candidate past review and CI');
});

test('integration:bootstrap-policy-gate refuses to defer an E2E proof whose scenario pin cannot travel', async () => {
  await assert.rejects(engine.execute(operator, 'create', null, { title: 'Defer a scenario proof',
    criteria: [{ id: 'AC-1', text: 'The journey works', proofs: ['e2e:some-journey'], bootstrap: { reason: 'Introduces the harness', contractPaths: ['src/e2e-defer/engine.ts'] } }] }, id()),
  /cannot use bootstrap mode: an E2E proof pins a scenario version/, 'an unregistered scenario pin cannot be smuggled into an obligation');
});

test('integration:bootstrap-policy-gate lets an operator declare and withdraw the deferral through a requirement revision', async () => {
  let work = await engine.execute(operator, 'create', null, { type: 'chore',  title: 'Deferral declared by revision',
    criteria: [{ id: 'AC-1', text: 'Recovery is proven', proofs: ['integration:revised-harness', 'e2e:fixture'] }] }, id());
  const revision = { expectedPolicyRevision: work.policyRevision, reason: 'The harness ships with this change', dependencies: [], exclusiveResources: [],
    criteria: [{ id: 'AC-1', text: 'Recovery is proven', proofs: ['integration:revised-harness'], bootstrap: { reason: 'Introduces the harness', contractPaths: ['src/revised/engine.ts'] } }, { id: 'AC-99', text: 'The served head works', proofs: ['e2e:fixture'] }] };
  work = await engine.execute(operator, 'requirements', work.id, revision, id());
  assert.equal(work.criteria[0].bootstrap!.declaredBy, 'operator');
  assert.equal(work.criteria[0].bootstrap!.policyRevision, 2);
  const declaredAt = work.criteria[0].bootstrap!.declaredAt;

  work = await engine.execute(operator, 'requirements', work.id, { ...revision, expectedPolicyRevision: work.policyRevision, reason: 'Unrelated clarification' }, id());
  assert.equal(work.criteria[0].bootstrap!.declaredAt, declaredAt, 'an unchanged declaration keeps its original attribution');
  assert.equal(work.criteria[0].bootstrap!.policyRevision, 2);

  work = await engine.execute(operator, 'requirements', work.id, { ...revision, expectedPolicyRevision: work.policyRevision, reason: 'The harness exists on main now',
    criteria: [{ id: 'AC-1', text: 'Recovery is proven', proofs: ['integration:revised-harness', 'e2e:fixture'] }] }, id());
  assert.equal(work.criteria[0].bootstrap, undefined, 'withdrawing the deferral restores the ordinary proof requirement');
  assert.deepEqual(bootstrapObligations(await all()).filter(obligation => obligation.workId === work.id), []);
});

// ---------------------------------------------------------------------------
// integration:bootstrap-policy-inheritance — the obligation follows the contract.
// ---------------------------------------------------------------------------

test('integration:bootstrap-policy-inheritance requires the deferred proof of the next change on that contract', async () => {
  const origin = await submitted({ type: 'chore',  title: 'Introduce the inherited harness',
    criteria: [{ id: 'AC-1', text: 'Inheritance is proven', proofs: ['integration:inherit-harness'], bootstrap: { reason: 'Introduces the harness', contractPaths: ['src/inherit/engine.ts'] } }] });
  assert.deepEqual(requiredProofs(origin, await all()), ['e2e:fixture']);

  const heir = await submitted({ type: 'chore',  title: 'Change the same contract',
    criteria: [{ id: 'AC-1', text: 'The change behaves', proofs: ['unit:heir'] }] }, { files: ['src/inherit/engine.ts'] });
  assert.deepEqual(requiredProofs(heir, await all()).slice().sort(), ['e2e:fixture', 'integration:inherit-harness', 'unit:heir'], 'the deferred proof is inherited as a required criterion');
  assert.deepEqual(inheritedObligations(heir, await all()).map(obligation => obligation.proof), ['integration:inherit-harness']);
  assert.ok(diagnose(heir, await all(), Date.now()).some(entry => entry.kind === 'bootstrap-obligation'));
  assert.equal(proofPreview(heir, await all(), new Date()).some(row => row.proof === 'integration:inherit-harness'), true, 'the inherited proof is previewed beside the item’s own');

  const unrelated = await submitted({ type: 'chore',  title: 'Touch a different file',
    criteria: [{ id: 'AC-1', text: 'The change behaves', proofs: ['unit:unrelated'] }] }, { files: ['src/unrelated.ts'] });
  assert.deepEqual(inheritedObligations(unrelated, await all()), [], 'work outside the contract inherits nothing');
});

test('integration:bootstrap-policy-inheritance refuses a second deferral of an inherited obligation', async () => {
  await submitted({ type: 'chore',  title: 'Introduce the renewable harness',
    criteria: [{ id: 'AC-1', text: 'Renewal is proven', proofs: ['integration:renew-harness'], bootstrap: { reason: 'Introduces the harness', contractPaths: ['src/renew/engine.ts'] } }] });
  await assert.rejects(engine.execute(operator, 'create', null, { type: 'chore',  title: 'Defer the inherited proof again',
    criteria: [{ id: 'AC-1', text: 'Renewal is proven later', proofs: ['integration:renew-harness'], bootstrap: { reason: 'Still inconvenient', contractPaths: ['src/renew/engine.ts'] } }, { id: 'AC-99', text: 'The served head works', proofs: ['e2e:fixture'] }] }, id()),
  /is already a bootstrap obligation inherited from/, 'a deferral cannot be renewed by the change that inherits it');

  let heir = await engine.execute(operator, 'create', null, { type: 'chore',  title: 'Inherit the renewable harness',
    criteria: [{ id: 'AC-1', text: 'Renewal is proven later', proofs: ['integration:renew-harness', 'e2e:fixture'] }] }, id());
  await assert.rejects(engine.execute(operator, 'requirements', heir.id, { expectedPolicyRevision: heir.policyRevision, reason: 'Defer it once more', dependencies: [], exclusiveResources: [],
    criteria: [{ id: 'AC-1', text: 'Renewal is proven later', proofs: ['integration:renew-harness'], bootstrap: { reason: 'Still inconvenient', contractPaths: ['src/renew/engine.ts'] } }, { id: 'AC-99', text: 'The served head works', proofs: ['e2e:fixture'] }] }, id()),
  /is already a bootstrap obligation inherited from/, 'a requirement revision cannot renew an inherited deferral either');
  heir = await current(heir.id);
  assert.equal(heir.criteria[0].bootstrap, undefined, 'the refused revision left the requirements unchanged');
});

test('integration:bootstrap-policy-inheritance clears the obligation once a delivered change proves it', async () => {
  const origin = await submitted({ type: 'chore',  title: 'Introduce the dischargeable harness',
    criteria: [{ id: 'AC-1', text: 'Discharge is proven', proofs: ['integration:discharge-harness'], bootstrap: { reason: 'Introduces the harness', contractPaths: ['src/discharge/engine.ts'] } }] });
  const heir = await submitted({ type: 'chore',  title: 'Prove the dischargeable harness',
    criteria: [{ id: 'AC-1', text: 'The change behaves', proofs: ['unit:discharge-heir'] }] }, { files: ['src/discharge/engine.ts'] });
  await prove(heir, 'unit:discharge-heir');
  await prove(heir, 'integration:discharge-harness');
  assert.equal(bootstrapObligations(await all()).filter(obligation => obligation.workId === origin.id).length, 1, 'an unmerged proof leaves the obligation standing');

  await store.pool.query("UPDATE work_items SET document=jsonb_set(document,'{stage}','\"done\"') WHERE id=$1", [heir.id]);
  assert.deepEqual(bootstrapObligations(await all()).filter(obligation => obligation.workId === origin.id), [], 'delivering the proof discharges the obligation');
  const after = await submitted({ type: 'chore',  title: 'Touch the discharged contract',
    criteria: [{ id: 'AC-1', text: 'The change behaves', proofs: ['unit:discharge-after'] }] }, { files: ['src/discharge/engine.ts'] });
  assert.deepEqual(inheritedObligations(after, await all()), [], 'later work does not inherit a discharged obligation');
});

// ---------------------------------------------------------------------------
// Delivery. The merge writer merges a candidate once its gates pass; its reconciled record delivers it
// iff the record before the merge cutoff passed every gate. A deferred proof has no evidence
// by design and must not read as an unauthorized merge.
// ---------------------------------------------------------------------------

/** The merge writer's trial, push and reconcile of a candidate every other gate passed (GY-2010). */
async function deliver(work: Work) {
  await prove(work, 'e2e:fixture');
  const ready = await current(work.id);
  assert.deepEqual(ready.gates.filter(gate => !gate.passed && gate.reasons.some(reason => !reason.startsWith('merge writer has not'))).map(gate => gate.name), [], 'the candidate must pass every other gate before delivery');
  await delay(5);
  const mergedAt = ((await store.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date).toISOString();
  await delay(5);
  return deliverThroughLedger(engine, work.id, 'e'.repeat(40), mergedAt);
}

test('integration:bootstrap-policy-gate delivers a bootstrap candidate whose deferred proof has no evidence', async () => {
  const work = await submitted({ type: 'chore',  title: 'Deliver the deferring change',
    criteria: [{ id: 'AC-1', text: 'The harness proves itself later', proofs: ['integration:deliver-harness'], bootstrap: { reason: 'Introduces the harness', contractPaths: ['src/deliver/engine.ts'] } },
      { id: 'AC-2', text: 'The change behaves', proofs: ['unit:deliver'] }] });
  await prove(work, 'unit:deliver');

  const delivered = await deliver(work);
  assert.equal(delivered.stage, 'done', 'a deferred proof has no evidence by design and must not read as an unauthorized merge');
  assert.deepEqual(delivered.violations, []);
  assert.ok(delivered.delivery?.authorizationRevision, 'the delivery records the revision that authorized it');
  assert.deepEqual(bootstrapObligations(await all()).filter(obligation => obligation.workId === work.id).map(obligation => obligation.proof),
    ['integration:deliver-harness'], 'delivering the deferral leaves the obligation standing for the next change on the contract');
});

// ---------------------------------------------------------------------------
// integration:bootstrap-policy-authority — who may declare the mode.
// ---------------------------------------------------------------------------

const bootstrapCriteria = (slug: string, reason = 'Introduces the harness') =>
  [{ id: 'AC-1', text: 'Authority is proven', proofs: [`integration:${slug}-harness`], bootstrap: { reason, contractPaths: [`src/${slug}/engine.ts`] } }, { id: 'AC-99', text: 'The served head works', proofs: ['e2e:fixture'] }];
const agent = (capabilities: string[]): Principal => ({ id: 'planner', role: 'operator-agent', capabilities: capabilities as Principal['capabilities'], scope: { repositories: ['owner/project'], workItems: ['*'] } });

test('integration:bootstrap-policy-authority keeps bootstrap mode away from workers', async () => {
  const input = { type: 'chore', title: 'Worker declares bootstrap', criteria: bootstrapCriteria('worker-authority') };
  await assert.rejects(engine.execute(worker, 'create', null, input, id()), /Operator permission required/, 'a worker cannot create work in bootstrap mode');

  const work = await submitted({ type: 'chore',  title: 'Worker revises into bootstrap',
    criteria: [{ id: 'AC-1', text: 'Authority is proven', proofs: ['integration:worker-authority-harness', 'e2e:fixture'] }] });
  await assert.rejects(engine.execute(worker, 'requirements', work.id, { expectedPolicyRevision: work.policyRevision, reason: 'Defer my own proof', dependencies: [], exclusiveResources: [], criteria: bootstrapCriteria('worker-authority') }, id()),
    /Operator permission required/, 'a worker cannot revise its own criteria into bootstrap mode');
  assert.equal((await current(work.id)).criteria[0].bootstrap, undefined);
  assert.deepEqual(requiredProofs(await current(work.id), await all()), ['integration:worker-authority-harness', 'e2e:fixture'], 'the worker’s own proof requirement stands');
});

test('integration:bootstrap-policy-authority requires the explicit policy:bootstrap capability of an operator agent', async () => {
  const input = { type: 'chore', title: 'Agent declares bootstrap', description: '', criteria: bootstrapCriteria('agent-authority'), reason: 'Harness ships with this change', policy: { checks: ['test'], review: true } };
  await assert.rejects(engine.execute(agent(['policy:requirements']), 'create', null, input, id()),
    /Capability policy:bootstrap is required/, 'policy:requirements alone does not authorize a deferral');

  const declared = await engine.execute(agent(['policy:bootstrap']), 'create', null, input, id());
  assert.equal(declared.criteria[0].bootstrap!.declaredBy, 'planner', 'the declaration is attributed to the operator agent, not the request');

  // An agent may still add requirements without the capability, and may withdraw a deferral.
  let work = await engine.execute(operator, 'create', null, { type: 'chore',  title: 'Agent revises a deferral', criteria: bootstrapCriteria('revised-authority') }, id());
  const revision = { expectedPolicyRevision: work.policyRevision, reason: 'Scope clarified', dependencies: [], exclusiveResources: [] };
  await assert.rejects(engine.execute(agent(['policy:requirements']), 'requirements', work.id, { ...revision,
    criteria: bootstrapCriteria('revised-authority', 'A different excuse') }, id()),
  /Capability policy:bootstrap is required/, 'changing a declaration needs the capability');
  work = await engine.execute(agent(['policy:requirements']), 'requirements', work.id, { ...revision, criteria: bootstrapCriteria('revised-authority') }, id());
  assert.equal(work.criteria[0].bootstrap!.declaredBy, 'operator', 'carrying an unchanged declaration forward preserves its original author');
  work = await engine.execute(agent(['policy:requirements']), 'requirements', work.id, { ...revision, expectedPolicyRevision: work.policyRevision,
    criteria: [{ id: 'AC-1', text: 'Authority is proven', proofs: ['integration:revised-authority-harness', 'e2e:fixture'] }] }, id());
  assert.equal(work.criteria[0].bootstrap, undefined, 'withdrawing a deferral strengthens the gate and needs no extra capability');
});

test('integration:bootstrap-policy-authority refuses a declaration outside the agent’s repository scope', async () => {
  const outside = { ...agent(['policy:bootstrap']), scope: { repositories: ['other/project'], workItems: ['*'] } };
  await assert.rejects(engine.execute(outside, 'create', null, { type: 'chore', title: 'Out of scope', description: '', criteria: bootstrapCriteria('scoped-authority'), reason: 'Harness ships with this change', policy: { checks: ['test'], review: true } }, id()),
    /outside this operator-agent scope/);
});

// ---------------------------------------------------------------------------
// manual:bootstrap-policy-docs-ui — the operator-facing explanation must exist.
// ---------------------------------------------------------------------------

test('manual:bootstrap-policy-docs-ui documents the mode and its audit trail for operators', async () => {
  const dashboard = await readFile(new URL('../web/pages/work-details.tsx', import.meta.url), 'utf8');
  assert.match(dashboard, /Bootstrap obligations/, 'the dashboard lists the outstanding obligations');
  assert.match(dashboard, /ac\.bootstrap\.declaredBy/, 'the dashboard names who declared a deferral and when');
  const editor = await readFile(new URL('../web/requirements.tsx', import.meta.url), 'utf8');
  assert.match(editor, /Bootstrap contract paths/, 'an operator can declare the contract from the dashboard');
});
