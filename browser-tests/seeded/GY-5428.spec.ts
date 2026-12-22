import { test, expect } from '@playwright/test';
import { NOW, boardWork, realDeliveredWork } from '../ui-board';
import { dashboardWork } from '../../src/store/dashboard-snapshot';
import { dashboardCounts } from '../../src/model/dashboard-snapshot';
import { releaseView } from '../../src/model/release';
import { deliveryStatus } from '../../src/model/delivery-status';
import { liveRelease, readMainAndPending } from '../../src/deploy-watch';
import { servedReleaseWorld } from '../../tests/helpers/served-release';
import { goalName } from '../../src/model/project-memory';
import { openSignedIn } from '../signed-in';
import { iso, minute } from './seed';

// GY-5428: a goal's Verified live and Delivery's 'awaiting release' count from one commit. Over a real history with
// two merges past the served commit, each page's number is the server's own derivation from it (liveRelease,
// readMainAndPending, deliveryStatus and dashboardCounts over the same status), and the two agree.
test('e2e:pages-seeded-review — GY-5428: with two of a goal\'s three merges past the served commit, the Goal page and Delivery agree on how many changes wait for release', async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await page.setViewportSize({ width: 1280, height: 800 });
  const world = await servedReleaseWorld('pages-seeded-release');
  try {
    const goal = 'Statuses tell the truth';
    const template = realDeliveredWork()[0];
    const merged = (n: number, title: string, mergeSha: string, hoursAgo: number) => ({ ...template, id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`, key: `GY-${n}`, title, goal,
      stageEnteredAt: iso(-hoursAgo * 60 * minute), updatedAt: iso(-hoursAgo * 60 * minute), delivery: { ...template.delivery, mergeSha, mergedAt: iso(-hoursAgo * 60 * minute) } });
    const done = [merged(300, 'Change one, live', world.first, 5), merged(301, 'Change two, merged after the release', world.second, 2), merged(302, 'Change three, merged after the release', world.third, 1)];
    // What /api/status derives from that history: the merges the served commit does not hold, and the commits past it.
    const read = async (args: readonly string[]) => world.repo.git(...args);
    const live = await liveRelease(world.repo.root, world.served, world.third, done, read);
    const { pending } = await readMainAndPending(world.repo.root, 'main', world.served, read);
    const status = { live: { ...live!, weeklyWaiting: pending }, deliveryStatus: deliveryStatus({ main: world.third, pending }, { commit: world.served, at: iso(-20 * minute), stale: false }, null) };
    const all = [...boardWork(), ...done];
    const counts = dashboardCounts(all, NOW, new Date(NOW).setHours(0, 0, 0, 0), releaseView(status));
    await openSignedIn(page, { board: true, hash: '#goals', status, onRoute: (route, path, url, fallback) => {
      if (path !== 'work-snapshot') return fallback();
      // As the server answers them: the open items with counts over every item, and a goal's own done items for view=closed.
      const goalRead = url.searchParams.get('goal');
      const work = url.searchParams.has('view') ? all.filter(item => item.stage === 'done' && (!goalRead || (!!item.goal && goalName(item.goal) === goalRead))) : all.filter(item => item.stage !== 'done').map(dashboardWork);
      return route.fulfill({ json: { work, counts, jobs: [], now: iso(0) } });
    } });
    await page.locator(`.goal-row[data-goal="${goal}"]`).click();
    const facts = page.getByRole('region', { name: 'Milestone', exact: true });
    await expect(facts.locator('[data-fact="verified"]'), 'the Milestone page counts the one merge the served commit holds').toHaveText('1 of 3 changes', { timeout: 15_000 });
    await expect(facts.locator('[data-fact="outcome"]'), 'the Outcome check is not Met while two merges wait').toHaveText('1 of 3 live');
    await expect(page.getByRole('region', { name: 'Milestone items' }).locator(`[data-item="GY-300"]`)).toContainText(/Live · \d/);
    await expect(page.getByRole('region', { name: 'Milestone items' }).locator(`[data-item="GY-302"]`)).toContainText(/Merged, not live yet · \d/);
    const counted = /(\d+) of (\d+) changes/.exec((await facts.locator('[data-fact="verified"]').textContent()) ?? '')!;
    await page.evaluate(() => { location.hash = 'releases'; });
    const onMain = page.getByLabel('Merged on main', { exact: true });
    await expect(onMain, 'Delivery counts the commits past the served commit').toContainText(`${world.third.slice(0, 8)} ${pending} awaiting release`, { timeout: 15_000 });
    await expect(page.getByLabel('Observed serving', { exact: true })).toContainText(world.served.slice(0, 8));
    // The two pages agree: what the goal has beyond its verified live count is what Delivery says awaits release.
    const [verified, changes] = [Number(counted[1]), Number(counted[2])];
    expect([verified, changes, pending], 'verified live, changes, awaiting release').toEqual([1, 3, 2]);
    expect(changes - verified, `${changes} changes, ${verified} verified live: the rest wait for release`).toBe(pending);
  } finally { await world.close(); }
});
