import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { patchEnv } from './helpers/env.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import type { Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';

const operator: Principal = { id: 'operator', role: 'admin' };
const token = `operator-${'c'.repeat(32)}`;
const repository = 'owner/factory';
let store: Store, engine: Engine, url: string, checkout: string, restoreEnv: (() => void) | undefined;

const hour = 3_600_000;
const day = 24 * hour;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

useTestStore('tests-api-coverage-summary', { repository, credentials: [{ ...operator, token }] }, async ctx => {
  ({ store, engine, url } = ctx);
  checkout = await temporaryDirectory('tests-api-coverage-summary');
  await mkdir(join(checkout, 'e2e/cases'), { recursive: true });
  await mkdir(join(checkout, '.mainworks'), { recursive: true });

  await writeFile(join(checkout, 'mainworks.json'), JSON.stringify({
    featureMap: [
      { name: 'Work', url: '/api/board', traps: [] },
      { name: 'Tests', url: '/api/tests', traps: [] },
      { name: 'Costs', url: '/api/costs', traps: [] },
      { name: 'Replay', url: '/api/work-replay', traps: [] },
      { name: 'Health', url: '/healthz?ready', traps: [] },
    ],
  }));

  await writeFile(join(checkout, 'e2e/contract.json'), JSON.stringify({
    outcomes: [
      { id: 'work-flow', title: 'Operator tracks work on the board', criteria: ['Board works'], cases: ['work-board', 'work-explicit'] },
      { id: 'tests-health', title: 'Operator inspects test results', criteria: ['Tests view works'], cases: ['tests-failing'] },
      { id: 'costs-check', title: 'Operator sees spend clearly', criteria: ['Costs view works'], cases: ['costs-stale', 'costs-never'] },
    ],
  }));

  const caseFiles: Record<string, object> = {
    'work-board': {
      id: 'work-board', title: 'Board API returns groups', target: 'uat', required: true, tags: ['api'],
      steps: [{ kind: 'http', method: 'GET', path: '/api/board', status: 200, expect: [] }],
    },
    'work-explicit': {
      id: 'work-explicit', title: 'Work view renders in browser', target: 'uat', required: true, tags: ['ui'],
      feature: 'Work',
      steps: [
        { kind: 'browser', action: 'open', path: '/#work' },
        { kind: 'browser', action: 'expectText', text: 'Work' },
      ],
    },
    'tests-failing': {
      id: 'tests-failing', title: 'Tests page renders runs', target: 'uat', required: true, tags: ['tests'],
      steps: [{ kind: 'http', method: 'GET', path: '/api/other', status: 200, expect: [] }],
    },
    'costs-stale': {
      id: 'costs-stale', title: 'Costs CLI check', target: 'any', required: false, tags: ['billing'],
      feature: 'Costs',
      steps: [{ kind: 'command', run: 'echo costs-ok' }],
    },
    'costs-never': {
      id: 'costs-never', title: 'Costs export check', target: 'any', required: false, tags: ['billing'],
      feature: 'Costs',
      steps: [{ kind: 'command', run: 'echo costs-export' }],
    },
    'health-ready': {
      id: 'health-ready', title: 'Readiness probe answers 200', target: 'uat', required: true, tags: ['ops'],
      steps: [{ kind: 'http', method: 'GET', path: '/healthz?ready', status: 200, expect: [] }],
    },
  };

  for (const [id, def] of Object.entries(caseFiles)) {
    await writeFile(join(checkout, `e2e/cases/${id}.json`), JSON.stringify(def));
  }

  (await gitRepo({ root: checkout, files: {}, message: 'main' })).git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  engine.gitRunner = gitRunnerFor(checkout);
  restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: checkout });
});
after(() => restoreEnv?.());

async function defineScenarioRow(id: string, tags: string[], steps: object[]) {
  const doc = {
    id, title: id, purpose: 'p', setup: [], steps: steps.map(s => JSON.stringify(s)), expected: ['e'],
    environment: 'uat', runner: 'mainworks-e2e', testPath: `e2e/cases/${id}.json`, tags, required: true,
    revision: 1, hash: 'h', createdAt: iso(-14 * day), createdBy: 'operator',
  };
  await store.pool.query('INSERT INTO scenarios(id,revision,document) VALUES($1,1,$2)', [id, JSON.stringify(doc)]);
}

async function recordRun(id: string, key: string, result: 'pass' | 'fail', at: string, kind: 'e2e' | 'trial' = 'e2e') {
  await store.pool.query('INSERT INTO scenario_runs(scenario,run_key,document) VALUES($1,$2,$3)', [
    id, key, JSON.stringify({
      scenarioId: id, proof: `e2e:${id}`, scenarioRevision: 1, result,
      executed: 1, skipped: 0, sha: 'a'.repeat(40), baseSha: '', policyRevision: 0,
      workId: '', workKey: '', pr: null, evidenceId: '', producer: 'operator',
      environment: kind === 'e2e' ? 'served' : 'trial', run: { kind, id: key, attempt: null, url: null }, at,
    }),
  ]);
}

test('integration:tests-api-coverage-summary — computes featureMap mapping, proof depth, contract outcomes, freshness buckets, and blind spots', async () => {
  await defineScenarioRow('work-board', ['api'], [{ kind: 'http', method: 'GET', path: '/api/board', status: 200, expect: [] }]);
  await defineScenarioRow('work-explicit', ['ui'], [{ kind: 'browser', action: 'open', path: '/#work' }]);
  await defineScenarioRow('tests-failing', ['tests'], [{ kind: 'http', method: 'GET', path: '/api/other', status: 200, expect: [] }]);
  await defineScenarioRow('costs-stale', ['billing'], [{ kind: 'command', run: 'echo costs-ok' }]);
  await defineScenarioRow('costs-never', ['billing'], [{ kind: 'command', run: 'echo costs-export' }]);
  await defineScenarioRow('health-ready', ['ops'], [{ kind: 'http', method: 'GET', path: '/healthz?ready', status: 200, expect: [] }]);

  // work-board: passed on main 2h ago (<24h fresh)
  const gate = bootstrapGate(repository, 'b'.repeat(40));
  gate.lastOutcome = { tip: 'b'.repeat(40), outcome: 'verified', reason: null, finishedAt: iso(-2 * hour), cases: { 'work-board': 'pass' } };
  await writeGateRecord(gateRecordPath(checkout), gate);

  // work-explicit: passed 3 days ago (1-7d recent)
  await recordRun('work-explicit', 'r-work-explicit', 'pass', iso(-3 * day));
  // tests-failing: failed 1h ago (failing/never)
  await recordRun('tests-failing', 'r-tests-failing', 'fail', iso(-1 * hour));
  // costs-stale: passed 10 days ago (stale >7d)
  await recordRun('costs-stale', 'r-costs-stale', 'pass', iso(-10 * day));
  // costs-never: no runs (failing/never)
  // health-ready: passed 5h ago (<24h fresh)
  await recordRun('health-ready', 'r-health-ready', 'pass', iso(-5 * hour));

  const data = await apiOk(url, token, 'tests') as any;
  assert.ok(data.coverage, 'GET /api/tests returns a coverage object');

  const byFeature = new Map<string, any>(data.coverage.features.map((f: any) => [f.name, f]));
  assert.deepEqual([...byFeature.keys()], ['Work', 'Tests', 'Costs', 'Replay', 'Health']);

  // Work: mapped via path inference (work-board) + explicit feature field (work-explicit)
  const work = byFeature.get('Work');
  assert.deepEqual([...work.cases].sort(), ['work-board', 'work-explicit']);
  assert.equal(work.caseCount, 2);
  assert.equal(work.passing, 2);
  assert.equal(work.failing, 0);
  assert.equal(work.stale, 0);
  assert.equal(work.proofDepth, 'browser');
  assert.equal(work.uncovered, false);

  // Tests: mapped via tag inference (tests-failing)
  const testsFeature = byFeature.get('Tests');
  assert.deepEqual(testsFeature.cases, ['tests-failing']);
  assert.equal(testsFeature.caseCount, 1);
  assert.equal(testsFeature.passing, 0);
  assert.equal(testsFeature.failing, 1);
  assert.equal(testsFeature.stale, 0);
  assert.equal(testsFeature.proofDepth, 'http');
  assert.equal(testsFeature.uncovered, false);

  // Costs: mapped via explicit feature field (costs-stale + costs-never)
  const costs = byFeature.get('Costs');
  assert.deepEqual([...costs.cases].sort(), ['costs-never', 'costs-stale']);
  assert.equal(costs.caseCount, 2);
  assert.equal(costs.passing, 0);
  assert.equal(costs.failing, 0);
  assert.equal(costs.stale, 1);
  assert.equal(costs.unrun, 1);
  assert.equal(costs.proofDepth, 'command');
  assert.equal(costs.uncovered, false);

  // Replay: uncovered blind spot
  const replay = byFeature.get('Replay');
  assert.deepEqual(replay.cases, []);
  assert.equal(replay.caseCount, 0);
  assert.equal(replay.passing, 0);
  assert.equal(replay.failing, 0);
  assert.equal(replay.stale, 0);
  assert.equal(replay.proofDepth, 'none');
  assert.equal(replay.uncovered, true);
  assert.deepEqual(data.coverage.blindSpots, ['Replay']);

  // Health: mapped via URL with query (/healthz?ready), http depth
  const health = byFeature.get('Health');
  assert.deepEqual(health.cases, ['health-ready']);
  assert.equal(health.caseCount, 1);
  assert.equal(health.passing, 1);
  assert.equal(health.proofDepth, 'http');

  // Contract outcome rollups
  const byOutcome = new Map<string, any>(data.coverage.outcomes.map((o: any) => [o.id, o]));
  assert.equal(byOutcome.get('work-flow').status, 'pass');
  assert.equal(byOutcome.get('tests-health').status, 'fail');
  assert.equal(byOutcome.get('costs-check').status, 'unrun');

  // Freshness buckets across all 6 cases
  assert.deepEqual(data.coverage.freshness, {
    fresh: 2,          // work-board (2h), health-ready (5h)
    recent: 1,         // work-explicit (3d)
    stale: 1,          // costs-stale (10d)
    failingOrNever: 2, // tests-failing (fail), costs-never (never)
  });
});

test('integration:tests-api-coverage-summary — bases feature counts, freshness, and outcomes on main rather than merge trial results', async () => {
  // Main batch gate fails tests-failing (2h ago) while passing work-board (2h ago).
  const gate = bootstrapGate(repository, 'b'.repeat(40));
  gate.lastOutcome = {
    tip: 'b'.repeat(40),
    outcome: 'reverted',
    reason: 'tests-failing failed on main',
    finishedAt: iso(-2 * hour),
    cases: { 'work-board': 'pass', 'tests-failing': 'fail' },
  };
  await writeGateRecord(gateRecordPath(checkout), gate);

  // Newer merge trial runs disagree with main:
  // - tests-failing passes in a merge trial 10m ago (must still count as failing on main)
  await recordRun('tests-failing', 'trial-tests-pass', 'pass', iso(-10 * 60_000), 'trial');
  // - costs-never passes in a merge trial 5m ago with no main run (must stay unrun / failingOrNever)
  await recordRun('costs-never', 'trial-costs-pass', 'pass', iso(-5 * 60_000), 'trial');
  // - work-board fails in a candidate's merge trial 5m ago (main passed 2h ago, so main coverage stays passing)
  await recordRun('work-board', 'trial-work-fail', 'fail', iso(-5 * 60_000), 'trial');

  const data = await apiOk(url, token, 'tests') as any;
  const casesById = new Map<string, any>(data.cases.map((c: any) => [c.id, c]));
  assert.equal(casesById.get('tests-failing').matrix.main.result, 'fail');
  assert.equal(casesById.get('tests-failing').matrix.trial.result, 'pass');
  assert.equal(casesById.get('costs-never').matrix.trial.result, 'pass');
  assert.equal(casesById.get('costs-never').matrix.main, undefined);
  assert.equal(casesById.get('work-board').matrix.main.result, 'pass');
  assert.equal(casesById.get('work-board').matrix.trial.result, 'fail');

  const byFeature = new Map<string, any>(data.coverage.features.map((f: any) => [f.name, f]));
  assert.equal(byFeature.get('Tests').failing, 1);
  assert.equal(byFeature.get('Tests').passing, 0);
  assert.equal(byFeature.get('Costs').unrun, 1);
  assert.equal(byFeature.get('Costs').passing, 0);
  assert.equal(byFeature.get('Work').passing, 2);
  assert.equal(byFeature.get('Work').failing, 0);

  const byOutcome = new Map<string, any>(data.coverage.outcomes.map((o: any) => [o.id, o]));
  assert.equal(byOutcome.get('tests-health').status, 'fail');
  assert.equal(byOutcome.get('costs-check').status, 'unrun');
  assert.equal(byOutcome.get('work-flow').status, 'pass');

  assert.deepEqual(data.coverage.freshness, {
    fresh: 2,
    recent: 1,
    stale: 1,
    failingOrNever: 2,
  });
});
