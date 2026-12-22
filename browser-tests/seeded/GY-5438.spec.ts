import { test, expect } from '@playwright/test';
import { boardFromStatus } from '../../src/model/board';
import { fleetView } from '../../src/model/registry';
import { LONG_GOAL, NOW, boardApi, boardStatus, longGoalWork } from '../ui-board';
import { ownerBar } from '../status-pill';
import { openSignedIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { expectRowsHoldTheirText } from '../rows';
import { flow, registry, costs, delivery, leadTyped, seededPlanReview, open, pages, seededMap } from './seed';

// GY-5438 AC-2: on every page the seeded walk opens, and on the goal whose items carry the seed's longest titles,
// no list row's text overflows its row or sits on its border, at 1280 and 390 px. A goal item's wrapped second
// line once sat on its 40 px row's border; this check fails any page that does that again.
const longSnapshot = () => ({ ...boardApi('work-snapshot'), work: longGoalWork() });

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5438: every list row holds its text, longest titles included, at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await serveXterm(page);
    await page.setViewportSize(viewport);
    const map = await seededMap();
    const bar = ownerBar(longSnapshot);
    await openSignedIn(page, { board: true, status: () => ({ ...bar.status(), project: { delivery }, setup: { lastReview: seededPlanReview } }),
      onRoute: (route, path, url, fallback) => path === 'events' && url.searchParams.has('kind') ? route.fulfill({ json: [] })
        : path === 'work-snapshot' && url.searchParams.has('view') ? route.fulfill({ json: longSnapshot() }) : bar.onRoute(route, path, url, fallback),
      routes: { flow, 'agent-registry': fleetView(registry, NOW), costs, 'browser-access': { requireBrowserToken: false, envLocked: false, invitedTailnetUsers: ['alex@example.com'] },
        architecture: map.architecture, 'architecture/overlays': map.overlays, 'typed-input': leadTyped, board: () => boardFromStatus(longGoalWork() as never[], NOW, boardStatus()) } });
    await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: 15_000 });
    // Milestones lists this seed's long-titled goal, not GY-3714's served one.
    for (const [id, seeded] of pages.map(([id, seeded]) => [id, id === 'goals' ? new RegExp(LONG_GOAL) : seeded] as const)) {
      await open(page, id);
      if (seeded) await expect(page.getByRole('main'), `${id} shows its seeded items`).toContainText(seeded);
      await expectRowsHoldTheirText(page, `${id} at ${viewport.width} px`);
      if (id === 'goals') {
        // The goal page, its items the seed's longest titles.
        await page.locator(`.goal-row[data-goal="${LONG_GOAL}"]`).click({ timeout: 15_000 });
        await expect(page.getByRole('main'), 'the goal page shows its long-titled items').toContainText('Report every crash the control plane catches');
        await expectRowsHoldTheirText(page, `the goal page at ${viewport.width} px`);
      }
    }
  });
}
