import { test, expect } from '@playwright/test';
import { fleetView } from '../../src/model/registry';
import { NOW } from '../ui-board';
import { openSignedIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { registry, costs, delivery, seededPlanReview, seededMap } from './seed';

// GY-5360 AC-1: Command Palette click-to-run, ⌘K+Esc keeps an open item open, all 7 destinations rank ahead of matching task titles, g-key chords, and / focuses Work search.
test('e2e:pages-seeded-review — command palette click-to-run, open item preserved on Cmd/Ctrl+K, 7 destinations ranked first, chords and / search focus', async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await serveXterm(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const map = await seededMap();
  await openSignedIn(page, { board: true, hash: '#work', status: { project: { delivery }, setup: { lastReview: seededPlanReview } }, routes: { 'agent-registry': fleetView(registry, NOW), costs, architecture: map.architecture, 'architecture/overlays': map.overlays } });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-row]').first()).toBeVisible({ timeout: 15_000 });

  const palette = page.getByRole('dialog', { name: 'Command palette' });
  const search = palette.getByLabel('Search commands');
  const options = palette.getByRole('option');

  // All 7 destinations rank ahead of matching task titles (seeded board has GY-22 "Show the delivery date…" and GY-15 "Add dark mode to settings").
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  for (const destination of ['Overview', 'Work', 'Milestones', 'Delivery', 'Map', 'Lead', 'Settings']) {
    await search.fill(destination);
    await expect(options.first(), `${destination} ranks first in Command Palette`).toContainText(destination);
    await expect(options.first(), `${destination} is a navigation command`).toContainText('Go');
  }
  await search.fill('Delivery');
  await expect(options.nth(1), 'matching task ranks after Delivery destination').toContainText('Show the delivery date on each order');
  await search.fill('Settings');
  await expect(options.nth(1), 'matching task ranks after Settings destination').toContainText('Add dark mode to settings');

  // Clicking a Command Palette destination executes it and closes the palette.
  await search.fill('Delivery');
  await options.first().click();
  await expect(palette).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Delivery', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

  // Clicking a Command Palette work item opens that item.
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await search.fill('GY-15');
  await options.first().click();
  await expect(palette).toHaveCount(0);
  await expect(page.locator('article.item-page')).toContainText('Add dark mode to settings');

  // Pressing Cmd/Ctrl+K then Esc on an open item keeps the item open.
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await expect(page.locator('article.item-page')).toContainText('Add dark mode to settings');
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);
  await expect(page.locator('article.item-page')).toContainText('Add dark mode to settings');

  // g-key nav chords reach the destinations.
  await page.keyboard.press('g');
  await page.keyboard.press('o');
  await expect(page.getByRole('region', { name: 'Changes by state' })).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('g');
  await page.keyboard.press('g');
  await expect(page.getByRole('heading', { name: 'Milestones', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('g');
  await page.keyboard.press('d');
  await expect(page.getByRole('heading', { name: 'Delivery', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('g');
  await page.keyboard.press('p');
  await expect(page.getByRole('heading', { name: 'Map', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('g');
  await page.keyboard.press('m');
  await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('g');
  await page.keyboard.press(',');
  await expect(page.getByRole('heading', { name: 'Settings', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('g');
  await page.keyboard.press('w');
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

  // / focuses Work search on Work and from another page without typing '/'.
  const workSearch = page.getByLabel('Search work');
  await page.keyboard.press('/');
  await expect(workSearch).toBeFocused();
  await expect(workSearch).toHaveValue('');
  await workSearch.evaluate(element => (element as HTMLElement).blur());
  await page.keyboard.press('g');
  await page.keyboard.press('m');
  await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('/');
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(workSearch).toBeFocused();
  await expect(workSearch).toHaveValue('');
});
