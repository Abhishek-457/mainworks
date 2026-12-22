import { test, expect } from '@playwright/test';
import { longGoalBoard } from '../goal-titles';
import { FIXTURE_TOKEN, installApiFixture } from '../signed-in';
import { qaViewports } from '../../src/model/qa-walk';
import { open } from './seed';

// GY-5443: the QA walk (scripts/goal-review-pages.mjs: a stored token, then the page's address) saw Goals at 1140 and
// 1280 px still on the sign-in splash after its 15 s wait. On the live install under load each of the owner's first
// reads answered about 8 s late, and the dashboard read its snapshot only after the status read, so the owner waited
// for both. Here each first read answers 8 s late, at every width the walk opens.
for (const { width, height } of qaViewports) {
  test(`e2e:pages-seeded-review — a signed-in owner opening Milestones at ${width} px on a live-paced install is past the sign-in screen within the walk's 15 s`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width, height });
    await installApiFixture(page, { board: true, routes: longGoalBoard().routes, onRoute: async (route, path, url, fallback) => {
      if (path === 'status' || path === 'board' || (path === 'work-snapshot' && !url.search)) await new Promise(resolve => setTimeout(resolve, 8_000));
      return fallback();
    } });
    await page.addInitScript(token => localStorage.setItem('mainworks-token', token), FIXTURE_TOKEN);
    await page.goto('/#goals');
    await expect(page.getByRole('heading', { name: 'Milestones', exact: true, level: 1 }), `Milestones is past the sign-in screen within the walk's 15 s at ${width} px`).toBeVisible({ timeout: 15_000 });
    await open(page, 'goals');
  });
}
