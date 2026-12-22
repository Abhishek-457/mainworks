import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { servedClone } from '../tests/helpers/served-clone';
import { apiOk } from '../tests/helpers/api';
import { git } from '../tests/helpers/git-repo';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { loopConfig, loopEffects, loopState } from '../tests/helpers/loop-fixture';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { until } from '../tests/helpers/until';
import { runCycle } from '../src/daemon/cycle';
import type { ArchitectureEffects, GraphPost } from '../src/daemon/architecture-step';
import type { ArchitectureDocument } from '../src/architecture/extract';
import { knowledgeAt, type Knowledge } from '../src/architecture/knowledge';
import { layoutArchitecture } from '../src/architecture/layout';
import type { AskView, Ruling } from '../src/architecture/rulings';
import type { Work } from '../src/model';
import { humanAsk } from '../src/model/human-ask';
import type { ArchitectureReply } from '../web/pages/map';
import { DOUBLE_CLICK_MS, buildingSize, largestModuleLines, shapeOf, shapeTop, type Shape } from '../web/pages/map-town';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { holdStatus, openLivePlane, signInWithLink } from './signed-in';
import { building, clickBuilding, clickTimerDelayed, paintedAround, settled, expectedRoads, noSideScroll, sceneState, expectLabelsPlaced, expectLotsWhole, expectStationsLegible, expectBaseKeepsPlan, expectDistrictSignsPlaced, expectMapClearOfBottomBars, expectHolds, mainBuildings, reachBuilding, shownRoads, visibleTags, wholeBase } from './map-scene';

// e2e:map-3d-mainworks — GY-5117 AC-1 and AC-4. On this repository's served revision (the candidate
// checkout's HEAD, in a clone without a working tree) the loop's architecture pass posts the knowledge
// base, the real serve pass marks it served, and the 3D Map in a real browser (WebGL) draws every
// component once as a building in its district, sized by its lines and shaped by its role, with every
// link as a road. Labels never overlap: district signs always, building names when near, hovered or
// selected; none is under the minimap, at either width, with a side card open; a selected tall building
// keeps its name. GY-5330: the whole base draws a bounded set of roads and names each district's largest
// buildings; hovering or selecting a building shows all its roads. GY-5332: at 390x844 the base keeps its
// plan's shape (not squashed) and no two districts' signs cross or leave the viewport. Screenshots at
// 1280x800 and 390x844 for review against design/map.

const repository = 'mainworks/map-3d';
const coordinatorToken = `map-3d-coordinator-${'x'.repeat(32)}`;
const workerToken = `map-3d-worker-${'x'.repeat(32)}`;
const adminToken = 'test-human-operator';
const shots = 'test-results/screenshots/map-3d-mainworks';
const short = (sha: string) => sha.slice(0, 12);

/** Opens the Map signed in and waits until its scene is the 3D view of the served knowledge base. */
async function open3D(page: Page, url: string, served: string) {
  // Proof seam (GY-5379): under MAP_3D_CLICK_TIMER_DELAYED any DOUBLE_CLICK_MS click timer is delayed past 5s.
  if (process.env.MAP_3D_CLICK_TIMER_DELAYED) {
    await clickTimerDelayed(page.context(), DOUBLE_CLICK_MS);
    console.log('map-3d-mainworks: click timers delayed via MAP_3D_CLICK_TIMER_DELAYED');
  }
  // Proof seam (GY-5631): under MAP_3D_STATUS_HELD every read of /api/status waits at a gate until the 3D scene is on the page.
  const held = process.env.MAP_3D_STATUS_HELD ? await holdStatus(page) : null;
  await signInWithLink(page, url, 'map');
  await expect(page.locator('[data-map-canvas][data-view="3d"]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
  await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(served), { timeout: VERIFY_TIMEOUT_MS });
  await expect(page.locator('[data-map-canvas][data-camera]')).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+$/, { timeout: VERIFY_TIMEOUT_MS });
  if (held) {
    console.log(`map-3d-mainworks: the 3D scene came with ${held.held} status read(s) held via MAP_3D_STATUS_HELD`);
    held.release();
  }
}

test('e2e:map-3d-mainworks — on this repository\'s served revision every component is one building in its district, sized by lines, shaped by role, links as roads, and labels never overlap', async ({ page, context }) => {
  test.setTimeout(480_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });
  const shot = (name: string) => page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
  /** Clicks a building where the pointer reaches it (GY-5332: what stands in front of a building can cover the middle of its record). */
  const click = async (id: string) => { const at = await reachBuilding(page, id); await page.mouse.click(at.x, at.y); };

  // This repository at its served revision: the candidate checkout's HEAD, in a clone that holds no working tree.
  const checkout = process.cwd();
  const scratch = await temporaryDirectory('map-3d-mainworks');
  const { clone, served } = await servedClone(checkout, scratch);
  expect(git(clone, 'rev-parse', 'HEAD')).toBe(served);

  // The loop's architecture pass extracts the revision and posts the knowledge base to a real control plane, as it does after every merge.
  let restoreRoot = pointRepositoryRoot(clone);
  // GY-5335: the control plane runs the served revision, as a deployed one does, so the dashboard shows its version label.
  const build = process.env.MAINWORKS_BUILD_SHA;
  process.env.MAINWORKS_BUILD_SHA = served;
  const plane = await openLivePlane(context, `map_3d_mainworks_${Date.now()}`, { repository, gitRunner: 'default', principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
    { id: 'builder-1', role: 'worker', token: workerToken },
  ] });
  if (build === undefined) delete process.env.MAINWORKS_BUILD_SHA; else process.env.MAINWORKS_BUILD_SHA = build;
  const read = async <T>(path: string): Promise<T> => (await (await fetch(`${plane.url}/api/${path}`, { headers: { Authorization: `Bearer ${adminToken}` } })).json()) as T;
  const posts: GraphPost[] = [];
  const effects: ArchitectureEffects = {
    repo: clone, ref: served, repository, cacheDir: join(scratch, 'architecture'),
    postGraph: async body => { posts.push(structuredClone(body)); await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body }); },
    postOverlays: async () => {},
  };
  const config = loopConfig();
  try {
    await runCycle(config, loopState(config), loopEffects({ snapshot: async () => ({ work: [], now: new Date().toISOString() }), architecture: effects }), Date.now);
    await until(() => posts.some(post => 'document' in post), 'the loop pass posts the knowledge base', 240_000);
    const document = (posts.find(post => 'document' in post) as { document: ArchitectureDocument }).document;
    expect(document.revision).toBe(served);

    // The real serve pass marks the revision served; the control plane answers its knowledge base.
    await servingFixture(clone)(served);
    const reply = await read<ArchitectureReply>('architecture');
    expect([reply.served, reply.shown, reply.pending, reply.rolledBackFrom]).toEqual([served, served, null, null]);
    const knowledge: Knowledge = knowledgeAt(document, (await read<{ rulings: Ruling[] }>('architecture/rulings')).rulings, (await read<{ asks: AskView[] }>('investigator-asks')).asks);
    expect(reply.knowledge).toEqual(knowledge);
    expect(knowledge.components.length).toBeGreaterThan(30);

    // What the scene must state: the knowledge base's districts, one building per component sized by its lines and shaped by its role, and one road per linked pair.
    const layout = layoutArchitecture(knowledge, null, { seed: repository });
    const largest = largestModuleLines(knowledge);
    const districts = layout.districts.map(entry => ({ id: entry.id, text: entry.label })).sort((a, b) => a.id.localeCompare(b.id));
    expect(districts.length).toBeGreaterThan(5);
    const buildings = knowledge.components.map(component => {
      const size = buildingSize(component.size.lines);
      return { id: component.id, name: component.name, district: component.district, shape: shapeOf(component, largest), lines: component.size.lines, width: size.width, depth: size.depth, height: size.height };
    }).map(entry => ({ ...entry, x: expect.any(Number), z: expect.any(Number), selected: false })).sort((a, b) => a.id.localeCompare(b.id));
    const roads = expectedRoads(knowledge.edges);

    await open3D(page, plane.url, served);
    const internal = knowledge.components.filter(component => component.kind !== 'external');
    const internalDistricts = new Set(internal.map(component => component.district)).size;
    await expect(page.locator('[data-map-header]')).toHaveText(`Live revision · ${internalDistricts} districts · ${internal.length} buildings`, { timeout: VERIFY_TIMEOUT_MS });

    // The default view: the whole base. Every component once, in its district, with the size and shape the knowledge base's lines and role give it.
    await expect.poll(async () => (await sceneState(page)).buildings.length, { timeout: VERIFY_TIMEOUT_MS }).toBe(knowledge.components.length);
    const home = await sceneState(page);
    expect(home.view).toBe('3d');
    expect(home.zoom).toBe('campus');
    expect(home.districts).toEqual(districts);
    expect(home.buildings).toEqual(buildings);
    expect(new Set(home.buildings.map(entry => entry.id)).size, 'every component appears once').toBe(knowledge.components.length);
    expect(home.blocks).toEqual([]);
    expect(home.roads).toEqual(roads);
    // Every building stands inside its district's sign's neighbourhood: no two buildings share a place.
    const places = home.buildings.map(entry => `${Math.round(entry.x)},${Math.round(entry.z)}`);
    expect(new Set(places).size, 'no two buildings stand on the same spot').toBe(places.length);
    // Roles as design/map/README.md maps them: storage is tanks, a service is an office, and the shapes are the seven the reference draws.
    const byId = new Map(home.buildings.map(entry => [entry.id, entry]));
    for (const component of knowledge.components) {
      const shape = byId.get(component.id)!.shape;
      if (component.kind === 'storage') expect(shape, `${component.name} is storage`).toBe('tanks');
      if (component.kind === 'service') expect(shape, `${component.name} is a service`).toBe('office');
      expect(['tower', 'warehouse', 'tanks', 'plant', 'depot', 'office', 'hut'], `${component.name} has a role's shape`).toContain(shape);
    }
    expect(new Set(home.buildings.map(entry => entry.shape)).size, 'the roles give several shapes').toBeGreaterThanOrEqual(4);
    // Sized by lines: the more lines a component has, the wider and taller its building, and never nothing.
    const sorted = [...home.buildings].sort((a, b) => a.lines - b.lines);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i]!.width, `${sorted[i]!.name} is at least as wide as ${sorted[i - 1]!.name}`).toBeGreaterThanOrEqual(sorted[i - 1]!.width - 1e-9);
      expect(sorted[i]!.height, `${sorted[i]!.name} is at least as tall as ${sorted[i - 1]!.name}`).toBeGreaterThanOrEqual(sorted[i - 1]!.height - 1e-9);
    }
    expect(sorted.at(-1)!.width, 'the largest component is wider than the smallest').toBeGreaterThan(sorted[0]!.width);
    expect(sorted.at(-1)!.height).toBeGreaterThan(sorted[0]!.height);
    // The factory carries the line's board; the yard waits beside it.
    expect(home.factory?.stations && Object.keys(home.factory.stations).sort()).toEqual(['Build', 'Gate', 'Live', 'Merge', 'Ready', 'Review']);
    await expect(page.locator('[data-map-canvas] [data-yard]')).toHaveCount(1);

    // Labels at the default view: every district's sign, and nothing overlaps or sits under the minimap.
    const tagsAt = (what: string) => expectLabelsPlaced(page, what);
    const defaultTags = await tagsAt('the default view at 1280');
    expect(defaultTags.filter(tag => tag.kind === 'district').map(tag => tag.id).sort()).toEqual(districts.map(entry => entry.id).sort());
    // GY-5390 AC-1: with nothing hovered or selected the base draws no road, neither in the scene nor on the minimap;
    // GY-5330: each district's largest buildings are named in a legible size and stand larger than a dot.
    expect(roads.length, 'this repository links its components').toBeGreaterThan(0);
    expect(await shownRoads(page), 'the whole base draws no road until something is hovered or selected').toEqual([]);
    await expect(page.locator('[data-map-minimap] .map-mini-road'), 'the minimap draws no road either').toHaveCount(0);
    const main = await mainBuildings(page);
    expect(main.length, 'each district has its largest buildings').toBeGreaterThanOrEqual(districts.length);
    const named = defaultTags.filter(tag => tag.kind === 'building');
    expect(named.length, 'the main buildings are named on the whole base').toBeGreaterThanOrEqual(Math.min(8, main.length));
    for (const tag of named) expect(main, `${tag.text} is one of its district's largest`).toContain(tag.id);
    for (const tag of named) {
      const label = page.locator(`[data-map-canvas] .map-tag[data-tag="building"][data-tag-id="${tag.id}"]`);
      expect(Number.parseFloat(await label.evaluate(node => getComputedStyle(node).fontSize)), `${tag.text}'s name is legible`).toBeGreaterThanOrEqual(12);
      const box = (await building(page, tag.id).boundingBox())!;
      expect(Math.min(box.width, box.height), `${tag.text} stands larger than a dot`).toBeGreaterThanOrEqual(10);
    }
    await expect(page.locator('[data-map-brief]')).toHaveCount(0);
    await shot('map-1280x800');
    await noSideScroll(page, 'the 3D map at 1280');

    // Hover names a building: what it does, its size and who is building there; its label shows and still nothing overlaps.
    const store = knowledge.components.find(component => component.kind === 'storage')!;
    const biggest = [...knowledge.components].sort((a, b) => b.size.lines - a.size.lines)[0]!;
    // The scene paints the hover ring with the camera standing still: nothing but the pointer moved.
    await settled(page, building(page, store.id));
    const unhovered = await paintedAround(page, store.id);
    await reachBuilding(page, store.id);
    const hovered = await paintedAround(page, store.id);
    expect(hovered.equals(unhovered), 'the hover ring is painted on the canvas while the camera stands still').toBe(false);
    const tooltip = page.locator('[data-map-tooltip]');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(store.name);
    await expect(tooltip).toContainText(store.purpose);
    await expect(tooltip).toContainText(`${store.size.lines.toLocaleString('en-US')} lines`);
    await expect(page.locator('[data-map-canvas] .map-tag[data-tag="building"][data-tag-id="' + store.id + '"]')).toBeVisible();
    const hoverNamed = (await tagsAt('a hovered building')).filter(tag => tag.kind === 'building').map(tag => tag.id);
    expect(hoverNamed).toContain(store.id);
    for (const id of hoverNamed.filter(id => id !== store.id)) expect(main).toContain(id);
    // GY-5390 AC-1: hovering a building reveals its roads and no other; moving away hides them again.
    const roadsOf = (id: string) => roads.map(entry => entry.road).filter(road => road.split('->').includes(id)).sort();
    const storeRoads = roadsOf(store.id);
    expect(storeRoads.length, `${store.name} has links`).toBeGreaterThan(0);
    expect(await shownRoads(page), `hovering ${store.name} shows its roads alone`).toEqual(storeRoads);
    await page.mouse.move(5, 5);
    await expect(tooltip).toBeHidden();
    expect(await shownRoads(page), 'moving away hides the hovered building\'s roads again').toEqual([]);

    // Click selects: the side card fills from the knowledge base, the building is marked, and its name shows.
    await click(store.id);
    const panel = page.locator('[data-map-panel="building"]');
    await expect(panel).toHaveAttribute('data-building', store.id);
    await expect(panel.locator('[data-building-name]')).toHaveText(store.name);
    await expect(panel.locator('[data-responsibility]')).toHaveText(store.purpose);
    await expect(panel.locator('[data-size-class]')).toHaveText(layout.panels.find(entry => entry.id === store.id)!.size_summary);
    await expect(panel.locator('[data-source-path]')).toHaveText(store.modules.length ? store.modules : store.paths);
    await expect(building(page, store.id)).toHaveClass(/selected/);
    expect((await sceneState(page)).buildings.find(entry => entry.id === store.id)?.selected).toBe(true);
    expect((await tagsAt('a selected building')).filter(tag => tag.kind === 'building').map(tag => tag.id)).toContain(store.id);
    // GY-5390 AC-1: selecting a building shows its roads alone, on the minimap too, and they stay through the next live read of the Map.
    await page.mouse.move(5, 5);
    expect(await shownRoads(page), `selecting ${store.name} shows its roads alone`).toEqual(storeRoads);
    await expect(page.locator('[data-map-minimap] .map-mini-road')).toHaveCount(storeRoads.length);
    await page.waitForResponse(response => new URL(response.url()).pathname === '/api/architecture');
    await page.waitForResponse(response => new URL(response.url()).pathname === '/api/architecture/overlays');
    expect(await shownRoads(page), `${store.name}'s roads stay shown across live reads`).toEqual(storeRoads);
    // Selecting flew to its district, so the buildings around it are near and named, still apart.
    await expect.poll(async () => (await sceneState(page)).near, { timeout: VERIFY_TIMEOUT_MS }).toBe(true);
    const nearTags = await tagsAt('near buildings');
    expect(nearTags.filter(tag => tag.kind === 'building').length, 'near buildings are named').toBeGreaterThan(1);
    await shot('selected-1280x800');
    await noSideScroll(page, 'a selected building at 1280');

    // Double-click flies to a far building: the camera comes to rest on it.
    await wholeBase(page);
    const far = await reachBuilding(page, biggest.id);
    await page.mouse.dblclick(far.x, far.y);
    await expect.poll(async () => {
      const state = await sceneState(page);
      const target = state.buildings.find(entry => entry.id === biggest.id)!;
      return Math.hypot(state.camera[0]! - target.x, state.camera[1]! - target.z);
    }, { timeout: VERIFY_TIMEOUT_MS, message: 'the camera rests on the double-clicked building' }).toBeLessThan(3);
    await shot('flown-1280x800');

    // A selected tall building keeps its own name (AC-4): the tallest on the base, and src/merge-writer, a plant with tall chimneys, where the knowledge base has it.
    const topOf = (entry: { shape: string; width: number; depth: number; height: number }) => shapeTop(entry.shape as Shape, { width: entry.width, depth: entry.depth, height: entry.height });
    const tallest = [...home.buildings].sort((a, b) => topOf(b) - topOf(a))[0]!;
    const mergeWriter = knowledge.components.find(component => component.name === 'src/merge-writer');
    for (const [index, tall] of [tallest, ...(mergeWriter && mergeWriter.id !== tallest.id ? [mergeWriter] : [])].entries()) {
      await wholeBase(page);
      if (index === 0) await click(tall.id);
      else await page.locator(`[data-map-minimap] [data-minimap-building="${tall.id}"]`).click();
      await expect(panel).toHaveAttribute('data-building', tall.id);
      await expect.poll(async () => {
        const state = await sceneState(page), target = state.buildings.find(entry => entry.id === tall.id)!;
        return Math.hypot(state.camera[0]! - target.x, state.camera[1]! - target.z);
      }, { timeout: VERIFY_TIMEOUT_MS, message: `the camera rests on ${tall.name}` }).toBeLessThan(3);
      await settled(page, building(page, tall.id));
      const name = page.locator(`[data-map-canvas] .map-tag[data-tag="building"][data-tag-id="${tall.id}"]`);
      await expect(name, `${tall.name}'s own name shows while it is selected`).toBeVisible();
      expect((await tagsAt(`${tall.name} selected at 1280`)).filter(tag => tag.kind === 'building').map(tag => tag.id)).toContain(tall.id);
      if (index === 0) await shot('selected-tall-1280x800');
    }

    // The minimap draws the same base; a building clicked on it is selected and flown to.
    const minimap = page.locator('[data-map-minimap]');
    await expect(minimap.locator('[data-minimap-building]')).toHaveCount(knowledge.components.length);
    await expect(minimap.locator(`[data-minimap-building="${store.id}"]`)).toHaveAttribute('fill', /.+/);
    const guide = knowledge.components.find(component => component.name === 'src/guide')!;
    await wholeBase(page);
    await minimap.locator(`[data-minimap-building="${guide.id}"]`).click();
    await expect(panel).toHaveAttribute('data-building', guide.id);
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'district');
    await expect.poll(async () => {
      const state = await sceneState(page), target = state.buildings.find(entry => entry.id === guide.id)!;
      return Math.hypot(state.camera[0]! - target.x, state.camera[1]! - target.z);
    }).toBeLessThan(3);
    await noSideScroll(page, 'the minimap at 1280');

    // Whole base returns to the default view, and the same page works at 390 px.
    await page.getByRole('button', { name: 'Whole base' }).click();
    await expect.poll(async () => (await sceneState(page)).zoom).toBe('campus');
    await expect.poll(async () => (await sceneState(page)).near).toBe(false);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.mouse.move(2, 2);
    await page.waitForTimeout(400);
    await expect(page.locator('[data-map-brief]')).toHaveCount(0);
    await shot('map-390x844');
    await expect.poll(async () => (await tagsAt('the default view at 390')).filter(tag => tag.kind === 'district').length, { timeout: VERIFY_TIMEOUT_MS }).toBe(districts.length);
    // Nothing is near or hovered: the building chosen on the minimap, still selected, keeps its name; any other named is one of its district's largest.
    const named390 = (await visibleTags(page)).filter(tag => tag.kind === 'building').map(tag => tag.id);
    expect(named390).toContain(guide.id);
    for (const id of named390.filter(id => id !== guide.id)) expect(main).toContain(id);
    await tagsAt('the default view at 390 with a selection');
    // GY-5332 AC-1: at 390x844 the base is not squashed — it keeps its plan's shape — and every district's sign shows, none crossing another or leaving the viewport.
    await expectHolds(async () => {
      await expectBaseKeepsPlan(page, 'the 3D map at 390');
      expect((await expectDistrictSignsPlaced(page, 'the 3D map at 390')).map(tag => tag.id).sort(), 'every district is named at 390').toEqual(districts.map(entry => entry.id).sort());
    }, 'the 3D map at 390 keeps its plan\'s shape with every district\'s sign apart inside the viewport');
    // GY-5335 AC-1: the Map's bottom edge, its Production badge and lowest station badge sit above the version label and the bottom bar.
    await expectMapClearOfBottomBars(page, 'the 3D map at 390');
    await noSideScroll(page, 'the 3D map at 390');
    await page.mouse.move(2, 2);
    await reachBuilding(page, biggest.id);
    await expect(tooltip).toBeVisible();
    await tagsAt('a hovered building at 390');
    await shot('hover-390x844');
    // The tall building keeps its name at 390 too, with its card stacked under the view.
    await click(tallest.id);
    await expect(panel).toHaveAttribute('data-building', tallest.id);
    await expect.poll(async () => {
      const state = await sceneState(page), target = state.buildings.find(entry => entry.id === tallest.id)!;
      return Math.hypot(state.camera[0]! - target.x, state.camera[1]! - target.z);
    }, { timeout: VERIFY_TIMEOUT_MS }).toBeLessThan(3);
    await settled(page, building(page, tallest.id));
    await expect(page.locator(`[data-map-canvas] .map-tag[data-tag="building"][data-tag-id="${tallest.id}"]`), `${tallest.name}'s own name shows at 390`).toBeVisible();
    expect((await tagsAt(`${tallest.name} selected at 390`)).filter(tag => tag.kind === 'building').map(tag => tag.id)).toContain(tallest.id);
    await shot('selected-tall-390x844');

    // The 2D switch shows the same base from above with the same side card.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator('[data-map-view="2d"]').click();
    await expect(page.locator('[data-map-canvas][data-view="2d"]')).toBeVisible();
    const flat = await sceneState(page);
    expect(flat.buildings.map(entry => [entry.id, entry.district, entry.shape, entry.lines])).toEqual(home.buildings.map(entry => [entry.id, entry.district, entry.shape, entry.lines]));
    expect(flat.districts).toEqual(districts);
    expect(flat.roads).toEqual(roads);
    await expect(panel).toHaveAttribute('data-building', tallest.id);
    // GY-5390 AC-1: in 2D too, the selected building's roads alone show, and none once nothing is selected.
    expect(await shownRoads(page), `selecting ${tallest.name} in 2D shows its roads alone`).toEqual(roadsOf(tallest.id));
    await page.mouse.move(2, 2);
    await page.evaluate(() => { location.hash = '#map'; });
    await expect(panel).toHaveCount(0);
    expect(await shownRoads(page), 'the 2D base draws no road with nothing selected').toEqual([]);
    await expect(page.locator('[data-map-minimap] .map-mini-road')).toHaveCount(0);
    // GY-5390 AC-1: a district hovered or selected shows its buildings' roads alone, in 2D, in 3D and on the minimap; clearing hides them again.
    const lotOf = new Map(home.buildings.map(entry => [entry.id, entry.district]));
    const district = lotOf.get(store.id)!;
    const districtRoads = roads.map(entry => entry.road).filter(road => road.split('->').some(end => lotOf.get(end) === district || end === `block:${district}`)).sort();
    expect(districtRoads.length, `the ${district} district has links`).toBeGreaterThan(0);
    await page.locator(`[data-map-canvas] .map-sign[data-tag="district"][data-tag-id="${district}"]`).hover();
    await expect.poll(() => shownRoads(page), `hovering the ${district} district shows its roads alone in 2D`).toEqual(districtRoads);
    await page.mouse.move(2, 2);
    await expect.poll(() => shownRoads(page), 'moving off the district hides its roads again').toEqual([]);
    await page.evaluate(id => { location.hash = `#map/district/${encodeURIComponent(id)}`; }, district);
    await expect.poll(() => shownRoads(page), `selecting the ${district} district shows its roads alone in 2D`).toEqual(districtRoads);
    await expect(page.locator('[data-map-minimap] .map-mini-road')).toHaveCount(districtRoads.length);
    await page.locator('[data-map-view="3d"]').click();
    await expect(page.locator('[data-map-canvas][data-view="3d"]')).toBeVisible();
    await expect.poll(() => shownRoads(page), `the ${district} district's roads show in 3D too`).toEqual(districtRoads);
    await expect(page.locator('[data-map-minimap] .map-mini-road')).toHaveCount(districtRoads.length);
    await page.evaluate(() => { location.hash = '#map'; });
    await expect.poll(() => shownRoads(page), 'clearing the district hides its roads in 3D').toEqual([]);
    await expect(page.locator('[data-map-minimap] .map-mini-road')).toHaveCount(0);
    await page.locator('[data-map-view="2d"]').click();
    await expect(page.locator('[data-map-canvas][data-view="2d"]')).toBeVisible();
    await clickBuilding(page, tallest.id);
    await expect(panel).toHaveAttribute('data-building', tallest.id);
    await expect(page.locator('[data-map-view="2d"]')).toHaveAttribute('aria-pressed', 'true');
    // The 2D view at its default zoom with the side card open is legible at 1280x800: the six station counts apart on the factory's board, every lot whole inside the canvas, no label under the minimap.
    await page.getByRole('button', { name: 'Whole base' }).click();
    await settled(page, building(page, store.id));
    await expectStationsLegible(page, 'the 2D view at 1280 with a card open');
    await expectLotsWhole(page, 'the 2D view at 1280 with a card open');
    expect((await tagsAt('the 2D view at 1280 with a card open')).filter(tag => tag.kind === 'district').map(tag => tag.id).sort()).toEqual(districts.map(entry => entry.id).sort());
    await shot('2d-1280x800');
    await noSideScroll(page, 'the 2D map at 1280');
    await page.setViewportSize({ width: 390, height: 844 });
    await settled(page, building(page, store.id));
    await expectStationsLegible(page, 'the 2D view at 390');
    await expectLotsWhole(page, 'the 2D view at 390');
    expect((await tagsAt('the 2D view at 390')).filter(tag => tag.kind === 'district').map(tag => tag.id).sort()).toEqual(districts.map(entry => entry.id).sort());
    // GY-5332 AC-1: the 2D view from above keeps the base's plan's shape at 390 too, its districts' signs apart inside the viewport.
    await expectHolds(async () => {
      await expectBaseKeepsPlan(page, 'the 2D map at 390');
      expect((await expectDistrictSignsPlaced(page, 'the 2D map at 390')).map(tag => tag.id).sort(), 'every district is named in 2D at 390').toEqual(districts.map(entry => entry.id).sort());
    }, 'the 2D map at 390 keeps its plan\'s shape with every district\'s sign apart inside the viewport');
    await shot('2d-390x844');
    await expectMapClearOfBottomBars(page, 'the 2D map at 390', { stations: false });
    await noSideScroll(page, 'the 2D map at 390');
    await page.locator('[data-map-view="3d"]').click();
    await expect(page.locator('[data-map-canvas][data-view="3d"]')).toBeVisible();

    // GY-5389 AC-1: the Map never renders OverviewBrief / [data-map-brief] at 390px or 1280px even when
    // bottlenecks and human decisions arrive mid-view; Overview (#home) continues to show them and updates live.
    restoreRoot();
    restoreRoot = () => {};
    const call = <T>(token: string, path: string, body?: unknown) => apiOk(plane.url, token, path, { method: body === undefined ? 'GET' : 'POST', body }) as Promise<T>;
    const claimed = async (title: string) => {
      const filed = await call<Work>(adminToken, 'work', { type: 'chore', title, why: 'The export fails', simplest: 'Fix the export', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:map-3d-mainworks'] }], policy: { checks: ['test'], review: true } });
      const ready = await call<Work>(adminToken, `work/${filed.id}/ready`, { expectedRevision: filed.revision, reason: 'Ready to build' });
      return call<Work>(workerToken, `work/${ready.id}/claim`, {});
    };
    const stuck = await claimed('Export the monthly report');
    await call(workerToken, `work/${stuck.id}/blocked`, { epoch: stuck.epoch, reason: 'The export helper throws on empty months' });
    const asking = await claimed('Live-install proofs');
    const parked = await call<Work>(workerToken, `work/${asking.id}/park`, { epoch: asking.epoch, kind: 'money-or-accounts', needed: 'Provider account for the live-install proofs', reason: 'The proof needs a paid account', recommendation: 'Approve', why: 'Nothing else unblocks the item.' });
    const decisionText = humanAsk(parked.humanRequest!);
    const statusWithAlerts = await read<{ bottleneck: { title: string } | null }>('status');
    expect(statusWithAlerts.bottleneck?.title).toBe('Work blocked');

    // Live status events arrive mid-view on #map: no [data-map-brief] floats over the map at 390px or 1280px.
    const statusEventOnMap = page.waitForResponse(response => response.url().includes('/api/status') && response.ok(), { timeout: VERIFY_TIMEOUT_MS });
    await statusEventOnMap;
    await expect(page.locator('[data-map-brief]')).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator('[data-map-brief]')).toHaveCount(0);

    // Overview (#home) shows the bottleneck and human decision unchanged, and updates live when status changes mid-view.
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Overview', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('[data-overview-alert]')).toContainText('Work blocked', { timeout: VERIFY_TIMEOUT_MS });
    await expect(page.getByRole('region', { name: 'Human decisions', exact: true })).toContainText(decisionText, { timeout: VERIFY_TIMEOUT_MS });
    const currentStuck = await call<Work>(adminToken, `work/${stuck.id}`);
    await call(adminToken, `work/${stuck.id}/hold`, { reason: 'Waits for the export rewrite', expectedRevision: currentStuck.revision });
    await expect(page.locator('[data-overview-alert]')).toHaveCount(0, { timeout: VERIFY_TIMEOUT_MS });
    await expect(page.getByRole('region', { name: 'Human decisions', exact: true })).toContainText(decisionText);
  } finally {
    await plane.close();
    restoreRoot();
  }
});
