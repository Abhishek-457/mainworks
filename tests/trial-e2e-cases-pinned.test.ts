import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';
import { defaultRepositoryPolicy } from '../src/model/repository-policy.js';
import { setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { keepGoingVariable } from '../src/e2e/runner.js';
import { runTrialE2eCases } from '../src/merge-writer/e2e-trial.js';
import { linkedCases } from '../src/model/test-cases.js';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { api } from './helpers/api.js';

// GY-5681: tests/trial-e2e-cases.test.ts failed on main with 400 "Unrecognized key: failedSteps". Since GY-5608 every
// failing case a trial runs carries `failedSteps`, each with the test files it runs, and a trial's e2e results are posted
// as produced. The merge record still refused that key, so the record of a head a failing step refused was refused too.
// The trial's own answer for a failing case is posted through the route the merge writer posts through.

const operator: Principal = { id: 'operator', role: 'admin' };
const worker: Principal = { id: 'implementer', role: 'worker' };
const coordinator: Principal = { id: 'coordinator', role: 'coordinator' };
const principals = [operator, worker, coordinator];
const tokens = new Map(principals.map(entry => [entry.id, `${entry.id}-${'t'.repeat(32)}`]));

let store: Store, engine: Engine, url: string;
useTestStore('trial-e2e-cases-pinned', { credentials: principals.map(entry => ({ ...entry, token: tokens.get(entry.id)! })) }, async ctx => {
  setRepositoryPolicy({ ...defaultRepositoryPolicy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  ({ store, engine, url } = ctx);
});

test('unit:trial-e2e-cases-pinned — the merge record accepts a failing case\'s failing steps as the trial produced them', async () => {
  // A head whose case fails twice: an answer that says the wrong thing, and a command step that runs a failing test file.
  const checkout = await temporaryDirectory('trial-e2e-failing-steps');
  const put = (path: string, content: string) => { mkdirSync(dirname(join(checkout, path)), { recursive: true }); writeFileSync(join(checkout, path), content); };
  put('mainworks.json', JSON.stringify({ delivery: { mode: 'local', applications: [{ id: 'site', kind: 'static', directory: 'site', build: null }] } }));
  put('site/data.json', JSON.stringify({ message: 'served' }));
  put('tests/broken.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('broken', () => assert.equal(1, 2));\n");
  put('e2e/cases/failing-steps.json', JSON.stringify({ id: 'failing-steps', title: 'A case with two failing steps', target: 'any', required: false, steps: [
    { kind: 'http', method: 'GET', path: '/data.json', status: 200, expect: [{ path: 'message', equals: 'never said' }] },
    { kind: 'command', run: 'node --test tests/broken.test.mjs' },
  ] }));
  const results = await runTrialE2eCases({
    worktree: checkout, mergeSha: 'a'.repeat(40), proofs: ['e2e:failing-steps'],
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, [keepGoingVariable]: '1' }, scratch: checkout, budgetMs: 60_000,
    holds: async path => existsSync(join(checkout, path)), log: () => {},
  });
  assert.deepEqual(results.map(entry => [entry.proof, entry.executed, entry.failed]), [['e2e:failing-steps', 1, 1]], JSON.stringify(results));
  // A run that keeps going names each failing step with the test files it runs; a step that runs none names none.
  const failingSteps = [{ index: 0, name: 'GET /data.json', files: [] }, { index: 1, name: 'run node --test tests/broken.test.mjs', files: ['tests/broken.test.mjs'] }];
  assert.deepEqual(results[0]!.failedSteps, failingSteps, JSON.stringify(results[0]));

  // The trial's record of that head, its e2e results exactly as the trial produced them.
  const head = 'b'.repeat(40), base = 'c'.repeat(40), mergeSha = 'd'.repeat(40);
  const call = (path: string, actor: Principal, data: unknown) => api(url, tokens.get(actor.id)!, path, { body: data });
  let work = await lifecycle(engine, operator, { title: 'A case with two failing steps passes', criteria: [{ id: 'AC-1', text: 'A case with two failing steps passes', proofs: ['e2e:failing-steps'] }] }, { claim: worker, submit: {} });
  work = await engine.observe(work.id, work.revision, itemObservation(work, head, base, { source: 'control-plane' } as never));
  const intent = await call(`work/${work.id}/merge-record`, coordinator, { kind: 'intent', head, baseTip: base, mergeSha, risk: 'normal', at: new Date().toISOString() });
  assert.equal(intent.status, 200, JSON.stringify(intent.body));
  const record = { kind: 'trial', head, baseTip: base, mergeSha, outcome: 'verdict', build: 'pass',
    tests: { passed: 0, failed: [], files: 0 }, files: [], proofs: { 'e2e:failing-steps': { executed: 1, failed: 1 } }, durationMs: 1, attempts: [], e2e: results };
  const recorded = await call(`work/${work.id}/merge-record`, coordinator, record);
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));

  // The record keeps every failing step with its files, and the item shows the case failed on its head.
  const stored = (await store.pool.query(`SELECT payload FROM events WHERE work_id=$1 AND kind='merge.trial'`, [work.id])).rows as { payload: { e2e: { failedSteps: unknown }[] } }[];
  assert.deepEqual(stored.map(row => row.payload.e2e[0]!.failedSteps), [failingSteps]);
  work = (await store.list()).find(entry => entry.id === work.id)!;
  assert.equal(linkedCases(work, null, new Date()).linked[0]!.head, 'fail');

  // Only a failing step's real shape is accepted: files that are not a list are still refused.
  const malformed = await call(`work/${work.id}/merge-record`, coordinator, { ...record, e2e: [{ ...results[0]!, failedSteps: [{ index: 1, name: 'run node --test tests/broken.test.mjs', files: 'tests/broken.test.mjs' }] }] });
  assert.equal(malformed.status, 400, JSON.stringify(malformed.body));
});
