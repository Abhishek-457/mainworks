import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { loadCases } from '../src/e2e/case.js';
import { recordRuns, runCases } from '../src/e2e/runner.js';
import { recordGateE2eRuns } from '../src/daemon/catalog-shards.js';
import type { Engine } from '../src/engine.js';

const token = `admin-${'a'.repeat(32)}`, coordinatorToken = `coordinator-${'b'.repeat(32)}`;
let engine: Engine, url: string;
useTestStore('case-run-records-without-registration', { credentials: [
  { id: 'operator', role: 'admin', token }, { id: 'coordinator', role: 'coordinator', token: coordinatorToken },
] }, ctx => { ({ engine, url } = ctx); });
const definition = { id: 'fresh', title: 'Fresh case', tags: ['api'], target: 'any', steps: [{ kind: 'http', method: 'GET', path: '/healthz', status: 200 }] };

test('unit:case-run-records-without-registration — all run recorders store commit definitions, reuse versions and expose latest results', async () => {
  const repo = await gitRepo({ files: { 'e2e/cases/fresh.json': JSON.stringify(definition),
    'e2e/cases/fresh.d/check.json': JSON.stringify([{ kind: 'http', method: 'GET', path: '/healthz', status: 200 }]) } });
  engine.gitRunner = gitRunnerFor(repo.root);
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const request = (path: string, body?: unknown, key?: string) => apiOk(url, token, path, { body, key });
  const library = async () => (await request('scenarios/library')).cases.find((entry: any) => entry.id === 'fresh');
  const before = await library();
  assert.equal(before.revision, null);
  const cases = await loadCases(repo.root);
  const report = await runCases(cases, { url, token });
  report.sha = repo.head;
  await recordRuns(request, cases, report);
  assert.deepEqual(report.cases[0].recorded, { revision: 1 });
  const first = await library();
  assert.equal(first.hash, before.hash);
  assert.equal(first.revisions[0].hash, before.hash);
  assert.equal(first.steps.length, 2);
  assert.equal(first.runs.latest.result, 'pass');
  assert.equal(first.runs.latest.sha, repo.head);
  await recordRuns(request, cases, report);
  assert.equal((await library()).runs.count, 1, 'replaying a report adds no run');

  // Record a real failed execution through the batch gate, then a passing one at the same commit.
  await writeFile(join(repo.root, 'e2e/cases/fresh.d/check.json'), JSON.stringify([{ kind: 'http', method: 'GET', path: '/api/tests', status: 200 }]));
  repo.git('commit', '-qam', 'case now fails');
  const changed = repo.git('rev-parse', 'HEAD');
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const failed = await runCases(await loadCases(repo.root), { url, token: 'invalid-token' });
  assert.equal(failed.failed, 1);
  let now = Date.now();
  await recordGateE2eRuns({ now: () => now++, recordCaseRun: (id, body, key) => apiOk(url, coordinatorToken, `scenarios/${id}/runs`, { body, key }) }, changed,
    [{ proof: 'e2e:fresh', case: 'fresh', executed: failed.cases[0].executed, failed: 1, target: url, failedStep: failed.cases[0].failingStep! }]);
  const second = await library();
  assert.equal(second.revision, 2);
  assert.equal(second.revisions[0].hash, second.hash);
  assert.equal(second.runs.latest.result, 'fail');
  assert.equal(second.runs.count, 2);
  assert.notEqual(second.hash, first.hash);

  const passed = await runCases(await loadCases(repo.root), { url, token });
  assert.equal(passed.passed, 1);
  const body = { runId: passed.runId, baseUrl: url, sha: changed, environment: 'uat', durationMs: 1, outcome: 'pass', executed: 2, failingStep: null };
  await request('scenarios/fresh/runs', body);
  assert.equal((await library()).runs.flaky, true);
  assert.equal((await library()).revisions.length, 2);
  // A run of the older commit reuses its immutable definition even after main changed.
  const older = await request('scenarios/fresh/runs', { ...body, runId: 'older', sha: repo.head });
  assert.equal(older.scenarioRevision, 1);
  assert.equal((await library()).revisions.length, 2);
  // Importing an old report through the CLI must read the report's commit, even with an invalid checkout file.
  await writeFile(join(repo.root, 'e2e/cases/fresh.json'), '{ invalid checkout');
  const reportFile = join(repo.root, 'old-report.json');
  await writeFile(reportFile, JSON.stringify({ ...report, runId: 'imported-old-report' }));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^MAINWORKS_/.test(name)));
  const cli = new URL('../bin/mainworks.mjs', import.meta.url).pathname;
  const imported = await promisify(execFile)(process.execPath, [cli, 'e2e', 'record', reportFile], {
    cwd: repo.root, env: { ...inherited, MAINWORKS_URL: url, MAINWORKS_TOKEN: token, MAINWORKS_REPOSITORY_ROOT: repo.root }, timeout: 120_000,
  });
  assert.equal(JSON.parse(imported.stdout).recorded[0].recorded.revision, 1);
  assert.equal((await library()).runs.count, 5);
  assert.equal((await library()).revisions.length, 2);
  const missing = await api(url, token, 'scenarios/missing/runs', { body });
  assert.equal(missing.status, 404);
  assert.doesNotMatch(missing.body.error, /e2e sync/);
  assert.equal((await request('tests/missing/runs')).runs.length, 0);
});

test('unit:case-run-records-without-registration — recording messages never require a sync', async () => {
  for (const path of ['src/e2e/runner.ts', 'src/scenarios.ts', 'src/cli/scenarios.ts', 'web/pages/tests.tsx']) {
    const text = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /run mainworks e2e sync|register it with/, path);
  }
});
