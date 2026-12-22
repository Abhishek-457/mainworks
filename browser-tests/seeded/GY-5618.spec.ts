import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { NOW, boardWork, realDeliveredWork } from '../ui-board';
import { dashboardWork } from '../../src/store/dashboard-snapshot';
import { dashboardCounts } from '../../src/model/dashboard-snapshot';
import { goalName } from '../../src/model/project-memory';
import { openSignedIn } from '../signed-in';
import { noSideScroll } from '../map-scene';
import { iso, minute } from './seed';

// GY-5618: the Milestone review panel shows each open finding as one compact row — its item's state, its text and a
// thumbnail of its own screenshot; fixed findings fold into one 'N fixed' disclosure and the screenshots no finding
// names into 'All screenshots'; no screenshot is wider than 160 px until clicked, and the panel fits one screen.
for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5618: the Milestone review panel is one compact row per open finding at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    const goal = 'Readable reviews';
    const template = realDeliveredWork()[0];
    const delivery = { environment: 'production', policyRevision: 1, releaseId: 'r1', releaseRevision: 1, generation: 1, verifiedAt: iso(-30 * minute), interval: { from: iso(-2 * 60 * minute), to: iso(0) } };
    // GY-964 was filed under another goal, so the goal page's own work never loads it: its state is read on its own.
    const filed = (n: number, title: string, stage: string, under = goal) => ({ ...template, id: `00000000-0000-4000-9600-00000000000${n}`, key: `GY-96${n}`, title: `Goal review: ${title}`, goal: under, stage,
      createdAt: iso(-50 * minute), updatedAt: iso(-10 * minute), releaseDeliveries: stage === 'done' ? [delivery] : [] });
    const findings = [
      { text: 'The goal page hides its open items below the fold', screenshot: 'goal-review-goals-1280.png', key: 'GY-962' },
      { text: 'The phone layout scrolls sideways', screenshot: 'goal-review-goals-390.png', key: 'GY-963' },
      { text: 'Work names an internal id', screenshot: 'goal-review-work-1280.png', key: 'GY-964' },
    ];
    const anchor = {
      ...template, id: '00000000-0000-4000-9600-000000000001', key: 'GY-961', title: goal, goal, why: 'The owner reads a milestone review at a glance', stage: 'done',
      createdAt: iso(-3 * 60 * minute), updatedAt: iso(-10 * minute), releaseDeliveries: [delivery],
      goalReview: { goal, state: 'shortfalls', at: iso(-60 * minute), items: ['GY-961'], shortfalls: findings,
        screenshots: ['goal-review-goals-1280.png', 'goal-review-goals-390.png', 'goal-review-work-1280.png', 'goal-review-home-1280.png'] },
    };
    const items = [anchor, filed(2, findings[0].text, 'building'), filed(3, findings[1].text, 'done'), filed(4, findings[2].text, 'done', 'Another milestone')];
    const all = [...boardWork(), ...items];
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
        const one = items.find(w => path === `work/${w.key}` || path === `work/${w.id}`);
        if (one) return route.fulfill({ json: one });
        if (path.includes('/product-review/screenshots/')) return route.fulfill({ contentType: 'image/png', body: readFileSync('docs/design/factory-ui/parity-goals.png') });
        return fallback();
      },
    });
    const row = page.locator(`.goal-row[data-goal="${goal}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();
    await expect(page.locator('main.main h1')).toHaveText(goal, { timeout: 15_000 });
    const review = page.getByRole('region', { name: 'Milestone review', exact: true });

    // The summary line counts the same open/fixed split the rows show.
    await expect(review.locator('[data-fact="goal-review"]')).toHaveText('3 shortfalls found · 1 open · 2 fixed');
    await expect(review).not.toContainText('their items are open');
    // The open finding: one row with its item's state and key, its text and a thumbnail of its own screenshot.
    const open = review.locator('.goal-finding:visible');
    await expect(open).toHaveCount(1);
    await expect(open.getByRole('button', { name: 'Open · GY-962', exact: true })).toBeVisible();
    await expect(open).toContainText(findings[0].text);
    const thumb = open.getByRole('img', { name: 'Milestone review screenshot goal-review-goals-1280.png' });
    await expect(thumb).toBeVisible();

    // The two done findings sit in one collapsed '2 fixed'; the screenshots in a collapsed 'All screenshots'.
    const fixed = review.locator('details').filter({ has: page.locator('summary', { hasText: /^2 fixed$/ }) });
    const shots = review.locator('details').filter({ has: page.locator('summary', { hasText: /^All screenshots$/ }) });
    await expect(fixed).toHaveCount(1);
    await expect(shots).toHaveCount(1);
    await expect(fixed).not.toHaveAttribute('open', '');
    await expect(shots).not.toHaveAttribute('open', '');
    await expect(review.getByText(findings[1].text)).toBeHidden();
    await expect(review.getByText(findings[2].text)).toBeHidden();
    await expect(review.getByRole('img', { name: /goal-review-home-1280\.png/ })).toBeHidden();
    await noSideScroll(page, `the milestone review at ${viewport.width}`);
    if (viewport.width === 1280) expect((await review.boundingBox())!.height, 'the panel fits one screen with its disclosures closed').toBeLessThanOrEqual(viewport.height);

    await fixed.locator('summary').click();
    await expect(fixed.getByRole('button', { name: 'Fixed · GY-963', exact: true })).toBeVisible();
    await expect(fixed.getByRole('button', { name: 'Fixed · GY-964', exact: true })).toBeVisible();
    await expect(fixed).toContainText(findings[1].text);
    await expect(fixed).toContainText(findings[2].text);
    await shots.locator('summary').click();
    const unnamed = shots.getByRole('img', { name: 'Milestone review screenshot goal-review-home-1280.png' });
    await expect(unnamed).toBeVisible();
    // No screenshot renders wider than 160 px until clicked.
    for (const img of await review.getByRole('img').all()) expect((await img.boundingBox())!.width).toBeLessThanOrEqual(160);
    await noSideScroll(page, `the milestone review opened at ${viewport.width}`);

    // A click shows the thumbnail full size; another click shrinks it back.
    await thumb.click();
    await expect.poll(async () => (await thumb.boundingBox())!.width).toBeGreaterThan(160);
    await noSideScroll(page, `a full-size review screenshot at ${viewport.width}`);
    await thumb.click();
    await expect.poll(async () => (await thumb.boundingBox())!.width).toBeLessThanOrEqual(160);
  });
}
