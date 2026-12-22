import { test, expect } from '@playwright/test';
import { NOW } from '../ui-board';
import { ownerBar, pillFits } from '../status-pill';
import { openSignedIn } from '../signed-in';
import { iso, minute, flow } from './seed';

// GY-5376 AC-1: a stalled day — 120 faults, the last health pass 1200 min ago and 120 checks, more than the phone's row holds —
// still reads the whole fault status at 390 px beside goal velocity and the share of fixes, both whole (GY-5426), once the live poll has grown the figures too.
// GY-5437 AC-2: with this three-digit count the pill still reads 'Caretaker:' (pillFits) on one line.
test('e2e:pages-seeded-review — a busier day keeps the whole fault status and both figures at 390 px', async ({ page }) => {
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await page.setViewportSize({ width: 390, height: 844 });
  const bar = ownerBar(), seeded = bar.status().caretaker.faults.slice(0, 3);
  await openSignedIn(page, { board: true, hash: '#lead', onRoute: bar.onRoute, routes: { flow }, status: () => ({ ...bar.status(), checksRunning: 120,
    caretaker: { checkedAt: iso(-1200 * minute), faults: [...seeded, ...Array.from({ length: 117 }, (_, n) => ({ view: 'lead', summary: `Job ${n + 1} starved for an hour.` }))] } }) });
  await expect(page.locator('#lead-message')).toBeVisible({ timeout: 15_000 });
  const pill = page.locator('header.main-top-bar .caretaker-pill');
  await expect(pill.locator('.caretaker-count')).toContainText('120 faults · 1200 min ago');
  await expect(pill.locator('.activity-strip'), 'the live figures reach the pill').toHaveAttribute('data-shipped-tonight', '137', { timeout: 15_000 });
  await expect(pill.locator('.goal-pace-line')).toHaveText('Milestones 3/day · 22% fixes');
  // GY-5426: pillFits fails on any cut of the goal-velocity line, so both figures and the whole fault status read on the phone's one line.
  await pillFits(page, 'lead', 390);
});
