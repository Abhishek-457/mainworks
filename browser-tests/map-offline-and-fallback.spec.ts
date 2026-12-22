import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { apiOk } from '../tests/helpers/api';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { knowledgeAt, type Knowledge } from '../src/architecture/knowledge';
import { CARD_WIDTH, type ArchitectureReply } from '../web/pages/map';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';
import { knowledgeOf, pointRepositoryRoot, storeRepository } from './map-world';
import { proxyApi } from './architecture-world';
import { checkBuilderList } from './builder-ui-preflight';
import { building, clickBuilding, clickFactory, clickYard, expectLabelsPlaced, expectLotsWhole, expectStationsLegible, hoverBuilding, noSideScroll, sceneState, settled, wholeBase } from './map-scene';

// e2e:map-offline-and-fallback — GY-5117 AC-3. The 3D scene (Three.js, bundled) loads with no request to
// any host other than the Mainworks server the page came from. A browser without WebGL gets the 2D view
// with the same panels: the same side card for a building, the same factory board, the same minimap.
// The 2D view is legible at its default zoom at 1280x800 and 390x844, with a side card open: the six
// station counts lie apart on the factory's board, no district is clipped at the canvas edge, and no
// label is under the minimap.

const repository = 'fixture/python';
const coordinatorToken = `map-offline-coordinator-${'x'.repeat(32)}`;
const adminToken = 'test-human-operator';
const shots = 'test-results/screenshots/map-offline-and-fallback';

/** Whether this browser can draw with WebGL at all. */
const webgl = (page: Page) => page.evaluate(() => {
  const canvas = document.createElement('canvas');
  return Boolean(canvas.getContext('webgl2') ?? canvas.getContext('webgl'));
});

test('e2e:map-offline-and-fallback — the scene loads from its own server alone, and a browser without WebGL shows the 2D view with the same panels', async ({ page, context, baseURL }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });
  const { repo, document: extracted } = await knowledgeOf(storeRepository(), 'map-offline-and-fallback');
  const restoreRoot = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, `map_offline_${Date.now()}`, { repository, gitRunner: 'default', principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
  ] });
  let withoutWebGL: Browser | undefined;
  try {
    await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body: { repository, revision: repo.head, document: extracted } as never });
    await servingFixture(repo.root)(repo.head);
    const reply = await (await fetch(`${plane.url}/api/architecture`, { headers: { Authorization: `Bearer ${adminToken}` } })).json() as ArchitectureReply;
    const knowledge: Knowledge = knowledgeAt(extracted, [], []);
    expect(reply.knowledge).toEqual(knowledge);
    const app = knowledge.components.find(component => component.name === 'api/app')!;
    const api = knowledge.components.find(component => component.name === 'api')!;

    // Every request the page makes, from sign-in to the 3D scene.
    const requests: { origin: string; path: string }[] = [];
    context.on('request', request => { const url = new URL(request.url()); if (url.protocol === 'http:' || url.protocol === 'https:') requests.push({ origin: url.origin, path: url.pathname + url.search }); });
    await signInWithLink(page, plane.url, 'map');
    await expect(page.locator('[data-map-canvas][data-view="3d"]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('[data-map-rev-shown]')).toHaveText(repo.head.slice(0, 12), { timeout: VERIFY_TIMEOUT_MS });
    await expect.poll(async () => (await sceneState(page)).buildings.length, { timeout: VERIFY_TIMEOUT_MS }).toBe(knowledge.components.length);
    await expect(page.locator('[data-map-canvas][data-camera]')).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+$/, { timeout: VERIFY_TIMEOUT_MS });

    // The scene draws with WebGL, from its own server alone: the page's origin is the only origin asked, and Three.js came bundled in the dashboard's own chunk.
    expect(await webgl(page)).toBe(true);
    expect(await page.evaluate(() => { const canvas = document.querySelector<HTMLCanvasElement>('[data-map-canvas] canvas'); return Boolean(canvas && (canvas.getContext('webgl2') ?? canvas.getContext('webgl'))); })).toBe(true);
    const origin = new URL(page.url()).origin;
    expect(requests.length).toBeGreaterThan(5);
    expect([...new Set(requests.map(entry => entry.origin))], 'every request went to the server the page came from').toEqual([origin]);
    expect(new URL(baseURL!).origin).toBe(origin);
    expect(requests.some(entry => /\/assets\/map-3d-[\w-]+\.js$/.test(entry.path)), 'the 3D scene is a chunk of the dashboard bundle').toBe(true);
    const chunk = await page.evaluate(async path => (await fetch(path)).text(), requests.find(entry => /\/assets\/map-3d-[\w-]+\.js$/.test(entry.path))!.path);
    expect(chunk.length).toBeGreaterThan(100_000);
    expect(chunk).not.toMatch(/cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com|fonts\.googleapis\.com/);
    // Nothing is asked of any other host after the scene has drawn either: a hover and a selection add requests to the page's own /api alone.
    const before = requests.length;
    await clickBuilding(page, app.id);
    await expect(page.locator('[data-map-panel="building"]')).toHaveAttribute('data-building', app.id);
    // …through the next read of who is working and of the knowledge base.
    await page.waitForResponse(response => new URL(response.url()).pathname === '/api/architecture/overlays', { timeout: 15_000 }).then(response => response.finished());
    expect(requests.length).toBeGreaterThan(before);
    expect([...new Set(requests.slice(before).map(entry => entry.origin))], 'a selection and the reads after it ask the page\'s own server alone').toEqual([origin]);

    // The panels the 3D view shows: the API directory's side card, then the api service's, then the factory's board.
    const panel = page.locator('[data-map-panel="building"]');
    // Its lists over five rows: five shown, a count that names every remaining row, expanding to all of them.
    await checkBuilderList(panel.locator('section[aria-label="Source paths"]'), '[data-source-path]', app.modules.length);
    await checkBuilderList(panel.locator('section[aria-label="Links"]'), '[data-edge]', knowledge.edges.filter(link => link.from === app.id || link.to === app.id).length);
    const more = panel.getByRole('button', { name: /^Show \d+ more$/ });
    if (await more.count()) await more.first().click();
    const sideCard = (await panel.innerText()).trim();
    expect(sideCard).toContain('api/app');
    await page.screenshot({ path: join(shots, '3d-1280x800.png'), fullPage: true });
    // The yard: its card says what waits, in either view.
    await wholeBase(page);
    await clickYard(page);
    const yardCard = page.locator('[data-map-panel="yard"]');
    await expect(yardCard).toBeVisible();
    await expect(yardCard).toContainText('Waiting yard · 0');
    const scene3d = await sceneState(page);
    await page.getByRole('button', { name: 'Whole base' }).click();
    await clickBuilding(page, api.id);
    await expect(panel).toHaveAttribute('data-building', api.id);
    const serviceCard = (await panel.innerText()).trim();
    await page.getByRole('button', { name: 'Whole base' }).click();
    await clickFactory(page);
    const factory = page.locator('[data-map-panel="factory"]');
    await expect(factory).toBeVisible();
    const factoryCard = (await factory.innerText()).trim();
    expect(factoryCard).toContain('Mainworks line');
    await expect(page.locator('[data-map-minimap] [data-minimap-building]')).toHaveCount(knowledge.components.length);
    await noSideScroll(page, 'the 3D map at 1280');

    // A browser without WebGL: Chromium started with WebGL and the other 3D APIs switched off.
    withoutWebGL = await chromium.launch({ headless: true, args: ['--disable-webgl', '--disable-3d-apis'] });
    const flat = await withoutWebGL.newContext({ baseURL: baseURL!, viewport: { width: 1280, height: 800 } });
    const flatPage = await flat.newPage();
    // Its reads go to the same control plane, as the first browser's do.
    await proxyApi(flat, plane.url);
    expect(await flatPage.evaluate(() => Boolean(document.createElement('canvas').getContext('webgl2') ?? document.createElement('canvas').getContext('webgl'))), 'this browser has no WebGL').toBe(false);
    await signInWithLink(flatPage, plane.url, 'map');
    await expect(flatPage.locator('[data-map-canvas][data-view="2d"]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(flatPage.locator('[data-map-rev-shown]')).toHaveText(repo.head.slice(0, 12), { timeout: VERIFY_TIMEOUT_MS });
    await expect(flatPage.locator('[data-map-canvas] canvas')).toHaveCount(0);
    // The 2D switch is what it got, the 3D one is out of reach, and one line says why.
    await expect(flatPage.locator('[data-map-view="2d"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(flatPage.locator('[data-map-view="3d"]')).toBeDisabled();
    await expect(flatPage.locator('[data-map-view="3d"]')).toHaveAttribute('title', /no 3D|3D/i);
    const note = flatPage.locator('[data-map-fallback]');
    await expect(note).toHaveText(/3D/);
    expect((await note.innerText()).trim().split('\n').length, 'the note is one line').toBe(1);
    // The same base: districts, buildings, roads.
    const scene2d = await sceneState(flatPage);
    expect(scene2d.view).toBe('2d');
    expect(scene2d.districts).toEqual(scene3d.districts);
    expect(scene2d.buildings.map(entry => [entry.id, entry.district, entry.shape, entry.lines, entry.width, entry.height])).toEqual(scene3d.buildings.map(entry => [entry.id, entry.district, entry.shape, entry.lines, entry.width, entry.height]));
    expect(scene2d.roads).toEqual(scene3d.roads);
    // The 2D view at its default zoom is legible at 1280x800: the six station counts apart on the factory's board, every lot whole inside the canvas, every sign placed clear of the minimap.
    await expectStationsLegible(flatPage, 'the 2D view at 1280');
    await expectLotsWhole(flatPage, 'the 2D view at 1280');
    expect((await expectLabelsPlaced(flatPage, 'the 2D view at 1280')).filter(tag => tag.kind === 'district').map(tag => tag.id).sort()).toEqual(scene2d.districts.map(entry => entry.id).sort());
    await flatPage.screenshot({ path: join(shots, '2d-no-webgl-home-1280x800.png'), fullPage: true });
    // The same panels: the side card of the same building reads word for word as it does in 3D, and so does the factory's board.
    await clickBuilding(flatPage, app.id);
    const flatPanel = flatPage.locator('[data-map-panel="building"]');
    await expect(flatPanel).toHaveAttribute('data-building', app.id);
    const flatMore = flatPanel.getByRole('button', { name: /^Show \d+ more$/ });
    if (await flatMore.count()) await flatMore.first().click();
    expect((await flatPanel.innerText()).trim()).toBe(sideCard);
    await flatPage.screenshot({ path: join(shots, '2d-no-webgl-1280x800.png'), fullPage: true });
    await wholeBase(flatPage);
    // A hover's card in 2D stands beside the building it names, not pinned to the view's left edge, and inside the room the side card (kept open by Whole base) leaves.
    await hoverBuilding(flatPage, api.id);
    const flatTip = flatPage.locator('[data-map-tooltip]');
    await expect(flatTip).toBeVisible();
    await expect(flatTip).toContainText(api.name);
    const [tipBox, apiBox, canvasBox] = await Promise.all([flatTip.boundingBox(), building(flatPage, api.id).boundingBox(), flatPage.locator('[data-map-canvas]').boundingBox()]);
    const beside = Math.min(canvasBox!.width - CARD_WIDTH - 300, apiBox!.x + apiBox!.width - canvasBox!.x + 10);
    expect(Math.abs(tipBox!.x - canvasBox!.x - Math.max(4, beside)), `the 2D hover card's left (${tipBox!.x}) is beside the building's right edge (${apiBox!.x + apiBox!.width})`).toBeLessThan(24);
    expect(tipBox!.x + tipBox!.width, 'the 2D hover card ends before the side card').toBeLessThanOrEqual(canvasBox!.x + canvasBox!.width - CARD_WIDTH);
    await flatPage.mouse.move(2, 2);
    await clickBuilding(flatPage, api.id);
    await expect(flatPanel).toHaveAttribute('data-building', api.id);
    expect((await flatPanel.innerText()).trim()).toBe(serviceCard);
    await wholeBase(flatPage);
    await clickFactory(flatPage);
    await expect(flatPage.locator('[data-map-panel="factory"]')).toBeVisible();
    expect((await flatPage.locator('[data-map-panel="factory"]').innerText()).trim()).toBe(factoryCard);
    await clickYard(flatPage);
    await expect(flatPage.locator('[data-map-panel="yard"]')).toContainText('Waiting yard · 0');
    await expect(flatPage.locator('[data-map-minimap] [data-minimap-building]')).toHaveCount(knowledge.components.length);
    await expect(flatPage.locator('[data-map-page]')).not.toContainText('could not start|did not load|reading the map…', { useInnerText: true });
    // With a side card open on the whole base, the view is still legible and nothing it labels is under the minimap.
    await settled(flatPage, building(flatPage, app.id));
    await expectStationsLegible(flatPage, 'the 2D view at 1280 with a card open');
    await expectLotsWhole(flatPage, 'the 2D view at 1280 with a card open');
    expect((await expectLabelsPlaced(flatPage, 'the 2D view at 1280 with a card open')).filter(tag => tag.kind === 'district').map(tag => tag.id).sort()).toEqual(scene2d.districts.map(entry => entry.id).sort());
    await flatPage.screenshot({ path: join(shots, '2d-no-webgl-card-1280x800.png'), fullPage: true });
    await noSideScroll(flatPage, 'the 2D map at 1280');
    await flatPage.setViewportSize({ width: 390, height: 844 });
    await settled(flatPage, building(flatPage, app.id));
    await expectStationsLegible(flatPage, 'the 2D view at 390');
    await expectLotsWhole(flatPage, 'the 2D view at 390');
    expect((await expectLabelsPlaced(flatPage, 'the 2D view at 390')).filter(tag => tag.kind === 'district').map(tag => tag.id).sort()).toEqual(scene2d.districts.map(entry => entry.id).sort());
    await noSideScroll(flatPage, 'the 2D map at 390');
    await flatPage.screenshot({ path: join(shots, '2d-no-webgl-390x844.png'), fullPage: true });
    // At 390 px the panels stack under the base: the yard's card is still there, whole.
    await expect(flatPage.locator('[data-map-panel="yard"]')).toBeVisible();
    await flat.close();
  } finally {
    await withoutWebGL?.close();
    await plane.close();
    restoreRoot();
  }
});
