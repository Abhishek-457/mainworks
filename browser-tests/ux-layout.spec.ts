import { test, expect } from '@playwright/test';
import { openSignedIn } from './signed-in';
import { expectEveryRoute, routes } from './routes';
import { ownerBar, pillWhole } from './status-pill';
import { expectGoalTitlesRead, longGoalBoard } from './goal-titles';

// GY-3478: the UX standard's one mechanical check. Every page in the view registry, every Settings row and an item page,
// at phone and desktop width, as a reader and as an admin, scroll no wider than the window. GY-5375: the seed holds a goal
// with long item titles, and its Goal page shows each title in full, before and after a live update. GY-5369: at 1280 px the
// top bar carries the owner's real-sized status and its status pill shows its whole text on every page; GY-5376: at 390 px
// the same pill keeps one compact line and still reads its whole fault status with 'Caretaker:' and 'ago' (GY-5437), its figures trimming.
// GY-5394: the Feature Map's Graph view, with its pillars open, is checked the same way.

for (const role of ['reader', 'admin']) for (const width of [390, 1280]) {
  test(`e2e:ux-layout — no page scrolls sideways at ${width} px as ${role}`, async ({ page }) => {
    test.setTimeout(120_000);
    expectEveryRoute();
    await page.setViewportSize({ width, height: 900 });
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    const goal = longGoalBoard();
    await openSignedIn(page, { board: role, routes: goal.routes, ...ownerBar(goal.routes['work-snapshot']) });
    await expect(page.getByRole('main').getByRole('heading', { level: 1 }).first()).toBeVisible();
    const wide: string[] = [];
    for (const target of [...routes, 'GY-13']) {
      await page.evaluate(hash => { location.hash = hash; }, target);
      await expect(page.getByRole('main').getByRole('heading', { level: 1 }).first()).toBeVisible();
      await page.waitForTimeout(150);
      await pillWhole(page, target, width);
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
      if (scrollWidth !== clientWidth) wide.push(`${target}: ${scrollWidth} > ${clientWidth}`);
    }
    // GY-5394: the Feature Map's Graph view, fitted and with every pillar open, stays inside the window too.
    await page.evaluate(() => { location.hash = 'features'; });
    const main = page.getByRole('main');
    await main.getByRole('button', { name: 'Graph', exact: true }).click();
    const graph = main.getByRole('region', { name: 'Feature graph' });
    const folded = graph.locator('[data-graph-node="pillar"] button[aria-expanded="false"]');
    await expect(folded.first()).toBeVisible();
    while (await folded.count()) {
      await graph.getByRole('button', { name: 'Fit view' }).click();
      await folded.first().click();
    }
    await graph.getByRole('button', { name: 'Fit view' }).click();
    const graphWide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (graphWide > 0) wide.push(`features (Graph): ${graphWide} px too wide`);
    expect(wide, 'pages wider than the window').toEqual([]);
    await page.evaluate(() => { location.hash = 'goals'; });
    await expectGoalTitlesRead(page, width, 'on load');
    goal.moveOn();
    await expect(page.getByRole('region', { name: 'Milestone items' }).locator('.goal-row .muted').first()).toContainText('In review', { timeout: 15_000 });
    await expectGoalTitlesRead(page, width, 'after a live update');
  });
}
