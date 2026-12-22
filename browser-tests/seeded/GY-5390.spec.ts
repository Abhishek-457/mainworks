import { test, expect } from '@playwright/test';
import { NOW } from '../ui-board';
import { openSignedIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { clickBuilding, expectedRoads, firstDrawFails, sceneState, shownRoads } from '../map-scene';
import { delivery, seededPlanReview, seededMap } from './seed';

// GY-5390 AC-1: the seeded Map draws no road in the scene or the minimap with nothing hovered or selected; a selected
// building shows its roads alone, through the next live read, and none once cleared.
test('e2e:pages-seeded-review — the seeded Map draws no road until a building is selected, then only its roads, and none once cleared', async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await serveXterm(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  // Proof seam (GY-5585): under PAGES_SEEDED_REVIEW_FIRST_FRAME_REFUSED the browser fails the 3D Map's first draw.
  if (process.env.PAGES_SEEDED_REVIEW_FIRST_FRAME_REFUSED) {
    await firstDrawFails(page.context());
    console.log("pages-seeded-review: the browser failed the 3D Map's first draw");
  }
  const map = await seededMap();
  await openSignedIn(page, { board: true, hash: '#map', status: { project: { delivery }, setup: { lastReview: seededPlanReview } },
    routes: { architecture: map.architecture, 'architecture/overlays': map.overlays } });
  await expect(page.locator('[data-map-canvas][data-camera]')).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+$/, { timeout: 15_000 });
  await expect.poll(async () => (await sceneState(page)).buildings.length, { timeout: 15_000 }).toBe(map.knowledge.components.length);

  const linked = expectedRoads(map.knowledge.edges).map(entry => entry.road);
  expect(linked.length, 'the seeded repository links its packages').toBeGreaterThan(0);
  expect(await shownRoads(page), 'the Map draws no road until something is hovered or selected').toEqual([]);
  await expect(page.locator('[data-map-minimap] .map-mini-road')).toHaveCount(0);

  const chosen = linked[0]!.split('->')[0]!;
  await clickBuilding(page, chosen);
  await expect(page.locator('[data-map-panel="building"]')).toHaveAttribute('data-building', chosen);
  await page.mouse.move(2, 2);
  const chosenRoads = linked.filter(road => road.split('->').includes(chosen)).sort();
  expect(await shownRoads(page), 'a selected building shows its roads alone').toEqual(chosenRoads);
  await expect(page.locator('[data-map-minimap] .map-mini-road')).toHaveCount(chosenRoads.length);
  await page.waitForResponse(response => new URL(response.url()).pathname === '/api/architecture');
  expect(await shownRoads(page), 'its roads stay shown across a live read').toEqual(chosenRoads);

  await page.evaluate(() => { location.hash = 'map'; });
  await expect(page.locator('[data-map-panel="building"]')).toHaveCount(0);
  expect(await shownRoads(page), 'clearing the selection hides its roads again').toEqual([]);
  await expect(page.locator('[data-map-minimap] .map-mini-road')).toHaveCount(0);
});
