// GY-5296: while the person's own Claude Code reads a fleet account's login home directly (~/.claude linked to it),
// Settings › Agents shows that account once, as shared with your own sign-in, at 1280 and 390 px.
import { test, expect } from '@playwright/test';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { emptyRegistry, fleetView, foldObservations, proposedRuntimes } from '../src/model/registry';
import { openSignedIn } from './signed-in';
import { openSetting } from './settings-row';

const MACHINE = 'lead-a', HOME = '/home/owner/.coding_agents/claude-a';
const NOW = Date.parse('2026-12-07T12:00:00Z');
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function sharedView() {
  const doc = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
    models: [{ name: 'opus', id: 'claude-opus-4-6' }],
    accounts: [
      { name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: MACHINE, home: HOME } },
      { name: 'claude-b', runtime: 'claude', model: 'opus', credential: { host: MACHINE, home: '/home/owner/.coding_agents/claude-b' } },
    ],
    roles: [{ name: 'worker', accounts: ['claude-a', 'claude-b'], concurrency: 2 }],
    reason: 'shared login fixture',
  }, { actor: 'operator', at: at(-60_000) }).registry;
  // The machine's executor reports that the person's own session reads claude-a's home directly.
  foldObservations(doc, { host: MACHINE, observations: [], logins: [
    { name: 'claude-a', runtime: 'claude', home: HOME, loggedIn: true, quota: 'available', reason: null, ownSignIn: true },
    { name: 'claude-b', runtime: 'claude', home: '/home/owner/.coding_agents/claude-b', loggedIn: true, quota: 'available', reason: null },
  ] }, { actor: MACHINE, at: at(-10_000) });
  return fleetView(doc, NOW);
}

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }] as const) {
  test(`e2e:login-home-personal-shared — Settings › Agents at ${viewport.width}px shows the account once as shared with your own sign-in, with no horizontal scroll`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const view = sharedView();
    await openSignedIn(page, {
      now: NOW,
      status: { fleet: view },
      routes: { 'agent-registry': view, 'agent-registry/connect': { connects: [] }, 'agent-registry/connect/providers': { providers: [] }, 'agent-registry/connect/host-key': { hosts: [] } },
    });
    const loaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/agent-registry' && response.request().method() === 'GET');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true }).click();
    await openSetting(page, 'agents');
    await loaded;
    const table = page.getByRole('main').getByRole('table', { name: 'Accounts at a glance' });
    await expect(table.locator('[data-account-row="claude-a"]')).toHaveCount(1);
    await expect(table.locator('[data-account-row="claude-a"]')).toContainText('Shared with your own sign-in');
    await expect(table.locator('[data-account-row="claude-b"]')).not.toContainText('Shared with your own sign-in');
    await expect(page.getByRole('main').getByText('Shared with your own sign-in')).toHaveCount(1);
    // The account's Details and the page's Advanced disclosure open under the label, and it is still said once with them open.
    const main = page.getByRole('main');
    await main.locator('[data-account-details-toggle="claude-a"]').click();
    await expect(main.locator('[data-account-details="claude-a"]')).toBeVisible();
    await main.locator('details.advanced summary').click();
    await expect(main.locator('details.advanced')).toHaveAttribute('open', '');
    await expect(main.getByText('Shared with your own sign-in')).toHaveCount(1);
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    expect(fits, `no horizontal scroll at ${viewport.width}px`).toBe(true);
  });
}
