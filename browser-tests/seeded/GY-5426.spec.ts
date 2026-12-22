import { test, expect } from '@playwright/test';
import { NOW } from '../ui-board';
import { liveFigures, ownerBar } from '../status-pill';
import { openSignedIn } from '../signed-in';
import { flow, loadingLine, open, pages } from './seed';

// GY-5426: the owner's headline status is goal velocity, never the raw merge count. On every page the owner walks over the
// realistic seed, the top bar's status pill leads with the seed's flow — three milestone merges a day, two of the day's nine merges
// fixes — and the raw count sits in the pill's fold, which closes on a tap on the page (GY-5468), so no page's headline
// hides the truth behind '137 merged' and no open fold hangs over a page.
for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5426: the header pill leads with goal velocity on every page at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    const bar = ownerBar();
    await openSignedIn(page, { board: true, status: bar.status, onRoute: bar.onRoute, routes: { flow } });
    await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: 15_000 });
    const pill = page.locator('header.main-top-bar .caretaker-pill'), pace = pill.locator('.goal-pace-line');
    for (const [id] of pages) {
      await open(page, id);
      // GY-5661: Overview's pill leaves the share of fixes to its outcome line, which shows it beside its limit.
      await expect(pace, `${id}: the header pill names goal velocity at ${viewport.width} px`).toHaveText(id === 'home' ? 'Milestones 3/day' : 'Milestones 3/day · 22% fixes', { timeout: 15_000 });
      await expect(pace, `${id}: the header pill leads with no raw merge count at ${viewport.width} px`).not.toContainText('merged');
      // Both figures read whole on the pill's one line, the phone's included: the line is never cut to an ellipsis.
      const cut = await pace.evaluate(node => node.scrollWidth > node.clientWidth);
      expect(cut, `${id}: goal velocity and the share of fixes read whole at ${viewport.width} px`).toBe(false);
      // AC-4: the pill is the one place these figures show. Lead and Overview, which once had their own velocity line, show each exactly once.
      if (id === 'lead' || id === 'home') {
        const shown = await page.evaluate(() => document.body.innerText);
        expect(shown.match(/milestones \d+\/day/gi), `${id}: milestone merges a day shows once at ${viewport.width} px`).toHaveLength(1);
        expect(shown.match(/milestones 3\/day|\b3(\.0)? (milestone|goal|planned)/gi), `${id}: the figure 3 a day shows once at ${viewport.width} px`).toHaveLength(1);
        expect(shown.match(/22%/g), `${id}: the share of fixes shows once at ${viewport.width} px`).toHaveLength(1);
        expect(shown, `${id}: no 'goal merges', 'reactive' or 'planned/day' at ${viewport.width} px`).not.toMatch(/goal merges|reactive|planned\/day|Goal work/i);
      }
      // The fold closes on a tap on the page, as the fault list does, so nothing hangs over the page. Overview's pill has no fold: its own strip carries those figures.
      const fold = pill.locator('details.goal-pace');
      if (!await fold.count()) continue;
      await fold.locator('summary').click();
      await expect(fold.locator('.goal-pace-panel'), `${id}: the fold opens at ${viewport.width} px`).toBeVisible();
      await page.getByRole('main').getByRole('heading', { level: 1 }).first().dispatchEvent('pointerdown');
      await expect(fold, `${id}: a tap on the page closes the fold at ${viewport.width} px`).not.toHaveAttribute('open', '');
    }
  });
}

// GY-5426: until /api/flow has a report — over a real ledger its first computation is slow, and until then the server answers that
// it has not measured the flow (GY-5456) — the pill keeps the snapshot's figures in the headline's place on every page, never a
// Reading line and never 'No milestone merges yet'; goal velocity takes over once a report is read, without a reload.
for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5426: until /api/flow has a report, no page's pill is left on a Reading line at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    const bar = ownerBar();
    await openSignedIn(page, { board: true, status: bar.status, onRoute: bar.onRoute, routes: { flow } });
    // Registered after the fixture's route, so it answers first: as a server still computing its first report does, each read answers
    // that the flow is not measured yet; once `measured`, a read falls through to the seed's report.
    let measured = false;
    await page.route('**/api/flow', async route => { if (!measured) return route.fulfill({ json: { measured: false, error: null } }); await route.fallback(); });
    const pill = page.locator('header.main-top-bar .caretaker-pill'), strip = pill.locator('.activity-strip');
    await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: 15_000 });
    for (const [id] of pages) {
      await open(page, id);
      await expect(pill, `${id}: the pill waits for the flow with no Reading line at ${viewport.width} px`).not.toHaveText(loadingLine);
      await expect(pill.locator('.goal-pace-line'), `${id}: no goal-velocity text before the flow answers at ${viewport.width} px`).toHaveCount(0);
      // Overview's pill carries no strip of its own: its page strip holds the figures.
      if (id === 'home') continue;
      await liveFigures(page, id);
      await expect(strip, `${id}: the snapshot's figures stand in the headline's place at ${viewport.width} px`).toBeVisible();
    }
    // The server has its report: goal velocity takes the headline's place on the open page, with no reload, and the figures move into the fold.
    measured = true;
    await expect(pill.locator('.goal-pace-line'), `${viewport.width} px: goal velocity takes the headline once the flow answers`).toHaveText('Milestones 3/day · 22% fixes', { timeout: 15_000 });
    await expect(pill.locator('.goal-pace-panel')).toBeHidden();
  });
}
