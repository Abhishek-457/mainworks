import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { encodeLoopCheckoutTrust, loopPresenceHeader, loopStallAlarmHeader, loopSupervisionHeader } from '../src/model/loop-presence';
import { coordinationViewHeader } from '../src/server/work-view';
import { serveXterm } from './xterm';
import { proposedRuntimes } from '../src/model/registry';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, openPlace } from './signed-in';

const plane = (context: BrowserContext, label: string) => openLivePlane(context, label, {
  principals: [{ id: 'operator', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-operator' }, { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' }],
});

async function loopRead(url: string, alarm: string | null) {
  const read = await fetch(`${url}/api/work-snapshot`, {
    headers: {
      Authorization: 'Bearer test-loop',
      [coordinationViewHeader]: 'coordination',
      [loopPresenceHeader]: '15',
      [loopSupervisionHeader]: 'autonomous',
      [loopStallAlarmHeader]: alarm ? encodeLoopCheckoutTrust(alarm) : 'off',
    },
  });
  expect(read.status).toBe(200);
}

async function assertTopBar(page: Page, expectedActive: 'Overview' | 'Work' | 'Milestones' | 'Delivery' | 'Lead' | 'Settings', width: number) {
  const header = page.locator('header.main-top-bar');
  await expect(header).toHaveCount(1);
  await expect(header).toBeVisible();
  // Product mark and name.
  await expect(header.locator('.brand-mark')).toBeVisible();
  await expect(header.locator('.brand-name')).toContainText(/mainworks/i);
  // Pause team button.
  await expect(header.getByRole('button', { name: /Pause team|Resume team/i })).toBeVisible();
  // Exactly seven destinations (GY-4953, Map from GY-4978) with the current one marked.
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toHaveCount(1);
  const links = nav.getByRole('link');
  // GY-5362: a phone's bottom bar holds five; Delivery and Map sit in the account menu there.
  const phone = width <= 575;
  await expect(links).toHaveCount(phone ? 5 : 7);
  const labels = (await links.allTextContents()).map(t => t.replace(/\s+\d+$/, '').trim());
  expect(labels).toEqual(phone ? ['Overview', 'Work', 'Milestones', 'Lead', 'Settings'] : ['Overview', 'Work', 'Milestones', 'Delivery', 'Map', 'Lead', 'Settings']);
  await expect(nav.locator(`[data-nav="${expectedActive.toLowerCase()}"]`)).toHaveAttribute('aria-current', 'page');

  // No horizontal scroll.
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(sideways, `${expectedActive} at ${width}px must not scroll horizontally`).toBeLessThanOrEqual(0);

  // At 390 px, the six links are a bottom tab bar.
  if (width <= 390) {
    const box = await nav.boundingBox();
    const viewport = page.viewportSize()!;
    expect(box, 'bottom nav has bounding box').not.toBeNull();
    expect(box!.y + box!.height, 'bottom nav sits at bottom of viewport').toBeGreaterThanOrEqual(viewport.height - 4);
    expect(box!.y, 'bottom nav is in the lower portion of the viewport').toBeGreaterThan(viewport.height - 100);
  }
}

for (const width of [1280, 390]) {
  test(`e2e:four-places — four places, old route redirects, and Caretaker pill at ${width}px`, async ({ page, context }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    const { url, close } = await plane(context, `four_places_${width}_${Date.now()}`);
    await serveXterm(context);
    try {
      await loopRead(url, null);
      const signIn = await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator' } });
      const { code } = await signIn.json() as { code: string };
      await page.goto(`/#sign-in=${code}&work`);
      // GY-3796: sign-in may take as long as the page itself allows it; a loaded gate host spent past 15 s still verifying.
      await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });

      // Clean state: Caretaker pill shows quiet grey "Caretaker ✓ N min ago".
      const pill = page.locator('header.main-top-bar .caretaker-pill');
      await expect(pill).toBeVisible();
      await expect(pill).toContainText(/Caretaker ✓ \d+ min ago/);
      await expect(pill).toHaveAttribute('data-caretaker-faults', '0');

      // Open each destination via the navigation links.
      const nav = page.getByRole('navigation', { name: 'Main' });
      for (const place of ['Overview', 'Work', 'Milestones', 'Delivery', 'Lead', 'Settings'] as const) {
        await openPlace(page, place);
        await assertTopBar(page, place, width);
      }

      // The Lead place is headed Lead, not by another name.
      await nav.getByRole('link', { name: /^Lead(\s+\d+)?$/ }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Lead');

      // A page one tab below a destination fits too: Delivery → Test cases, with a long case on it.
      const scenario = await fetch(`${url}/api/scenarios`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json', 'Idempotency-Key': `four-places-case-${width}` },
        body: JSON.stringify({
          id: 'dashboard-plain-human-request-choices-and-stall-alarm-recovery', title: 'Owner answers a parked request from a phone', purpose: 'The owner reads a parked request and answers it with the worker\'s own choice labels.',
          setup: ['MAINWORKS_REVIEWER_RUNTIME_SESSION_PATH=/home/operator/.local/share/mainworks/worktrees/review-session-recording.json'],
          steps: ['npm run test:browser -- browser-tests/dashboard-plain-human-request-choices-and-stall-alarm-recovery.spec.ts'],
          expected: ['The request closes with the chosen label recorded on the item.'],
          environment: 'staging', runner: 'Playwright', testPath: 'browser-tests/dashboard-plain-human-request-choices-and-stall-alarm-recovery.spec.ts',
        }),
      });
      expect(scenario.status, await scenario.clone().text()).toBe(200);
      await openPlace(page, 'Delivery');
      const sectionTabs = page.getByRole('navigation', { name: 'Pages in this section' });
      await sectionTabs.getByRole('button', { name: 'Test cases', exact: true }).click();
      // The library also lists every case file on the served main; the search narrows it to this one, opened.
      await page.getByRole('searchbox', { name: 'Search test cases' }).fill('dashboard-plain-human-request-choices-and-stall-alarm-recovery');
      await expect(page.locator('.scenario-card')).toHaveCount(1, { timeout: 15_000 });
      // Its text wraps inside the card rather than running past the right edge.
      expect(await page.locator('.scenario-card').evaluate(card => card.scrollWidth - card.clientWidth), 'the test case fits its card').toBeLessThanOrEqual(0);
      await assertTopBar(page, 'Delivery', width);

      // Follow three old hash routes and assert they land on the right place.
      const oldRoutes: [string, 'Work' | 'Lead' | 'Settings'][] = [
        ['#master', 'Lead'],
        ['#shipped', 'Work'],
        ['#workers', 'Settings'],
      ];
      for (const [hash, expectedPlace] of oldRoutes) {
        await page.evaluate(h => { location.hash = h; }, hash);
        await assertTopBar(page, expectedPlace, width);
      }

      // Seed one fault (stall alarm) and assert the Caretaker pill shows 1 and opens it.
      const alarm = 'Stalled: 1 ready item, 1 free worker slot, no launch since 2026-11-16T08:00:00.000Z. Cause: launches waiting: CPU pressure 96 percent.';
      await loopRead(url, alarm);
      await expect(pill).toHaveAttribute('data-caretaker-faults', '1', { timeout: 20_000 });
      await expect(pill).toContainText(/1 fault/);
      // GY-5223: the count opens the list of the faults it counts, and the fault there opens the page that shows it.
      await pill.locator('summary.caretaker-count').click();
      const faults = page.getByRole('list', { name: 'Caretaker faults' });
      await expect(faults.getByRole('link')).toHaveText(`${alarm} · Lead`);
      await faults.getByRole('link').click();
      await expect(faults).toBeHidden();
      await assertTopBar(page, 'Lead', width);
      await expect(page.locator('.stall-alarm')).toHaveCount(0);
      await page.getByText('Status details', { exact: true }).click();
      await expect(page.getByText(alarm, { exact: true })).toBeVisible();

      // Pause team does nothing it cannot do: with no workers to pause it is disabled and says why.
      const pause = page.locator('header.main-top-bar .pause-team-btn');
      await expect(pause).toBeDisabled();
      await expect(pause).toHaveAttribute('title', 'No workers or reviewers to pause yet');

      // With a worker role, Pause team really sets its concurrency to 0, and Resume team brings back its 2.
      const apply = await fetch(`${url}/api/agent-registry/apply`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json', 'Idempotency-Key': `four-places-${width}-${Date.now()}` },
        body: JSON.stringify({
          runtimes: [proposedRuntimes.find(entry => entry.name === 'claude')!], models: [{ name: 'opus', id: 'claude-opus-5' }],
          accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: 'build-host', home: '/home/operator/.coding_agents/claude-a' } }],
          roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 2 }], reason: 'four-places pause',
        }),
      });
      expect(apply.status, await apply.clone().text()).toBe(200);
      const workerConcurrency = async () => {
        const status = await (await fetch(`${url}/api/status`, { headers: { Authorization: 'Bearer test-human-operator' } })).json() as { fleet: { roles: { role: string; concurrency: number }[] } };
        return status.fleet.roles.find(role => role.role === 'worker')?.concurrency;
      };
      // The apply above is another client's write: this page learns it only on the next 5 s status
      // poll, so every assertion in this block waits out that poll the way a loaded host runs it.
      await expect(pause).toHaveText('Pause team', { timeout: 20_000 });
      await expect(pause).toBeEnabled({ timeout: 20_000 });
      await pause.click();
      await expect.poll(workerConcurrency, { timeout: 20_000 }).toBe(0);
      await expect(pause).toHaveText('Resume team', { timeout: 20_000 });
      await pause.click();
      await expect.poll(workerConcurrency, { timeout: 20_000 }).toBe(2);
      await expect(pause).toHaveText('Pause team', { timeout: 20_000 });
    } finally {
      await page.close();
      await close();
    }
  });
}
