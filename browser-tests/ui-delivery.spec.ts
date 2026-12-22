import { test, expect } from '@playwright/test';
import { openLivePlane, signInWithLink, signIn, answered, firstDashboardLoad } from './signed-in';

test('e2e:ui-delivery — Delivery defaults to Releases with three independent facts', async ({ page, context }) => {
  const plane = await openLivePlane(context, 'ui_delivery');
  try {
    const loaded = firstDashboardLoad(page);
    await signInWithLink(page, plane.url, 'delivery');
    await loaded;
    await expect(page.getByRole('heading', { name: 'Delivery', exact: true })).toBeVisible();
    for (const label of ['Merged on main', 'Observed serving', 'Verified live']) {
      await expect(page.getByLabel(label, { exact: true })).toBeVisible();
    }
  } finally { await plane.close(); }
});

test('e2e:ui-delivery — GY-5174: without healthUrl, Delivery Releases shows the serving commit under Observed serving and verifies it and its contained changes live', async ({ page, context }) => {
  test.setTimeout(120_000); page.setDefaultTimeout(15_000);
  const repo = await gitRepo({ label: 'ui-delivery-serving', origin: true, files: { 'check.mjs': 'process.exit(0);\n' } });
  const commit = (message: string) => { repo.git('commit', '-q', '--allow-empty', '-m', message); repo.git('push', '-q', 'origin', 'main'); return repo.git('rev-parse', 'HEAD'); };
  const merge1 = commit('Merge GY-1: SRE log and off switch');
  const servingSha = commit('Merge newer serving release containing GY-1');
  const file = deployRecordPath(repo.root);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ tip: servingSha, failed: null, reason: null, at: new Date().toISOString(), repository: 'owner/project' }));
  const gate = bootstrapGate('owner/project', repo.head);
  await runGate(gatePortsFixture({
    fetch: async () => servingSha,
    catalog: async () => ['test:check.mjs'],
    core: async () => ['test:check.mjs'],
    run: async () => [],
    checkpoint: () => writeGateRecord(gateRecordPath(repo.root), gate),
  }), gate);
  await writeGateRecord(gateRecordPath(repo.root), gate);
  const restore = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, `ui_delivery_serving_${Date.now()}`, { repository: 'owner/project', gitRunner: gitRunnerFor(repo.root) });
  await holdFirstLoad(context);
  try {
    const goal = 'SRE role in every install';
    const created = await apiOk(plane.url, operatorToken, 'work', {
      method: 'POST',
      body: {
        title: 'Record each SRE action behind an off switch', goal, why: 'SRE log runs on every install', simplest: 'Log SRE actions',
        criteria: [], dependencies: [], policy: { review: true, checks: ['test'] },
      },
    }) as { id: string; key: string };
    const { rows } = await plane.store.pool.query('SELECT document FROM work_items WHERE id = $1', [created.id]);
    const mergedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    await plane.store.pool.query('UPDATE work_items SET document = $2 WHERE id = $1', [created.id, JSON.stringify({ ...rows[0].document, stage: 'done', stageEnteredAt: mergedAt, updatedAt: mergedAt, delivery: { mergeSha: merge1, mergedAt, authorizationRevision: 1 } })]);

    const loaded = firstDashboardLoad(page);
    await signInWithLink(page, plane.url, 'delivery');
    await loaded;
    await expect(page.getByLabel('Observed serving', { exact: true })).toContainText(servingSha.slice(0, 8));
    await expect(page.getByLabel('Verified live', { exact: true })).toContainText(servingSha.slice(0, 8));
    await go(page, 'goals');
    await page.locator(`.goal-row[data-goal="${goal}"]`).click();
    await expect(page.getByRole('region', { name: 'Milestone', exact: true }).locator('[data-fact="verified"]')).toHaveText('1 of 1 changes');
    await expect(page.getByRole('region', { name: 'Milestone items' }).locator(`[data-item="${created.key}"]`)).toContainText(/Live · \d/);
  } finally { await plane.close(); restore(); }
});

// All writes use the same API that the retained controls use. No table is hand-seeded.
import { api, apiOk } from '../tests/helpers/api';
import { gitRepo } from '../tests/helpers/git-repo';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { loadCase, scenarioDefinition } from '../src/e2e/case';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { createServer } from 'node:http';
import { listen } from '../tests/helpers/http-server';
import { bootstrapGate, runGate, writeGateRecord, gateRecordPath } from '../src/batch-gate';
import { gatePortsFixture } from '../tests/helpers/gate-world';
import { deployRecordPath, observedServing } from '../src/deploy-watch';
import { mkdirSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

const operatorToken = 'test-human-operator';
const caseDefinition = {
  id: 'delivery-check', title: 'Delivery check', purpose: 'Observe delivery', setup: [],
  steps: [JSON.stringify({ kind: 'http', method: 'GET', path: '/api/status' })], expected: ['Serving and verification are separate'],
  environment: 'local', runner: 'mainworks-e2e', testPath: 'e2e/cases/delivery-check.json', expectedRevision: 0,
};
const openFold = async (page: import('@playwright/test').Page, text: string) => {
  const summary = page.locator('summary').filter({ hasText: text }).first();
  if (await summary.evaluate(node => !(node.parentElement as HTMLDetailsElement).open)) await summary.click();
};
const go = async (page: import('@playwright/test').Page, route: string) => { await page.evaluate(hash => { location.hash = hash; }, route); };
// GY-5201: BROWSER_BURST_LATE_LOAD_MS holds sign-in's first open snapshot past expect's 5 s, as a loaded trial host does.
async function holdFirstLoad(context: import('@playwright/test').BrowserContext) {
  const late = Number(process.env.BROWSER_BURST_LATE_LOAD_MS ?? 0);
  if (!late) return;
  let delayed = false;
  await context.route('**/api/work-snapshot', async route => {
    const url = new URL(route.request().url());
    if (!delayed && !url.searchParams.has('view') && !url.searchParams.has('since')) {
      delayed = true;
      console.log(`ui-delivery: late first load ${late} ms`);
      await new Promise(resolve => setTimeout(resolve, late));
    }
    await route.fallback();
  });
}

test('e2e:ui-delivery — health observation, passed release check, failed candidate and stale health stay distinct', async ({ page, context }, info) => {
  test.setTimeout(120_000); page.setDefaultTimeout(10_000);
  let serving = '', healthy = true;
  const app = await listen(createServer((_req, res) => { res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ commit: serving })); }));
  const repo = await gitRepo({ label: 'ui-delivery-health', origin: true, files: {
    'mainworks.json': JSON.stringify({ app: { healthUrl: app.url, url: app.url } }),
    'check.mjs': 'process.exit(0);\n',
  } });
  serving = repo.head;
  const restore = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, 'ui_delivery_health', { repository: 'owner/project', gitRunner: gitRunnerFor(repo.root) });
  const gate = bootstrapGate('owner/project', repo.head);
  const writeCheck = async (source: string) => {
    await writeFile(join(repo.root, 'check.mjs'), source);
    repo.git('add', 'check.mjs'); repo.git('commit', '-qm', 'Change release check'); repo.git('push', '-q', 'origin', 'main');
    return repo.git('rev-parse', 'HEAD');
  };
  const pass = await writeCheck('process.exit(0); // checked\n');
  const check = async (tip: string) => {
    const ports = gatePortsFixture({ fetch: async () => tip, catalog: async () => ['test:check.mjs'], core: async () => ['test:check.mjs'],
      run: async commit => { try { execFileSync(process.execPath, ['--input-type=module', '-e', repo.git('show', `${commit}:check.mjs`)]); return []; } catch { return ['test:check.mjs']; } },
      checkpoint: () => writeGateRecord(gateRecordPath(repo.root), gate),
      revert: async () => { repo.git('revert', '--no-edit', tip); repo.git('push', '-q', 'origin', 'main'); return { revertSha: repo.git('rev-parse', 'HEAD') }; },
    });
    await runGate(ports, gate); await writeGateRecord(gateRecordPath(repo.root), gate);
  };
  try {
    const loaded = firstDashboardLoad(page);
    await signInWithLink(page, plane.url, 'delivery');
    await loaded;
    await expect(page.getByLabel('Merged on main', { exact: true })).toContainText(pass.slice(0, 8));
    await expect(page.getByLabel('Merged on main', { exact: true })).toContainText('1 awaiting release');
    await expect(page.getByLabel('Observed serving', { exact: true })).toContainText(repo.head.slice(0, 8));
    await expect(page.getByLabel('Verified live', { exact: true })).toContainText('Not verified');
    await check(pass);
    serving = pass;
    await observedServing(repo.root, Date.now() + 61_000);
    await expect.poll(async () => (await apiOk(plane.url, operatorToken, 'status')).deliveryStatus.verified?.commit).toBe(pass);
    await go(page, 'releases');
    await expect(page.getByLabel('Verified live', { exact: true })).toContainText(pass.slice(0, 8), { timeout: 20_000 });
    const failed = await writeCheck('process.exit(1);\n');
    await check(failed);
    await go(page, 'releases');
    await openFold(page, 'Release check');
    await expect(page.locator('.delivery-row').first()).toContainText(/Failed|Held/, { timeout: 20_000 });
    await expect(page.getByLabel('Verified live', { exact: true })).toContainText(pass.slice(0, 8));
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 1280 ? 800 : 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`delivery-failed-${width}.png`), fullPage: true });
    }
    healthy = false;
    await observedServing(repo.root, Date.now() + 123_000);
    await expect.poll(async () => (await apiOk(plane.url, operatorToken, 'status')).deliveryStatus.observed?.stale).toBe(true);
    await go(page, 'releases');
    await expect(page.getByLabel('Observed serving', { exact: true })).toContainText('Stale', { timeout: 20_000 });
    await expect(page.getByLabel('Verified live', { exact: true })).toContainText('Not verified');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 1280 ? 800 : 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`delivery-stale-${width}.png`), fullPage: true });
    }
  } finally { await plane.close(); restore(); await app.close(); }
});

for (const role of ['admin', 'reader'] as const) {
  test(`e2e:ui-delivery — large case library stays short as ${role}`, async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const files = Object.fromEntries(Array.from({ length: 566 }, (_, index) => {
      const id = `delivery-${String(index).padStart(3, '0')}`;
      return [`e2e/cases/${id}.json`, JSON.stringify({ id, title: `Delivery case ${index}`, target: 'any', required: false,
        steps: [{ kind: 'http', method: 'GET', path: '/api/status', status: 200 }] })];
    }));
    const repo = await gitRepo({ label: `delivery-library-${role}`, origin: true, files });
    const restore = pointRepositoryRoot(repo.root);
    const plane = await openLivePlane(context, `delivery_library_${role}`, { gitRunner: gitRunnerFor(repo.root), principals: [
      { id: 'operator', role: 'admin', sessionKind: 'human', token: operatorToken },
      { id: 'viewer', role: 'reader', sessionKind: 'human', token: 'test-viewer' },
    ] });
    // GY-5093: BROWSER_BURST_LATE_LOAD_MS holds the page's library read past expect's 5 s, as a loaded trial host does.
    const late = Number(process.env.BROWSER_BURST_LATE_LOAD_MS ?? 0);
    if (late) await context.route('**/api/scenarios/library', async route => {
      console.log(`ui-delivery: late load ${late} ms`);
      await new Promise(resolve => setTimeout(resolve, late));
      await route.fallback();
    });
    try {
      // The rows render once the page's own library read is answered, sign-in's earlier reads included; on a loaded host that alone outlasts the 5 s locator window (GY-5093).
      const loaded = answered(page, 'scenarios/library');
      if (role === 'admin') await signInWithLink(page, plane.url, 'scenarios');
      else await signIn(page, '#scenarios', 'test-viewer');
      await loaded;
      const rows = page.locator('.scenario-list > details');
      const search = page.getByRole('searchbox', { name: 'Search test cases' });
      const add = page.getByRole('button', { name: '＋ New test case' });
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: width === 1280 ? 800 : 844 });
        await expect(rows).toHaveCount(5);
        const more = page.getByRole('button', { name: 'Show 561 more', exact: true });
        await expect(more).toBeInViewport();
        await expect(add).toHaveCount(role === 'admin' ? 1 : 0);
        if (role === 'admin') {
          await expect(add).toBeInViewport();
          await add.click();
          await expect(page.getByRole('dialog', { name: 'Define E2E test case' })).toBeVisible();
          await page.getByRole('button', { name: 'Close form' }).click();
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: info.outputPath(`delivery-cases-${role}-${width}.png`), fullPage: true });
        await more.click();
        await expect(rows).toHaveCount(566);
        await page.getByRole('button', { name: 'Show fewer', exact: true }).click();
        await expect(rows).toHaveCount(5);
        await more.click();
        await search.fill('delivery-55');
        await expect(rows).toHaveCount(5);
        await page.getByRole('button', { name: 'Show 5 more', exact: true }).click();
        await expect(rows).toHaveCount(10);
        await search.fill('delivery-565');
        await expect(rows).toHaveCount(1);
        await expect(rows.first()).toHaveAttribute('open', '');
        await search.fill('no-such-case');
        await expect(rows).toHaveCount(0);
        await search.fill('');
        await expect(rows).toHaveCount(5);
        await page.evaluate(() => scrollTo(0, 0));
      }
    } finally { await plane.close(); restore(); }
  });
}

for (const role of ['admin', 'reader'] as const) {
  test(`e2e:ui-delivery — retained controls and API authorization as ${role}`, async ({ page, context }, info) => {
    test.setTimeout(120_000); page.setDefaultTimeout(10_000);
    const repo = await gitRepo({ label: `ui-delivery-controls-${role}`, origin: true, files: {
      'mainworks.json': JSON.stringify({ featureMap: [{ name: 'Delivery', url: '/api/tests', traps: [] }], e2e: { serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 }, environments: { preview: { up: 'echo preview', down: 'echo down', list: 'echo []' } } } }),
      'e2e/cases/delivery-check.json': JSON.stringify({ id: 'delivery-check', title: 'Delivery check', target: 'any', required: false, tags: ['delivery'], steps: [{ kind: 'http', method: 'GET', path: '/api/tests', status: 200 }] }),
      'e2e/contract.json': JSON.stringify({ outcomes: [{ id: 'delivery', title: 'Delivery evidence', criteria: ['Visible'], cases: ['delivery-check'] }] }),
    } });
    const restore = pointRepositoryRoot(repo.root);
    const plane = await openLivePlane(context, `ui_delivery_controls_${role}`, { gitRunner: gitRunnerFor(repo.root), principals: [
      { id: 'operator', role: 'admin', sessionKind: 'human', token: operatorToken },
      { id: 'viewer', role: 'reader', sessionKind: 'human', token: 'test-viewer' },
      { id: 'release-builder', role: 'producer', token: 'test-release-builder' },
      { id: 'release-observer', role: 'producer', token: 'test-release-observer' },
    ] });
    await holdFirstLoad(context);
    try {
      await releaseFixture(plane.url, repo.head);
      await apiOk(plane.url, operatorToken, 'scenarios', { body: { ...scenarioDefinition(await loadCase(repo.root, 'e2e/cases/delivery-check.json')), expectedRevision: 0 } });
      await plane.engine.execute({ id: 'operator', role: 'admin' }, 'create', null, { type: 'chore', title: 'Judge Delivery layout', criteria: [{ id: 'AC-1', text: 'Owner can read the release', proofs: ['manual:delivery-layout', 'check:delivery-judgement', 'e2e:delivery-check'] }], closedQuestions: [{ criterion: 'AC-1', proof: 'check:delivery-judgement', question: 'Is delivery readable?', criteria: ['yes', 'no'], pass: 'yes', state: [{ kind: 'criterion' }] }] }, randomUUID());
      // More than a page of 50: both passing and failed runs, with real step evidence.
      for (let index = 0; index < 60; index++) await apiOk(plane.url, operatorToken, 'scenarios/delivery-check/runs', { body: {
        revision: 1, runId: `delivery-run-${index}`, baseUrl: plane.url, sha: repo.head, environment: 'local', durationMs: 10,
        outcome: index % 2 ? 'fail' : 'pass', executed: 1,
        failingStep: index % 2 ? { index: 0, name: 'Open Delivery', reason: 'Expected failed run' } : null,
        steps: [{ index: 0, name: 'Open Delivery', kind: 'http', outcome: index % 2 ? 'fail' : 'pass', output: ['Delivery response inspected'] }],
      } });
      const loaded = firstDashboardLoad(page);
      if (role === 'admin') await signInWithLink(page, plane.url, 'delivery');
      else await signIn(page, '#delivery', 'test-viewer');
      await loaded;
      await expect(page.getByRole('heading', { name: 'Delivery', exact: true })).toBeVisible();
      await apiOk(plane.url, operatorToken, 'scenarios/delivery-check/runs', { body: {
        revision: 1, runId: 'delivery-screenshot', baseUrl: plane.url, sha: repo.head, environment: 'local', durationMs: 10,
        outcome: 'pass', executed: 1, failingStep: null,
        steps: [{ index: 0, name: 'Open Delivery', kind: 'browser', outcome: 'pass', output: ['Delivery response inspected'] }],
        screenshots: [{ name: 'delivery.png', data: (await page.screenshot()).toString('base64'), stepIndex: 0 }],
      } });
      await openFold(page, 'Release check');
      await expect(page.getByRole('button', { name: 'Release settings', exact: true })).toHaveCount(role === 'admin' ? 1 : 0);
      if (role === 'admin') {
        await page.getByRole('button', { name: 'Release settings', exact: true }).click();
        await expect(page.getByLabel('Test stage before production')).toBeVisible();
        await go(page, 'releases');
      }
      await openFold(page, 'Candidate evidence');
      await page.getByRole('button', { name: 'Open test evidence' }).click();
      await openFold(page, 'Latest test runs');
      await expect(page.getByRole('region', { name: 'Coverage overview' })).toBeVisible();
      const feature = page.locator('[data-feature="Delivery"]');
      await feature.click(); await expect(feature).toHaveAttribute('aria-pressed', 'true'); await feature.click();
      for (const label of ['Only failing', 'Required', 'Optional']) {
        const chip = page.getByRole('button', { name: label, exact: true });
        await chip.click(); await chip.click();
      }
      await page.getByRole('searchbox', { name: 'Search cases' }).fill('delivery-check');
      await page.getByRole('searchbox', { name: 'Search cases' }).fill('');
      await openFold(page, 'How this works');
      await page.getByRole('button', { name: 'By item and criterion', exact: true }).click();
      for (const filter of ['Failing', 'Flaky', 'Never run', 'All']) await page.getByRole('button', { name: new RegExp(`^${filter} `) }).click();
      await page.getByRole('searchbox', { name: 'Filter by item' }).fill('no match');
      await expect(page.getByText('No test case matches this filter.')).toBeVisible();
      await page.getByRole('searchbox', { name: 'Filter by item' }).fill('');
      await openFold(page, 'History');
      await openFold(page, 'Evidence & Screenshots');
      await expect(page.getByText('Delivery response inspected').first()).toBeVisible();
      await expect(page.getByRole('img', { name: 'Screenshot delivery.png' })).toBeVisible();
      expect(await page.getByRole('img', { name: 'Screenshot delivery.png' }).evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      // GY-5617: History reads a page of 50 runs from the ledger when it opens; a page of older runs that cannot be read says so, and Show older runs reads it again.
      await expect(page.locator('ul.run-history > li')).toHaveCount(50);
      let refuse = true;
      await page.route(url => url.pathname === '/api/tests/delivery-check/runs' && url.searchParams.has('before'), route => refuse ? route.fulfill({ status: 503, json: { error: 'The run ledger is restarting' } }) : route.fallback());
      await page.getByRole('button', { name: 'Show older runs' }).click();
      await expect(page.locator('ul.run-history').locator('..').getByRole('alert')).toHaveText('Older runs could not be read (The run ledger is restarting). Show older runs tries again.');
      refuse = false;
      await page.getByRole('button', { name: 'Show older runs' }).click();
      await expect(page.locator('ul.run-history > li')).toHaveCount(61);
      await expect(page.locator('ul.run-history').locator('..').getByRole('alert')).toHaveCount(0);
      await openFold(page, 'Where tests run');
      await openFold(page, 'Lifecycle, waits and cleanup');
      await openFold(page, 'Manual and judged proofs');
      await expect(page.locator('[data-proof="manual:delivery-layout"]')).toBeVisible();
      await expect(page.locator('[data-proof="check:delivery-judgement"]')).toBeVisible();
      await page.locator('[data-proof="manual:delivery-layout"]').getByRole('link').click();
      await expect(page.getByRole('article', { name: 'Judge Delivery layout' })).toBeVisible();
      await page.getByRole('button', { name: '← Back' }).click();
      await openFold(page, 'Latest test runs');
      await expect(page.getByRole('button', { name: 'Define test cases' })).toHaveCount(role === 'admin' ? 1 : 0);
      if (role === 'admin') await page.getByRole('button', { name: 'Define test cases' }).click();
      await go(page, 'scenarios');
      await expect(page.getByRole('button', { name: 'View case runs' })).toHaveCount(0);
      await expect(page.locator('summary').filter({ hasText: 'Case definitions' })).toHaveCount(0);
      const caseRow = page.locator('details.delivery-row > summary').filter({ hasText: 'Delivery check' });
      await expect(caseRow).toBeVisible();
      await expect(caseRow).toContainText(/any · (pass|fail) \d+m ago/);
      await openFold(page, 'Delivery check');
      await expect(page.locator('main h1')).toHaveCount(1);
      await expect(page.getByRole('heading', { name: 'Test-case library' })).toHaveCount(0);
      await openFold(page, 'Version history');
      await openFold(page, 'Raw');
      await expect(page.getByRole('button', { name: '＋ New test case' })).toHaveCount(role === 'admin' ? 1 : 0);
      if (role === 'admin') {
        await page.getByRole('button', { name: '＋ New test case' }).click();
        await page.getByRole('button', { name: 'Close form' }).click();
        await page.getByRole('button', { name: 'Publish a new version' }).click();
        await page.locator('textarea[name=purpose]').fill('Updated through Delivery');
        await page.getByRole('button', { name: 'Publish test case', exact: true }).click();
        await expect(page.getByText('Updated through Delivery').first()).toBeVisible();
        expect((await apiOk(plane.url, operatorToken, 'scenarios')).filter((row: any) => row.id === 'delivery-check')).toHaveLength(2);
      } else {
        expect((await api(plane.url, 'test-viewer', 'scenarios', { body: { ...caseDefinition, expectedRevision: 1 } })).status).toBe(403);
        expect((await api(plane.url, 'test-viewer', 'release-stage/settings', { body: { enabled: false, testUrl: '', liveUrl: '', approvers: [] } })).status).toBe(403);
        expect((await api(plane.url, 'test-viewer', 'release-stage/approve', { body: { commit: repo.head } })).status).toBe(403);
      }
      await go(page, 'releases'); await openFold(page, 'Release history and reverts');
      await expect(page.locator('main h1')).toHaveCount(1);
      await expect(page.getByRole('heading', { name: 'Releases', exact: true })).toHaveCount(0);
      await expect(page.getByRole('main')).not.toContainText('service-scoped observers');
      for (const fold of ['Membership', 'Rollbacks', 'Incidents', 'Selection history']) await openFold(page, fold);
      await expect(page.getByText(/Last provider notification/)).toBeVisible();
      await expect(page.getByText(/release-two/).first()).toBeVisible();
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: width === 1280 ? 800 : 844 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: info.outputPath(`delivery-controls-${role}-${width}.png`), fullPage: true });
      }
      for (const [path, tab, closedRow, retry] of [
        ['delivery', 'releases', 'Release history and reverts', 'Retry loading releases'],
        ['tests', 'tests', 'Latest test runs', 'Retry loading tests'],
        ['scenarios/library', 'scenarios', null, 'Retry loading test cases'],
      ] as const) {
        await go(page, 'work');
        await page.route(`**/api/${path}`, route => route.abort('connectionrefused'));
        await go(page, tab);
        const button = page.getByRole('button', { name: retry });
        await expect(button).toBeVisible();
        await expect(page.getByRole('alert')).toHaveCount(1);
        if (closedRow) {
          const row = page.locator('details.delivery-row').filter({ hasText: closedRow });
          await expect(row).not.toHaveAttribute('open', '');
          await expect(row.locator('> summary > span')).toContainText('Unavailable');
          await expect(row.locator('> summary > span')).not.toContainText('reverts');
        }
        await page.unroute(`**/api/${path}`);
        await button.click();
        await expect(button).toHaveCount(0);
        if (closedRow) await expect(page.locator('details.delivery-row > summary').filter({ hasText: closedRow })).not.toContainText('Unavailable');
      }
    } finally { await plane.close(); restore(); }
  });
}

import { lifecycle } from '../tests/helpers/work-lifecycle';
import { itemObservation } from '../tests/helpers/observation-fixture';
import { deliverThroughLedger } from '../tests/helpers/ledger-delivery';
import { randomUUID } from 'node:crypto';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { deriveNotMoving } from '../src/daemon/stall-alarm';

// The full workload is written through lifecycle commands and the merge writer's ledger,
// rather than cloning a completed work document into Postgres.
test('e2e:ui-delivery — 25 not-moving, 5 held and 4000 delivered at desktop and phone sizes', async ({ page, context }, info) => {
  test.setTimeout(3_400_000);
  let serving = '', healthy = true;
  const app = await listen(createServer((_req, res) => { res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ commit: serving })); }));
  const repo = await gitRepo({ label: 'ui-delivery-workload', origin: true, files: {
    'check.mjs': 'process.exit(0);\n',
    'mainworks.json': JSON.stringify({ app: { healthUrl: app.url, url: app.url }, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } }),
  } });
  serving = repo.head;
  const restore = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, 'ui_delivery_workload', { gitRunner: gitRunnerFor(repo.root) });
  const owner = { id: 'operator', role: 'admin' as const };
  const worker = { id: 'builder', role: 'worker' as const };
  const scratch = await temporaryDirectory('ui-delivery-workspaces');
  try {
    for (let index = 0; index < 4030; index++) {
      let item = await lifecycle(plane.engine, owner, {
        type: 'chore', title: `Delivery workload ${index + 1}`,
        criteria: [{ id: 'AC-1', text: 'Delivery fixture', proofs: ['e2e:fixture'] }],
      }, index < 4000 ? { claim: worker, workspace: { path: await temporaryDirectory(`item-${index}`, scratch) }, submit: { pr: index + 1 } } : {});
      if (index < 4000) {
        item = await plane.engine.observe(item.id, item.revision, itemObservation(item, repo.head, repo.head, { reviews: [{ reviewer: 'reviewer', sha: repo.head, state: 'APPROVED' }], files: [] }));
        item = await deliverThroughLedger(plane.engine, item.id, repo.head);
        expect(item.stage).toBe('done');
      } else if (index < 4005) {
        await plane.engine.execute(owner, 'hold', item.id, { reason: 'Waiting for another change' }, randomUUID());
      } else {
        // Record an actual blocker on a claimed item; no timestamp or stage is patched.
        item = await plane.engine.execute(worker, 'claim', item.id, {}, randomUUID());
        await plane.engine.execute(worker, 'blocked', item.id, { epoch: item.epoch, reason: 'Test dependency unavailable' }, randomUUID());
      }
      if (index % 500 === 0) console.log(`Delivery workload: ${index + 1} real lifecycle writes`);
    }
    const fleet = await plane.engine.store.fleet();
    expect(fleet.filter(item => item.stage === 'done')).toHaveLength(4000);
    expect(fleet.filter(item => item.hold)).toHaveLength(5);
    expect(fleet.filter(item => item.blocker)).toHaveLength(25);
    // Advance the read clock, not the stored history, to inspect this persisted workload after the stall threshold.
    const later = Date.now() + 31 * 60_000;
    expect(deriveNotMoving(fleet, later).notMoving).toHaveLength(25);
    await writeFile(join(repo.root, 'check.mjs'), 'process.exit(1);\n');
    repo.git('add', 'check.mjs'); repo.git('commit', '-qm', 'Failed release candidate'); repo.git('push', '-q', 'origin', 'main');
    const gate = bootstrapGate('fixture/shop', repo.head);
    await runGate(gatePortsFixture({ fetch: async () => repo.git('rev-parse', 'HEAD'), catalog: async () => ['test:check.mjs'], core: async () => ['test:check.mjs'],
      run: async commit => { try { execFileSync(process.execPath, ['--input-type=module', '-e', repo.git('show', `${commit}:check.mjs`)]); return []; } catch { return ['test:check.mjs']; } },
      checkpoint: () => writeGateRecord(gateRecordPath(repo.root), gate),
    }), gate);
    await writeGateRecord(gateRecordPath(repo.root), gate);
    const loaded = firstDashboardLoad(page);
    await signInWithLink(page, plane.url, 'delivery');
    await loaded;
    await expect(page.getByLabel('Merged on main', { exact: true })).toContainText(repo.git('rev-parse', 'HEAD').slice(0, 8));
    await expect(page.locator('.delivery-row').first()).toContainText(/Failed|Held/);
    for (const state of ['failed', 'stale']) {
      if (state === 'stale') {
        healthy = false;
        await observedServing(repo.root, Date.now() + 61_000);
        await expect.poll(async () => (await apiOk(plane.url, operatorToken, 'status')).deliveryStatus.observed?.stale).toBe(true);
        await go(page, 'releases');
        await expect(page.getByLabel('Observed serving', { exact: true })).toContainText('Stale', { timeout: 20_000 });
      }
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 1280 ? 800 : 844 });
      for (const tab of ['releases', 'tests', 'scenarios']) {
        const loaded = answered(page, tab === 'releases' ? 'delivery' : tab === 'scenarios' ? 'scenarios/library' : tab);
        await go(page, tab);
        await loaded;
        await expect(page.getByRole('heading', { name: 'Delivery', exact: true })).toBeVisible();
        if (tab === 'tests') {
          await expect(page.locator('summary').filter({ hasText: 'Latest test runs' })).not.toContainText(/Loading|Unavailable/);
          await expect(page.locator('summary').filter({ hasText: 'Where tests run' })).toBeVisible();
        } else if (tab === 'releases') {
          await expect(page.locator('details.delivery-row > summary').filter({ hasText: 'Release history and reverts' })).not.toContainText(/Loading|Unavailable/);
        } else {
          await expect(page.getByText('No test cases yet.')).toBeVisible();
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const bottom = await page.locator('.delivery-page').evaluate(node => node.getBoundingClientRect().bottom);
        expect(bottom).toBeLessThan(width === 1280 ? 800 : 844);
        await page.screenshot({ path: info.outputPath(`delivery-workload-${state}-${tab}-${width}.png`), fullPage: true });
      }
    }
    }
  } finally { await plane.close(); restore(); await app.close(); }
});

/** A release, failed successor and requested inverse action, all through authenticated routes. */
async function releaseFixture(url: string, head: string) {
  const post = (path: string, body: unknown, token = operatorToken) => apiOk(url, token, path, { body });
  const environment = { id: 'production', revision: 1 };
  await post('validation/define', { kind: 'environment', id: environment.id, expectedRevision: 0, repository: 'fixture/shop', url: 'https://production.example.test', instance: 'production', immutable: true, services: ['web'], resources: ['production-account'], delivery: { freshnessSeconds: 300, approvalRequired: true } });
  for (const role of ['builder', 'observer']) await post('validation/define', { kind: 'registration', id: `release-${role}`, expectedRevision: 0, principalId: `release-${role}`, role, environment, adapterVersion: 'fixture-v1', proofs: [], enabled: true, ...(role === 'observer' ? { services: ['web'] } : {}) });
  const registration = { id: 'release-observer', revision: 1 };
  const lease = await post('delivery/lease', { registration }, 'test-release-observer');
  for (const [index, id] of ['release-one', 'release-two'].entries()) {
    const digest = `sha256:${String(index + 1).repeat(64)}`;
    const build = await post('delivery/build', { registration: { id: 'release-builder', revision: 1 }, sourceSha: head, buildInputsDigest: `sha256:${'d'.repeat(64)}`, artifacts: [{ service: 'web', digest }], provenanceUrl: 'https://ci.example.test/build' }, 'test-release-builder');
    await post('delivery/release', { id, expectedRevision: 0, environment, sourceSha: head, buildId: build.id, manifest: build.artifacts, members: [] });
    const release = { id, revision: 1 };
    const approval = await post('delivery/approve', { release, environment });
    await post('delivery/select', { environment, release, expectedGeneration: index, approvalId: approval.id });
    const at = new Date().toISOString();
    await post('delivery/observe', { registration, epoch: lease.epoch, environment, expectedGeneration: index + 1, snapshotId: id, observedAt: at, validFrom: at, validTo: at,
      services: [{ service: 'web', complete: true, instances: [{ instance: 'web-1', digest, measurement: 'provider', healthy: true }], deployment: { id, status: 'success', deployedAt: at } }],
    }, 'test-release-observer');
    await post('delivery/sweep', {});
  }
  const at = new Date().toISOString();
  await post('delivery/observe', { registration, epoch: lease.epoch, environment, expectedGeneration: 2, snapshotId: 'successor-failed', observedAt: at, validFrom: at, validTo: at,
    services: [{ service: 'web', complete: true, instances: [{ instance: 'web-1', digest: `sha256:${'2'.repeat(64)}`, measurement: 'provider', healthy: false }], deployment: { id: 'release-two', status: 'failed', deployedAt: at } }],
  }, 'test-release-observer');
  await post('delivery/sweep', {});
  await post('delivery/rollback', { environment, target: { id: 'release-one', revision: 1 }, expectedGeneration: 2, reason: 'Restore the last verified release' });
  await post('delivery/notify', { environment: 'production', provider: 'railway', payload: { status: 'FAILED' } }, 'test-viewer');
  // The inverse selection remains visible until its target is independently verified.
  const state = await apiOk(url, operatorToken, 'delivery');
  expect(state.environments[0].history).toHaveLength(3);
  expect(state.environments[0].incidents.length).toBeGreaterThan(0);
}

test('e2e:ui-delivery — GY-5600: a failing release check case names its failing step, why and its last output lines, at 1280 and 390 px with no horizontal scroll', async ({ page, context }, info) => {
  test.setTimeout(120_000); page.setDefaultTimeout(15_000);
  const repo = await gitRepo({ label: 'ui-delivery-failing-step', origin: true, files: { 'check.mjs': 'process.exit(0);\n' } });
  const gate = bootstrapGate('owner/project', repo.head);
  const output = [...Array.from({ length: 19 }, (_, index) => `red line ${index + 1}`), `expected 200, received 500 ${'x'.repeat(300)}`];
  gate.lastOutcome = { tip: repo.head, outcome: 'held', reason: 'the batch fails e2e:create-work-item', finishedAt: new Date().toISOString(), cases: {
    'create-work-item': { step: { index: 4, name: 'release the item' }, reason: 'expected status 200, got 500', output }, smoke: 'pass' } };
  await writeGateRecord(gateRecordPath(repo.root), gate);
  const restore = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, `ui_delivery_failing_step_${Date.now()}`, { repository: 'owner/project', gitRunner: gitRunnerFor(repo.root) });
  try {
    const loaded = firstDashboardLoad(page);
    await signInWithLink(page, plane.url, 'delivery');
    await loaded;
    await openFold(page, 'Candidate evidence');
    const failing = page.locator('[data-case="create-work-item"]');
    await expect(failing).toContainText('create-work-item · Failed at step 5, release the item: expected status 200, got 500');
    await expect(failing.locator('pre')).toContainText('red line 1');
    await expect(failing.locator('pre')).toContainText('expected 200, received 500');
    await expect(page.locator('[data-case="smoke"]')).toHaveText('smoke · Passed');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 1280 ? 800 : 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`delivery-failing-step-${width}.png`), fullPage: true });
    }
  } finally { await plane.close(); restore(); }
});
