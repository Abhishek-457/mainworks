import { test, expect } from '@playwright/test';
import { qaViewports } from '../../src/model/qa-walk';
import { NOW } from '../ui-board';
import { FIXTURE_TOKEN, installApiFixture } from '../signed-in';
import { serveXterm } from '../xterm';
import { seededMap } from './seed';

// GY-5726: on the loaded live host the dashboard's first snapshot read ran past the QA walk's 15 s wait, and Overview and
// the Map stayed on the sign-in screen's 'Verifying connection…' although /api/status had already accepted the owner's
// stored session. Here every snapshot read is held while the status answers: a signed-in owner sees the dashboard, never
// the sign-in screen, and the page fills in once the snapshot answers.
for (const viewport of qaViewports) {
  test(`e2e:pages-seeded-review — GY-5726: a signed-in owner whose first snapshot is slow sees Overview and the Map, not the sign-in screen, at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await serveXterm(page);
    await page.setViewportSize(viewport);
    const map = await seededMap();
    let release = () => {}, gate = Promise.resolve();
    await installApiFixture(page, { board: true, routes: { architecture: map.architecture, 'architecture/overlays': map.overlays, 'map-preferences': { theme: 'frontier', view: '2d' } },
      onRoute: async (route, path, _url, fallback) => { if (path === 'work-snapshot') await gate; return fallback(); } });
    await page.addInitScript(token => localStorage.setItem('mainworks-token', token), FIXTURE_TOKEN);
    for (const id of ['home', 'map']) {
      gate = new Promise(resolve => { release = resolve; });
      await page.goto('about:blank');
      await page.goto(`/#${id}`);
      await expect(page.locator('header.main-top-bar'), `${id} opens the dashboard while its snapshot is slow at ${viewport.width} px`).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText('Verifying connection'), `${id} leaves the sign-in screen at ${viewport.width} px`).toHaveCount(0);
      await expect(page.locator('input[type="password"]'), `${id} shows no token form at ${viewport.width} px`).toHaveCount(0);
      release();
      if (id === 'home') await expect(page.getByRole('region', { name: 'Changes by state' }), `Overview fills in once its snapshot answers at ${viewport.width} px`).toBeVisible({ timeout: 15_000 });
      else await expect(page.locator('[data-map-theme="highlands"]'), `the Map shows its architecture view at ${viewport.width} px`).toBeVisible({ timeout: 15_000 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${id} has no horizontal scroll at ${viewport.width} px`).toBe(true);
    }
  });
}
