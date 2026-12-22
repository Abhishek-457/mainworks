import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { NOW, boardWork, realDeliveredWork } from '../ui-board';
import { dashboardWork } from '../../src/store/dashboard-snapshot';
import { dashboardCounts } from '../../src/model/dashboard-snapshot';
import { goalName } from '../../src/model/project-memory';
import { openSignedIn } from '../signed-in';
import { noSideScroll } from '../map-scene';
import { iso, minute } from './seed';

// GY-5427 AC-2: a goal whose review predates its current outcome never says 'Met' on its page; one reviewed after its outcome stays delivered.
for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5427: a goal whose review predates its outcome does not say Met at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    const goal = 'Statuses tell the truth';
    const currentOutcome = 'Goal velocity and statuses on every page tell the truth';
    const template = realDeliveredWork()[0];
    // Filed three hours ago, reviewed two hours ago, its outcome revised an hour ago: the review judged an earlier outcome.
    const anchor = {
      ...template,
      id: '00000000-0000-4000-9500-000000000001',
      key: 'GY-9501',
      title: goal,
      goal,
      why: currentOutcome,
      stage: 'done',
      createdAt: iso(-3 * 60 * minute),
      whyAt: iso(-60 * minute),
      updatedAt: iso(-10 * minute),
      releaseDeliveries: [{ environment: 'production', policyRevision: 1, releaseId: 'r1', releaseRevision: 1, generation: 1, verifiedAt: iso(-30 * minute), interval: { from: iso(-2 * 60 * minute), to: iso(0) } }],
      goalReview: {
        goal,
        state: 'delivered',
        at: iso(-2 * 60 * minute),
        items: ['GY-9501'],
        screenshots: ['goal-review-goals-1280.png'],
        shortfalls: [{ text: 'The Queued column hides each item\'s Test merge trial behind a fold', screenshot: 'goal-review-goals-1280.png' }],
      },
    };
    // A sibling reviewed after its outcome was filed, as a review stored before this change was: it still counts.
    const reviewedGoal = 'Quiet releases', reviewedOutcome = 'A release that fails says so on the Releases page.';
    const reviewed = {
      ...anchor, id: '00000000-0000-4000-9500-000000000002', key: 'GY-9502', title: reviewedGoal, goal: reviewedGoal, why: reviewedOutcome, whyAt: undefined,
      goalReview: { goal: reviewedGoal, state: 'delivered', at: iso(-20 * minute), items: ['GY-9502'], screenshots: [], shortfalls: [], evidence: { reading: '0 failed releases unsaid', at: iso(-20 * minute) } },
    };
    const all = [...boardWork(), anchor, reviewed];
    const counts = dashboardCounts(all, NOW, new Date(NOW).setHours(0, 0, 0, 0));
    await openSignedIn(page, {
      board: true,
      hash: '#goals',
      onRoute: (route, path, url, fallback) => {
        if (path === 'work-snapshot') {
          const view = url.searchParams.get('view'), g = url.searchParams.get('goal');
          const work = view === 'closed'
            ? all.filter(w => w.stage === 'done' && (!g || (!!w.goal && goalName(w.goal) === g)))
            : all.filter(w => w.stage !== 'done').map(w => dashboardWork(w));
          return route.fulfill({ json: { work, counts, now: iso(0), cursor: iso(0), jobs: [], view: view ?? 'dashboard' } });
        }
        if (path === 'work/GY-9501') return route.fulfill({ json: anchor });
        if (path === 'work/GY-9502') return route.fulfill({ json: reviewed });
        if (path.includes('/product-review/screenshots/')) return route.fulfill({ contentType: 'image/png', body: readFileSync('docs/design/factory-ui/parity-goals.png') });
        return fallback();
      },
    });
    const row = page.locator(`.goal-row[data-goal="${goal}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    // The Goals list agrees with the page: the goal is open, not under Delivered; its sibling is delivered.
    await expect(page.getByRole('region', { name: 'Open milestones', exact: true }).locator(`.goal-row[data-goal="${goal}"]`)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Delivered milestones', exact: true }).locator(`.goal-row[data-goal="${goal}"]`)).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Delivered milestones', exact: true }).locator(`.goal-row[data-goal="${reviewedGoal}"]`)).toBeVisible();
    await row.click();
    await expect(page.locator('main.main h1')).toHaveText(goal, { timeout: 15_000 });
    const facts = page.getByRole('region', { name: 'Milestone', exact: true });
    await expect(facts).toContainText(currentOutcome);
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Not yet reviewed');
    await expect(facts.locator('[data-fact="outcome"]')).not.toHaveText('Met');
    await expect(page.getByText('Not yet reviewed', { exact: true })).toHaveCount(1);
    // The earlier review's finding and screenshot sit in Details, labelled as a review of the earlier outcome.
    const review = page.getByRole('region', { name: 'Milestone review', exact: true });
    await expect(review.locator('[data-fact="goal-review"]')).toHaveText('Its last review judged an earlier outcome');
    await expect(review.getByText('Test merge trial behind a fold')).toBeHidden();
    await review.getByText('Review of the earlier outcome').click();
    await expect(review.getByText('Test merge trial behind a fold')).toBeVisible();
    await expect(review.locator('.goal-finding').getByRole('img', { name: /Milestone review screenshot/ })).toBeVisible();
    await noSideScroll(page, `the stale-review goal page at ${viewport.width}`);
  });
}
