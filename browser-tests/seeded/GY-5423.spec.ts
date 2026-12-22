import { test, expect } from '@playwright/test';
import { LONG_GOAL, NOW } from '../ui-board';
import { longGoalBoard } from '../goal-titles';
import { holdStatus, installApiFixture, signIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { open, pages } from './seed';

// GY-5423: a slow /api/status does not hold the first load on 'Verifying connection…'. Over the seed and its
// long-titled goal, with every status read held back, the dashboard opens on its snapshot — Goals lists the goal
// under a top bar that does not yet know the repository, and every seeded page stands without its status — and
// the header fills in when the status answers.
test('e2e:pages-seeded-review — GY-5423: a slow /api/status does not keep the first load on Verifying connection…', async ({ page }) => {
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await serveXterm(page);
  const goal = longGoalBoard();
  await installApiFixture(page, { board: true, routes: goal.routes });
  const status = await holdStatus(page);
  const faults: string[] = [];
  page.on('pageerror', error => faults.push(error.message));
  await signIn(page, '#goals');
  const fact = page.locator('main .page-fact').first();
  // The status has not answered: the sign-in page is gone and Goals lists its goal on the snapshot alone, under a
  // top bar that does not yet know the repository.
  await expect(page.locator(`.goal-row[data-goal="${LONG_GOAL}"]`)).toBeVisible({ timeout: 15_000 });
  await expect(fact).toHaveText('1 open · 0 delivered');
  await expect(page.getByText('Verifying connection…')).toHaveCount(0);
  await expect(page.locator('.repo-pill')).toHaveCount(0);
  expect(status.held, 'the status read is still held').toBeGreaterThan(0);
  // Every seeded page stands without its status: opened by its address, each shows its heading and none faults on the
  // status's absence. Overview, Work and Goals read true without it, and so does an opened open item (GY-5706); every
  // other page states facts only the status knows (who is signed in, what is live, which settings apply), so it reads
  // 'Loading…' under its heading. None says the refusal, 'You are watching', 'Not verified' or a settings count the
  // status has not said.
  const held = [...pages.map(([id]) => id), 'needs-you', 'releases', 'settings'];
  for (const id of held) {
    await page.evaluate(hash => { location.hash = hash; }, id === 'item' ? 'GY-21' : id);
    await expect(page.locator('main.main h1').first(), `${id} shows its heading while the status is held`).toBeVisible({ timeout: 15_000 });
    if (!['home', 'work', 'goals'].includes(id)) {
      if (id !== 'item') await expect(fact, `${id} says it is loading while the status is held`).toHaveText('Loading…');
      else await expect(fact, 'the open item shows where it is now while the status is held').toHaveText(/^Now: /);
      await expect(page.getByRole('main'), `${id} states nothing the status has not said`).not.toContainText(/sign in as|You are watching|Not verified|reverts|answer/i);
    }
    await expect(page.locator('.caretaker-pill'), `${id}'s top bar shows no all-clear while the status is held`).toContainText('Caretaker: checking…');
    await expect(page.locator('.caretaker-pill')).not.toContainText('✓');
    expect(faults, `${id} raised no fault while the status was held`).toEqual([]);
  }
  // The loading pages fit the phone and the laptop with no horizontal scroll.
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(fact).toHaveText('Loading…');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `no horizontal scroll at ${width} px`).toBe(true);
  }
  await expect(page.locator('.repo-pill')).toHaveCount(0);
  // The status answers: the header fills in, and the page that was loading shows its facts.
  status.release();
  await expect(page.locator('.repo-pill')).toContainText('fixture/shop', { timeout: 15_000 });
  await expect(page.locator('.caretaker-pill')).not.toContainText('checking…');
  await expect(fact, 'Settings shows its facts once the status answers').not.toHaveText('Loading…', { timeout: 15_000 });
  for (const id of ['lead', 'needs-you', 'releases', 'item']) {
    await page.evaluate(hash => { location.hash = hash; }, id === 'item' ? 'GY-21' : id);
    await expect(page.locator('main.main h1').first(), `${id} shows its heading once the status answers`).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('main .page-fact', { hasText: 'Loading…' }), `${id} shows its facts once the status answers`).toHaveCount(0, { timeout: 15_000 });
  }
  await open(page, 'goals');
  await expect(page.locator(`.goal-row[data-goal="${LONG_GOAL}"]`)).toBeVisible();
  await expect(fact).toHaveText('1 open · 0 delivered');
  expect(faults).toEqual([]);
});
