import { test, expect } from '@playwright/test';
import { answered, firstDashboardLoad, openSignedIn } from './signed-in';
import { workFixture } from '../tests/helpers/work-fixture';
import { dashboardWork } from '../src/store/dashboard-snapshot';
import { dashboardCounts } from '../src/model/dashboard-snapshot';

for (const width of [390, 1280]) test(`e2e:smoke — compact dashboard and lazy item details at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const now = Date.now(), at = new Date(now).toISOString();
  const open = workFixture({ id: '00000000-0000-4000-8000-000000000001', key: 'GY-1', title: 'Open snapshot task', goal: 'Snapshot goal', stage: 'backlog', description: 'Full open task description', createdAt: at, updatedAt: at, stageEnteredAt: at });
  const done = workFixture({ id: '00000000-0000-4000-8000-000000000002', key: 'GY-2', title: 'Delivered snapshot task', goal: 'Snapshot goal', stage: 'done', description: 'Full delivered task description', createdAt: at, updatedAt: at, stageEnteredAt: at,
    delivery: { mergeSha: 'a'.repeat(40), mergedAt: at, authorizationRevision: 1 } });
  const work = [open, done], reads: string[] = [];
  let snapshotAt = at;
  // GY-4922: the rows wait for the reads that carry them — the first open snapshot and board, and Work's shipped-today read — not for one 5 s locator window.
  const loaded = Promise.all([firstDashboardLoad(page), answered(page, 'work-snapshot', query => query.get('view') === 'closed')]);
  await openSignedIn(page, { work, now, status: { live: { commit: 'a'.repeat(40), waiting: [], weeklyWaiting: 0 } }, routes: { 'home-visit': { since: new Date(now - 60_000).toISOString() } }, onRoute: async (route, path, url, fallback) => {
    reads.push(path + url.search);
    if (path === `work/${done.id}` || path === `work/${done.key}`) return route.fulfill({ json: done });
    if (path === 'work-snapshot') {
      expect(route.request().headers()['x-mainworks-view']).toBe('dashboard');
      const closed = url.searchParams.get('view') === 'closed', context = url.searchParams.get('view') === 'details';
      return route.fulfill({ json: { work: context ? work : closed ? work.filter(w => w.stage === 'done').map(dashboardWork) : work.filter(w => w.stage !== 'done').map(dashboardWork), counts: dashboardCounts(work, now, new Date(now).setHours(0, 0, 0, 0)), now: snapshotAt, cursor: snapshotAt, jobs: [], view: closed ? 'closed' : 'dashboard' } });
    }
    return fallback();
  } });
  await loaded;
  await expect(page.locator('[data-row="GY-1"]')).toBeVisible();
  await expect(page.locator('[data-row="GY-2"]')).toBeVisible();
  expect(reads.some(path => path === `work/${open.id}` || path === `work/${done.id}`)).toBe(false);
  const opened = answered(page, `work/${open.id}`);
  await page.locator('[data-row="GY-1"] .card-open').click();
  await opened;
  await expect(page.getByRole('heading', { name: open.title, exact: true })).toBeVisible();
  expect(reads).toContain(`work/${open.id}`);
  // A deep link to a delivered item absent from the open snapshot resolves by key.
  const linked = Promise.all([answered(page, 'work/GY-2'), answered(page, `work/${done.id}`)]);
  await page.evaluate(() => { location.hash = '#GY-2'; });
  await linked;
  await expect(page.getByRole('heading', { name: done.title, exact: true })).toBeVisible();
  expect(reads).toContain('work/GY-2');
  expect(reads).toContain(`work/${done.id}`);
  done.title = 'Delivered snapshot task updated';
  snapshotAt = new Date(now + 10_000).toISOString();
  const reread = answered(page, `work/${done.id}`);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await reread;
  await expect(page.getByRole('heading', { name: done.title, exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const shippedSince = answered(page, 'work-snapshot', query => query.get('view') === 'closed' && query.get('after') === new Date(now - 60_000).toISOString());
  await page.evaluate(() => { location.hash = '#home'; });
  await shippedSince;
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Activity since last visit' }).click();
  await expect(page.locator('[data-since-counts]')).toContainText('1 went live');
  await expect(page.locator('[data-goal="Snapshot goal"]')).toContainText('of 2 merged · 0 live-verified');
  open.stage = 'done'; open.delivery = { mergeSha: 'b'.repeat(40), mergedAt: new Date(now + 20_000).toISOString(), authorizationRevision: 1 };
  snapshotAt = open.delivery.mergedAt;
  const delivered = answered(page, 'work-snapshot', query => query.get('view') === 'closed' && query.get('after') === at);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await delivered;
  await expect(page.locator('[data-toast="GY-1"]')).toContainText(open.title);
});
