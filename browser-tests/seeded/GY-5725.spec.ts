import { test, expect, type Route } from '@playwright/test';
import { NOW } from '../ui-board';
import { openSignedIn } from '../signed-in';
import { loadingLine, seededMap } from './seed';

// GY-5725: the QA walk on the live install (39b7b9f5) caught Overview › Details › Awaiting release showing
// 'Loading work…' and the Map showing 'Reading the map…' after loading at 390 px. Both pages waited on one read
// whose answer the live control plane took 10-30 s to send under load, and printed a loading line until it came.
// Here the same reads answer 12 s late, as they did there, and neither page may show a loading line while it waits:
// Awaiting release names the merges it is waiting for, and the Map shows its default look and its own state.
const slow = async (route: Route, fallback: () => Promise<void>) => {
  await new Promise(resolve => setTimeout(resolve, 12_000));
  await fallback().catch(() => {});
};

for (const [width, height] of [[1280, 800], [390, 844]]) {
  test(`e2e:pages-seeded-review — GY-5725: at ${width} px a slow control plane leaves Overview's Awaiting release and the Map no loading line`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.setViewportSize({ width, height });
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    const map = await seededMap();
    // The live install's state: the served release holds every merge, so the station reads 0.
    await openSignedIn(page, { board: true, hash: '#overview', status: { live: { commit: 'c'.repeat(40), waiting: [] } },
      routes: { architecture: map.architecture, 'architecture/overlays': map.overlays, 'map-preferences': { theme: 'frontier', view: '2d' } },
      onRoute: async (route, path, url, fallback) => {
        // The live install's two slow reads: the panel's merged-not-live work, and the Map's architecture and saved look.
        if (path === 'work-snapshot' && url.searchParams.get('view') === 'closed' && url.searchParams.get('unreleased') === '1') return slow(route, fallback);
        if (path === 'architecture' || path === 'map-preferences') return slow(route, fallback);
        return fallback();
      } });

    // Nothing has merged on this seed, so the station says 0; opening it names that plainly and never a loading line.
    await expect(page.getByRole('region', { name: 'Changes by state' })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: '0 Awaiting release', exact: true }).click();
    const details = page.getByRole('region', { name: 'Details', exact: true });
    await expect(details).toBeVisible();
    await expect(details, `Awaiting release shows no loading line at ${width} px`).not.toHaveText(loadingLine);
    await expect(details, 'Awaiting release names its state at once').toContainText('No changes.');
    // Its slow read still lands: the panel stays settled and never turns into a loading line.
    await page.waitForTimeout(13_000);
    await expect(details).not.toHaveText(loadingLine);
    await expect(details).toContainText('No changes.');

    // The Map opens in its default look while the saved look and the map answer 12 s late: it states that plainly.
    await page.goto('/#map');
    await expect(page.locator('[data-map-page]')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('main'), `the Map shows no loading line at ${width} px`).not.toHaveText(loadingLine);
    await expect(page.locator('[data-map-page]')).not.toHaveAttribute('aria-busy', 'true');
    // The slow answers still draw the seeded map, and no line of it is left loading.
    await expect(page.locator('[data-map-scene]'), 'the seeded map draws once its read answers').toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('main')).not.toHaveText(loadingLine);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width} px`).toBe(true);
  });
}
