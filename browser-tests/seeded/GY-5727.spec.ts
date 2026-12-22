import { test, expect } from '@playwright/test';
import { seededPlane } from '../seeded-plane';
import { outcomeText } from '../../src/outcome-limits';
import type { FlowReport } from '../../src/server/flow';
import { FIXTURE_TOKEN, installApiFixture, signIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { loadingLine } from './seed';

/**
 * GY-5727: the Overview shows each of GY-5661's four outcome numbers beside its limit, red-main minutes among them, on the
 * real control plane over the realistic seed as the live dashboard does. Red-main minutes is measured from the release checks
 * the gate records: with none recorded the last 24 hours hold no red spell, so it reads 0 min — never a dash (the live
 * dashboard read 'Main red —' in the hours after its upgrade, before its first release check under the new record).
 */
test.describe('e2e:pages-seeded-review — GY-5727: the Overview reads the flow\'s four outcome numbers, main red as minutes', () => {
  test.describe.configure({ mode: 'serial' });
  let plane: Awaited<ReturnType<typeof seededPlane>>;

  test.beforeAll(async () => {
    test.setTimeout(900_000);
    // The same seed size as GY-5616's spec, so both read the template cluster built once for it.
    plane = await seededPlane({ done: 2_000, open: 15 });
  });
  test.afterAll(async () => { await plane?.close(); });

  for (const { width, height } of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    test(`e2e:pages-seeded-review — GY-5727: the Overview's Last 24 h line shows main red as a number at ${width} px`, async ({ page }) => {
      test.setTimeout(180_000);
      await page.setViewportSize({ width, height });
      await page.routeWebSocket(/\/api\/terminal/, () => {});
      await serveXterm(page);
      // The report the page itself read, so the line is checked against what the server answered it.
      const seen: { report?: FlowReport } = {};
      page.on('response', response => {
        if (new URL(response.url()).pathname !== '/api/flow') return;
        void response.json().then((body: FlowReport & { measured?: false }) => { if (body?.outcomes) seen.report = body; }).catch(() => {});
      });
      await installApiFixture(page, { onRoute: (route, path, url) => plane.serve(route, path, url.search) });
      await signIn(page, '#home', FIXTURE_TOKEN);
      const line = page.locator('[data-outcomes]');
      await expect(line, 'the Overview shows its outcome line').toBeVisible({ timeout: 60_000 });
      await expect(page.getByRole('main'), 'the Overview leaves no loading line').not.toHaveText(loadingLine, { timeout: 30_000 });
      // GY-5661's promise: main red is minutes, and a day with no recorded red spell reads 0, never a dash.
      await expect(line.locator('[data-outcome="redMain"]'), 'main red reads minutes').toHaveText('Main red 0 min (limit 15 min)');
      // Each of the four shows exactly as the server reported it, beside its limit.
      expect(seen.report, 'the page read a flow report').toBeTruthy();
      await expect(line).toHaveText(`Last 24 h: ${seen.report!.outcomes!.map(outcomeText).join(' · ')}`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `the line fits at ${width} px`).toBe(true);
    });
  }
});
