import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import type { Observation, Principal, Work } from '../src/model.js';
import { caseResult, flakiness, scenarioOf, type ScenarioRun } from '../src/model/test-cases.js';

import { defaultRepositoryPolicy } from '../src/model/repository-policy.js';
import { setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { api } from './helpers/api.js';
// GY-2965: the fixtures create items carrying e2e: proofs, so this process declares the serve the trial would use.
setRepositoryPolicy({ ...defaultRepositoryPolicy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
// Time-bomb allowance (GY-1694): artifact createdAt 2026-09-01 is provenance fixture nothing dates against the clock; new Date()/Date.now() stamp live observations and set request deadlines relative to the wall clock.

// GY-162: the test-case repository. A case is a versioned scenario; each trusted run of it is
// appended to its history, bound to the commit and the run that produced it; a builder cannot
// record one. Read through the same HTTP API the Tests page reads.
const operator: Principal = { id: 'operator', role: 'admin' };
const worker: Principal = { id: 'implementer', role: 'worker' };
const producer: Principal = { id: 'e2e-producer', role: 'producer', proofs: ['e2e:*'] };
const runner: Principal = { id: 'runner', role: 'worker' };
const collector: Principal = { id: 'collector', role: 'producer', proofs: ['e2e:*'] };
const builder: Principal = { id: 'builder', role: 'producer' };
const principals = [operator, worker, producer, runner, collector, builder];
const tokens = new Map(principals.map(p => [p.id, `${p.id}-${'t'.repeat(32)}`]));
const head = 'c'.repeat(40), base = 'd'.repeat(40), repository = 'owner/project';

let store: Store, engine: Engine, url: string;
let pullRequest = 300, cases = 0;

useTestStore('test-case-repository', { repository: repository, credentials: principals.map(p => ({ ...p, token: tokens.get(p.id)! })) }, ctx => { ({ store, engine, url } = ctx); });

const call = (path: string, actor: Principal, data?: unknown, key?: string) => api(url, tokens.get(actor.id)!, path, { body: data, key });
async function defineCase(id = `booking-sms-${++cases}`) {
  const defined = await call('scenarios', operator, { id, title: `Booking ${id} sends an SMS`, purpose: 'A confirmed booking texts the customer', steps: ['Book'], expected: ['An SMS arrives'], environment: 'staging', runner: 'Playwright', testPath: `tests/e2e/${id}.spec.ts` });
  assert.equal(defined.status, 200, JSON.stringify(defined.body));
  return id;
}
/** A submitted item requiring `e2e:<id>`, whose candidate the control plane has observed at `sha`. */
async function linkedItem(id: string, sha = head, files: string[] = ['src/booking.ts']) {
  let work = await lifecycle(engine, operator, { title: `Ship ${id}`, criteria: [{ id: 'AC-1', text: 'Bookings text the customer', proofs: [`e2e:${id}`] }] }, { claim: worker, submit: { pr: ++pullRequest } });
  const observation: Observation = { clockOffset: { min: 0, max: 0 }, candidate: { sha, baseSha: base, pr: work.submission!.pr, branch: work.workspaces.at(-1)!.branch, author: 'implementer' },
    checks: [], reviews: [], protected: true, mergeable: true, merged: false, mergeSha: null, files, scopeFiles: [], at: new Date().toISOString() };
  return engine.observe(work.id, work.revision, observation);
}
const provenance = (runId: string, runAttempt = 1) => ({ provider: 'github-actions', repository, workflowCommit: 'e'.repeat(40), runId, runAttempt,
  artifact: { id: 1, name: 'playwright-report', digest: `sha256:${'f'.repeat(64)}`, url: `https://github.com/${repository}/actions/runs/${runId}/artifacts/1`, createdAt: '2026-09-01T00:00:00.000Z' } });
const run = (work: Work, overrides: Record<string, unknown> = {}) => ({ proof: work.criteria[0].proofs[0], sha: work.candidate!.sha, baseSha: work.candidate!.baseSha, policyRevision: work.policyRevision,
  result: 'pass', executed: 4, skipped: 0, scenarioRevision: work.scenarioRequirements[0].revision, environment: work.scenarioRequirements[0].environment,
  exercise: { behaviour: 'the SMS send on confirmation', result: 'fail', executed: 4 }, ...overrides });
const summary = async (id: string) => (await call('tests', operator)).body.cases.find((entry: { id: string }) => entry.id === id);
const history = async (id: string, query = '') => call(`tests/${id}/runs${query}`, operator);

test('unit:test-case-repository — a test case is stored with a stable id, title, covered behaviour and the work items that link it', async () => {
  const id = await defineCase();
  const work = await linkedItem(id);
  const entry = await summary(id);
  assert.equal(entry.id, id); assert.equal(entry.title, `Booking ${id} sends an SMS`);
  const link = { id: work.id, key: work.key, title: work.title, stage: work.stage, criteria: [{ id: 'AC-1', text: 'Bookings text the customer' }] };
  assert.deepEqual((await history(id)).body, { purpose: 'A confirmed booking texts the customer', links: [link], runs: [], next: null }, 'the list carries no run; what the case checks, and the item and criterion that need it, are read with its runs');
  assert.equal(entry.revision, 1); assert.equal(entry.changed.by, operator.id);
  // GY-5617: the list names the item by key, its id and stage in the list's items; its title and criterion's words come with the opened case above.
  assert.deepEqual([entry.links, (await call('tests', operator)).body.items[work.key]], [[work.key], { id: work.id, stage: work.stage }], 'the criterion that names e2e:ID links the case to its item');
  assert.equal(entry.latest, null); assert.equal(entry.runs, 0);
  // The id is stable: a new revision keeps it, and the case reads as last changed by that revision.
  const revised = await call('scenarios', operator, { id, title: 'Booking texts the customer', purpose: 'Revised behaviour', steps: ['Book'], expected: ['An SMS arrives'], environment: 'staging', runner: 'Playwright', testPath: `tests/e2e/${id}.spec.ts`, expectedRevision: 1 });
  assert.equal(revised.status, 200);
  const after = await summary(id);
  assert.equal(after.revision, 2); assert.equal(after.title, 'Booking texts the customer'); assert.equal(after.links[0], work.key);
  assert.equal(scenarioOf('e2e:deploy-smoke'), null, 'post-deployment smoke is a delivery check, not a test case');
});

test('unit:test-case-repository — each trusted run records pass, fail or skipped bound to its exact commit and run, appended to history once', async () => {
  const id = await defineCase();
  const work = await linkedItem(id);
  const key = randomUUID();
  const passed = await call(`work/${work.id}/evidence`, producer, run(work, { provenance: provenance('7001') }), key);
  assert.equal(passed.status, 200, JSON.stringify(passed.body)); assert.equal(passed.body.evidence.at(-1).trusted, true);
  // The same request retried, and the same run published again under a new key, are one history row.
  assert.equal((await call(`work/${work.id}/evidence`, producer, run(work, { provenance: provenance('7001') }), key)).status, 200);
  assert.equal((await call(`work/${work.id}/evidence`, producer, run(work, { provenance: provenance('7001') }))).status, 200);
  assert.equal((await call(`work/${work.id}/evidence`, producer, run(work, { result: 'fail', provenance: provenance('7001', 2) }))).status, 200);
  assert.equal((await call(`work/${work.id}/evidence`, producer, run(work, { executed: 3, skipped: 1 }))).status, 200);
  const { body } = await history(id);
  assert.deepEqual(body.runs.map((entry: ScenarioRun) => entry.result), ['skipped', 'fail', 'pass'], 'newest first; a skip is its own result, never a pass');
  const [skipped, failed, first] = body.runs as ScenarioRun[];
  for (const entry of body.runs as ScenarioRun[]) {
    assert.equal(entry.sha, head); assert.equal(entry.baseSha, base); assert.equal(entry.pr, work.candidate!.pr); assert.equal(entry.workKey, work.key);
    assert.equal(entry.scenarioRevision, 1); assert.equal(entry.environment, 'staging'); assert.equal(entry.producer, producer.id);
  }
  assert.deepEqual(first.run, { kind: 'github-actions', id: '7001', attempt: 1, url: `https://github.com/${repository}/actions/runs/7001/artifacts/1` });
  assert.deepEqual([failed.run.id, failed.run.attempt], ['7001', 2], 'a re-run attempt is a run of its own');
  assert.equal(skipped.run.kind, 'producer'); assert.equal(skipped.run.id, skipped.evidenceId, 'a producer session run is identified by the record it wrote');
  // History is append-only.
  await assert.rejects(store.pool.query('UPDATE scenario_runs SET document = document WHERE scenario=$1', [id]), /append-only/);
  await assert.rejects(store.pool.query('DELETE FROM scenario_runs WHERE scenario=$1', [id]), /append-only/);
  const entry = await summary(id);
  assert.equal(entry.latest.result, 'skipped'); assert.equal(entry.runs, 3); assert.equal(entry.failures, 1); assert.deepEqual(entry.lastFailure, { at: failed.at, sha: failed.sha });
  assert.equal(entry.flaky, true); assert.match(entry.flakyReason, new RegExp(`passed and failed on commit ${head.slice(0, 8)}`));
  assert.equal(caseResult({ result: 'pass', executed: 0, skipped: 0 }), 'skipped', 'a run that executed nothing did not pass');
});

test('unit:test-case-repository — a worker principal cannot record results: its own assertions, and untrusted passes, never become runs', async () => {
  const id = await defineCase();
  const work = await linkedItem(id);
  const asserted = await call(`work/${work.id}/evidence`, worker, run(work));
  assert.equal(asserted.status, 200); assert.equal(asserted.body.evidence.at(-1).trusted, false, 'a worker records only its own untrusted assertion');
  const failing = await call(`work/${work.id}/evidence`, worker, run(work, { result: 'fail' }));
  assert.equal(failing.body.evidence.at(-1).trusted, false);
  // A granted producer's pass that never exercised its criterion is untrusted too, so not a run.
  const unexercised = await call(`work/${work.id}/evidence`, producer, run(work, { exercise: undefined }));
  assert.equal(unexercised.body.evidence.at(-1).trusted, false);
  assert.deepEqual((await history(id)).body.runs, []);
  const entry = await summary(id);
  assert.equal(entry.latest, null); assert.equal(entry.runs, 0);
  // There is no write route for runs: only the evidence command and the validation collector append them.
  assert.equal((await call('tests', worker, { scenario: id, result: 'pass' })).status, 404);
  assert.equal((await call(`tests/${id}/runs`, worker, { result: 'pass' })).status, 404);
  assert.equal((await store.pool.query('SELECT count(*) AS n FROM scenario_runs WHERE scenario=$1', [id])).rows[0].n, '0');
});

test('unit:test-case-repository — revoked evidence stays in history as withdrawn and never decides the latest result; history pages by sequence', async () => {
  const id = await defineCase();
  const work = await linkedItem(id);
  await call(`work/${work.id}/evidence`, producer, run(work, { provenance: provenance('8001') }));
  await call(`work/${work.id}/evidence`, producer, run(work, { result: 'fail', provenance: provenance('8002') }));
  const revoked = await call(`work/${work.id}/revoke`, producer, { proof: `e2e:${id}`, sha: head, baseSha: base, policyRevision: work.policyRevision, reason: 'The staging target was misconfigured' });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  const entry = await summary(id);
  assert.equal(entry.runs, 2); assert.equal(entry.latest, null, 'every run on this head was withdrawn');
  assert.equal(entry.failures, 0); assert.equal(entry.flaky, false);
  assert.ok((await history(id)).body.runs.every((row: ScenarioRun) => row.withdrawn), 'the runs a case opened reads stay, each marked withdrawn');
  const page = await history(id, '?limit=1');
  assert.equal(page.body.runs.length, 1); assert.equal(page.body.runs[0].result, 'fail');
  const next = await history(id, `?limit=1&before=${page.body.next}`);
  assert.deepEqual(next.body.runs.map((row: ScenarioRun) => row.result), ['pass']); assert.equal(next.body.next, null);
  assert.equal((await history(id, '?before=abc')).status, 400);
  assert.equal((await history(id, '?limit=500')).status, 400);
});

test('unit:test-case-repository — flaky means a pass and a fail on one commit, or two or more changes in the last 20 runs; skips count as neither', () => {
  const at = (sha: string, result: ScenarioRun['result'], seq: number) => ({ seq, sha, result } as ScenarioRun);
  assert.deepEqual(flakiness([at('a', 'pass', 3), at('b', 'pass', 2), at('c', 'fail', 1)]), { flaky: false, reason: null });
  assert.equal(flakiness([at('a', 'pass', 3), at('b', 'fail', 2), at('c', 'pass', 1)]).flaky, true);
  assert.match(flakiness([at('a', 'pass', 3), at('b', 'fail', 2), at('c', 'pass', 1)]).reason!, /changed 2 times in its last 3 runs/);
  assert.equal(flakiness([at('a', 'pass', 3), at('b', 'skipped', 2), at('c', 'pass', 1)]).flaky, false, 'a skip is not a change');
  assert.equal(flakiness([at('a', 'fail', 2), at('a', 'pass', 1)]).flaky, true, 'a re-run flip on one commit');
  const old = [...Array.from({ length: 20 }, (_, i) => at(`s${i}`, 'pass', 100 - i)), at('x', 'fail', 50), at('y', 'pass', 49)];
  assert.equal(flakiness(old).flaky, false, 'changes older than the window are not counted');
});
