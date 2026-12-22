import { test, expect } from '@playwright/test';
import { openSignedIn } from '../signed-in';
import { testsLedger } from '../tests-ledger';
import { loadingLine } from './seed';

// GY-5366: the Tests page over a live-sized ledger (browser-tests/tests-ledger-main.ts: 600 cases, 20 runs
// each with their step output) served by a real control plane finishes reading within the QA walk's 15 s
// at 1440 and 390 px in one read of at most 32 KB a case, and a run's step output still shows when its
// evidence is opened.
test.describe('e2e:pages-seeded-review — the Tests page over a live-sized ledger', () => {
  test.describe.configure({ mode: 'serial' });
  let ledger: Awaited<ReturnType<typeof testsLedger>>;
  test.beforeAll(async () => { test.setTimeout(300_000); ledger = await testsLedger(); });
  test.afterAll(async () => { await ledger?.close(); });
  for (const width of [1440, 390]) {
    test(`e2e:pages-seeded-review — the Tests page finishes reading a live-sized ledger at ${width} px`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      const reads: number[] = [];
      page.on('requestfinished', request => { if (new URL(request.url()).pathname === '/api/tests') void request.sizes().then(sizes => reads.push(sizes.responseBodySize)); });
      const listed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/tests').then(response => response.json());
      await openSignedIn(page, { board: true, hash: '#tests', onRoute: (route, path, url, fallback) => path.startsWith('tests') ? ledger.serve(route, path, url.search) : fallback() });
      const list: { cases: { matrix?: Record<string, { result: string }> }[] } = await listed;
      const runs = page.locator('summary').filter({ hasText: 'Latest test runs' });
      await expect(runs, `the Tests page shows at ${width} px`).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('main'), `the Tests page leaves no loading line at ${width} px`).not.toHaveText(loadingLine, { timeout: 15_000 });
      // The fold's line counts failing cases as the matrix does, over the ledger's served runs (GY-5617).
      const failing = list.cases.filter(entry => Object.values(entry.matrix ?? {}).some(cell => cell.result === 'fail')).length;
      await expect(runs).toContainText(failing ? `${failing} failing` : '600 proofs');
      // What a run prints stays out of the page's one read: each case's summary keeps within 32 KB, however long its steps' output.
      expect(reads.length, 'the Tests page read /api/tests').toBeGreaterThan(0);
      for (const bytes of reads) expect(bytes, `/api/tests: ${bytes} bytes for 600 cases`).toBeLessThanOrEqual(600 * 32_000);
      if (width !== 1440) { expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0); return; }
      await runs.click();
      await page.getByRole('button', { name: 'By item and criterion' }).click();
      const row = page.locator('tr[data-case="ledger-case-000"]');
      await row.locator('summary', { hasText: 'History' }).click();
      const evidence = row.locator('ul.run-history > li').first().locator('details.run-evidence');
      await expect(evidence.locator('summary')).toContainText('Evidence & Screenshots · 1 step');
      await evidence.locator('summary').click();
      await expect(evidence, 'opening a run shows its step output').toContainText('[chromium] › browser-tests/ledger-case-000.spec.ts:41:3');
    });
  }
});
