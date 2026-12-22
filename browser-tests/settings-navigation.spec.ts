import { test, expect, type Page } from '@playwright/test';
import { firstDashboardLoad, openPlace, openSignedIn } from './signed-in';
import { openSetting } from './settings-row';

// GY-3598, GY-4959: the places. Settings holds the Workers, Costs, Accounts, Delivery and More tabs,
// with Setup, Slack and Operator automation for the admin alone; Product sits under Lead and
// Test cases under Delivery. Each is reached by click and by keyboard at 1280px and 390px,
// the old direct links still open, and nothing scrolls sideways.

// This journey starts in Work; an address without a fragment opens Home.
// GY-4922: a page's heading waits for the dashboard's first load to be answered, not for one 5 s locator window.
async function open(page: Page, role: string, hash = '#work') {
  const loaded = firstDashboardLoad(page);
  await openSignedIn(page, {
    board: role, hash,
    routes: { 'operator-agents': [{ id: 'a', displayName: 'Master loop', capabilities: ['work.create'], scope: { repositories: [], workItems: [] }, fingerprints: [], revision: 1, revokedAt: null, lastMutation: { kind: 'create', actor: 'operator', at: '2026-01-01T00:00:00Z', reason: 'Scoped master loop' } }] },
  });
  await loaded;
}

const primary = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const tabs = (page: Page) => page.getByRole('navigation', { name: 'Pages in this section' });
const settingsTabs = (page: Page) => page.getByRole('tablist', { name: 'Settings view' });
const rowLabels = (page: Page) => page.locator('details.settings-row summary .settings-label');
// GY-5362: on a phone Delivery and Map open from the account menu.
async function entry(page: Page, name: string) { await openPlace(page, name); }
async function heading(page: Page, name: string | RegExp) { await expect(page.getByRole('main').getByRole('heading', { name, level: 1 })).toBeVisible(); }

for (const viewport of [{ name: 'desktop', width: 1280, height: 900 }, { name: 'phone', width: 390, height: 844 }]) {
  test(`e2e:settings-navigation — six places and the Settings tabs at ${viewport.name} width`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize(viewport);
    await open(page, 'admin');
    await heading(page, 'Work');

    // GY-4959: Settings is one page with Workers, Costs, Accounts, Delivery and More tabs.
    await entry(page, 'Settings');
    await heading(page, 'Settings');
    await expect(settingsTabs(page).getByRole('tab')).toHaveText(['Workers', 'Costs', 'Accounts', 'Delivery', 'More']);
    await settingsTabs(page).getByRole('tab', { name: 'More' }).click();
    await expect(rowLabels(page)).toHaveText(['Setup', 'Access for people', 'Slack', 'Operator automation', 'Help', 'SRE actions', 'Pause team', 'Theme and account']);
    await openSetting(page, 'setup');
    await heading(page, 'Set up Mainworks');
    await openSetting(page, 'automation');
    await heading(page, 'Operator automation');

    // Product under Lead, Costs under Settings, Test cases under Delivery.
    await entry(page, 'Lead');
    await page.getByRole('tablist', { name: 'Lead views' }).getByRole('tab', { name: 'Product', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Product' })).toBeVisible();
    await entry(page, 'Settings');
    await openSetting(page, 'costs');
    await heading(page, 'Costs');
    await entry(page, 'Delivery');
    await tabs(page).getByRole('button', { name: 'Test cases', exact: true }).click();
    await heading(page, 'Delivery');

    // The configuration area by keyboard alone: Enter opens Settings, Tab along its tabs to More, then into its first row.
    await primary(page).getByRole('link', { name: /^Settings/ }).focus();
    await page.keyboard.press('Enter');
    await heading(page, 'Settings');
    await settingsTabs(page).getByRole('tab', { name: 'Workers' }).focus();
    // Costs, Accounts, Delivery, then More.
    for (let tab = 0; tab < 4; tab++) await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(settingsTabs(page).getByRole('tab', { name: 'More' })).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Tab');
    await expect(page.locator('details.settings-row[data-setting="setup"] > summary')).toBeFocused();
    await page.keyboard.press('Enter');
    await heading(page, 'Set up Mainworks');

    // Every top-bar link fits, nothing scrolls sideways.
    for (const link of await primary(page).getByRole('link').all()) {
      const box = await link.evaluate(element => ({ clipped: element.scrollWidth > element.clientWidth + 1, right: element.getBoundingClientRect().right }));
      expect(box.clipped).toBe(false);
      expect(box.right).toBeLessThanOrEqual(viewport.width);
    }
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(sideways).toBeLessThanOrEqual(0);
  });
}

for (const [hash, name] of [['#setup', 'Set up Mainworks'], ['#master', 'Lead']] as const) test(`e2e:settings-navigation — the direct link ${hash} still opens its page`, async ({ page }) => {
  await open(page, 'admin', hash);
  await heading(page, name);
});

test('e2e:settings-navigation — identities without the permission gain no configuration controls', async ({ page }) => {
  await open(page, 'reader');
  await heading(page, 'Work');
  await entry(page, 'Settings');
  await heading(page, 'Settings');
  await settingsTabs(page).getByRole('tab', { name: 'More' }).click();
  await expect(rowLabels(page)).toHaveText(['Access for people', 'Help', 'Pause team', 'Theme and account']);
  await settingsTabs(page).getByRole('tab', { name: 'Delivery' }).click();
  // GY-5362: the reader's one Delivery setting shows at once, with no row to unfold and no Release settings.
  await expect(rowLabels(page)).toHaveCount(0);
  await expect(page.locator('.settings-body[data-setting="environments"]')).toBeVisible();
  await expect(page.locator('[data-setting="release"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open the first-run Setup checklist' })).toHaveCount(0);
  await openSetting(page, 'costs');
  await heading(page, 'Costs');
});

test('e2e:settings-navigation — a worker has no admin configuration controls', async ({ page }) => {
  await open(page, 'worker');
  await heading(page, 'Work');
  await entry(page, 'Settings');
  // GY-5362: the worker's one Workers setting shows at once, with no row to unfold and no Fleet.
  await expect(rowLabels(page)).toHaveCount(0);
  await expect(page.locator('.settings-body[data-setting="workers"]')).toBeVisible();
  await expect(page.locator('[data-setting="fleet"]')).toHaveCount(0);
  await settingsTabs(page).getByRole('tab', { name: 'More' }).click();
  await expect(rowLabels(page)).toHaveText(['Help', 'Pause team', 'Theme and account']);
  await entry(page, 'Delivery');
  // An empty test-case library is the admin's to fill, so a worker sees no Test cases tab (GY-3485).
  await expect(tabs(page).getByRole('button', { name: 'Test cases', exact: true, includeHidden: true })).toHaveCount(0);
});
