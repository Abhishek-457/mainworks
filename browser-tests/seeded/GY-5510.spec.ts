import { test, expect } from '@playwright/test';
import { NOW, boardWork, realDeliveredWork } from '../ui-board';
import { dashboardWork } from '../../src/store/dashboard-snapshot';
import { openSignedIn } from '../signed-in';
import { checkBuilderList } from '../builder-ui-preflight';
import { iso, minute } from './seed';

// GY-5510: the owner opened Overview › Details › Awaiting release and got 'Could not load work', because the panel
// downloaded the whole closed history (15 MB) to show a handful of items. Here that closed-history read answers 10 s
// late, as on the loaded live install, and Awaiting release still lists its rows promptly from its own narrow read.
for (const [width, height] of [[1280, 800], [390, 844]]) {
  test(`e2e:pages-seeded-review — GY-5510: at ${width} px Awaiting release lists its merged-not-live rows while the closed-history read answers 10 s late`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize({ width, height });
    const template = realDeliveredWork()[0];
    const merged = (n: number, title: string, hoursAgo: number) => ({ ...template, id: `00000000-0000-4000-9510-${String(n).padStart(12, '0')}`, key: `GY-${n}`, title,
      stageEnteredAt: iso(-hoursAgo * 60 * minute), updatedAt: iso(-hoursAgo * 60 * minute), delivery: { ...template.delivery, mergeSha: String(n).repeat(40).slice(0, 40), mergedAt: iso(-hoursAgo * 60 * minute) } });
    // One merge the served release holds and 25 merged after it: the panel's first five rows, then Show 20 more.
    const done = [merged(500, 'Change live since this morning', 6), ...Array.from({ length: 25 }, (_, i) => merged(501 + i, `Change ${501 + i} merged after the release`, 2))];
    const waiting = done.slice(1).map(item => item.key);
    const all = [...boardWork(), ...done];
    const status = { live: { commit: 'c'.repeat(40), waiting } };
    let slowReads = 0;
    await openSignedIn(page, { board: true, hash: '#overview', status, onRoute: async (route, path, url, fallback) => {
      if (path !== 'work-snapshot') return fallback();
      if (url.searchParams.get('view') !== 'closed') return route.fulfill({ json: { work: all.filter(item => item.stage !== 'done').map(dashboardWork), jobs: [], now: iso(0) } });
      // The narrow read answers at once; the whole closed history answers 10 s late.
      if (url.searchParams.get('unreleased') === '1') return route.fulfill({ json: { work: done.filter(item => waiting.includes(item.key)), jobs: [], now: iso(0) } });
      slowReads++;
      await new Promise(resolve => setTimeout(resolve, 10_000));
      return route.fulfill({ json: { work: done, jobs: [], now: iso(0) } }).catch(() => {});
    } });
    await page.getByRole('button', { name: /^25 Awaiting release$/ }).click();
    const details = page.getByRole('region', { name: 'Details', exact: true });
    await expect(details.locator('.overview-row').first(), 'Awaiting release lists its rows without waiting on the closed history').toBeVisible({ timeout: 5_000 });
    await checkBuilderList(details, '.overview-row', 25);
    await expect(details).not.toContainText('Change live since this morning');
    // Past the slow read's 10 s, the rows stand and the panel never reads 'Could not load work'.
    await page.waitForTimeout(11_000);
    await expect(details).not.toContainText('Could not load work');
    await expect(details.locator('.overview-row')).toHaveCount(5);
    expect(slowReads, 'Awaiting release never asks for the whole closed history').toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width} px`).toBe(true);
  });
}
