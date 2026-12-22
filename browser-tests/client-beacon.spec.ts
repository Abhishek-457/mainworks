import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { signInDatabase } from '../tests/helpers/sign-in-database';
import { signInProcess } from '../tests/helpers/sign-in-process';
import { checkBuilderList } from './builder-ui-preflight';

// e2e:client-beacon — GY-5269: the dashboard tells the control plane when a script error escapes it, when a read
// fails and when a loading line stays for over 10 s, each once per page, kind and session, and the Caretaker
// list in the top bar shows each fault once. A real browser holds the built dashboard open against a real control plane on a
// temporary Postgres; the page's reads reach the control plane through this test, as in dashboard-live-new-item.

interface Fault { route: string; kind: string; detail: string; version: string | null; count: number }
const operator = { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json' };
const version = 'b'.repeat(40);

test('e2e:client-beacon — a read that never answers and a script error each post one fault after the page sees them, repeats post none, and the Caretaker list shows each once', async ({ page }) => {
  test.setTimeout(120_000);
  const database = await signInDatabase();
  // The control plane reports the commit it runs, which the page sends beside each fault.
  const priorBuild = process.env.MAINWORKS_BUILD_SHA;
  process.env.MAINWORKS_BUILD_SHA = version;
  const http = await signInProcess(database.url);
  const posted: Fault[] = [];
  let held = 0;
  try {
    const json = async (path: string, init?: RequestInit) => (await fetch(http.url + '/api/' + path, { ...init, headers: { ...operator, 'Idempotency-Key': randomUUID(), ...init?.headers } })).json() as Promise<any>;
    const faults = async (): Promise<Fault[]> => (await json('status')).dashboardFaults ?? [];
    const lines = async () => (await faults()).map(fault => `${fault.route} ${fault.kind} ${fault.detail}`);
    // The Tests page's read never answers; every other request reaches the control plane.
    await page.route('**/*', async route => {
      const { pathname, search } = new URL(route.request().url());
      if (pathname === '/api/tests') { held++; return; }
      if (pathname === '/api/caretaker/faults') posted.push(route.request().postDataJSON() as Fault);
      const response = await route.fetch(pathname.startsWith('/api/') ? { url: http.url + pathname + search } : {}).catch(() => null);
      if (!response) return route.abort('connectionrefused').catch(() => {});
      await route.fulfill({ response }).catch(() => {});
    });
    const { code } = await json('sign-in-links', { method: 'POST' }) as { code: string };
    await page.goto('/#sign-in=' + code + '&tests');
    // The Tests tab sits under Delivery's one heading (GY-4953): its own named region says the page is open.
    await expect(page.getByRole('region', { name: 'Tests', exact: true })).toBeVisible({ timeout: 15_000 });
    const pill = page.locator('header.main-top-bar .caretaker-pill');
    await expect(pill).toHaveAttribute('data-caretaker-faults', '0');

    // The page's loading line stays because its read never answers; a line under 10 s is no fault yet.
    const opened = Date.now();
    await expect(page.getByRole('status').filter({ hasText: 'Loading tests…' })).toBeVisible();
    await page.waitForTimeout(6_000);
    expect(held).toBeGreaterThanOrEqual(1);
    expect(await lines()).toEqual([]);
    expect(posted).toEqual([]);

    // After 10 s the page posts one stuck_loading fault for its route, with the version it runs.
    await expect.poll(lines, { timeout: 20_000, intervals: [250] }).toEqual(['tests stuck_loading Loading tests…']);
    expect(Date.now() - opened, 'the stuck line is reported after 10 seconds, not before').toBeGreaterThanOrEqual(10_000);
    expect(await faults()).toEqual([expect.objectContaining({ route: 'tests', kind: 'stuck_loading', version, count: 1 })]);

    // A script error that escapes the page posts one error fault.
    await page.evaluate(() => { setTimeout(() => { throw new Error('beacon crash'); }, 0); });
    await expect.poll(lines, { timeout: 10_000, intervals: [250] }).toEqual(['tests error beacon crash', 'tests stuck_loading Loading tests…']);

    // Repeats in the same session add none: another error, an unhandled rejection and the line still stuck.
    await page.evaluate(() => { setTimeout(() => { throw new Error('beacon crash again'); }, 0); setTimeout(() => { Promise.reject(new Error('beacon rejection')); }, 0); });
    await page.waitForTimeout(3_000);
    expect(posted.map(fault => `${fault.route} ${fault.kind}`).sort(), 'the page posts each page and kind once').toEqual(['tests error', 'tests stuck_loading']);
    expect(await faults(), 'the control plane keeps one fault per page and kind').toEqual([
      expect.objectContaining({ route: 'tests', kind: 'error', detail: 'beacon crash', version, count: 1 }),
      expect.objectContaining({ route: 'tests', kind: 'stuck_loading', detail: 'Loading tests…', version, count: 1 }),
    ]);

    // The Caretaker list shows each once: the count is two, and its list has one line per fault, each opening its page.
    await expect(pill).toHaveAttribute('data-caretaker-faults', '2');
    await expect(pill).toContainText('2 faults');
    await pill.locator('summary.caretaker-count').click();
    const list = page.getByRole('list', { name: 'Caretaker faults' });
    await expect(list.getByRole('link')).toHaveCount(2);
    const stuck = list.getByRole('link').filter({ hasText: 'stuck' }), crash = list.getByRole('link').filter({ hasText: 'error' });
    await expect(stuck).toHaveText(/Dashboard stuck on “Loading tests…” for over 10 s · Tests$/);
    await expect(crash).toHaveText(/Dashboard error: beacon crash · Tests$/);
    await crash.click();
    await expect(list).toBeHidden();
    await expect(page).toHaveURL(/#tests$/);
    await expect(page.getByRole('region', { name: 'Tests', exact: true }), 'the fault opens the page it names').toBeVisible();

    // Six faults of the dashboard's own, four more filed through the route: at 1280 and 390 px the list keeps five rows and folds the sixth, fits the page, and a line opens its page.
    for (const [route, kind, detail] of [['work', 'error', 'TypeError: board is undefined'], ['goals', 'stuck_loading', 'Loading goals…'], ['map', 'failed_request', 'GET /api/flow answered 503'], ['item', 'stuck_loading', 'Loading…']])
      await json('caretaker/faults', { method: 'POST', body: JSON.stringify({ route, kind, detail, version }) });
    // Filed through the route, the four reach the page on its next 5 s poll (web/main.tsx), so the wait outlasts one poll and its read.
    await expect(pill).toHaveAttribute('data-caretaker-faults', '6', { timeout: 15_000 });
    const panel = pill.locator('.caretaker-faults-panel');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await pill.locator('summary.caretaker-count').click();
      await checkBuilderList(panel, 'li', 6);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width} px`).toBe(true);
      for (const link of await panel.getByRole('link').all()) expect(await link.evaluate(el => el.scrollWidth <= el.clientWidth), `a fault line wraps inside the list at ${width} px`).toBe(true);
      await panel.getByRole('link').filter({ hasText: 'Dashboard error: beacon crash' }).click();
      await expect(panel).toBeHidden();
      await expect(page).toHaveURL(/#tests$/);
    }
  } finally {
    if (priorBuild === undefined) delete process.env.MAINWORKS_BUILD_SHA; else process.env.MAINWORKS_BUILD_SHA = priorBuild;
    await http.close(); await database.close();
  }
});
