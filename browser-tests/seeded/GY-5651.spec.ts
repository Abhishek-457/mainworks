import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { signInDatabase } from '../../tests/helpers/sign-in-database';
import { signInProcess } from '../../tests/helpers/sign-in-process';
import { serveXterm } from '../xterm';
import { explorePage, readOnly, settle, shownLoadingLine, type QaWalkDefect } from '../../scripts/qa-explore.mjs';

// GY-5651: the QA walk (scripts/goal-review-pages.mjs --explore) opens each disclosure in turn, the top bar's Caretaker
// list among them, and files a page that then shows a loading line. The live list reported the line a browser had been
// stuck on — 'Dashboard stuck on “Loading tests…” for over 10 s · Tests' — and on Map, Tests and Lead alike the walk read
// that reported line as the page's own and filed all three. A real browser against a real control plane, as on the install:
// the Tests page's read never answers past the page's own 10 s, so the page itself reports the line and the list carries
// it. Then the walk's own code explores each of the three pages at 390 and 1280 px and files none of them for a loading
// line, the list it opened carrying that report — and still files the page that is on one.
const operator = { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json' };
const reportedLine = 'Dashboard stuck on “Loading tests…” for over 10 s', reportedRow = `${reportedLine} · Tests`;
const walked = ['map', 'tests', 'lead'];
/** The walk's reading of the page as it stands: the loading line it is on, or null. */
const loadingLineNow = (page: Page) => page.evaluate(shownLoadingLine, false);
/** Opens the Caretaker list if it is closed, and checks it carries the reported line. */
const openList = async (page: Page) => {
  const fold = page.locator('header.main-top-bar details.caretaker-faults');
  if (await fold.getAttribute('open') === null) await fold.locator('summary').click({ timeout: 5_000 });
  await expect(fold.locator('.caretaker-faults-panel')).toContainText(reportedRow);
  return fold;
};

test('e2e:pages-seeded-review — GY-5651: the walk opens the Caretaker list over the stuck load a browser reported and files no loading line on Map, Tests or Lead', async ({ page }) => {
  test.setTimeout(180_000);
  const database = await signInDatabase();
  const http = await signInProcess(database.url);
  let held = false;
  try {
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.route('**/*', async route => {
      const { pathname, search } = new URL(route.request().url());
      // While `held`, the Tests page's read never answers, as a slow read on a loaded install leaves the page on its line.
      if (held && pathname === '/api/tests') return;
      const response = await route.fetch(pathname.startsWith('/api/') ? { url: http.url + pathname + search } : {}).catch(() => null);
      if (!response) return route.abort('connectionrefused').catch(() => {});
      await route.fulfill({ response }).catch(() => {});
    });
    // Registered after the catch-all, so the Lead terminal's library is answered before it.
    await serveXterm(page);
    const json = async (path: string, init?: RequestInit) => (await fetch(http.url + '/api/' + path, { ...init, headers: { ...operator, 'Idempotency-Key': randomUUID(), ...init?.headers } })).json() as Promise<any>;
    const faults = async () => (await json('status')).dashboardFaults ?? [];

    // The Tests page stays on its line, and after 10 s the page reports it: the control plane keeps the fault, in the words its list shows.
    held = true;
    const { code } = await json('sign-in-links', { method: 'POST' }) as { code: string };
    await page.goto('/#sign-in=' + code + '&tests');
    await expect(page.getByRole('status').filter({ hasText: 'Loading tests…' })).toBeVisible({ timeout: 15_000 });
    await expect.poll(faults, { timeout: 20_000, intervals: [250] }).toEqual([expect.objectContaining({ faultKey: 'tests:stuck_loading', route: 'tests', kind: 'stuck_loading', detail: 'Loading tests…', summary: reportedLine })]);
    held = false;

    // The walk, as the loop runs it: read-only, each page opened at its address, waited out, then explored disclosure by disclosure.
    const refused: string[] = [], defects: QaWalkDefect[] = [];
    await readOnly(page, refused);
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      for (const id of walked) {
        // Each page as the walk opens it, in a fresh document: nothing the last page left open lies over the next.
        await page.goto('about:blank');
        await page.goto(`/#${id}`);
        await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('header.main-top-bar summary.caretaker-count'), `${id}: the header counts the reported fault at ${width} px`).toContainText('Caretaker: 1 fault', { timeout: 15_000 });
        await settle(page, 15_000, 1);
        // The list carries the reported line, and read over the open list the page is on no loading line.
        const fold = await openList(page);
        expect(await loadingLineNow(page), `${id}: no loading line over the open list at ${width} px`).toBeNull();
        await fold.locator('summary').click({ timeout: 5_000 });
        // The walk opens the list itself: whether it did is watched, since a tap elsewhere closes it again.
        await fold.evaluate(node => { (window as any).opened = false; new MutationObserver(() => { if ((node as HTMLDetailsElement).open) (window as any).opened = true; }).observe(node, { attributes: true, attributeFilter: ['open'] }); });
        await explorePage(page, { url: '', page: id, width, name: `goal-review-${id}-${width}.png`, defects, refused });
        expect(await page.evaluate(() => (window as any).opened), `${id}: the walk opened the Caretaker list at ${width} px`).toBe(true);
      }
    }
    expect(defects.filter(defect => defect.symptom === 'stuck_loading'), 'the walk files no page for the line the list reports').toEqual([]);

    // The same walk still files a page that is on a loading line: the Tests page, its read held again.
    held = true;
    await page.goto('about:blank');
    await page.goto('/#tests');
    await expect(page.getByRole('status').filter({ hasText: 'Loading tests…' })).toBeVisible({ timeout: 15_000 });
    await settle(page, 2_000, 1);
    await explorePage(page, { url: '', page: 'tests', width: 1280, name: 'goal-review-tests-1280.png', defects, refused });
    expect(defects.filter(defect => defect.symptom === 'stuck_loading')).toEqual([{ route: 'tests', symptom: 'stuck_loading', detail: 'The tests page still shows "Loading tests…" after loading at 1280 px', screenshot: 'goal-review-tests-1280.png' }]);
  } finally {
    held = false;
    await http.close(); await database.close();
  }
});
