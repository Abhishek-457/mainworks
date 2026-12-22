import { test, expect } from '@playwright/test';
import { NOW, boardWork, realDeliveredWork } from '../ui-board';
import { dashboardWork } from '../../src/store/dashboard-snapshot';
import { dashboardCounts } from '../../src/model/dashboard-snapshot';
import { goalName } from '../../src/model/project-memory';
import { openSignedIn } from '../signed-in';
import { noSideScroll } from '../map-scene';
import { iso, minute } from './seed';

// GY-5430 AC-3: a goal whose every item is live and whose review says delivered but recorded no evidence never says 'Met' on its page.
for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5430: a goal marked Met with no review evidence does not say Met at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    const goal = 'Signed-out accounts are held', outcome = 'A Builder account that signs out is held, not handed work';
    const anchor = {
      ...realDeliveredWork()[0],
      id: '00000000-0000-4000-9543-000000000001', key: 'GY-9543', title: goal, goal, why: outcome, stage: 'done', criteria: [],
      createdAt: iso(-3 * 60 * minute), updatedAt: iso(-10 * minute),
      delivery: { mergeSha: 'c'.repeat(40), mergedAt: iso(-2 * 60 * minute), authorizationRevision: 1 },
      releaseDeliveries: [{ environment: 'production', policyRevision: 1, releaseId: 'r1', releaseRevision: 1, generation: 1, verifiedAt: iso(-90 * minute), interval: { from: iso(-2 * 60 * minute), to: iso(0) } }],
      // A delivered verdict as reviews were stored before GY-5430: no reading of the outcome.
      goalReview: { goal, state: 'delivered', at: iso(-60 * minute), items: ['GY-9543'], screenshots: [], shortfalls: [] },
    };
    const all = [...boardWork(), anchor];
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
        if (path === 'work/GY-9543') return route.fulfill({ json: anchor });
        return fallback();
      },
    });
    const row = page.locator(`.goal-row[data-goal="${goal}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();
    await expect(page.locator('main.main h1')).toHaveText(goal, { timeout: 15_000 });
    const facts = page.getByRole('region', { name: 'Milestone', exact: true });
    await expect(facts).toContainText(outcome);
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('1 of 1 changes');
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Not yet reviewed');
    await expect(facts.locator('[data-fact="outcome"]')).not.toContainText('Met');
    await expect(facts.locator('[data-fact="outcome-evidence"]')).toHaveCount(0);
    await noSideScroll(page, `the unevidenced goal page at ${viewport.width}`);
  });
}
