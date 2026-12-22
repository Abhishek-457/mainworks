import { test, expect, type Locator } from '@playwright/test';
import { openSignedIn } from '../signed-in';
import { testsLedger } from '../tests-ledger';
import { loadingLine } from './seed';
import { listItem, listItems, manualProofs } from '../../tests/helpers/tests-list-items';

// GY-5617: the Tests page over a live-sized ledger (browser-tests/tests-ledger-main.ts: 600 cases, 20 runs each) served by a
// real control plane. Its one read of the list stays under 1 MB and reads no case's runs; By item and criterion lists 50 cases
// with the failing ones first and the flaky ones after them, and each Show more adds 50 until all 600 are listed; opening a case's
// History reads its runs from tests/ID/runs; a read that fails says what to do and reopening reads them; a matrix cell opens its
// case's runs from wherever the case sits in the list. The ledger also holds the items a live install's list names (1,400
// items, 580 on one case and 753 on another, 1,222 manual proofs): the list names each by key, and an opened case shows the
// items that need it with their titles and criteria.

const ledgerCases = 600;
/** The ledger's case with two runs whose evidence was revoked (browser-tests/tests-ledger-main.ts). */
const revokedCase = 'ledger-case-599';
const ids = Array.from({ length: ledgerCases }, (_, i) => `ledger-case-${String(i).padStart(3, '0')}`);
const caseIds = (rows: Locator) => rows.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-case')));

test.describe('e2e:pages-seeded-review — GY-5617: the Tests page lists 50 cases at a time and reads a case\'s runs when it is opened', () => {
  test.describe.configure({ mode: 'serial' });
  let ledger: Awaited<ReturnType<typeof testsLedger>>;
  test.beforeAll(async () => { test.setTimeout(300_000); ledger = await testsLedger(); });
  test.afterAll(async () => { await ledger?.close(); });

  for (const width of [1280, 390]) {
    test(`e2e:pages-seeded-review — GY-5617: at ${width} px the Tests page lists 50 cases failing and flaky first behind Show more, and reads a case's runs when it is opened`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      const reads: { path: string; bytes: number }[] = [];
      page.on('requestfinished', request => { const path = new URL(request.url()).pathname; if (/^\/api\/tests(\/|$)/.test(path)) void request.sizes().then(sizes => reads.push({ path, bytes: sizes.responseBodySize })); });
      const listed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/tests').then(response => response.json());
      await openSignedIn(page, { board: true, hash: '#tests', onRoute: (route, path, url, fallback) => path.startsWith('tests') || path.startsWith('work/') ? ledger.serve(route, path, url.search) : fallback() });
      const list: { cases: { id: string; flaky: boolean; latest: { result: string } | null; links: string[] }[]; manual: unknown[] } = await listed;
      const main = page.getByRole('main');
      await expect(page.locator('summary').filter({ hasText: 'Latest test runs' }), `the Tests page shows at ${width} px`).toBeVisible({ timeout: 15_000 });
      await expect(main, `the Tests page leaves no loading line at ${width} px`).not.toHaveText(loadingLine, { timeout: 15_000 });

      // The list: under 1 MB for 600 cases, and no case's runs read before one is opened.
      await expect.poll(() => reads.find(read => read.path === '/api/tests')?.bytes, 'the one read of /api/tests').toBeLessThan(1_000_000);
      expect(reads.filter(read => read.path.endsWith('/runs')), 'no case is opened yet').toEqual([]);
      expect([list.cases[0]!.links.length, list.cases[1]!.links.length, list.manual.length], 'the list names every item and manual proof').toEqual([580, 753, manualProofs]);
      expect(JSON.stringify(list), 'no item title or criterion text is in the list').not.toContain(listItem(ids, 0).title);

      // 50 cases, failing first, then flaky; each Show more adds 50 until every case is listed.
      await page.locator('summary').filter({ hasText: 'Latest test runs' }).click();
      await page.getByRole('button', { name: 'By item and criterion' }).click();
      const rows = page.getByRole('table', { name: 'Test cases', exact: true }).locator('tbody > tr');
      const failing = list.cases.filter(entry => entry.latest?.result === 'fail'), flaky = list.cases.filter(entry => entry.latest?.result !== 'fail' && entry.flaky);
      const rest = list.cases.filter(entry => entry.latest?.result !== 'fail' && !entry.flaky);
      expect(list.cases).toHaveLength(ledgerCases);
      expect(failing.length, 'the ledger holds failing cases').toBeGreaterThan(0);
      expect(flaky.length, 'the ledger holds flaky cases whose latest run passed').toBeGreaterThan(0);
      const order = [...failing, ...flaky, ...rest].map(entry => entry.id);
      await expect(rows).toHaveCount(50);
      expect(await caseIds(rows), 'the first 50 cases: failing, then flaky').toEqual(order.slice(0, 50));
      for (const shown of [100, 150]) {
        await page.getByRole('button', { name: 'Show 50 more' }).click();
        await expect(rows).toHaveCount(shown);
        expect(await caseIds(rows)).toEqual(order.slice(0, shown));
      }
      for (let shown = 150; shown < ledgerCases; shown += 50) await page.getByRole('button', { name: 'Show 50 more' }).click();
      await expect(rows).toHaveCount(ledgerCases);
      expect(await caseIds(rows), 'Show more lists every case, in its order').toEqual(order);
      await expect(page.getByRole('button', { name: /^Show \d+ more$/ }), 'nothing is left to show').toHaveCount(0);
      expect(reads.filter(read => read.path.endsWith('/runs')), 'Show more reads the list again for no case').toEqual([]);

      // Opening a case reads its runs from tests/ID/runs: all 20, newest first, with its run and target, a failure with its failing step, and what the case checks.
      const first = order[0]!;
      const opened = rows.first();
      const runsRead = page.waitForResponse(response => new URL(response.url()).pathname === `/api/tests/${first}/runs` && response.request().method() === 'GET');
      await opened.locator('summary', { hasText: 'History' }).click();
      await runsRead;
      await expect(opened.locator(':scope > th > details > summary')).toContainText(`History · 20 runs`);
      await expect(opened).toContainText('A seeded repository case.');
      await expect(opened.locator('ul.run-history > li')).toHaveCount(20);
      const newest = opened.locator('ul.run-history > li').first();
      await expect(newest, 'the newest run first: a failure naming its failing step').toContainText(`× failed`);
      await expect(newest).toContainText(`e2e run gate-19-${first} · http://127.0.0.1:4400`);
      await expect(newest).toContainText(`failed at step 1 run browser-tests/${first}.spec.ts part 1: expected the page to read its items`);
      // What needs the case: each item that names it, with its title and the criterion in its own words.
      const needing = Array.from({ length: listItems }, (_, n) => listItem(ids, n)).filter(item => item.criteria[0]!.proofs.includes(`e2e:${first}`));
      const needs = opened.locator('details.case-items');
      await expect(needs.locator('summary')).toHaveText(`What needs it · ${needing.length} ${needing.length === 1 ? 'item' : 'items'}`);
      await needs.locator('summary').click();
      await expect(needs.locator('li')).toHaveCount(list.cases.find(entry => entry.id === first)!.links.length);
      await expect(needs.locator('li').first()).toContainText(needing.at(-1)!.title);
      await expect(needs.locator('li').first()).toContainText(`AC-1: ${needing.at(-1)!.criteria[0]!.text}`);

      // A read that fails says what to do, and reopening the case reads its runs.
      const second = order[1]!;
      let refuse = true;
      await page.route(url => url.pathname === `/api/tests/${second}/runs`, route => refuse ? route.fulfill({ status: 503, json: { error: 'The run ledger is restarting' } }) : route.fallback());
      const next = rows.nth(1);
      await next.locator('summary', { hasText: 'History' }).click();
      await expect(next.getByRole('alert')).toHaveText("This case's runs could not be read (The run ledger is restarting). Close and reopen History to try again.");
      await expect(next.locator('ul.run-history > li')).toHaveCount(0);
      refuse = false;
      await next.locator('summary', { hasText: 'History' }).click();
      await expect(next.locator(':scope > th > details')).not.toHaveAttribute('open', '');
      await next.locator('summary', { hasText: 'History' }).click();
      await expect(next.locator('ul.run-history > li')).toHaveCount(20);
      await expect(next.getByRole('alert')).toHaveCount(0);

      // A run whose evidence was revoked stays in its case's runs, marked, and decides no result.
      const revokedRow = page.locator(`tr[data-case="${revokedCase}"]`);
      await revokedRow.locator('summary', { hasText: 'History' }).click();
      await expect(revokedRow.locator(':scope > th > details > summary')).toContainText('History · 22 runs');
      await expect(revokedRow.locator('ul.run-history > li')).toHaveCount(22);
      await expect(revokedRow.locator('ul.run-history > li').nth(0)).toContainText('withdrawn');
      await expect(revokedRow.locator('ul.run-history > li').nth(1)).toContainText('withdrawn');
      await expect(revokedRow.locator('ul.run-history > li').nth(2)).not.toContainText('withdrawn');

      // A manual proof's row names its item by key; opened, it reads the item and shows its title and the criterion in its own words.
      const walk = listItem(ids, 0), proofRow = page.locator('tr[data-proof="manual:owner-walk/item-0-reads-its-page"]');
      await page.locator('details.delivery-row > summary').filter({ hasText: 'Manual and judged proofs' }).click();
      await expect(proofRow).toBeVisible();
      await expect(proofRow).not.toContainText(walk.title);
      await proofRow.locator('summary', { hasText: 'What it asks' }).click();
      await expect(proofRow).toContainText(walk.title);
      await expect(proofRow).toContainText(`AC-2: ${walk.criteria[1]!.text}`);

      // A matrix cell opens its case's runs from wherever the case sits: the list narrows to that case with History open, behind a chip that brings the list back.
      const far = order[120]!;
      expect(order.slice(0, 50), 'the case sits past the first page, and the failing filter hides it').not.toContain(far);
      await page.getByRole('button', { name: /^Failing \d+$/ }).click();
      await expect(rows).toHaveCount(failing.length);
      await page.getByRole('button', { name: 'Where each case runs' }).click();
      await page.getByRole('searchbox', { name: 'Search cases' }).fill(far);
      await page.locator(`tr[data-case="${far}"] td[data-column="served"] a`).click();
      await expect(rows).toHaveCount(1);
      expect(await caseIds(rows)).toEqual([far]);
      await expect(rows.first().locator(':scope > th > details')).toHaveAttribute('open', '');
      await expect(rows.first().locator('ul.run-history > li')).toHaveCount(20);
      expect(new URL(page.url()).hash, 'the link keeps the page on its own address').not.toBe(`#case-${far}`);
      await page.getByRole('button', { name: `Case: ${far} ×`, exact: true }).click();
      await expect(rows).toHaveCount(50);
      await expect(page.getByRole('button', { name: `All ${list.cases.length + list.manual.length}`, exact: true }), 'the filter that hid the case is lifted').toHaveAttribute('aria-pressed', 'true');

      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${width} px never scrolls sideways`).toBeLessThanOrEqual(0);
      await expect(main, `the Tests page is left on no loading line at ${width} px`).not.toHaveText(loadingLine);
    });
  }
});
