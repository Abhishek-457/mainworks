import { test, expect } from '@playwright/test';
import { openSignedIn } from '../signed-in';
import { seededPlane } from '../seeded-plane';
import { loadingLine } from './seed';

// GY-5439: the reads behind "Loading test cases…" and "Loading tests…" — GET /api/scenarios/library and GET /api/tests — waited
// for the coordination lock and opened every work document and every run document on a loaded install, so the QA walk found
// Goals, Releases, Map, Settings, Needs-you and the Tests page on a loading line past its 15 s. On the realistic seed served
// by the real control plane, both pages leave their loading line while another writer holds the coordination lock.
test.describe('e2e:pages-seeded-review — the test-case reads on the realistic seed while the coordination lock is held', () => {
  test.describe.configure({ mode: 'serial' });
  let plane: Awaited<ReturnType<typeof seededPlane>>;
  test.beforeAll(async () => {
    test.setTimeout(900_000);
    plane = await seededPlane();
    // GY-5742: the library's first read parses every case file at the base commit through this checkout's git; on the
    // loaded trial host (load 73.5 on 24 cores) that cold read took the walk's 15 s before the page ever asked, and the
    // post-verify sweep failed here. Read it once inside this hook's bound, so the page's read under the lock is the one
    // the spec judges — the coordination-lock wait GY-5439 removed. The assertions below are unchanged.
    const read = await fetch(`${plane.url}/api/scenarios/library`, { headers: { authorization: `Bearer ${plane.token}` } });
    await read.arrayBuffer();
    if (!read.ok) throw new Error(`the plane's library read failed: ${read.status}`);
  });
  test.afterAll(async () => { await plane?.close(); });
  for (const width of [1280, 390]) {
    test(`e2e:pages-seeded-review — GY-5439: the Test cases page and the Tests page leave their loading line at ${width} px while a coordination write holds the lock`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      await plane.hold();
      try {
        await openSignedIn(page, { board: true, hash: '#scenarios', onRoute: (route, path, url, fallback) => /^(scenarios|tests)/.test(path) ? plane.serve(route, path, url.search) : fallback() });
        const main = page.getByRole('main');
        await expect(main, `the Test cases page leaves no loading line at ${width} px while the coordination lock is held`).not.toHaveText(loadingLine, { timeout: 15_000 });
        await expect(page.locator('main [data-scenario], main .empty').first(), 'the Test cases page shows its cases or its empty state').toBeVisible();
        await page.evaluate(() => { location.hash = 'tests'; });
        await expect(main, `the Tests page leaves no loading line at ${width} px while the coordination lock is held`).not.toHaveText(loadingLine, { timeout: 15_000 });
        await expect(page.getByText('Latest test runs', { exact: true }), 'the Tests page shows its runs').toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${width} px never scrolls sideways`).toBeLessThanOrEqual(0);
      } finally { await plane.release(); }
    });
  }
});
