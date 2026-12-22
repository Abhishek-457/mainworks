import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiOk } from '../tests/helpers/api';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { knowledgeAt, type Knowledge } from '../src/architecture/knowledge';
import { MAP_THEMES } from '../src/model/map-preferences';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';
import { knowledgeOf, pointRepositoryRoot, storeRepository } from './map-world';
import { clickBuilding, noSideScroll, sceneState, wholeBase } from './map-scene';
import { checkBuilderList } from './builder-ui-preflight';
import { proxyApi } from './architecture-world';
import { randomBytes } from 'node:crypto';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy';
import { lifecycle } from '../tests/helpers/work-lifecycle';
import { itemObservation } from '../tests/helpers/observation-fixture';
import { deliverThroughLedger } from '../tests/helpers/ledger-delivery';
import type { Principal } from '../src/model';

// e2e:map-themes — GY-5118 AC-1 and AC-2. Over a real control plane serving a Python repository's
// knowledge base, the Map's top bar switches Frontier, Highlands and Colony and between 2D and 3D.
// Each theme is the one design/map/reference.html states (its PNGs are renders of these tokens): its
// sky, ground, lot, roads, district roofs and HUD accent and edge are that theme's own on the page,
// and the 3D scene's open ground is its own PNG's bare ground in hue. A viewer's choice survives a
// reload and a new sign-in for the same viewer, another viewer starts from the default with a choice
// of their own, and the viewer at the computer itself keeps a choice for the visit only. A choice that
// cannot be saved, a saved look that cannot be read and a browser without WebGL each say so in one
// line. With motion allowed the base moves and a merge's train runs to the depot; Pause stops all
// of it at any time, the train included; under prefers-reduced-motion nothing moves.
// The viewer sits in a zone where it is day, as the PNGs are day renders and the base darkens at night.

const repository = 'fixture/python';
const coordinatorToken = `map-themes-coordinator-${'x'.repeat(32)}`;
const operatorToken = 'test-human-operator';
const mateToken = 'test-second-operator';
const shots = 'test-results/screenshots/map-themes';

// The PNGs are day renders, and the base darkens at night by the viewer's clock (GY-5119). This file's viewer sits in a
// zone where it is day, whichever hour the trial runs, so its captures and the colours it reads are of the day.
const localHour = (zone: string) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
const dayZone = ['UTC', 'Etc/GMT-8', 'Etc/GMT+8'].find(zone => { const hour = localHour(zone); return hour >= 8 && hour <= 16; })!;
test.use({ timezoneId: dayZone });

/** One theme as design/map/reference.html states it, read from its THEMES line. */
const reference = readFileSync('design/map/reference.html', 'utf8');
function designOf(key: string) {
  const line = reference.split('\n').find(entry => entry.includes(`${key}:{name:`))!;
  const colour = (name: string) => line.match(new RegExp(`\\b${name}:'(#[0-9a-f]{6})'`))![1]!;
  return { sky: colour('sky'), ground: colour('g0'), pad: colour('pad'), road: colour('road'), accent: colour('accent'), edge: colour('edge'),
    districts: line.match(/\bdc:\[([^\]]+)\]/)![1]!.match(/#[0-9a-f]{6}/g)! };
}
const designs = Object.fromEntries(MAP_THEMES.map(key => [key, designOf(key)])) as Record<string, ReturnType<typeof designOf>>;

/** '#rrggbb' as the page computes it, and as its three channels. */
const rgb = (hex: string) => { const n = Number.parseInt(hex.slice(1), 16); return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`; };
function channels(hex: string): [number, number, number] { const n = Number.parseInt(hex.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
/** A colour's shares of red and green, which tone mapping and the sun's warmth move only a little: a sand ground, a meadow and a colony's night differ in hue. */
function chromaticity([r, g, b]: [number, number, number]): [number, number] { const total = r + g + b || 1; return [r / total, g / total]; }
const distance = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
type Region = { x: number; y: number; width: number; height: number };
/** The average colour of a region of a PNG (fractions of its size), decoded and read in the page's own canvas. */
async function average(page: Page, png: Buffer, region: Region): Promise<[number, number, number]> {
  return page.evaluate(async ([source, area]) => {
    const image = new Image(); image.src = source; await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    context.drawImage(image, 0, 0);
    const box = [area.x * image.width, area.y * image.height, area.width * image.width, area.height * image.height].map(Math.round);
    const { data } = context.getImageData(box[0]!, box[1]!, box[2]!, box[3]!);
    const sum = [0, 0, 0];
    for (let index = 0; index < data.length; index += 4) { sum[0] += data[index]!; sum[1] += data[index + 1]!; sum[2] += data[index + 2]!; }
    return sum.map(value => Math.round(value / (data.length / 4))) as [number, number, number];
  }, [`data:image/png;base64,${png.toString('base64')}`, region] as const);
}
/** The open ground west of the base, in the 3D scene at its default view: no lot, building or label stands there. */
const openGround: Region = { x: 0, y: 0.3, width: 0.08, height: 0.5 };
/** The bare ground in a design PNG (design/map/<theme>.png, one layout for all three): the strip between the Storage and Install lots, where nothing but ground is drawn. */
const bareGround: Region = { x: 0.452, y: 0.47, width: 0.034, height: 0.09 };

/** The scene itself — in 3D its WebGL canvas, in 2D its SVG — without the labels, minimap or cards over it. */
const sceneShot = (page: Page) => page.locator('[data-map-canvas] canvas, [data-map-canvas] svg').screenshot();
/** The scene's own paint for a colour measurement: the minimap over the scene's left side is hidden for the shot and shown again after. Its own colours are read from the page by {@link expectHudIn}. */
async function paintShot(page: Page): Promise<Buffer> {
  const hidden = await page.addStyleTag({ content: '[data-map-minimap]{visibility:hidden}' });
  const png = await sceneShot(page);
  await hidden.evaluate(node => (node as HTMLStyleElement).remove());
  return png;
}
const frames = (page: Page, count: number) => page.evaluate(async n => { for (let index = 0; index < n; index++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); }, count);
/** The 2D view's layout has landed: its viewBox has held for a few frames. The view first draws with a placeholder size, measures its real one after that frame, and then snaps to where it was going. */
const laidOut = (page: Page) => page.evaluate(() => new Promise<void>(resolve => {
  const svg = document.querySelector('[data-map-canvas] svg')!; let last: string | null = null, held = 0;
  const step = () => { const value = svg.getAttribute('viewBox'); held = value === last ? held + 1 : 0; last = value; if (held >= 6) resolve(); else requestAnimationFrame(step); };
  requestAnimationFrame(step);
}));
/** The scene does not change over `count` frames. Should the two shots differ, both are kept under test-results/map-themes, so a failure shows what moved. */
async function expectStill(page: Page, what: string, count = 30): Promise<void> {
  const before = await sceneShot(page);
  await frames(page, count);
  const after = await sceneShot(page);
  if (!before.equals(after)) {
    const kept = 'test-results/map-themes';
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, `${what.replaceAll(' ', '-').replace(/[^a-z0-9-]/g, '')}-before.png`), before);
    writeFileSync(join(kept, `${what.replaceAll(' ', '-').replace(/[^a-z0-9-]/g, '')}-after.png`), after);
  }
  expect(after.equals(before), what).toBe(true);
}

/** The Map as a signed-in viewer opens it. A sign-in link differs from the page before it only by its address, so the page is left first: the dashboard would otherwise take it as a hash change and never redeem the link. */
async function openMap(page: Page, url: string, token = operatorToken) {
  await page.goto('about:blank');
  await signInWithLink(page, url, 'map', token);
  await expect(page.locator('[data-map-page][data-theme]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
  // The scene is up: in 3D its first frame is laid out (the camera's place is on the page); in 2D its SVG is drawn.
  await expect(page.locator('[data-map-canvas][data-view="3d"][data-camera], [data-map-canvas][data-view="2d"] svg.map-flat')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
  await frames(page, 6);
}
async function signOut(page: Page) {
  await page.locator('details.account-menu summary').click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open control plane' })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
}
const themeButton = (page: Page, key: string) => page.locator(`[data-map-page] button[data-map-theme="${key}"]`);
const viewButton = (page: Page, view: string) => page.locator(`[data-map-page] button[data-map-view="${view}"]`);
const computed = (locator: ReturnType<Page['locator']>, property: string) => locator.evaluate((node, name) => (getComputedStyle(node) as unknown as Record<string, string>)[name]!, property);

/** The theme's switches and HUD as the page reads them: the pressed switch is the design's accent, and the factory's board and the minimap are edged in its edge colour. */
async function expectHudIn(page: Page, key: string) {
  const design = designs[key]!;
  await expect(page.locator('[data-map-page]')).toHaveAttribute('data-theme', key);
  for (const other of MAP_THEMES) await expect(themeButton(page, other)).toHaveAttribute('aria-pressed', other === key ? 'true' : 'false');
  expect(await computed(themeButton(page, key), 'backgroundColor'), `${key}: the pressed switch wears the design's accent`).toBe(rgb(design.accent));
  for (const hud of ['[data-map-canvas] [data-factory="true"]', '[data-map-minimap]']) expect(await computed(page.locator(hud), 'borderTopColor'), `${key}: ${hud} is edged in the design's edge colour`).toBe(rgb(design.edge));
}
/** On a wide screen the stage behind the scene is the theme's sky (a phone stacks the panels and the stage has no background). */
const expectSky = async (page: Page, key: string) => expect(await computed(page.locator('[data-map-stage]'), 'backgroundColor'), `${key}: the stage behind the scene is the design's sky`).toBe(rgb(designs[key]!.sky));

test('e2e:map-themes — the top bar switches Frontier, Highlands and Colony and 2D and 3D, each in its design palette, and remembers each viewer\'s choice', async ({ page, context, browser, baseURL }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });
  const { repo, document: architecture } = await knowledgeOf(storeRepository(), 'map-themes');
  const restoreRoot = pointRepositoryRoot(repo.root);
  // Two people who may sign in — the operator and a second owner — so a choice is shown to be each viewer's own.
  const plane = await openLivePlane(context, `map_themes_${Date.now()}`, { repository, gitRunner: 'default', principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: operatorToken },
    { id: 'mate', role: 'admin', sessionKind: 'human', token: mateToken },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
  ] });
  const read = async (token: string) => (await fetch(`${plane.url}/api/map-preferences`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const save = (body: unknown) => fetch(`${plane.url}/api/map-preferences`, { method: 'POST', headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body: { repository, revision: repo.head, document: architecture } as never });
    await servingFixture(repo.root)(repo.head);
    const knowledge: Knowledge = knowledgeAt(architecture, [], []);
    expect(knowledge.components.length).toBeGreaterThan(5);

    // A viewer who has never chosen gets the default: Frontier in 3D.
    await openMap(page, plane.url);
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-view', '3d');
    await expect(page.locator('[data-map-scene]')).toHaveAttribute('data-night', 'false');
    // Each design PNG's own bare ground, read from the PNG: the 3D scene's open ground is held against it.
    const designGround: Record<string, [number, number]> = {};
    for (const key of MAP_THEMES) designGround[key] = chromaticity(await average(page, readFileSync(`design/map/${key}.png`), bareGround));
    await expect(viewButton(page, '3d')).toHaveAttribute('aria-pressed', 'true');
    await expect(viewButton(page, '2d')).toHaveAttribute('aria-pressed', 'false');
    await expectHudIn(page, 'frontier');
    expect(await read(operatorToken)).toEqual({ theme: 'frontier', view: '3d' });

    // Each theme in 3D: its HUD, and an open ground that is its own PNG's bare ground in hue — nearer it than either other PNG's — as bright, in order, as the designs' own grounds.
    // The ground is read from the scene's paint alone; the page's own screenshot below keeps the HUD in place for review against the PNG.
    const open: [string, number][] = [];
    const designLight = MAP_THEMES.map(key => channels(designs[key]!.ground).reduce((sum, value) => sum + value, 0));
    for (let index = 1; index < designLight.length; index++) expect(designLight[index]!).toBeLessThan(designLight[index - 1]!);
    for (const key of MAP_THEMES) {
      await themeButton(page, key).click();
      await expectHudIn(page, key);
      await expectSky(page, key);
      await frames(page, 8);
      const painted = await average(page, await paintShot(page), openGround), ground = chromaticity(painted);
      const hues = MAP_THEMES.map(other => [other, distance(ground, designGround[other]!)] as const).sort((a, b) => a[1] - b[1]);
      console.log(`[e2e:map-themes] ${key}: the 3D scene's open ground is rgb(${painted.join(', ')}), ${hues.map(([other, apart]) => `${apart.toFixed(3)} from ${other}'s PNG`).join(', ')}`);
      expect(hues[0]![0], `${key}: of the three PNGs' bare grounds the open ground is nearest its own`).toBe(key);
      expect(hues[0]![1], `${key}: the 3D scene's open ground is its PNG's own bare ground in hue`).toBeLessThan(0.08);
      for (const [other, apart] of hues.slice(1)) expect(apart, `${key}: the open ground is nearer its own PNG than ${other}'s`).toBeGreaterThan(0.1);
      open.push([key, painted[0] + painted[1] + painted[2]]);
      await page.screenshot({ path: join(shots, `${key}-3d-1280x800.png`), fullPage: true });
      await noSideScroll(page, `${key} in 3D at 1280`);
    }

    // The designs' grounds run Frontier, Highlands, Colony from light to dark; so does the scene's open ground.
    const paintedLight = open.map(([, light]) => light);
    for (let index = 1; index < paintedLight.length; index++) expect(paintedLight[index]!, `${open[index]![0]}'s open ground is darker than ${open[index - 1]![0]}'s`).toBeLessThan(paintedLight[index - 1]!);

    // The side card is as on every page: its lists show five rows and a count that names the rest, expanding to all and back. The building with the most links stands in for a long list.
    const busiest = knowledge.components.map(component => ({ id: component.id, links: knowledge.edges.filter(edge => edge.from === component.id || edge.to === component.id).length, sources: component.modules.length || component.paths.length })).sort((a, b) => b.links - a.links)[0]!;
    await clickBuilding(page, busiest.id);
    const card = page.locator('[data-map-panel="building"]');
    await expect(card).toHaveAttribute('data-building', busiest.id);
    await checkBuilderList(card.locator('section[aria-label="Source paths"]'), '[data-source-path]', busiest.sources);
    await checkBuilderList(card.locator('section[aria-label="Links"]'), '[data-edge]', busiest.links);
    // A district's sign opens its lot with nothing selected: the card closes, and Whole base returns to the default view.
    await wholeBase(page);
    await page.locator('[data-map-canvas] [data-tag="district"]:visible').first().click({ force: true });
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'district');
    await expect(card).toHaveCount(0);
    await wholeBase(page);

    // Each theme in 2D: the same town from above, drawn in the theme's own ground, lot, walls, roads and district roofs.
    await viewButton(page, '2d').click();
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-view', '2d');
    await expect(viewButton(page, '2d')).toHaveAttribute('aria-pressed', 'true');
    for (const key of MAP_THEMES) {
      const design = designs[key]!;
      await themeButton(page, key).click();
      await expectHudIn(page, key);
      await expectSky(page, key);
      const svg = page.locator('[data-map-canvas] svg');
      expect(await computed(svg.locator('.map-ground'), 'fill'), `${key}: the ground`).toBe(rgb(design.ground));
      expect(await computed(svg.locator('.map-zone').first(), 'fill'), `${key}: a district's lot`).toBe(rgb(design.pad));
      expect(await computed(svg.locator('.map-road').first(), 'stroke'), `${key}: a road wears the accent`).toBe(rgb(design.accent));
      expect(await computed(svg.locator('.map-factory .map-roof'), 'fill'), `${key}: the Mainworks line`).toBe(rgb(design.districts[6]!));
      // Every district's kerb is its roof colour: the design's seven in its order.
      const kerbs = await svg.locator('.map-kerb').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).stroke));
      expect(kerbs.length).toBeGreaterThanOrEqual(3);
      expect(kerbs.slice(0, 7), `${key}: the districts' roofs`).toEqual(design.districts.slice(0, Math.min(7, kerbs.length)).map(rgb));
      await page.screenshot({ path: join(shots, `${key}-2d-1280x800.png`), fullPage: true });
      await noSideScroll(page, `${key} in 2D at 1280`);
    }

    // The same switches on a phone, with no sideways scroll, the page's Details disclosure open as well.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('details.map-details summary').click();
    await expect(page.locator('[data-map-revision-details]')).toBeVisible();
    await themeButton(page, 'highlands').click();
    await expectHudIn(page, 'highlands');
    await expect(themeButton(page, 'colony')).toBeInViewport();
    await expect(viewButton(page, '3d')).toBeInViewport();
    await page.screenshot({ path: join(shots, 'highlands-2d-390x844.png'), fullPage: true });
    await noSideScroll(page, 'Highlands in 2D at 390, Details open');
    await page.setViewportSize({ width: 1280, height: 800 });
    await noSideScroll(page, 'Highlands in 2D at 1280, Details open');
    await page.locator('details.map-details summary').click();

    // The choice survives a reload of the Map's own address…
    await wholeBase(page);
    await page.reload();
    await expect(page.locator('[data-map-page]')).toHaveAttribute('data-theme', 'highlands', { timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-view', '2d', { timeout: VERIFY_TIMEOUT_MS });
    await expectHudIn(page, 'highlands');
    expect(await read(operatorToken)).toEqual({ theme: 'highlands', view: '2d' });

    // …and a new sign-in for the same viewer…
    await signOut(page);
    await openMap(page, plane.url);
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-view', '2d');
    await expectHudIn(page, 'highlands');

    // …while another viewer starts from the default and keeps a choice of their own.
    await signOut(page);
    await openMap(page, plane.url, mateToken);
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-view', '3d');
    await expectHudIn(page, 'frontier');
    await themeButton(page, 'colony').click();
    await viewButton(page, '2d').click();
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-view', '2d');
    await expectHudIn(page, 'colony');
    await expect.poll(() => read(mateToken), 'two quick choices are kept in the order made').toEqual({ theme: 'colony', view: '2d' });
    await expect.poll(() => read(operatorToken), 'the first viewer keeps their own choice').toEqual({ theme: 'highlands', view: '2d' });
    await signOut(page);
    await openMap(page, plane.url);
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-view', '2d');
    await expectHudIn(page, 'highlands');

    // A choice is one of the three themes and two views; anything else is refused, naming the field, and changes nothing.
    for (const [body, field] of [[{ theme: 'desert', view: '3d' }, 'theme'], [{ theme: 'frontier', view: '4d' }, 'view'], [{ theme: 'frontier' }, 'view']] as const) {
      const refused = await save(body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(((await refused.json()) as { issues: { path: string[] }[] }).issues[0]!.path[0], JSON.stringify(body)).toBe(field);
    }
    expect(await read(operatorToken)).toEqual({ theme: 'highlands', view: '2d' });

    // A choice that cannot be saved is shown all the same, and one line says what to do; choosing again saves it.
    await page.route('**/api/map-preferences', route => route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { error: 'The preferences are away' } }) : route.fallback());
    await themeButton(page, 'colony').click();
    await expectHudIn(page, 'colony');
    const notice = page.locator('[data-map-save-error]');
    await expect(notice).toHaveText('Your choice could not be saved, so it lasts this visit only. Choose it again to retry.');
    expect((await notice.innerText()).trim().split('\n'), 'the notice is one line').toHaveLength(1);
    expect(await read(operatorToken), 'nothing was saved').toEqual({ theme: 'highlands', view: '2d' });
    await page.unroute('**/api/map-preferences');
    await themeButton(page, 'highlands').click();
    await expect(notice).toHaveCount(0);
    await expect.poll(() => read(operatorToken), 'the choice again saved it').toEqual({ theme: 'highlands', view: '2d' });

    // A read that cannot be answered opens the default look and says so.
    await page.route('**/api/map-preferences', route => route.request().method() === 'GET' ? route.fulfill({ status: 500, json: { error: 'The preferences are away' } }) : route.fallback());
    await openMap(page, plane.url);
    await expectHudIn(page, 'frontier');
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-view', '3d');
    await expect(notice).toHaveText('Your saved look could not be read, so the default is shown. Choose a look to save it.');
    await page.unroute('**/api/map-preferences');

    // A browser without WebGL shows a stored 3D choice from above and says why; the choice is kept until the viewer changes it there.
    expect((await save({ theme: 'highlands', view: '3d' })).status).toBe(200);
    const older = await browser.newContext({ baseURL: baseURL!, viewport: { width: 1280, height: 800 } });
    const olderPage = await older.newPage();
    // The page exists before its route is registered: a route set on a context with no page yet does not always reach the page's first requests.
    await proxyApi(older, plane.url);
    await openMap(olderPage, plane.url);
    await expectHudIn(olderPage, 'highlands');
    await expect(olderPage.locator('[data-map-canvas]')).toHaveAttribute('data-view', '2d');
    await expect(viewButton(olderPage, '3d')).toBeDisabled();
    await expect(olderPage.locator('[data-map-fallback]')).toHaveText(/cannot draw 3D/);
    expect(await read(operatorToken), 'the stored choice is kept, not rewritten').toEqual({ theme: 'highlands', view: '3d' });
    await viewButton(olderPage, '2d').click();
    await expect.poll(() => read(operatorToken), 'choosing from above saves that choice').toEqual({ theme: 'highlands', view: '2d' });
    await older.close();

    // The viewer at the computer itself, not signed in: the default look, a choice that lasts the visit, and nothing sent to be kept.
    const own = await browser.newContext({ baseURL: baseURL! });
    const ownPage = await own.newPage();
    await proxyApi(own, plane.url);
    const sent: string[] = [];
    own.on('request', request => { if (request.url().endsWith('/api/map-preferences') && request.method() === 'POST') sent.push(request.postData() ?? ''); });
    await ownPage.goto('/#map');
    await expect(ownPage.locator('[data-map-page]')).toHaveAttribute('data-theme', 'frontier', { timeout: VERIFY_TIMEOUT_MS });
    await expectHudIn(ownPage, 'frontier');
    await themeButton(ownPage, 'colony').click();
    await expectHudIn(ownPage, 'colony');
    await expect(ownPage.locator('[data-map-save-error]')).toHaveCount(0);
    expect(sent, 'nothing is sent to be kept').toEqual([]);
    await ownPage.reload();
    await expect(ownPage.locator('[data-map-page]')).toHaveAttribute('data-theme', 'frontier', { timeout: VERIFY_TIMEOUT_MS });
    await own.close();
  } finally {
    await plane.close();
    restoreRoot();
  }
});

test.describe('motion', () => {
  // This part proves motion, so it asks for it over the suite's reduced-motion default.
  test.use({ reducedMotion: 'no-preference' });

  test('e2e:map-themes — nothing moves under prefers-reduced-motion, and Pause stops all motion at any time', async ({ page, context }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const { repo, document: architecture } = await knowledgeOf(storeRepository(), 'map-themes-motion');
    const restoreRoot = pointRepositoryRoot(repo.root);
    const plane = await openLivePlane(context, `map_themes_motion_${Date.now()}`, { repository, gitRunner: 'default', principals: [
      { id: 'operator', role: 'admin', sessionKind: 'human', token: operatorToken },
      { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
    ] });
    // The repository serves a head for an e2e proof, so the merges this part records can be filed.
    const policy = repositoryPolicy();
    setRepositoryPolicy({ ...policy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
    try {
      await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body: { repository, revision: repo.head, document: architecture } as never });
      await servingFixture(repo.root)(repo.head);
      const api = knowledgeAt(architecture, [], []).components.find(component => component.name === 'api/app')!;

      const scene = page.locator('[data-map-canvas]');
      const pause = page.locator('[data-map-page] [data-map-pause]');
      const clock = () => scene.getAttribute('data-motion-clock');
      /** The distinct values an attribute takes, frame by frame, until it reaches `end` (or, with none, until it has changed and then held for a while). */
      const path = (selector: string, attribute: string, end: string | null) => page.evaluate(([target, name, stop]) => new Promise<string[]>(resolve => {
        const node = document.querySelector(target)!; const seen = new Set<string>(); const started = performance.now(); let held = 0, last = '';
        const step = () => {
          const value = node.getAttribute(name) ?? ''; seen.add(value); held = value === last ? held + 1 : 0; last = value;
          if (value === stop || (stop === null && seen.size > 1 && held >= 20) || performance.now() - started > 15_000) return resolve([...seen]);
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }), [selector, attribute, end] as const);
      const cameraPath = (end: string) => path('[data-map-canvas]', 'data-camera', end);
      // A merge recorded through the merge writer's ledger while the Map is open plays the train (GY-5119); the train is checked at the moment it appears.
      const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' }, builder: Principal = { id: 'builder-ada', role: 'worker', displayName: 'Ada' };
      const merge = async (title: string) => {
        const item = await lifecycle(plane.engine, operator, { type: 'chore', title, criteria: [{ id: 'AC-1', text: title, proofs: ['e2e:fixture'] }] }, { claim: builder, submit: {} });
        const head = randomBytes(20).toString('hex');
        const observed = await plane.engine.observe(item.id, item.revision, itemObservation(item, head, repo.head, { reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }], files: [] }));
        const done = await deliverThroughLedger(plane.engine, observed.id, randomBytes(20).toString('hex'));
        expect(done.stage).toBe('done');
        const train = page.locator(`[data-map-train="${done.key}"]`);
        await expect(train).toBeAttached({ timeout: 20_000 });
        return { train, arrived: await train.getAttribute('data-arrived'), animation: await computed(train, 'animationName') };
      };

      await openMap(page, plane.url);
      await expect(scene).toHaveAttribute('data-view', '3d');
      // With motion allowed the base is alive: its clock advances, and what it paints changes.
      await expect(scene).toHaveAttribute('data-motion', 'on');
      const first = await clock(), alive = await sceneShot(page);
      await expect.poll(clock, { timeout: 15_000 }).not.toBe(first!);
      expect((await sceneShot(page)).equals(alive), 'the scene moves: smoke, the belt and the pulses change what is painted').toBe(false);
      const running = await merge('Merged while the base moves');
      expect(running.arrived, 'a merge\'s train sets off along the line').toBe('false');
      expect(running.animation, 'the train runs to the depot').toBe('map-train');

      // Pause stops all of it at once, wherever it was.
      await pause.click();
      await expect(pause).toHaveAttribute('aria-pressed', 'true');
      await expect(pause).toHaveText('Resume motion');
      await expect(scene).toHaveAttribute('data-motion', 'off');
      // The frame that holds the pose lands; from here on nothing more is painted.
      await frames(page, 6);
      const held = await clock();
      await expectStill(page, 'nothing more is painted while paused');
      expect(await clock(), 'the clock stands still').toBe(held);
      // The train that was running stands at the depot, and a merge while paused plays no run.
      await expect(running.train).toHaveAttribute('data-arrived', 'true');
      const paused = await merge('Merged while the base is paused');
      expect(paused.arrived, 'the train is already at the depot').toBe('true');
      expect(paused.animation, 'the train does not run').toBe('none');
      // A selection while paused jumps to its place: nothing between the whole base and the building.
      const target = (await sceneState(page)).buildings.find(entry => entry.id === api.id)!;
      const jumped = cameraPath(`${target.x.toFixed(1)},${target.z.toFixed(1)}`);
      await clickBuilding(page, api.id);
      expect(await jumped, 'the camera jumps while paused').toHaveLength(2);
      await wholeBase(page);
      // The 2D view is still too: nothing fades, and a click moves it once.
      await viewButton(page, '2d').click();
      await expect(scene).toHaveAttribute('data-view', '2d');
      await expect(scene).toHaveAttribute('data-motion', 'off');
      expect(await computed(page.locator('[data-map-canvas] .map-roof').first(), 'transitionDuration'), 'no roof fades while paused').toBe('0s');
      await laidOut(page);
      await expectStill(page, 'the 2D view stands still');
      const flatJump = path('[data-map-canvas] svg', 'viewBox', null);
      await clickBuilding(page, api.id);
      const flatPath = await flatJump;
      expect(flatPath.length, 'the 2D view moves once while paused').toBe(2);

      // Resume: the base is alive again.
      await viewButton(page, '3d').click();
      await expect(scene).toHaveAttribute('data-view', '3d');
      await pause.click();
      await expect(pause).toHaveAttribute('aria-pressed', 'false');
      await expect(scene).toHaveAttribute('data-motion', 'on');
      const resumed = await clock();
      await expect.poll(clock, { timeout: 15_000 }).not.toBe(resumed!);

      // The device's setting is followed live: turned on while the Map is open, the base stops at once, with no reload.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(scene).toHaveAttribute('data-motion', 'off');
      await expect(pause).toBeDisabled();
      await expect(pause).toHaveText('Motion off');
      // A flight that was under way lands at its end; from here on the clock stands still.
      await frames(page, 6);
      const liveHeld = await clock();
      await frames(page, 30);
      expect(await clock(), 'the clock stops the moment the device asks').toBe(liveHeld);
      // Turned off again, the base moves again.
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await expect(scene).toHaveAttribute('data-motion', 'on');
      await expect(pause).toHaveText('Pause motion');
      const released = await clock();
      await expect.poll(clock, { timeout: 15_000 }).not.toBe(released!);

      // Under prefers-reduced-motion nothing moves, and Pause already holds — on a fresh open under it too.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      // The Map knows the line's merges once its closed items arrive; only a merge after that plays the train.
      const mergesKnown = page.waitForResponse(response => response.url().includes('work-snapshot?view=closed'));
      await page.reload();
      await mergesKnown;
      await expect(scene).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+$/, { timeout: VERIFY_TIMEOUT_MS });
      await expect(scene).toHaveAttribute('data-view', '3d');
      await expect(scene).toHaveAttribute('data-motion', 'off');
      await expect(pause).toHaveAttribute('aria-pressed', 'true');
      await expect(pause).toBeDisabled();
      // A device that asks for reduced motion is offered no Resume: the button states what holds.
      await expect(pause).toHaveText('Motion off');
      await expect(pause).toHaveAttribute('title', /reduced motion/i);
      // The address still names the building, so the Map opened on it: back to the whole base before a selection is shown to jump.
      await wholeBase(page);
      const quiet = await clock();
      await expectStill(page, 'nothing is painted under reduced motion');
      expect(await clock(), 'the clock never starts').toBe(quiet);
      const reducedJump = cameraPath(`${target.x.toFixed(1)},${target.z.toFixed(1)}`);
      await clickBuilding(page, api.id);
      expect(await reducedJump, 'the camera jumps under reduced motion').toHaveLength(2);
      await wholeBase(page);
      await viewButton(page, '2d').click();
      await expect(scene).toHaveAttribute('data-motion', 'off');
      expect(await computed(page.locator('[data-map-canvas] .map-roof').first(), 'transitionDuration'), 'no roof fades under reduced motion').toBe('0s');
      const reduced = await merge('Merged under reduced motion');
      expect(reduced.arrived, 'under reduced motion the train is already at the depot').toBe('true');
      expect(reduced.animation, 'under reduced motion the train does not run').toBe('none');
    } finally {
      setRepositoryPolicy(policy);
      await plane.close();
      restoreRoot();
    }
  });
});
