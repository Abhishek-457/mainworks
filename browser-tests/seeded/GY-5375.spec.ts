import { test, expect } from '@playwright/test';
import { NOW } from '../ui-board';
import { expectGoalTitlesRead, longGoalBoard } from '../goal-titles';
import { openSignedIn } from '../signed-in';

// GY-5375: on the Goal page every item title wraps between words and shows its whole text at 1280 and 390 px,
// before and after a live poll moves the goal's items on.
for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — long goal item titles read in full at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    const goal = longGoalBoard();
    await openSignedIn(page, { board: true, hash: '#goals', routes: goal.routes });
    await expectGoalTitlesRead(page, viewport.width, 'on load');
    goal.moveOn();
    await expect(page.getByRole('region', { name: 'Milestone items' }).locator('.goal-row .muted').first()).toContainText('In review', { timeout: 15_000 });
    await expectGoalTitlesRead(page, viewport.width, 'after a live update');
  });
}
