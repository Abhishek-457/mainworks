import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { defineScenario, recordCaseRun } from '../src/scenarios.js';
import { defaultRepositoryPolicy } from '../src/model/repository-policy.js';
import { setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import type { Observation } from '../src/model.js';
import { listen } from '../tests/helpers/http-server.js';
import { lifecycle } from '../tests/helpers/work-lifecycle.js';
import { listItem, listItems } from '../tests/helpers/tests-list-items.js';
import { createHash, randomUUID } from 'node:crypto';

// The revoked-run item below carries an e2e: proof, so this process declares the serve a head would use.
setRepositoryPolicy({ ...defaultRepositoryPolicy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-5366: a control plane over the test ledger a live install builds up: 600 repository cases, each
// with its last 20 runs, every run carrying the last 20 lines of each Playwright step's output as
// the e2e runner records them (src/e2e/runner.ts). Every fifth run is a served release's, the rest
// the batch gate's (GY-5617), so each case has a Served cell in the matrix. Written through the same
// calls the run routes make, so /api/tests serves this ledger exactly as it serves a live one.
const [database] = process.argv.slice(2);
const cases = 600, runs = 20;
const store = new Store(database!); await store.init();
const engine = new Engine(store, 120, 'owner/project');
const owner = { id: 'operator', role: 'admin' as const }, gate = { id: 'mainworks-merge-writer', role: 'coordinator' as const };
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const line = (id: string, n: number) => `  ✓  ${n} [chromium] › browser-tests/${id}.spec.ts:${40 + n}:3 › e2e:${id} — the page reads its seeded items and fits at 390 px (${(n % 9) + 1}.${n % 10}s)`;
const ids = Array.from({ length: cases }, (_, i) => `ledger-case-${String(i).padStart(3, '0')}`);
await Promise.all(ids.map(id => defineScenario(store, owner, { id, title: `Ledger case ${id.slice(-3)} reads its page`, purpose: 'A seeded repository case.', setup: [], steps: ['open the page'], expected: ['the page reads'],
  environment: 'any', runner: 'mainworks-e2e', testPath: `e2e/cases/${id}.json`, tags: ['dashboard'], required: false, expectedRevision: 0 }, `ledger-${id}`)));
for (let run = 0; run < runs; run++) {
  await Promise.all(ids.map((id, index) => {
    const failed = (index + run) % 17 === 0;
    const steps = Array.from({ length: 1 + index % 3 }, (_, step) => ({ index: step, name: `run browser-tests/${id}.spec.ts part ${step + 1}`, kind: 'command' as const,
      outcome: failed && step === 0 ? 'fail' as const : 'pass' as const, output: Array.from({ length: 20 }, (_, n) => line(id, n + step * 20)) }));
    return recordCaseRun(store, gate, id, { revision: 1, runId: `gate-${run}-${id}`, baseUrl: 'http://127.0.0.1:4400', sha: sha(`${run}`), environment: run % 5 === 0 ? 'production' : 'batch-gate', durationMs: 42_000, outcome: failed ? 'fail' : 'pass',
      executed: steps.length, failingStep: failed ? { index: 0, name: steps[0]!.name, reason: 'expected the page to read its items' } : null, steps }, undefined, 'owner/project');
  }));
}
// GY-5617: the last case also has two runs whose evidence was then revoked, as a live ledger has. They stay in its runs,
// marked withdrawn, and decide no result: an item's trusted evidence records them and its revocation withdraws them.
const revokedCase = ids.at(-1)!, head = sha('head'), base = sha('base');
const builder = { id: 'ledger-builder', role: 'worker' as const }, producer = { id: 'ledger-producer', role: 'producer' as const, proofs: ['e2e:*'] };
let item = await lifecycle(engine, owner, { title: 'Ship the revoked run', criteria: [{ id: 'AC-1', text: 'The page reads', proofs: [`e2e:${revokedCase}`] }] }, { claim: builder, submit: { pr: 990_001 } });
item = await engine.observe(item.id, item.revision, { clockOffset: { min: 0, max: 0 }, candidate: { sha: head, baseSha: base, pr: 990_001, branch: item.workspaces.at(-1)!.branch, author: builder.id },
  checks: [], reviews: [], protected: true, mergeable: true, merged: false, mergeSha: null, files: ['src/app.ts'], scopeFiles: [], at: new Date().toISOString() } as Observation);
for (const result of ['pass', 'fail'] as const) item = await engine.execute(producer, 'evidence', item.id, { proof: `e2e:${revokedCase}`, sha: head, baseSha: base, policyRevision: item.policyRevision, result, executed: 4, skipped: 0,
  scenarioRevision: item.scenarioRequirements[0]!.revision, environment: item.scenarioRequirements[0]!.environment, exercise: { behaviour: 'the page reading its items', result: 'fail', executed: 4 } }, randomUUID());
await engine.execute(producer, 'revoke', item.id, { proof: `e2e:${revokedCase}`, sha: head, baseSha: base, policyRevision: item.policyRevision, reason: 'The staging target was misconfigured' }, randomUUID());

// GY-5617: the items a live install's list names: 580 name the smoke-like first case, 753 the second, each one more, and
// 1,222 carry a manual proof; filed through the create command, as the owner files them.
for (let n = 0; n < listItems; n += 50) await Promise.all(Array.from({ length: Math.min(50, listItems - n) }, (_, at) => engine.execute(owner, 'create', null, listItem(ids, n + at), `ledger-item-${n + at}`)));

const { url, close } = await listen(server(engine, [{ id: 'operator', role: 'admin', sessionKind: 'human', token: 'tests-ledger-operator' }]));
process.send!({ url });
process.on('message', () => { void close().then(() => store.close()).finally(() => process.exit(0)); });
