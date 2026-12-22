import { test, expect } from '@playwright/test';
import { NOW } from '../ui-board';
import { openSignedIn } from '../signed-in';
import { expectStripFits } from '../overview-strip';
import { flow, iso } from './seed';

// GY-5456 AC-3: a flow read that fails once on Overview leaves the figures it showed, with their age, or says none is measured yet when none was
// ever read: never the bare error. A report three minutes old shows its age as well. The strip reads again each minute and 5 s after a failed
// read or an old report, so the page clock fires those reads.
for (const width of [1280, 390]) for (const first of ['a fresh report', 'a failed read', 'a three-minute-old report'] as const) {
  test(`e2e:pages-seeded-review — GY-5456: a failed flow read leaves Overview its last goal merges with their age after ${first}, or the not-measured line, at ${width} px`, async ({ page }) => {
    await page.clock.install();
    await page.clock.setFixedTime(new Date(NOW));
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    // What the flow read answers: a report measured two minutes before the page opened, or three; then the seed's own, half a minute old.
    const old = first === 'a three-minute-old report';
    // GY-5426: the top bar's pill reads the flow on Overview too, so every read fails while `failing` holds — one failed read could be the pill's.
    let answering = { ...flow, asOf: iso(old ? -200_000 : -150_000), ageSeconds: old ? 200 : 150 }, failing = first === 'a failed read';
    await openSignedIn(page, { board: true, hash: '#overview', routes: { flow: () => answering }, onRoute: (route, path, url, fallback) => {
      if (path !== 'flow' || !failing) return fallback();
      return route.fulfill({ status: 503, json: { error: 'Flow unavailable' } });
    } });
    const strip = page.locator('[data-velocity]'), planned = page.locator('[data-velocity-planned]'), age = strip.locator('[data-velocity-age]');
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible({ timeout: 15_000 });
    if (first === 'a failed read') {
      await expect(strip).toHaveText('Milestone merges not measured yet');
      await expect(age).toHaveCount(0);
      await expect(strip).not.toContainText('merges/hr');
      failing = false;
    } else {
      await expect(planned).toContainText('Milestone merges ↑ 0.6 a day above the 7-day average of 2.4');
      if (old) {
        // Three minutes old, as the server's report is after a quiet minute: the figures show with their age, and the page reads again at once.
        await expect(age).toHaveText('as of 3 min ago');
        answering = flow;
        await page.clock.fastForward(5_000);
      } else {
        await expect(age).toHaveCount(0);
        failing = true;
        await page.clock.fastForward(60_000);
        // The figures the owner saw stay, now with their age.
        await expect(strip).toHaveText(/0\.8 merges\/hr[\s\S]*Milestone merges ↑ 0\.6 a day above[\s\S]*as of 2 min ago$/);
        failing = false;
      }
      await expect(page.locator('[data-velocity-speed]')).toContainText('0.8 merges/hr');
      await expectStripFits(page, width);
      await expect(strip).not.toContainText('not measured yet');
    }
    await expect(strip).not.toContainText('Could not read milestone merges');
    // The read that follows, within a minute, keeps the figures and leaves no age line.
    await page.clock.fastForward(60_000);
    await expect(planned).toContainText('Milestone merges ↑ 0.6 a day above the 7-day average of 2.4', { timeout: 15_000 });
    await expect(age).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `the strip never scrolls sideways at ${width} px`).toBeLessThanOrEqual(0);
  });
}
