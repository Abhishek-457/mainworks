import { test, expect } from '@playwright/test';
import { applyRegistryMutation } from '../../src/model-boundary/registry.js';
import { emptyRegistry, fleetView, foldObservation, proposedRuntimes } from '../../src/model/registry';
import { overviewBottleneck } from '../../src/model/overview-bottleneck';
import { NOW } from '../ui-board';
import { openSignedIn } from '../signed-in';
import { iso } from './seed';

// GY-5378: Builder accounts the probe found signed out and out of quota, as `/api/status` serves them with its banner.
const unavailableFleet = (() => {
  const names = ['claude-a', 'claude-b', 'claude-c'];
  const document = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
    models: [{ name: 'opus', id: 'claude-opus-5' }],
    accounts: names.map(name => ({ name, runtime: 'claude', model: 'opus', credential: { host: 'build-1', home: `/home/agent/.coding_agents/${name}` } })),
    roles: [{ name: 'worker', accounts: names, concurrency: 2 }],
    reason: 'pages seeded review',
  }, { actor: 'coordinator', at: iso(-3_600_000) }).registry;
  foldObservation(document.accounts[0], { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null }, { actor: 'coordinator', at: iso(-60_000) });
  foldObservation(document.accounts[1], { loggedIn: false, state: 'unknown', usage: [], resetsAt: null, reason: 'Not logged in · Please run /login' }, { actor: 'coordinator', at: iso(-40 * 60_000) });
  foldObservation(document.accounts[2], { loggedIn: true, state: 'exhausted', usage: [], resetsAt: iso(3_600_000), reason: "You've hit your usage limit", session: 'named', since: iso(-50 * 60_000) }, { actor: 'coordinator', at: iso(-50 * 60_000) });
  return fleetView(document, NOW);
})();

// GY-5378 AC-2: the Overview banner names the states Settings › Agents shows for those accounts, with their age.
for (const width of [1440, 390]) {
  test(`e2e:pages-seeded-review — the Overview account banner names signed-out and out-of-quota accounts at ${width} px`, async ({ page }) => {
    await page.clock.setFixedTime(new Date(NOW));
    await page.setViewportSize({ width, height: 900 });
    const status = { now: iso(0), fleet: unavailableFleet };
    await openSignedIn(page, { now: iso(0), hash: '#overview', status: { ...status, bottleneck: overviewBottleneck(status as never, [], NOW) } });
    const alert = page.locator('[data-overview-alert]');
    await expect(alert).toContainText('Builder accounts unavailable · 50m', { timeout: 15_000 });
    const text = await page.locator('main').innerText();
    expect(text).not.toContain('Builder accounts held');
    expect(text).not.toContain('Age unknown');
    await alert.click();
    await expect(page.locator('[data-bottleneck-next]')).toHaveText('2 of 3 Builder accounts are unavailable (1 signed out, 1 quota exhausted), so the team runs slower.');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
}
