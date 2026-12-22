import { test, expect, type Page } from '@playwright/test';
import { fleetView } from '../../src/model/registry';
import { isClosed } from '../../src/model';
import { NOW, boardWork } from '../ui-board';
import { openPlace, openSignedIn, type ApiFixtureOptions } from '../signed-in';
import { checkBuilderList } from '../builder-ui-preflight';
import { costs, delivery, flow, registry } from './seed';

// GY-5362: no accordion stands between the owner and a page's content. The Settings Costs and Accounts tabs show their one
// panel at once, a task's acceptance criteria read as a flat checklist, Overview opens on its heading with no bottom drawer,
// and a phone's bottom bar holds at most five destinations with the version line in the menu rather than pinned over the page.
const commit = '355416b0c0ffee355416b0c0ffee355416b0c0';
const open = (page: Page, hash: string, more: Partial<ApiFixtureOptions> = {}) => openSignedIn(page, { board: true, hash,
  status: { project: { delivery }, build: { commit }, serving: { commit, deployedAt: new Date(NOW - 4 * 60_000).toISOString() } },
  routes: { 'agent-registry': fleetView(registry, NOW), costs, flow }, ...more });
const noSideScroll = async (page: Page, where: string) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${where} never scrolls sideways`).toBeLessThanOrEqual(0);
/** The version lines on the page and how each is placed: none may be pinned to the viewport. */
const versionPositions = (page: Page) => page.locator('.version-label').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).position));

for (const width of [1280, 390]) {
  test(`e2e:pages-seeded-review — GY-5362: Settings Costs and Accounts show their panel without an accordion at ${width} px`, async ({ page }) => {
    await page.clock.setFixedTime(new Date(NOW));
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await open(page, '#settings');
    const settings = page.getByRole('region', { name: 'Settings', exact: true });
    await expect(settings).toBeVisible({ timeout: 15_000 });
    for (const [tab, heading, setting] of [['Costs', 'Costs', 'costs'], ['Accounts', 'Accounts', 'agents']] as const) {
      await settings.getByRole('tab', { name: tab, exact: true }).click();
      const panel = settings.getByRole('tabpanel', { name: tab });
      await expect(panel.locator('details.settings-row'), `${tab}: no accordion row to open`).toHaveCount(0);
      await expect(panel.locator(`[data-setting="${setting}"]`)).toBeVisible();
      await expect(panel.getByRole('heading', { name: heading, exact: true, level: 1 }), `${tab}: its page shows at once`).toBeVisible();
      await expect(page, `${tab}: one click, and the address names the page, as its row used to`).toHaveURL(new RegExp(`#${setting}$`));
      await noSideScroll(page, `Settings ${tab} at ${width}`);
    }
    await expect(settings.getByRole('tabpanel', { name: 'Accounts' })).toContainText('claude-a');
  });

  test(`e2e:pages-seeded-review — GY-5362: a task's acceptance criteria read as a flat checklist at ${width} px`, async ({ page }) => {
    await page.clock.setFixedTime(new Date(NOW));
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await open(page, '#GY-16');
    const item = page.locator('article.item-page');
    await expect(item).toBeVisible({ timeout: 15_000 });
    await item.getByRole('tab', { name: 'Details' }).click();
    const requirements = item.getByRole('region', { name: 'Requirements' });
    await expect(requirements.locator('.criterion')).toHaveCount(3);
    await expect(requirements.locator('details'), 'no criterion folds behind a summary').toHaveCount(0);
    await expect(requirements.locator('summary'), 'no criterion line opens anything').toHaveCount(0);
    for (const text of ['A refused login says when to try again.', 'Normal sign-ins are not slowed down.'])
      await expect(requirements.getByText(text), 'each criterion shows its whole text').toBeVisible();
    await noSideScroll(page, `the task's criteria at ${width}`);
  });

  test(`e2e:pages-seeded-review — GY-5362: Overview opens on its heading, then the velocity strip, with no bottom drawer at ${width} px`, async ({ page }) => {
    await page.clock.setFixedTime(new Date(NOW));
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await open(page, '#overview');
    const heading = page.getByRole('heading', { name: 'Overview', level: 1 });
    await expect(heading).toBeVisible({ timeout: 15_000 });
    const strip = page.locator('[data-velocity]');
    await expect(strip).toBeVisible();
    await expect(strip.locator('[data-velocity-speed]'), 'the strip shows its live speed').toBeVisible();
    expect(await heading.evaluate((h, s) => !!(h.compareDocumentPosition(s!) & Node.DOCUMENT_POSITION_FOLLOWING), await strip.elementHandle()), 'the heading comes before the velocity strip').toBe(true);
    const top = (await heading.boundingBox())!.y, stripTop = (await strip.boundingBox())!.y;
    expect(top, 'the heading sits above the velocity strip').toBeLessThan(stripTop);
    await expect(page.locator('.overview-console details'), 'no drawer folds Overview\'s pages away').toHaveCount(0);
    // Its other views are links in view, not in a drawer: Work lists opens the seed's open items, five at first, and Close shuts it.
    const details = page.getByRole('region', { name: 'Details', exact: true });
    await expect(details).toHaveCount(0);
    await page.getByRole('button', { name: 'Work lists', exact: true }).click();
    await checkBuilderList(details, '.overview-items > li', boardWork().filter(item => item.stage !== 'done' && !isClosed(item)).length);
    await noSideScroll(page, `Overview's work lists at ${width}`);
    await details.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(details).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Work lists', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await noSideScroll(page, `Overview at ${width}`);
  });
}

test('e2e:pages-seeded-review — GY-5362: a failed read behind a tab of one setting says so on the tab at once, with no row to open first, at 390 px', async ({ page }) => {
  await page.clock.setFixedTime(new Date(NOW));
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, '#settings', { routes: { 'agent-registry': fleetView(registry, NOW) }, onRoute: (route, path, url, fallback) =>
    path === 'costs' || path === 'agent-registry' ? route.fulfill({ status: 500, json: { error: path === 'costs' ? 'Costs are unavailable' : 'The registry is away' } }) : fallback() });
  const settings = page.getByRole('region', { name: 'Settings', exact: true });
  for (const [tab, fact, alert, action] of [['Costs', 'Costs could not be read.', 'Costs are unavailable', null], ['Accounts', 'The accounts could not be read.', 'The registry is away', 'Retry loading the accounts']] as const) {
    await settings.getByRole('tab', { name: tab, exact: true }).click();
    const panel = settings.getByRole('tabpanel', { name: tab });
    await expect(panel.locator('.page-fact').first(), `${tab}: its page names the failed read`).toHaveText(fact);
    await expect(panel.getByRole('alert'), `${tab}: the error says what failed`).toContainText(alert);
    await expect(panel.locator('details.settings-row'), `${tab}: still no accordion row`).toHaveCount(0);
    if (action) await expect(panel.getByRole('button', { name: action })).toBeVisible();
    await noSideScroll(page, `Settings ${tab} after a failed read at 390`);
  }
});

test('e2e:pages-seeded-review — GY-5362: a phone\'s bottom bar holds at most five destinations, and the version line sits in the menu, not over the page', async ({ page }) => {
  await page.clock.setFixedTime(new Date(NOW));
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, '#work');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toBeVisible({ timeout: 15_000 });
  const shown = nav.locator('a.nav-link:visible');
  expect(await shown.count(), 'at most five destinations in the bottom bar').toBeLessThanOrEqual(5);
  await expect(page.locator('.version-label:visible'), 'no version line pinned over the page').toHaveCount(0);
  expect(await versionPositions(page), 'no version line is pinned to the viewport').not.toContain('fixed');
  // The destinations the bar leaves out, and the version, are in the menu.
  await page.locator('details.account-menu > summary').click();
  const menu = page.locator('.account-menu-panel');
  const label = menu.locator('.version-label');
  await expect(label).toContainText('355416b');
  expect(await label.evaluate(node => getComputedStyle(node).position), 'the version line flows in the menu').not.toBe('fixed');
  // As when it sat in the page's corner, it covers no control: nothing in the menu shares its box.
  expect(await label.evaluate(node => {
    const box = node.getBoundingClientRect();
    const overlaps = (other: Element) => { const r = other.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left < box.right && r.right > box.left && r.top < box.bottom && r.bottom > box.top; };
    return [...document.querySelectorAll('.account-menu-panel button, .account-menu-panel a[href]')].filter(other => !other.contains(node) && overlaps(other)).map(other => other.outerHTML.slice(0, 120));
  }), 'the version line covers no control in the menu').toEqual([]);
  const box = (await label.boundingBox())!;
  expect(box.x, 'the version line starts on screen').toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, 'the version line ends on screen').toBeLessThanOrEqual(390);
  for (const name of ['Milestones', 'Delivery', 'Map', 'Lead', 'Settings', 'Overview', 'Work']) {
    const inBar = await nav.getByRole('link', { name: new RegExp(`^${name}`) }).isVisible();
    if (!inBar) await expect(menu.getByRole('navigation', { name: 'More places' }).getByRole('link', { name, exact: true }), `${name} is reachable from the menu`).toBeVisible();
  }
  await menu.getByRole('link', { name: 'Delivery', exact: true }).click();
  await expect(menu, 'the menu closes once a place is chosen').toBeHidden();
  await expect(nav.locator('[data-nav="delivery"]')).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/#delivery$/);
  await openPlace(page, 'Map');
  await expect(nav.locator('[data-nav="map"]')).toHaveAttribute('aria-current', 'page');
  // With no link of its own in the bar, the place in view is marked where its link is: in the menu.
  await page.locator('details.account-menu > summary').click();
  await expect(menu.getByRole('link', { name: 'Map', exact: true }), 'the menu marks the place in view').toHaveAttribute('aria-current', 'page');
  await expect(menu.getByRole('link', { name: 'Delivery', exact: true })).not.toHaveAttribute('aria-current');
  await page.locator('details.account-menu > summary').click();
  await openPlace(page, 'Settings');
  await expect(nav.locator('[data-nav="settings"]')).toHaveAttribute('aria-current', 'page');
  await noSideScroll(page, 'the bottom bar at 390');
});
