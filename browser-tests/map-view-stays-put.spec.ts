import { test, expect, type Page } from '@playwright/test';
import { apiOk } from '../tests/helpers/api';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';
import { knowledgeOf, pointRepositoryRoot, storeRepository } from './map-world';
import { noSideScroll, webglRefusedFor } from './map-scene';

// e2e:map-view-stays-put — GY-5700. With WebGL available and the 3D scene's code failing to load (answered 404 or the
// connection dropped, by turns), the Map shows the view from above and never switches to 3D and back, the map's top edge
// never moves, and the code is asked for again 2, 4, 8, 16, 32 and then 60 seconds apart. When it loads, the Map switches
// to 3D once and stays there. A page opened before a deploy, whose release's 3D code is gone, asks for it once, says
// 'Mainworks was updated, reload' with a reload button, and draws 3D after the reload.

const repository = 'fixture/python';
const coordinatorToken = `map-stays-coordinator-${'x'.repeat(32)}`;
const adminToken = 'test-human-operator';
const chunk = /\/assets\/map-3d-[^/]*\.js(\?.*)?$/;

type Seen = { at: number; view: string | null; top: number; pressed: string | null };
const seen = (page: Page) => page.evaluate(() => (window as unknown as { mapSeen: Seen[] }).mapSeen);

test('e2e:map-view-stays-put — the Map stays from above while its 3D code fails, backs off, switches to 3D once, and a deployed page offers a reload', async ({ page, context }) => {
  test.setTimeout(330_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const { repo, document: extracted } = await knowledgeOf(storeRepository(), 'map-view-stays-put');
  const restoreRoot = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, `map_stays_${Date.now()}`, { repository, gitRunner: 'default', principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
  ] });
  try {
    await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body: { repository, revision: repo.head, document: extracted } as never });
    await servingFixture(repo.root)(repo.head);

    // Every 50 ms the page notes the view drawn, where the map's top edge is and whether the 3D switch is pressed, when any changes.
    await context.addInitScript(() => {
      const w = window as unknown as { mapSeen: Seen[]; mapSample?: () => number };
      w.mapSeen = [];
      const sample = () => {
        const at = Date.now();
        const stage = document.querySelector('[data-map-stage]'), canvas = document.querySelector('[data-map-canvas]');
        if (!stage || !canvas) return at;
        const now = { at, view: canvas.getAttribute('data-view'), top: Math.round(stage.getBoundingClientRect().top + scrollY), pressed: document.querySelector('[data-map-view="3d"]')?.getAttribute('aria-pressed') ?? null };
        const last = w.mapSeen.at(-1);
        if (!last || last.view !== now.view || last.top !== now.top || last.pressed !== now.pressed) w.mapSeen.push(now);
        return at;
      };
      w.mapSample = sample;
      setInterval(sample, 50);
    });

    // The 3D code fails for its first 70 seconds, answered 404 and dropped by turns; every ask is timed.
    const asked: number[] = [];
    let release: 'served' | 'old' = 'served', gone = false;
    await context.route(chunk, route => {
      asked.push(Date.now());
      if (gone) return route.fulfill({ status: 404, body: 'Not found' });
      if (Date.now() - asked[0]! >= 70_000) return route.fallback();
      return asked.length % 2 ? route.fulfill({ status: 404, body: 'Not found' }) : route.abort('connectionreset');
    });
    // A page opened before the deploy has the index of the release before it, which names its entry script with ?release=old.
    await context.route(url => url.pathname === '/', async route => {
      if (release === 'served') return route.fallback();
      const response = await route.fetch();
      const body = (await response.text()).replace(/(<script type="module"[^>]*\ssrc="[^"?]+)"/, '$1?release=old"');
      return route.fulfill({ response, body });
    });

    // Proof seam (GY-5746): under MAP_VIEW_STAYS_PUT_WEBGL_REFUSED_FOR_MS the browser refuses the page's asks for WebGL for that long.
    if (process.env.MAP_VIEW_STAYS_PUT_WEBGL_REFUSED_FOR_MS) {
      await webglRefusedFor(page, Number(process.env.MAP_VIEW_STAYS_PUT_WEBGL_REFUSED_FOR_MS));
      console.log(`map-view-stays-put: the browser refused the page's asks for WebGL for its first ${process.env.MAP_VIEW_STAYS_PUT_WEBGL_REFUSED_FOR_MS} ms`);
    }
    await signInWithLink(page, plane.url, 'map');
    await expect(page.locator('[data-map-canvas][data-view="2d"]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('[data-map-who]')).toHaveCount(0, { timeout: VERIFY_TIMEOUT_MS });
    // GY-5746: on a loaded host the browser grants WebGL only some seconds after the Map opens (GY-5293: the Map asks each second meanwhile); the code is asked for once it has, and this case starts there. The rest needs its 122 s of asks after that, inside the test's 330 s.
    await expect.poll(() => asked.length, { message: 'the browser granted WebGL and the Map asked for its 3D code', timeout: 60_000 }).toBeGreaterThan(0);
    await expect(page.locator('[data-map-fallback]')).toHaveText('The 3D view could not load yet, so the map is shown from above.');
    // Sample once after [data-map-who] has left so the watch window opens on the settled stage position instead of a stale 50 ms tick.
    const watched = await page.evaluate(() => (window as unknown as { mapSample: () => number }).mapSample() + 1);

    // It loads at the ask after 70 seconds: the Map switches to 3D then.
    await expect(page.locator('[data-map-canvas][data-view="3d"]')).toBeVisible({ timeout: 150_000 });
    await page.waitForTimeout(5_000);
    const gaps = asked.slice(1).map((at, index) => (at - asked[index]!) / 1000);
    expect(gaps.length, `asks ${gaps.join(', ')} s apart`).toBe(6);
    [2, 4, 8, 16, 32, 60].forEach((wanted, index) => expect(Math.abs(gaps[index]! - wanted), `ask ${index + 2} comes ${wanted} s after the one before, not ${gaps[index]} s`).toBeLessThan(1.5));

    const all = await seen(page);
    const changes = all.slice(Math.max(0, all.findLastIndex(entry => entry.at < watched)));
    const switched = changes.findIndex(entry => entry.view === '3d');
    const before = changes.slice(0, switched), after = changes.slice(switched);
    expect(asked.at(-1)! - watched, 'the view from above was watched for over 60 seconds before the 3D code loaded').toBeGreaterThan(60_000);
    expect(before.every(entry => entry.view === '2d' && entry.pressed === 'false'), `from above, the 3D switch never pressed, until the code loads: ${JSON.stringify(before)}`).toBe(true);
    expect(new Set(before.map(entry => entry.top)).size, `the map's top edge never moves: ${JSON.stringify(before)}`).toBe(1);
    expect(after.every(entry => entry.view === '3d' && entry.pressed === 'true'), `3D once, and it stays: ${JSON.stringify(after)}`).toBe(true);

    // A page opened before a deploy: the deploy replaces the index and removes that release's 3D code.
    const older = await context.newPage();
    await older.setViewportSize({ width: 1280, height: 800 });
    release = 'old';
    await older.goto('/#work');
    await expect(older.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    release = 'served';
    gone = true;
    const askedBefore = asked.length;
    await older.evaluate(() => { location.hash = '#map'; });
    await expect(older.locator('[data-map-fallback]')).toHaveText('Mainworks was updated, reload to draw 3D.', { timeout: VERIFY_TIMEOUT_MS });
    await expect(older.locator('[data-map-canvas]')).toHaveAttribute('data-view', '2d');
    await older.waitForTimeout(8_000);
    expect(asked.length - askedBefore, 'the gone code is asked for once').toBe(1);
    // On a phone the line and its button fit, with no sideways scroll.
    await older.setViewportSize({ width: 390, height: 844 });
    const reload = await older.locator('[data-map-reload]').boundingBox();
    expect(reload!.x + reload!.width, 'the reload button is on screen at 390 px').toBeLessThanOrEqual(390);
    await noSideScroll(older, 'the Map at 390 px');
    await older.setViewportSize({ width: 1280, height: 800 });
    gone = false;
    await older.locator('[data-map-reload]').click();
    await expect(older.locator('[data-map-canvas][data-view="3d"]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(older.locator('[data-map-fallback]')).toHaveCount(0);
  } finally {
    await plane.close();
    restoreRoot();
  }
});
