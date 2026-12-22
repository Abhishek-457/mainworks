import { test, expect } from '@playwright/test';
import { boardStatus, boardWork, NOW } from './ui-board';
import { openSignedIn } from './signed-in';
import { serveXterm } from './xterm';
import { openSetting } from './settings-row';

// GY-3307, GY-3602: the dashboard names the master agent's page Lead everywhere — the navigation,
// the Lead page's heading and its accessible controls — and the agents page stays
// Workers. Chief labels fail this proof.
test('e2e:master-worker-terminology — navigation, the Lead heading and its accessible controls say Lead, and Workers stays Workers', async ({ page }) => {
  await serveXterm(page); // the Lead page's xterm.js, served locally (GY-3357)
  await openSignedIn(page, { work: boardWork(), now: NOW, status: boardStatus('admin') });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible();

  const menu = page.getByRole('navigation', { name: 'Main' }).getByRole('link');
  await expect(menu).toHaveText(['Overview', 'Work', 'Milestones', 'Delivery', 'Map', /^Lead/, 'Settings']);

  // GY-3598, GY-3602: the master lives under Lead; its heading and its conversation region say Lead.
  await menu.nth(5).click();
  await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Conversation with the Lead' })).toBeVisible();
  // GY-4958: Product is a tab of the Lead page, beside the conversation.
  await expect(page.getByRole('tablist', { name: 'Lead views' }).getByRole('tab')).toHaveText(['Conversation', 'Live session', 'History', 'Product']);

  // Workers remains Workers: its own tab under Settings and its own heading.
  await menu.nth(6).click();
  await openSetting(page, 'workers');
  await expect(page.getByRole('heading', { name: 'Workers', exact: true, level: 1 })).toBeVisible();

  // Nothing on the board says Chief.
  await expect(page.getByText(/chief/i)).toHaveCount(0);
});
