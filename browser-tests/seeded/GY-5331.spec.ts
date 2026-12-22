import { test, expect } from '@playwright/test';
import { fleetView } from '../../src/model/registry';
import { NOW } from '../ui-board';
import { openSignedIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { noSideScroll, sceneState, expectBaseClearOfBrief } from '../map-scene';
import { flow, registry, costs, delivery, seededMap } from './seed';

// GY-5331 / GY-5389: on the seeded Map at 1440 no OverviewBrief floats over the scene. When main turns red with a
// reason long enough to wrap the gate alarm over several lines, at 1440 and 1280 the alarm covers no part of the base.
test('e2e:pages-seeded-review — GY-5331/GY-5389: the Map renders no OverviewBrief and the gate alarm covers no building, station or label at 1440/1280', async ({ page }) => {
  test.setTimeout(180_000);
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await serveXterm(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const map = await seededMap();
  let red = false;
  const check = { red: true, reason: 'the release check failed on main: e2e:home-is-map timed out waiting for the canvas, and two unit suites failed after the merge of the last batch' };
  await openSignedIn(page, { board: true, hash: '#map', status: () => ({ project: { delivery }, ...(red ? { deliveryStatus: { check } } : {}) }),
    routes: { flow, 'agent-registry': fleetView(registry, NOW), costs, architecture: map.architecture, 'architecture/overlays': map.overlays } });
  await expect(page.locator('[data-map-canvas][data-camera]')).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+$/, { timeout: 15_000 });
  await expect.poll(async () => (await sceneState(page)).buildings.length, { timeout: 15_000 }).toBe(map.knowledge.components.length);
  await expect(page.locator('[data-map-brief]')).toHaveCount(0);
  await expectBaseClearOfBrief(page, 'the seeded Map at 1440');
  await noSideScroll(page, 'the seeded Map at 1440');
  red = true;
  await page.reload();
  const alarm = page.locator('[data-map-gate-alarm]');
  await expect(alarm).toBeVisible({ timeout: 15_000 });
  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 800 });
    await expect(page.locator('[data-map-brief]')).toHaveCount(0);
    expect((await alarm.boundingBox())!.height, 'the long gate alarm wraps over several lines').toBeGreaterThan(40);
    await expect.poll(async () => { try { await expectBaseClearOfBrief(page, `the seeded Map with main red at ${width}`); return 'clear'; } catch (error) { return String(error); } }, { timeout: 10_000 }).toBe('clear');
    await noSideScroll(page, `the seeded Map with main red at ${width}`);
  }
});
