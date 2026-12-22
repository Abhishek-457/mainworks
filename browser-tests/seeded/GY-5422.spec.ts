import { test, expect } from '@playwright/test';
import { NOW } from '../ui-board';
import { ownerBar } from '../status-pill';
import { openSignedIn } from '../signed-in';
import { iso, itemId, expectSummaryWhole, leadPollsHeld } from './seed';

const olderDecision = { seq: '41', work_id: itemId('Move sessions to Postgres'), actor: 'lead', kind: 'hold', created_at: iso(-90 * 60_000), details: { reason: 'needs a second Postgres instance' } };
const newerDecision = { seq: '42', work_id: itemId('Cut the documentation to a short set'), actor: 'lead', kind: 'priority', created_at: iso(-60_000), details: { priority: 0, oldPriority: 2, reason: 'the goal waits on it' } };

// GY-5422 AC-1: the plan review the live install showed a phone (goal-review-lead-390.png) — a stalled goal with six open items and
// two more causes, a line too long for 390 px, cut at 'stalled (6 …' — as the loop joins its causes' prompts. It reads whole with its
// count, and still does when a newer review reaches the status poll and when a Lead decision arrives mid-view and it steps below the composer.
const stalledReview = (open: number, at: string) => ({ at, cause: [
  `Milestone "Shrink hot files" has ${open} open item(s) and none could move since ${iso(-50 * 60_000)}: each is held, blocked or waits on an unfinished item. Review the plan: unblock, split, reorder or drop items so the milestone moves.`,
  `Milestone "Ship checkout" is done: its last item GY-13 merged. Review the plan: check what shipped against the milestone's outcome, close stale items, and file what the milestone still needs or set the next milestone.`,
  'Reactive fixes are 5 of 12 merges in the last 24 hours (42%, over 30%). Review the plan: find what keeps breaking and file its root fix ahead of new features.',
].join('\n') });

test('e2e:pages-seeded-review — GY-5422: the Lead page at 390 px reads a live-sized plan review whole, its stalled count included, before and after a live update', async ({ page }) => {
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  const viewport = { width: 390, height: 844 };
  await page.setViewportSize(viewport);
  let review = stalledReview(6, iso(-45 * 60_000));
  const ledger: unknown[] = [olderDecision];
  const bar = ownerBar();
  await openSignedIn(page, { board: true, hash: '#lead', status: () => ({ ...bar.status(), setup: { lastReview: review } }),
    onRoute: (route, path, url, fallback) => path === 'events' && url.searchParams.has('kind') ? route.fulfill({ json: ledger }) : bar.onRoute(route, path, url, fallback) });
  const planReview = page.locator('[data-plan-review]'), summary = planReview.locator('summary'), composerBox = () => page.locator('#lead-message').boundingBox();
  await expect(summary, 'the Lead page shows the plan review at 390 px').toHaveText('Plan review · 45m ago · Milestone "Shrink hot files" stalled (6 open) (+2 more)', { timeout: 15_000 });
  await expect(planReview, 'the plan review is the latest update').toHaveAttribute('data-latest-update', '');
  await expectSummaryWhole(planReview, viewport, 'stalled (6 open) (+2 more)', 'the plan review on load at 390 px');
  // A newer review reaches the status poll: the stalled chain grew to nine items, and the line follows in place, whole.
  await leadPollsHeld(page);
  review = stalledReview(9, iso(-2 * 60_000));
  // GY-5623: the page's next 5 s status poll reads it; the spec fires it on the page clock, never waiting on a real 5 s.
  await page.clock.fastForward(5_000);
  await expect(summary, 'the plan review follows a newer review from the status poll').toHaveText('Plan review · 2m ago · Milestone "Shrink hot files" stalled (9 open) (+2 more)', { timeout: 20_000 });
  await expectSummaryWhole(planReview, viewport, 'stalled (9 open) (+2 more)', 'the plan review after a newer review at 390 px');
  const above = (await planReview.boundingBox())!, composer = (await composerBox())!;
  expect(above.y + above.height, 'the newer plan review is still the latest update, above the composer').toBeLessThanOrEqual(composer.y + 1);
  // A Lead decision newer than that review arrives mid-view: it is the latest update, and the plan review steps below the composer, whole.
  ledger.push(newerDecision);
  // The Lead page's next 15 s poll reads the decision; the spec fires it on the page clock too.
  await page.clock.fastForward(15_000);
  const latest = page.locator('[data-latest-update]');
  await expect(latest, 'the latest update follows a live decision at 390 px').toContainText('Priority for “Cut the documentation to a short set” moved to P0', { timeout: 20_000 });
  await expect(latest).toHaveCount(1);
  await expect(latest).not.toHaveAttribute('data-plan-review');
  const below = (await planReview.boundingBox())!, moved = (await composerBox())!;
  expect(below.y, 'the plan review steps below the composer').toBeGreaterThanOrEqual(moved.y + moved.height - 1);
  await expectSummaryWhole(planReview, viewport, 'stalled (9 open) (+2 more)', 'the plan review below the composer at 390 px');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'the Lead page never scrolls sideways at 390 px').toBeLessThanOrEqual(0);
});
