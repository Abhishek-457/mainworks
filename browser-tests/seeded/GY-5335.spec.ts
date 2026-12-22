import { test, expect } from '@playwright/test';
import { NOW } from '../ui-board';
import { ownerBar } from '../status-pill';
import { openSignedIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { expectMapClearOfBottomBars, noSideScroll, sceneState } from '../map-scene';
import { delivery, seededMap } from './seed';

// GY-5335: at 390 px the seeded Map's bottom edge, its Production badge and its lowest station badge sit above the
// version label ('Mainworks 355416b · Updated 4m ago', from a commit deployed four minutes ago) and the bottom bar.
const commit = '355416b0c0ffee355416b0c0ffee355416b0c0';
const serving = { build: { commit }, serving: { commit, deployedAt: new Date(NOW - 4 * 60_000).toISOString() } };

test('e2e:pages-seeded-review — the seeded Map at 390 px ends above the version label and the bottom bar', async ({ page }) => {
  test.setTimeout(180_000);
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await serveXterm(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const map = await seededMap();
  const bar = ownerBar();
  await openSignedIn(page, { board: true, status: () => ({ ...bar.status(), ...serving, project: { delivery } }), onRoute: bar.onRoute,
    routes: { architecture: map.architecture, 'architecture/overlays': map.overlays } });
  await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.version-label'), 'the version label shows, as for the owner').toContainText('355416b', { timeout: 15_000 });
  await page.evaluate(() => { location.hash = 'map'; });
  await expect(page.locator('[data-map-canvas][data-camera]')).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+$/, { timeout: 15_000 });
  await expect.poll(async () => (await sceneState(page)).buildings.length, { timeout: 15_000 }).toBe(map.knowledge.components.length);
  await expectMapClearOfBottomBars(page, 'the seeded Map at 390');
  await noSideScroll(page, 'the seeded Map at 390');
});
