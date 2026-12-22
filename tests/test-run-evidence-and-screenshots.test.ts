import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { listen } from './helpers/http-server.js';
import { api } from './helpers/api.js';
import { localRequest } from './helpers/local-request.js';
import type { Principal } from '../src/model.js';
import type { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { caseDirectory, loadCases, syncCases } from '../src/e2e/case.js';
import { recordRuns, runCases } from '../src/e2e/runner.js';
import { runScreenshotsMax, trialScreenshotBytesMax, runTrialE2eGroup } from '../src/merge-writer/e2e-trial.js';
import { commandApplication } from '../src/merge-writer/serve-head.js';
import { recordGateE2eRuns } from '../src/daemon/catalog-shards.js';

// GY-4732: Tests page shows screenshots and step evidence for completed test runs.
// Verifies storing and reading per-step evidence and captured PNG screenshots across e2e record,
// merge trial, and batch gate runs (each written by its own producer); verifies
// GET /api/tests/runs/:runId/screenshots/:name returns 200 image/png, 404 for unknown run/name and
// for a PNG past its retention, 401 when unauthenticated, and GET /api/tests stays lean: it carries no
// run (GY-5617), so each run's steps and screenshots are read with its case's runs (tests/ID/runs).

const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'coordinator', role: 'coordinator' };
const worker: Principal = { id: 'worker-1', role: 'worker' };
const tokens = new Map([
  [operator.id, `operator-${'a'.repeat(32)}`],
  [coordinator.id, `coordinator-${'b'.repeat(32)}`],
  [worker.id, `worker-${'c'.repeat(32)}`],
]);
const credentials = [
  { ...operator, token: tokens.get(operator.id)! },
  { ...coordinator, token: tokens.get(coordinator.id)! },
  { ...worker, token: tokens.get(worker.id)! },
];

let url: string, engine: Engine;
useTestStore('test-run-evidence-and-screenshots', { repository: 'owner/demo', credentials }, ctx => { ({ url, engine } = ctx); });

const gitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (cwd: string, ...args: string[]) => new Promise<string>((resolve, reject) =>
  execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...gitEnv } }, (err, stdout) => err ? reject(err) : resolve(String(stdout ?? '').trim())));

const call = (actor: Principal, path: string, body?: unknown, key?: string) =>
  api(url, tokens.get(actor.id)!, path, { body, key });

const apiFor = (actor: Principal) => async (path: string, data?: unknown, key?: string) => {
  const { status, body } = await call(actor, path, data, key);
  if (status >= 300) throw Object.assign(new Error(body?.error ?? `HTTP ${status}`), { status });
  return body;
};

// Minimal valid 1x1 PNG bytes.
const validPng = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const validPngBase64 = validPng.toString('base64');
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const asOperator = { headers: { Authorization: `Bearer ${tokens.get(operator.id)}` } };

test('integration:test-run-evidence-and-screenshots — stores and serves run step evidence and PNG screenshots across e2e record, batch gate, and merge trial while keeping GET /api/tests lean', async () => {
  const opApi = apiFor(operator);
  const dir = await temporaryDirectory('gy-4732-cases');
  await mkdir(join(dir, caseDirectory), { recursive: true });
  const put = (name: string, definition: unknown) => writeFile(join(dir, caseDirectory, `${name}.json`), JSON.stringify(definition));
  await put('checkout-ui', {
    id: 'checkout-ui',
    title: 'Checkout UI renders confirmation',
    tags: ['ui'],
    target: 'uat',
    steps: [
      { kind: 'http', name: 'health check', method: 'GET', path: '/healthz', status: 200 },
      {
        kind: 'command',
        name: 'capture checkout screenshot',
        run: `mkdir -p "$E2E_SCREENSHOTS_DIR" && node -e "require('node:fs').writeFileSync(process.env.E2E_SCREENSHOTS_DIR + '/checkout.png', Buffer.from('${validPngBase64}', 'base64')); console.log('rendered checkout total: 42 USD');"`,
        timeoutSeconds: 30,
      },
    ],
  });
  // A case the served head fails: it asks for a total the head has no page for.
  await put('checkout-total', {
    id: 'checkout-total',
    title: 'Checkout total renders',
    tags: ['ui'],
    target: 'uat',
    steps: [{ kind: 'http', name: 'open total', method: 'GET', path: '/total', status: 200 }],
  });
  const loaded = await loadCases(dir);
  await syncCases(opApi, loaded);

  // The head under test: healthy, but its total page is missing.
  const target = await listen(createServer((request, response) => {
    if (request.url === '/total') { response.writeHead(404, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: 'no total' })); return; }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ok: true, commit: sha('served-1') }));
  }));
  const gateCommit = sha('gate-1');
  let passed: { failed: number; failingStep?: string | null; durationMs?: number } | undefined;
  let failing: { failed: number; failedStep?: { index: number; name: string; reason: string } } | undefined;
  try {
    // 1. E2E runner + recordRuns captures step evidence and PNG screenshot automatically.
    const checkoutUi = loaded.filter(entry => entry.definition.id === 'checkout-ui');
    const report = await runCases(checkoutUi, {
      url: target.url,
      token: 'unused',
      environment: 'uat',
      runId: 'e2e-run-1',
      root: dir,
      artifactsDirectory: join(dir, 'artifacts'),
    });
    assert.equal(report.passed, 1, JSON.stringify(report.cases));
    await recordRuns(opApi, checkoutUi, report);
    assert.ok(report.cases[0]?.recorded && 'revision' in report.cases[0].recorded, JSON.stringify(report.cases[0]?.recorded));

    // 2. Batch gate: the trial's e2e group runs both cases against the served head, and the gate records each completed run.
    const scratch = await temporaryDirectory('gy-4732-scratch');
    const entries = await runTrialE2eGroup(commandApplication({ command: 'true', url: target.url, readySeconds: 1 }), ['e2e:checkout-ui', 'e2e:checkout-total'],
      { worktree: dir, mergeSha: gateCommit, proofs: [], env: { PATH: process.env.PATH ?? '' }, scratch, budgetMs: 120_000, holds: async () => true, log: () => {} }, target.url);
    passed = entries.find(entry => entry.case === 'checkout-ui');
    failing = entries.find(entry => entry.case === 'checkout-total');
    assert.ok(passed && failing, JSON.stringify(entries));
    assert.equal(passed.failed, 0, passed.failingStep ?? '');
    assert.equal(failing.failed, 1);
    assert.ok(failing.failedStep, 'the trial names the failing step as the runner did');
    await recordGateE2eRuns({ now: Date.now, recordCaseRun: async (id, body, key) => {
      const recorded = await call(coordinator, `scenarios/${id}/runs`, body, key);
      assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
      return recorded.body;
    } }, gateCommit, entries);
  } finally {
    await target.close();
  }

  // 3. Merge trial records step evidence and candidate PNG screenshot onto the case run.
  const repo = await temporaryDirectory('gy-4732-git');
  await git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'app.ts'), 'export const v = 1;\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'base');
  const baseTip = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'checkout', '-q', '-b', 'mainworks/gy-1-1');
  await writeFile(join(repo, 'app.ts'), 'export const v = 2;\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'change');
  const head = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'checkout', '-q', 'main');
  engine.gitRunner = gitRunnerFor(repo);

  const work = await opApi('work', {
    title: 'Add checkout screenshot evidence',
    why: 'Inspect checkout runs.',
    simplest: 'Record step evidence and screenshots.',
    type: 'chore',
    priority: 2,
    criteria: [{ id: 'AC-1', text: 'Checkout UI passes', proofs: ['e2e:checkout-ui'] }],
  }, 'create-work-1');
  await opApi(`work/${work.id}/ready`, {}, 'ready-1');
  const claimed = await apiFor(worker)(`work/${work.id}/claim`, {}, 'claim-1');
  await apiFor(worker)(`work/${work.id}/workspace`, { epoch: claimed.epoch, host: 'host-a', path: '/tmp/w1', branch: 'mainworks/gy-1-1' }, 'ws-1');
  const mergeSha = sha('merge-1');
  await apiFor(worker)(`work/${work.id}/submit`, { epoch: claimed.epoch, head }, 'submit-1');
  await apiFor(coordinator)(`work/${work.id}/merge-record`, { kind: 'intent', head, baseTip, mergeSha, risk: 'normal', at: new Date().toISOString() }, 'intent-1');
  await apiFor(coordinator)(`work/${work.id}/merge-record`, {
    kind: 'trial', head, baseTip, mergeSha, outcome: 'verdict', build: 'pass',
    tests: { passed: 1, failed: [], files: 1 }, files: ['src/app.ts'],
    proofs: { 'e2e:checkout-ui': { executed: 1, failed: 0 } }, durationMs: 120, attempts: [],
    e2e: [{
      proof: 'e2e:checkout-ui', case: 'checkout-ui', executed: 1, failed: 0,
      steps: [{ index: 0, name: 'trial browser step', kind: 'command', outcome: 'pass', output: ['trial checkout ok'] }],
    }],
    screenshots: [{ case: 'checkout-ui', after: validPngBase64 }],
  }, 'trial-1');

  // 4. Read GET /api/tests: the list carries no run (GY-5617), no step and no image bytes; each case's runs carry their own steps and screenshots.
  const testsRes = await call(operator, 'tests');
  assert.equal(testsRes.status, 200);
  const rawJson = JSON.stringify(testsRes.body);
  assert.ok(!rawJson.includes(validPngBase64), 'GET /api/tests must never inline base64 screenshot bytes');

  const cases = testsRes.body.cases as any[];
  const checkoutCase = cases.find(c => c.id === 'checkout-ui');
  assert.ok(checkoutCase, 'checkout-ui case is listed');
  assert.equal(checkoutCase.runs, 3, 'the list counts the 3 completed runs (e2e record, batch gate, merge trial)');
  assert.ok(cases.every(entry => !('history' in entry) && !('steps' in entry) && !('screenshots' in entry)), 'no run is in the list');
  const opened = (await call(operator, 'tests/checkout-ui/runs')).body.runs as any[];
  assert.equal(opened.length, 3, 'all 3 completed runs are in the case\'s runs');

  const e2eRun = opened.find((r: any) => r.run.id === 'e2e-run-1');
  assert.ok(e2eRun, 'e2e record run present');
  assert.equal(e2eRun.steps?.length, 2, 'e2e run stores both http and command step summaries');
  assert.equal(e2eRun.steps[0].kind, 'http');
  assert.equal(e2eRun.steps[0].outcome, 'pass');
  assert.equal(e2eRun.steps[1].kind, 'command');
  assert.ok(e2eRun.steps[1].output.some((line: string) => line.includes('rendered checkout total: 42 USD')), 'the case\'s runs carry each step\'s output, as the page reads it when the run is opened');
  assert.equal(e2eRun.screenshots?.length, 1, 'e2e run has 1 screenshot metadata entry');
  assert.match(e2eRun.screenshots[0].url, /^\/api\/tests\/runs\/e2e-run-1\/screenshots\/.+\.png$/);

  const gateRun = opened.find((r: any) => r.environment === 'batch-gate');
  assert.ok(gateRun, 'batch gate run present');
  assert.match(gateRun.run.id, new RegExp(`^gate-${gateCommit.slice(0, 12)}-checkout-ui-\\d+$`));
  assert.equal(gateRun.e2e.baseUrl, target.url, 'a gate run names the target its case ran against');
  assert.equal(gateRun.e2e.durationMs, Math.round(passed!.durationMs!), "a gate run's time is the case's own, not the whole gate trial's");
  assert.equal(gateRun.sha, gateCommit);
  assert.equal(gateRun.steps?.length, 2);
  assert.equal(gateRun.steps[1].outcome, 'pass');
  assert.equal(gateRun.screenshots?.length, 1);
  assert.equal(gateRun.screenshots[0].url, `/api/tests/runs/${gateRun.run.id}/screenshots/checkout-ui.png`);

  const gateFailedRun = ((await call(operator, 'tests/checkout-total/runs')).body.runs as any[]).find((r: any) => r.environment === 'batch-gate');
  assert.ok(gateFailedRun, 'the failing gate run is recorded too');
  assert.equal(gateFailedRun.result, 'fail');
  assert.equal(gateFailedRun.e2e.baseUrl, target.url);
  assert.deepEqual(gateFailedRun.e2e.failingStep, failing!.failedStep, 'the failing step is recorded as the runner named it: index, name and bare reason, never the sentence built from them');
  assert.ok(!gateFailedRun.e2e.failingStep.reason.startsWith('step '), gateFailedRun.e2e.failingStep.reason);
  assert.equal(gateFailedRun.screenshots, undefined, 'a case that drove no browser keeps no screenshot');

  const trialRun = opened.find((r: any) => r.environment === 'merge-writer-trial');
  assert.ok(trialRun, 'merge trial run present');
  assert.equal(trialRun.steps?.length, 1);
  assert.equal(trialRun.steps[0].name, 'trial browser step');
  assert.equal(trialRun.screenshots?.length, 1);
  assert.match(trialRun.screenshots[0].url, /^\/api\/tests\/runs\/[^/]+\/screenshots\/after\.png$/);

  // 5. Fetch PNG screenshots at GET /api/tests/runs/:runId/screenshots/:name.
  for (const run of [e2eRun, gateRun, trialRun]) {
    const shotUrl: string = run.screenshots[0].url;
    const okRes = await fetch(`${url}${shotUrl}`, asOperator);
    assert.equal(okRes.status, 200, `${shotUrl} returns 200`);
    assert.equal(okRes.headers.get('content-type'), 'image/png', `${shotUrl} returns image/png`);
    const bytes = Buffer.from(await okRes.arrayBuffer());
    assert.deepEqual(bytes, validPng, `${shotUrl} returns exact PNG bytes`);
  }

  // 6. 404 for unknown runId and unknown name.
  const unknownRun = await fetch(`${url}/api/tests/runs/no-such-run/screenshots/checkout-ui.png`, asOperator);
  assert.equal(unknownRun.status, 404, 'unknown runId returns 404');

  const unknownName = await fetch(`${url}/api/tests/runs/${gateRun.run.id}/screenshots/no-such-shot.png`, asOperator);
  assert.equal(unknownName.status, 404, 'unknown screenshot name returns 404');

  // 7. Rejected (401) when unauthenticated (remote Host or invalid token).
  const unauthRemote = await localRequest(url, `/api/tests/runs/${gateRun.run.id}/screenshots/checkout-ui.png`, {
    headers: { Host: 'mainworks.example' },
  });
  assert.equal(unauthRemote.status, 401, 'unauthenticated remote request is rejected with 401');

  const badToken = await fetch(`${url}/api/tests/runs/${gateRun.run.id}/screenshots/checkout-ui.png`, {
    headers: { Authorization: 'Bearer invalid-token' },
  });
  assert.equal(badToken.status, 401, 'invalid bearer token is rejected with 401');

  // 8. The record keeps what is a PNG within the byte bound: a non-PNG is skipped, an oversized body is refused.
  const mixed = await call(coordinator, 'scenarios/checkout-ui/runs', {
    runId: 'mixed-run', baseUrl: target.url, sha: sha('mixed'), environment: 'batch-gate', durationMs: 5, outcome: 'pass', executed: 1, failingStep: null,
    screenshots: [{ name: 'kept.png', data: validPngBase64 }, { name: 'not-a-png.png', data: Buffer.from('plain text').toString('base64') }],
  }, 'mixed-run');
  assert.equal(mixed.status, 200, JSON.stringify(mixed.body));
  assert.deepEqual(mixed.body.screenshots.map((shot: { name: string }) => shot.name), ['kept.png'], 'only the valid PNG is kept; a non-PNG is skipped');

  const oversized = 'A'.repeat(Math.ceil(trialScreenshotBytesMax / 3) * 4 + 8);
  const tooBigRes = await call(operator, 'scenarios/checkout-ui/runs', {
    revision: 1,
    runId: 'oversized-run',
    baseUrl: 'https://uat.example.test',
    sha: sha('big'),
    environment: 'uat',
    durationMs: 100,
    outcome: 'pass',
    executed: 1,
    failingStep: null,
    screenshots: [{ name: 'huge.png', data: oversized }],
  }, 'oversized-run');
  assert.equal(tooBigRes.status, 400, 'oversized PNG payload is rejected');
  const tooMany = await call(operator, 'scenarios/checkout-ui/runs', {
    revision: 1, runId: 'too-many-run', baseUrl: 'https://uat.example.test', sha: sha('many'), environment: 'uat', durationMs: 100, outcome: 'pass', executed: 1, failingStep: null,
    screenshots: Array.from({ length: runScreenshotsMax + 1 }, (_, index) => ({ name: `shot-${index}.png`, data: validPngBase64 })),
  }, 'too-many-run');
  assert.equal(tooMany.status, 400, 'more screenshots than a run keeps is rejected');

  // 9. Retention: a PNG past its 30 days is taken back when another run's screenshots are kept; its run then lists no screenshot it cannot show.
  await engine.store.pool.query(`UPDATE test_run_screenshots SET recorded_at = now() - interval '31 days' WHERE run_id = $1`, [e2eRun.run.id]);
  const later = await call(coordinator, 'scenarios/checkout-ui/runs', {
    runId: 'later-run', baseUrl: target.url, sha: sha('later'), environment: 'batch-gate', durationMs: 5, outcome: 'pass', executed: 1, failingStep: null,
    screenshots: [{ name: 'later.png', data: validPngBase64 }],
  }, 'later-run');
  assert.equal(later.status, 200, JSON.stringify(later.body));
  const aged = await fetch(`${url}${e2eRun.screenshots[0].url}`, asOperator);
  assert.equal(aged.status, 404, 'a PNG past its retention is served no more');
  const fresh = await fetch(`${url}/api/tests/runs/later-run/screenshots/later.png`, asOperator);
  assert.equal(fresh.status, 200, 'a PNG within its retention is served');
  const after = ((await call(operator, 'tests/checkout-ui/runs')).body.runs as any[]).find((r: any) => r.run.id === 'e2e-run-1');
  assert.deepEqual(after.screenshots, [], 'a run lists only the screenshots it can still show');
  const paged = (await apiFor(coordinator)('tests/checkout-ui/runs?limit=50')).runs as any[];
  assert.deepEqual(paged.find((r: any) => r.run.id === 'e2e-run-1')?.screenshots, [], 'the run ledger page lists only the screenshots it can still show too');
});
