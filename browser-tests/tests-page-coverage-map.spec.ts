import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withDatabase } from '../tests/helpers/postgres';
import { Engine } from '../src/engine';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { server } from '../src/server';
import { bootstrapGate, gateRecordPath } from '../src/batch-gate';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { openPlace } from './signed-in';

const FIXED_NOW = Date.parse('2026-12-03T12:00:00Z');
const hour = 3_600_000;
const day = 24 * hour;
const iso = (offsetMs: number) => new Date(FIXED_NOW + offsetMs).toISOString();

test('e2e:tests-page-coverage-map — Coverage Overview renders Contract Outcomes, Freshness bar, and clickable Feature Coverage tiles that filter cases at 1280 and 390 px', async ({ page, context, baseURL }) => {
  test.setTimeout(180_000);
  await page.clock.setFixedTime(FIXED_NOW);
  await page.setViewportSize({ width: 1280, height: 900 });

  const store = await withDatabase('tests_page_coverage_map');
  await store.init();
  const engine = new Engine(store, 120, 'fixture/coverage');
  engine.gitRunner = null;
  const http = server(engine, [{ id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' }]);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;

  await context.route('**/*', async route => {
    const { pathname, search } = new URL(route.request().url());
    await route.fetch(pathname.startsWith('/api/') ? { url: url + pathname + search } : {})
      .then(response => route.fulfill({ response }), () => route.abort('connectionrefused'))
      .catch(() => {});
  });

  const checkout = await temporaryDirectory('tests-page-coverage-map-ui');
  mkdirSync(join(checkout, '.mainworks'), { recursive: true });
  mkdirSync(join(checkout, 'e2e/cases'), { recursive: true });

  writeFileSync(join(checkout, 'mainworks.json'), JSON.stringify({
    featureMap: [
      { name: 'Work', url: '/api/board', traps: [] },
      { name: 'Tests', url: '/api/tests', traps: [] },
      { name: 'Replay', url: '/api/work-replay', traps: [] },
    ],
  }));

  writeFileSync(join(checkout, 'e2e/contract.json'), JSON.stringify({
    outcomes: [
      { id: 'work-intake', title: 'Operator creates and finds work', criteria: ['Board lists work'], cases: ['work-board'] },
      { id: 'test-visibility', title: 'Operator sees test coverage', criteria: ['Tests view works'], cases: ['tests-page-check'] },
    ],
  }));

  const caseDefs = [
    {
      id: 'work-board', title: 'Board shows work', target: 'uat', required: true, tags: ['work'],
      steps: [{ kind: 'browser', action: 'open', path: '/#work' }, { kind: 'browser', action: 'expectText', text: 'Work' }],
    },
    {
      id: 'tests-page-check', title: 'Tests page renders runs', target: 'uat', required: true, tags: ['tests'],
      steps: [{ kind: 'http', method: 'GET', path: '/api/tests', status: 200, expect: [] }],
    },
  ];

  for (const def of caseDefs) {
    writeFileSync(join(checkout, `e2e/cases/${def.id}.json`), JSON.stringify(def));
    const doc = {
      id: def.id, title: def.title, purpose: def.title, setup: [], steps: def.steps.map(s => JSON.stringify(s)), expected: ['ok'],
      environment: 'uat', runner: 'mainworks-e2e', testPath: `e2e/cases/${def.id}.json`, tags: def.tags, required: true,
      revision: 1, hash: 'h', createdAt: iso(-10 * day), createdBy: 'operator',
    };
    await store.pool.query('INSERT INTO scenarios(id,revision,document) VALUES($1,1,$2)', [def.id, JSON.stringify(doc)]);
  }

  await store.pool.query('INSERT INTO scenario_runs(scenario,run_key,document) VALUES($1,$2,$3)', [
    'work-board', 'run-work-1', JSON.stringify({
      scenarioId: 'work-board', proof: 'e2e:work-board', scenarioRevision: 1, result: 'pass',
      executed: 2, skipped: 0, sha: 'a'.repeat(40), baseSha: '', policyRevision: 0,
      workId: '', workKey: '', pr: null, evidenceId: '', producer: 'operator',
      environment: 'served', run: { kind: 'e2e', id: 'run-work-1', attempt: null, url: null }, at: iso(-2 * hour),
    }),
  ]);
  await store.pool.query('INSERT INTO scenario_runs(scenario,run_key,document) VALUES($1,$2,$3)', [
    'tests-page-check', 'run-tests-1', JSON.stringify({
      scenarioId: 'tests-page-check', proof: 'e2e:tests-page-check', scenarioRevision: 1, result: 'fail',
      executed: 1, skipped: 0, sha: 'a'.repeat(40), baseSha: '', policyRevision: 0,
      workId: '', workKey: '', pr: null, evidenceId: '', producer: 'operator',
      environment: 'served', run: { kind: 'e2e', id: 'run-tests-1', attempt: null, url: null }, at: iso(-1 * hour),
    }),
  ]);

  const gate = { ...bootstrapGate('fixture/coverage', 'a'.repeat(40)), lastOutcome: { tip: 'a'.repeat(40), outcome: 'verified' as const, reason: null, finishedAt: iso(-2 * hour), cases: { 'work-board': 'pass' as const } } };
  writeFileSync(gateRecordPath(checkout), JSON.stringify(gate));

  const restoreRoot = pointRepositoryRoot(checkout);
  try {
    const { code } = await (await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator' } })).json() as { code: string };
    await page.goto(`${baseURL}/#sign-in=${code}&work`);
    await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

    await openPlace(page, 'Delivery');
    const tabs = page.getByRole('navigation', { name: 'Pages in this section' });
    const testsLoaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/tests');
    await tabs.getByRole('button', { name: 'Tests', exact: true }).click();
    await testsLoaded;
    await page.locator('summary').filter({ hasText: 'Latest test runs' }).click();

    const overview = page.getByRole('region', { name: 'Coverage overview' });
    await expect(overview).toBeVisible({ timeout: 15_000 });

    // Contract Outcomes strip
    const outcomes = overview.getByRole('region', { name: 'Contract outcomes' });
    await expect(outcomes).toBeVisible();
    await expect(outcomes).toContainText('Operator creates and finds work');
    await expect(outcomes).toContainText('Operator sees test coverage');

    // Freshness bar
    const freshness = overview.getByRole('region', { name: 'Coverage freshness' });
    await expect(freshness).toBeVisible();
    await expect(freshness).toContainText('<24h');
    await expect(freshness).toContainText('failing');

    // Feature Coverage tiles
    const tiles = overview.getByRole('region', { name: 'Feature coverage' });
    const workTile = tiles.locator('button[data-feature="Work"]');
    const testsTile = tiles.locator('button[data-feature="Tests"]');
    const replayTile = tiles.locator('button[data-feature="Replay"]');
    await expect(workTile).toBeVisible();
    await expect(workTile).toContainText('browser');
    await expect(testsTile).toBeVisible();
    await expect(testsTile).toContainText('http');
    await expect(replayTile).toBeVisible();
    await expect(replayTile).toContainText('Uncovered');

    // Before filtering the failing case is listed and the passing one waits behind its group's line (GY-4829)
    const matrix = page.getByRole('table', { name: 'Where each case runs' });
    await expect(matrix.locator('tr[data-case="tests-page-check"]')).toBeVisible();
    await expect(matrix.locator('tr[data-case="work-board"]')).toHaveCount(0);

    // Clicking Work tile filters the list below to Work's cases
    await workTile.click();
    await expect(workTile).toHaveAttribute('aria-pressed', 'true');
    await expect(matrix.locator('tr[data-case="work-board"]')).toBeVisible();
    await expect(matrix.locator('tr[data-case="tests-page-check"]')).toHaveCount(0);

    // Clicking Work tile again clears the filter
    await workTile.click();
    await expect(workTile).toHaveAttribute('aria-pressed', 'false');
    await expect(matrix.locator('tr[data-case="tests-page-check"]')).toBeVisible();
    await expect(matrix.locator('tr[data-case="work-board"]')).toHaveCount(0);

    // No horizontal scroll at 1280px
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // Phone width (390px): still readable, no horizontal scroll
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(overview).toBeVisible();
    await expect(workTile).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    restoreRoot();
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await store.close();
  }
});
