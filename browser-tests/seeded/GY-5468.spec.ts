import { test, expect, type Locator, type Page } from '@playwright/test';
import { fleetView } from '../../src/model/registry';
import { NOW } from '../ui-board';
import { ownerBar } from '../status-pill';
import { openSignedIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { flow, registry, costs, delivery, leadTyped, seededPlanReview, open, pages } from './seed';

// GY-5468: the QA walk opens each disclosure in turn, the top bar's Caretaker fault list first, then taps the page.
// At 390 px the opened list hung over the Lead page where its goal-velocity line reads. A tap outside the list closes it,
// so nothing hangs over the page: each of `parts` is the topmost element at its centre.
async function expectUncovered(page: Page, id: string, width: number, parts: Locator[]) {
  const faults = page.locator('header.main-top-bar details.caretaker-faults');
  await faults.locator('summary').click();
  await expect(faults.locator('.caretaker-faults-panel'), `${id}: the fault list opens at ${width} px`).toBeVisible();
  await page.getByRole('main').getByRole('heading', { level: 1 }).first().dispatchEvent('pointerdown');
  await expect(faults, `${id}: a tap on the page closes the fault list at ${width} px`).not.toHaveAttribute('open', '');
  for (const part of parts) {
    await part.scrollIntoViewIfNeeded();
    const cover = await part.evaluate(node => {
      const box = node.getBoundingClientRect(), hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return !hit || node.contains(hit) || hit.contains(node) ? null : `${hit.tagName.toLowerCase()}.${hit.className} "${(hit.textContent ?? '').trim().slice(0, 60)}"`;
    });
    expect(cover, `${id}: nothing overlaps ${await part.evaluate(node => (node.textContent ?? '').trim().slice(0, 40))} at ${width} px`).toBeNull();
  }
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — the opened fault list closes on a tap and covers no page's heading or fact at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await serveXterm(page);
    await page.setViewportSize(viewport);
    const bar = ownerBar();
    await openSignedIn(page, { board: true, status: () => ({ ...bar.status(), project: { delivery }, setup: { lastReview: seededPlanReview } }), onRoute: bar.onRoute,
      routes: { flow, 'agent-registry': fleetView(registry, NOW), costs, 'typed-input': leadTyped } });
    await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: 15_000 });
    for (const [id] of pages) {
      await open(page, id);
      const fact = id === 'home' ? page.getByRole('region', { name: 'Changes by state' }) : page.locator('main .page-fact').first();
      const parts = [page.getByRole('main').getByRole('heading', { level: 1 }).first(), fact];
      await expectUncovered(page, id, viewport.width, parts);
    }
  });
}
