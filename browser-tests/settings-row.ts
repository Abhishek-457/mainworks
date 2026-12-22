import { expect, type Page } from '@playwright/test';

/** The Settings tab each row sits on (web/pages/settings.tsx, GY-4959); a row's id is its old page's route. */
const tabOf: Record<string, string> = {
  workers: 'Workers', fleet: 'Workers', costs: 'Costs', agents: 'Accounts', release: 'Delivery', environments: 'Delivery',
  setup: 'More', access: 'More', slack: 'More', automation: 'More', guide: 'More', pause: 'More', look: 'More',
};

/** Open a Settings row as a person does: the Settings destination, the row's tab, then the row. */
export async function openSetting(page: Page, id: string) {
  const settings = page.getByRole('region', { name: 'Settings', exact: true });
  if (!await settings.count()) await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Settings$/ }).click();
  await settings.getByRole('tab', { name: tabOf[id], exact: true }).click();
  // GY-5362: a tab of one setting shows its page at once, with no row to open.
  const row = settings.locator(`details.settings-row[data-setting="${id}"]`);
  if (!await row.count()) { await expect(settings.locator(`[data-setting="${id}"]`)).toBeVisible(); return; }
  if (await row.getAttribute('open') === null) await row.locator('summary').click();
  await expect(row).toHaveAttribute('open', '');
}

/** The Settings row each old Settings tab became (GY-4959). */
export const settingOf: Record<string, string> = {
  Agents: 'agents', Workers: 'workers', Costs: 'costs', Slack: 'slack', Release: 'release', Setup: 'setup',
  Environments: 'environments', Help: 'guide', 'Operator automation': 'automation',
};
