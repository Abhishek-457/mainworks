import { test, expect } from '@playwright/test';
import { NOW } from '../ui-board';
import { openSignedIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { iso, operatorLine, leadTyped, itemId, leadPollsHeld } from './seed';

// GY-5421: while the Lead's events load, the latest update says it is loading, never a false 'Nothing yet'; with no
// decision and no plan review it says so in a sentence. A filing that arrives shows once, its title left-aligned under the heading.
test('e2e:pages-seeded-review — GY-5421: the Lead page at 390 px loads, names an absent latest update, then shows a new filing once', async ({ page }) => {
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await serveXterm(page);
  await page.setViewportSize({ width: 390, height: 844 });
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  const ledger: unknown[] = [];
  const title = 'Cut the documentation to a short set';
  await openSignedIn(page, { board: true, hash: '#master', routes: { 'typed-input': leadTyped },
    onRoute: async (route, path, url, fallback) => {
      if (path !== 'events' || !url.searchParams.has('kind')) return fallback();
      await held;
      return route.fulfill({ json: ledger });
    } });
  await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.lead-feed > .lead-entry').last()).toContainText(operatorLine, { timeout: 15_000 });
  const latest = page.locator('[data-latest-update]');
  await expect(latest).toHaveText("Loading the Lead's latest update…");
  release();
  await expect(latest).toHaveText("Nothing yet: the Lead's decisions and plan reviews show here.");
  await expect(page.locator('[data-plan-review]')).toHaveCount(0);
  await leadPollsHeld(page);
  ledger.push({ seq: '43', work_id: itemId(title), actor: 'lead', kind: 'create', created_at: iso(-3 * 60_000), details: {} });
  // GY-5623: the page's next 15 s poll reads the filing; the spec fires it on the page clock, never waiting on a real 15 s.
  await page.clock.fastForward(15_000);
  const filed = latest.getByRole('button', { name: title });
  await expect(filed).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(title, { exact: true })).toHaveCount(1);
  expect(await filed.evaluate(element => getComputedStyle(element).textAlign)).toBe('left');
  // Older than the operator's long line, the filing is still what the feed opens at, its top on screen.
  await expect(latest).toHaveAttribute('data-kind', 'task');
  const heading = (await page.getByRole('heading', { name: 'Latest update' }).boundingBox())!;
  const feedBox = (await page.locator('.lead-feed').boundingBox())!;
  const card = (await latest.locator('.lead-card').boundingBox())!;
  expect(card.y, 'the filed card opens at the top of the feed').toBeGreaterThanOrEqual(feedBox.y - 1);
  expect(card.y, 'the filed card starts inside the feed').toBeLessThan(feedBox.y + feedBox.height);
  expect(card.x, 'the filed card lines up with the Latest update heading').toBeLessThanOrEqual(heading.x + 1);
  expect(card.x + card.width, 'the filed card ends on screen').toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});
