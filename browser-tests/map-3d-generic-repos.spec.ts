import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { apiOk } from '../tests/helpers/api';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { knowledgeAt, type Knowledge } from '../src/architecture/knowledge';
import { layoutArchitecture } from '../src/architecture/layout';
import type { ArchitectureReply } from '../web/pages/map';
import { OWN_BUILDINGS, buildingSize, largestModuleLines, shapeOf } from '../web/pages/map-town';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { checkBuilderList } from './builder-ui-preflight';
import { openLivePlane, signInWithLink } from './signed-in';
import { knowledgeOf, mainworksOnlyNames, pointRepositoryRoot, storeRepository, warehouseRepository } from './map-world';
import { clickBuilding, expectedRoads, hoverBuilding, mainBuildings, noSideScroll, sceneState, expectLabelsPlaced, webglRefusedAtFirstAsk, wholeBase } from './map-scene';

// e2e:map-3d-generic-repos — GY-5117 AC-2. Repositories that are not this one, in another language and
// layout (Python services started from their own directories and plain packages), through a real
// control plane: the 3D Map draws each one's own districts and buildings from its knowledge base, and
// never a name of this repository. A repository of 300 components groups the overflow of a district
// into one labelled block, and hover and click still answer within 2 seconds.

const repository = 'fixture/python';
const coordinatorToken = `map-3d-generic-coordinator-${'x'.repeat(32)}`;
const adminToken = 'test-human-operator';
const shots = 'test-results/screenshots/map-3d-generic-repos';
const short = (sha: string) => sha.slice(0, 12);

/** A real control plane serving `files` as its repository at main, with the knowledge base posted as the loop posts it. */
async function servedPlane(context: Parameters<typeof openLivePlane>[0], label: string, files: Record<string, string>) {
  const { repo, document } = await knowledgeOf(files, label);
  const restoreRoot = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, `${label}_${Date.now()}`, { repository, gitRunner: 'default', principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
  ] });
  await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body: { repository, revision: repo.head, document } as never });
  await servingFixture(repo.root)(repo.head);
  const reply = await (await fetch(`${plane.url}/api/architecture`, { headers: { Authorization: `Bearer ${adminToken}` } })).json() as ArchitectureReply;
  expect([reply.served, reply.shown, reply.pending]).toEqual([repo.head, repo.head, null]);
  const knowledge: Knowledge = knowledgeAt(document, [], []);
  expect(reply.knowledge).toEqual(knowledge);
  const close = async () => { await plane.close(); restoreRoot(); };
  return { knowledge, served: repo.head, url: plane.url, close };
}

async function open3D(page: Page, url: string, served: string) {
  // Proof seam (GY-5293): under MAP_3D_WEBGL_REFUSED_AT_FIRST_ASK the browser refuses the Map's first ask for WebGL.
  if (process.env.MAP_3D_WEBGL_REFUSED_AT_FIRST_ASK) {
    await webglRefusedAtFirstAsk(page.context());
    console.log("map-3d-generic-repos: the browser refused the Map's first WebGL ask");
  }
  await signInWithLink(page, url, 'map');
  await expect(page.locator('[data-map-canvas][data-view="3d"]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
  await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(served), { timeout: VERIFY_TIMEOUT_MS });
  await expect(page.locator('[data-map-canvas][data-camera]')).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+$/, { timeout: VERIFY_TIMEOUT_MS });
}

/** The districts' signs and the buildings the knowledge base gives: one per component, in its district, with its size and shape. */
function expected(knowledge: Knowledge) {
  const largest = largestModuleLines(knowledge);
  const layout = layoutArchitecture(knowledge, null, { seed: repository });
  return {
    districts: layout.districts.map(entry => ({ id: entry.id, text: entry.label })).sort((a, b) => a.id.localeCompare(b.id)),
    buildings: knowledge.components.map(component => {
      const size = buildingSize(component.size.lines);
      return { id: component.id, name: component.name, district: component.district, shape: shapeOf(component, largest), lines: component.size.lines, width: size.width, depth: size.depth, height: size.height };
    }).map(entry => ({ ...entry, x: expect.any(Number), z: expect.any(Number), selected: false })).sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/** Every label showing now lies inside the view, no two overlap and none is under the minimap. */
const apart = (page: Page, what: string) => expectLabelsPlaced(page, what);

test('e2e:map-3d-generic-repos — a Python store draws its own districts and buildings from its knowledge base, with no name of this repository', async ({ page, context }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });
  const plane = await servedPlane(context, 'map_3d_store', storeRepository());
  try {
    const { knowledge } = plane;
    const { districts, buildings } = expected(knowledge);
    expect(districts.map(entry => entry.id)).toEqual(['api', 'billing', 'catalogue', 'root', 'shared', 'shipping', 'tracking', 'web', 'worker']);
    expect(knowledge.components.map(component => component.kind)).toEqual(expect.arrayContaining(['service', 'job', 'module']));
    await open3D(page, plane.url, plane.served);
    const internal = knowledge.components.filter(component => component.kind !== 'external').length;
    await expect(page.locator('[data-map-header]')).toHaveText(`Live revision · ${districts.length} districts · ${internal} buildings`, { timeout: VERIFY_TIMEOUT_MS });
    await expect.poll(async () => (await sceneState(page)).buildings.length, { timeout: VERIFY_TIMEOUT_MS }).toBe(knowledge.components.length);

    const scene = await sceneState(page);
    expect(scene.districts).toEqual(districts);
    expect(scene.buildings).toEqual(buildings);
    expect(scene.blocks).toEqual([]);
    expect(scene.roads).toEqual(expectedRoads(knowledge.edges));
    // A service is an office, a job is a plant and a small package is a hut: roles read from the knowledge base, not a list of this repository's names.
    const shapeOfId = new Map(scene.buildings.map(entry => [entry.id, entry.shape]));
    for (const component of knowledge.components) {
      if (component.kind === 'service') expect(shapeOfId.get(component.id), `${component.name} is a service`).toBe('office');
      if (component.kind === 'job') expect(shapeOfId.get(component.id), `${component.name} is a job`).toBe('plant');
    }
    expect(scene.buildings.some(entry => entry.shape === 'hut')).toBe(true);
    // Nothing of this repository: the scene names only what this knowledge base names.
    const text = await page.locator('[data-map-canvas]').evaluateAll(nodes => nodes.map(node => node.textContent ?? '').join('\n'));
    expect(text).not.toMatch(mainworksOnlyNames);
    for (const entry of scene.buildings) expect(text).toContain(entry.name);

    // Every district's sign shows, nothing overlaps, and the page does not scroll sideways.
    const tags = await apart(page, 'the store at 1280');
    expect(tags.filter(tag => tag.kind === 'district').map(tag => tag.id).sort()).toEqual(districts.map(entry => entry.id).sort());
    // GY-5330: only each district's largest buildings are named on the whole base.
    const main = new Set(await mainBuildings(page));
    for (const tag of tags.filter(tag => tag.kind === 'building')) expect(main.has(tag.id), `${tag.text} is one of its district's largest`).toBe(true);
    await page.screenshot({ path: join(shots, 'store-1280x800.png'), fullPage: true });
    await noSideScroll(page, 'the store at 1280');

    // Selecting the API's building fills the side card with its own text, sources and links with their evidence.
    const named = (name: string) => knowledge.components.find(component => component.name === name)!;
    const app = named('api/app'), catalogue = named('catalogue'), billing = named('billing');
    const link = knowledge.edges.find(edge => edge.from === app.id && edge.to === catalogue.id)!;
    const toBilling = knowledge.edges.find(edge => edge.from === app.id && edge.to === billing.id)!;
    expect(link && toBilling).toBeTruthy();
    await clickBuilding(page, app.id);
    const panel = page.locator('[data-map-panel="building"]');
    await expect(panel).toHaveAttribute('data-building', app.id);
    await expect(panel.locator('[data-building-name]')).toHaveText('api/app');
    await expect(panel.locator('[data-responsibility]')).toHaveText(app.purpose);
    await expect(panel.locator('[data-source-path]')).toHaveText(app.modules);
    await expect(panel.locator(`[data-edge="${app.id}->${catalogue.id}"] [data-evidence]`)).toHaveText(`${link.evidence[0]!.path}:${link.evidence[0]!.line}`);
    await expect(panel.locator(`[data-edge="${app.id}->${billing.id}"] [data-trace-edge]`)).toHaveText(`→ billing · ${toBilling.kind}`);
    await page.screenshot({ path: join(shots, 'store-service-1280x800.png'), fullPage: true });
    await wholeBase(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.mouse.move(2, 2);
    await expect.poll(async () => (await apart(page, 'the store at 390')).filter(tag => tag.kind === 'district').length).toBe(districts.length);
    await page.screenshot({ path: join(shots, 'store-390x844.png'), fullPage: true });
    await noSideScroll(page, 'the store at 390');
  } finally { await plane.close(); }
});

test('e2e:map-3d-generic-repos — a repository of 300 components groups each district\'s overflow into a labelled block and answers hover and click within 2 seconds', async ({ page, context }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });
  const plane = await servedPlane(context, 'map_3d_warehouse', warehouseRepository());
  try {
    const { knowledge } = plane;
    expect(knowledge.components.length).toBe(300);
    const largest = largestModuleLines(knowledge);
    const byDistrict = new Map<string, Knowledge['components']>();
    for (const component of knowledge.components) byDistrict.set(component.district, [...byDistrict.get(component.district) ?? [], component]);
    const districtIds = [...byDistrict.keys()].sort();
    expect(districtIds).toEqual(['libs', 'packages', 'services', 'shared', 'tools']);
    const overflow = (district: string) => byDistrict.get(district)!.length - OWN_BUILDINGS;
    await open3D(page, plane.url, plane.served);
    await expect(page.locator('[data-map-header]')).toHaveText('Live revision · 5 districts · 300 buildings', { timeout: VERIFY_TIMEOUT_MS });
    await page.mouse.move(2, 2);
    await page.screenshot({ path: join(shots, 'warehouse-home-1280x800.png'), fullPage: true });
    await expect.poll(async () => (await sceneState(page)).buildings.length, { timeout: VERIFY_TIMEOUT_MS }).toBe(OWN_BUILDINGS * 2 + 10 + 8 + 1);

    // Each district's buildings that stand on their own, and one labelled block for the rest of a district past its lots.
    const scene = await sceneState(page);
    expect(scene.districts.map(entry => entry.id).sort()).toEqual(districtIds);
    const blocks = scene.blocks.map(entry => [entry.district, entry.count]).sort();
    expect(blocks).toEqual([['packages', overflow('packages')], ['tools', overflow('tools')]]);
    expect(scene.blocks.find(entry => entry.district === 'packages')!.text).toContain(`${overflow('packages')} more`);
    const components = new Map(knowledge.components.map(component => [component.id, component]));
    const seen = new Set<string>();
    for (const drawn of scene.buildings) {
      const component = components.get(drawn.id);
      expect(component, `${drawn.id} is a component of the knowledge base`).toBeDefined();
      expect([drawn.district, drawn.name, drawn.shape, drawn.width], `${component!.name} is drawn from the knowledge base`)
        .toEqual([component!.district, component!.name, shapeOf(component!, largest), buildingSize(component!.size.lines).width]);
      expect(seen.has(drawn.id), `${component!.name} is drawn once`).toBe(false);
      seen.add(drawn.id);
    }
    for (const [district] of blocks) expect(scene.buildings.filter(entry => entry.district === district).length, `${district} keeps ${OWN_BUILDINGS} buildings of its own`).toBe(OWN_BUILDINGS);
    // The block's card lists exactly the components that overflowed, and each is one click from its own card.
    const block = page.locator('[data-map-canvas] [data-block="packages"]');
    const blockLabel = page.locator('[data-map-canvas] .map-tag[data-tag="block"][data-tag-id="packages"]');
    await expect(blockLabel).toBeVisible();
    await expect(blockLabel).toHaveText(`${overflow('packages')} more`);
    await block.click({ force: true });
    const blockPanel = page.locator('[data-map-panel="block"][data-block="packages"]');
    await expect(blockPanel).toBeVisible();
    await expect(blockPanel).toContainText(`${overflow('packages')} more in packages`);
    // Its list over five rows: five shown, a count that names every remaining row, expanding to all of them and back.
    await checkBuilderList(blockPanel, '[data-block-building]', overflow('packages'));
    await blockPanel.getByRole('button', { name: `Show ${overflow('packages') - 5} more`, exact: true }).click();
    const grouped = await blockPanel.locator('[data-block-building]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-block-building') ?? ''));
    expect(new Set(grouped).size).toBe(grouped.length);
    const inPackages = byDistrict.get('packages')!.map(component => component.id).sort();
    expect([...new Set([...grouped, ...scene.buildings.filter(entry => entry.district === 'packages').map(entry => entry.id)])].sort()).toEqual(inPackages);
    // The buildings that stand on their own are the larger ones: nothing grouped is larger than anything drawn.
    const smallestDrawn = Math.min(...scene.buildings.filter(entry => entry.district === 'packages').map(entry => entry.lines));
    expect(grouped.every(id => components.get(id)!.size.lines <= smallestDrawn)).toBe(true);
    expect(smallestDrawn).toBeGreaterThan(components.get(grouped[0]!)!.size.lines);
    await page.screenshot({ path: join(shots, 'warehouse-block-1280x800.png'), fullPage: true });
    const one = grouped[grouped.length - 1]!;
    await blockPanel.locator(`[data-block-building="${one}"]`).click();
    await expect(page.locator('[data-map-panel="building"]')).toHaveAttribute('data-building', one);
    await expect(page.locator('[data-map-panel="building"] [data-building-name]')).toHaveText(components.get(one)!.name);

    // The default view again: every district's sign shows and nothing overlaps.
    await wholeBase(page);
    await page.mouse.move(2, 2);
    await page.screenshot({ path: join(shots, 'warehouse-300-1280x800.png'), fullPage: true });
    const tags = await apart(page, 'the warehouse at 1280');
    expect(tags.filter(tag => tag.kind === 'district').map(tag => tag.id).sort()).toEqual(districtIds);
    await page.screenshot({ path: join(shots, 'warehouse-300-1280x800.png'), fullPage: true });
    await noSideScroll(page, 'the warehouse at 1280');

    // Hover and click answer within 2 seconds, on buildings of every district that has some.
    const tooltip = page.locator('[data-map-tooltip]');
    const panel = page.locator('[data-map-panel="building"]');
    const slowest = { hover: 0, click: 0 };
    const targets = districtIds.flatMap(district => scene.buildings.filter(entry => entry.district === district).slice(0, 2)).map(entry => entry.id);
    for (const [index, id] of targets.entries()) {
      let started = Date.now();
      await hoverBuilding(page, id);
      await expect(tooltip).toContainText(components.get(id)!.name);
      slowest.hover = Math.max(slowest.hover, Date.now() - started);
      await apart(page, `hovering ${components.get(id)!.name}`);
      if (index % 2 === 0) {
        started = Date.now();
        await clickBuilding(page, id);
        await expect(panel).toHaveAttribute('data-building', id);
        slowest.click = Math.max(slowest.click, Date.now() - started);
        // Back to the whole base for the next measurement.
        await wholeBase(page);
        await page.mouse.move(2, 2);
      }
    }
    console.log(`map-3d-generic-repos: slowest hover ${slowest.hover} ms, slowest click ${slowest.click} ms over ${targets.length} buildings`);
    expect(slowest.hover, 'a hover answers within 2 seconds').toBeLessThan(2000);
    expect(slowest.click, 'a click answers within 2 seconds').toBeLessThan(2000);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.mouse.move(2, 2);
    await expect.poll(async () => (await apart(page, 'the warehouse at 390')).filter(tag => tag.kind === 'district').length).toBe(districtIds.length);
    await page.screenshot({ path: join(shots, 'warehouse-300-390x844.png'), fullPage: true });
    await page.screenshot({ path: join(shots, 'warehouse-300-390x844.png'), fullPage: true });
    await noSideScroll(page, 'the warehouse at 390');
  } finally { await plane.close(); }
});
