import { test, expect, type Page, type Response, type Route } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { patchEnv } from '../tests/helpers/env';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { extractArchitecture, type ArchitectureDocument } from '../src/architecture/extract';
import { layoutArchitecture } from '../src/architecture/layout';
import { repositoryPolicyAssignment } from '../src/model-boundary/repository-policy';
import { makeRevisions } from '../fixtures/architecture-world/make-revisions.mjs';
import { openLivePlane, openPlace, signIn, signInWithLink } from './signed-in';
import { withoutWebGL } from './map-scene';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { mapFocus, mapHash } from '../web/pages/map-labels';
import { account, architectureWorld, source } from './architecture-world';
import { checkBuilderList } from './builder-ui-preflight';

// e2e:ui-architecture — GY-4978: Map, the seventh shell destination, over a real control plane serving
// the Architecture world fixture through the real serve pass, in its 2D view (a browser without
// WebGL, GY-5117): district signs sit on their lots, every building draws at its size class, a
// building's panel opens its files at the shown revision and traces an edge to the other building; a
// district's sign flies to its district; the header follows what serves (pending, then rollback)
// keeping zoom and selection; the factory building counts the Work snapshot's items per station and
// a Work item's Map row opens the map. Screenshots at workshop, districts and shrink.

const destinations = ['Overview', 'Work', 'Milestones', 'Delivery', 'Map', 'Lead', 'Settings'] as const;
const shots = 'test-results/screenshots/ui-architecture';
const repository = 'fixture/shop';
const principals = [
  { id: 'operator', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
  { id: 'viewer', displayName: 'Vic', role: 'reader', sessionKind: 'human', token: 'test-viewer' },
  { id: 'worker', role: 'worker', sessionKind: 'ai', token: 'test-worker' },
  { id: 'loop', role: 'operator-agent', sessionKind: 'ai', token: 'test-loop', scope: { repositories: [repository], workItems: ['*'] } },
];

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
// GY-5362: a phone's bottom bar holds five; Delivery and Map sit in the account menu there.
const destination = (page: Page, name: string) => nav(page).locator(`[data-nav="${name.toLowerCase()}"]`);
const header = (page: Page) => page.locator('[data-map-header]');
const short = (sha: string) => sha.slice(0, 12);

async function noSideScroll(page: Page, label: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }] as const) {
  test(`e2e:ui-architecture — Map destination, zoom, building panel, trace, factory line, pending and rollback at ${viewport.width}x${viewport.height}`, async ({ page, context }) => {
    test.setTimeout(300_000);
    await page.setViewportSize(viewport);
    mkdirSync(shots, { recursive: true });
    const shot = (name: string) => page.screenshot({ path: `${shots}/${name}-${viewport.width}.png`, fullPage: true });

    // GY-5117: the Map's 2D view, in a browser without WebGL.
    await withoutWebGL(context);
    const world = makeRevisions(await temporaryDirectory(`ui-architecture-${viewport.width}`));
    const named = (name: string) => world.revisions.find(entry => entry.name === name)!.sha;
    const [workshop, districts, shrink] = [named('workshop'), named('growth'), named('shrink')];
    // A release after the shrink whose graph the loop has not posted yet.
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@mainworks.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@mainworks.invalid', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    writeFileSync(join(world.root, 'NOTES.md'), '# Notes\n');
    execFileSync('git', ['-C', world.root, 'add', 'NOTES.md'], { env: gitEnv });
    execFileSync('git', ['-C', world.root, 'commit', '-qm', 'notes'], { env: gitEnv });
    const pending = execFileSync('git', ['-C', world.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // The fixture declares how a head serves, so its items may carry e2e proofs.
    const policy = repositoryPolicyAssignment({ e2e: { serve: { command: 'node serve.js', url: 'http://127.0.0.1:{port}/', readySeconds: 10 } } });
    const restorePolicy = patchEnv({ [policy.variable]: policy.value }), restoreRoot = pointRepositoryRoot(world.root);
    const restoreEnv = () => { restoreRoot(); restorePolicy(); };
    const serve = servingFixture(world.root);
    const plane = await openLivePlane(context, `ui_architecture_${viewport.width}_${Date.now()}`, { repository, principals: principals as never, gitRunner: 'default' });
    const call = async (token: string, path: string, body?: unknown) => {
      const response = await fetch(`${plane.url}/api/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `ui-architecture-${viewport.width}-${path}-${Math.random()}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      expect(response.ok, `${path} answered ${response.status}: ${text}`).toBe(true);
      return JSON.parse(text);
    };
    try {
      // Before any graph exists: no false revision in the header, and a plain empty state.
      await signInWithLink(page, plane.url, 'map');
      await expect(page.locator('[data-map-page]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await expect(page.getByText('No map yet')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await expect(header(page)).toHaveText('');
      await expect(page.locator('[data-map-stage]')).toContainText('The map appears here once the main branch has been read.');
      await expect(page.locator('[data-map-page]')).not.toContainText(/unknown|loop/i);
      await shot('empty');
      await noSideScroll(page, `empty at ${viewport.width}`);

      // The loop posts each mapped revision's graph, as it does after a release.
      const documents: Record<string, ArchitectureDocument> = {};
      let previous: ArchitectureDocument | null = null;
      for (const revision of world.revisions.slice(0, 6).map(entry => entry.sha)) {
        documents[revision] = previous = await extractArchitecture({ repo: world.root, revision, previous });
        await call('test-loop', 'architecture/graphs', { repository, revision, document: previous });
      }

      // Real items on the line: one Ready, one in Build and one in Review.
      const file = async (title: string) => {
        const item = await call('test-human-operator', 'work', { title, type: 'feature', why: 'The line shows on the map.', simplest: 'Count it.', criteria: [{ id: 'AC-1', text: 'Shown', proofs: ['e2e:packing-boxes'] }], plannedFiles: ['src/packing/boxes.ts'] });
        await call('test-human-operator', `work/${item.id}/ready`, {});
        return item as { id: string; key: string };
      };
      const ready = await file('Label boxes by route');
      // Six items wait at Ready, so its list shows five and a count that expands.
      for (const title of ['Label boxes by colour', 'Label boxes by date', 'Label boxes by owner', 'Label boxes by depot', 'Label boxes by shelf']) await file(title);
      const building = await file('Pack boxes by weight');
      const reviewing = await file('Pack boxes by size');
      await call('test-worker', `work/${building.id}/claim`, {});
      const claimed = await call('test-worker', `work/${reviewing.id}/claim`, {});
      await call('test-worker', `work/${reviewing.id}/workspace`, { epoch: claimed.epoch, host: 'machine-a', path: `/tmp/${reviewing.key}`, branch: `mainworks/${reviewing.key.toLowerCase()}-${claimed.epoch}` });
      await call('test-worker', `work/${reviewing.id}/submit`, { epoch: claimed.epoch, head: pending });

      // Workshop: the first revision, a single bench.
      await serve(workshop);
      await expect(header(page)).toContainText('Live revision', { timeout: VERIFY_TIMEOUT_MS });
      await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(workshop), { timeout: VERIFY_TIMEOUT_MS });

      // Seven destinations, Map current; the existing ones still open.
      const links = nav(page).getByRole('link');
      const shown = viewport.width <= 575 ? destinations.filter(name => name !== 'Delivery' && name !== 'Map') : [...destinations];
      await expect(links).toHaveCount(shown.length);
      expect((await links.allTextContents()).map(text => text.replace(/\s+\d+$/, '').trim())).toEqual(shown);
      await expect(destination(page, 'Map')).toHaveAttribute('aria-current', 'page');
      await shot('workshop');
      await noSideScroll(page, `workshop at ${viewport.width}`);
      for (const name of ['Overview', 'Work', 'Milestones', 'Delivery', 'Lead', 'Settings', 'Map']) {
        await openPlace(page, name);
        await expect(destination(page, name)).toHaveAttribute('aria-current', 'page');
      }

      // Districts: every district's sign on its lot, with its name.
      await serve(districts);
      await expect(header(page)).toContainText('Live revision', { timeout: 20_000 });
      await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(districts), { timeout: 20_000 });
      const layout = layoutArchitecture(documents[districts]!, null, { seed: repository });
      const zones = layout.districts;
      expect(zones.length, 'the districts revision has several districts').toBeGreaterThan(1);
      await expect(page.locator('[data-map-canvas][data-view="2d"]')).toBeVisible();
      for (const zone of zones) await expect(page.locator(`[data-map-canvas] [data-tag="district"][data-district="${zone.id}"]`)).toHaveText(zone.label);
      await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'campus');

      // Every building of every district is on the base at its size class (GY-5117: the whole base is one view).
      await expect(page.locator('[data-map-canvas] g[data-building]:not([data-factory])')).toHaveCount(layout.placements.length);
      for (const entry of layout.placements) await expect(page.locator(`[data-map-canvas] g[data-building="${entry.id}"]`)).toHaveAttribute('data-size-class', entry.size_class);
      // Links are roads: one per pair of buildings the document links.
      const pairs = new Set(documents[districts]!.edges.filter(entry => layout.placements.some(place => place.id === entry.from) && layout.placements.some(place => place.id === entry.to)).map(entry => [entry.from, entry.to].sort().join('->')));
      await expect(page.locator('[data-map-canvas] [data-road]')).toHaveCount(pairs.size);

      // A district's sign flies the view to its district.
      await page.locator(`[data-map-canvas] [data-tag="district"][data-district="src"]`).click();
      await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'district');
      const inSrc = layout.placements.filter(entry => entry.district === 'src');
      for (const entry of inSrc) await expect(page.locator(`[data-map-canvas] g[data-building="${entry.id}"]`)).toBeVisible();

      // The packing building's panel: responsibility, size basis, sources opening at the revision, edges with evidence.
      const packing = documents[districts]!.components.find(entry => entry.name === 'src/packing')!;
      const quality = documents[districts]!.components.find(entry => entry.name === 'src/quality')!;
      // Click the building's roof directly: at 390 px, <g data-building>'s midpoint shifts onto its pointer-events:none figure box.
      await page.locator(`[data-map-canvas] [data-building="${packing.id}"] .map-roof`).click();
      const panel = page.locator('[data-map-panel="building"]');
      await expect(panel.locator('[data-building-name]')).toHaveText('src/packing');
      await expect(panel.locator('[data-responsibility]')).toHaveText(packing.responsibility.text);
      await expect(panel.locator('[data-size-class]')).toHaveText(layout.panels.find(entry => entry.id === packing.id)!.size_summary);
      await expect(panel.locator('[data-source-path]')).toHaveText(packing.modules);
      await panel.locator('[data-source-path="src/packing/index.ts"]').click();
      await expect(panel.locator('[data-source-text]')).toContainText(`src/packing/index.ts at ${short(districts)}`);
      await expect(panel.locator('[data-source-text]')).toContainText("import { inspect } from '../quality/index.js';");
      const edge = panel.locator(`[data-edge="${packing.id}->${quality.id}"]`);
      await expect(edge.locator('[data-evidence]')).toHaveText('src/packing/index.ts:1');
      if (viewport.width === 1280) {
        const canvas = (await page.locator('[data-map-canvas]').boundingBox())!;
        const side = (await panel.boundingBox())!;
        expect(canvas.y + canvas.height, 'the canvas is above the fold').toBeLessThanOrEqual(viewport.height);
        expect(side.y + 120, 'the building panel starts above the fold').toBeLessThanOrEqual(viewport.height);
      }
      await shot('districts');
      await noSideScroll(page, `districts at ${viewport.width}`);

      // Trace: clicking the edge selects the other building (the second click of two).
      await edge.locator('[data-trace-edge]').click();
      await expect(panel.locator('[data-building-name]')).toHaveText('src/quality');
      await expect(page.locator(`[data-map-canvas] [data-building="${quality.id}"]`)).toHaveClass(/selected/);

      // Back on packing, by the link from quality to it (the view flew to quality); the shrink releases: quality is gone, packing stays, zoom and selection kept.
      await panel.locator(`[data-edge="${packing.id}->${quality.id}"] [data-trace-edge]`).click();
      await expect(panel.locator('[data-building-name]')).toHaveText('src/packing');
      await serve(shrink);
      await expect(header(page)).toContainText('Live revision', { timeout: 20_000 });
      await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(shrink), { timeout: 20_000 });
      await expect(page.locator(`[data-map-canvas] [data-building="${quality.id}"]`)).toHaveCount(0);
      await expect(panel.locator('[data-building-name]')).toHaveText('src/packing');
      await shot('shrink');
      await noSideScroll(page, `shrink at ${viewport.width}`);

      // A release without a graph: the header names it pending; the map, zoom and selection stay.
      await serve(pending);
      await expect(header(page)).toContainText('Update pending · showing previous revision', { timeout: 20_000 });
      await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(shrink), { timeout: 20_000 });
      await expect(page.locator('[data-map-rev-pending]')).toHaveText(short(pending), { timeout: 20_000 });
      await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'district');
      await expect(panel.locator('[data-building-name]')).toHaveText('src/packing');

      // Rolled back to districts: the older graph returns (quality is back), zoom and selection kept.
      await serve(districts);
      await expect(header(page)).toContainText('Rolled back · showing earlier revision', { timeout: 20_000 });
      await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(districts), { timeout: 20_000 });
      await expect(page.locator('[data-map-rev-rolled-back]')).toHaveText(short(pending), { timeout: 20_000 });
      await expect(page.locator(`[data-map-canvas] [data-building="${quality.id}"]`)).toHaveCount(1);
      await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'district');
      await expect(panel.locator('[data-building-name]')).toHaveText('src/packing');

      // The factory building: station counts from the Work snapshot, and its items listed.
      await page.getByRole('button', { name: 'Whole base' }).click();
      const factory = page.locator('[data-factory="true"]');
      await factory.click();
      const line = page.locator('[data-map-panel="factory"]');
      // Over five rows: five shown and a count that expands to all six.
      const readyItems = line.locator('[data-station="Ready"] li');
      await expect(readyItems).toHaveCount(5);
      await line.locator('[data-station="Ready"]').getByRole('button', { name: 'Show 1 more' }).click();
      await expect(readyItems).toHaveCount(6);
      for (const [station, count, item] of [['Ready', 6, ready], ['Build', 1, building], ['Review', 1, reviewing], ['Merge', 0], ['Gate', 0], ['Live', 0]] as const) {
        await expect(factory.locator(`[data-station-count="${station}"]`)).toHaveText(`${station} ${count}`);
        await expect(line.locator(`[data-station="${station}"] > [data-count]`)).toHaveText(String(count));
        if (item) await expect(line.locator(`[data-station="${station}"]`)).toContainText(item.key);
      }

      // A Work item's Map row opens the map at the item's building.
      await line.getByRole('button', { name: new RegExp(ready.key) }).click();
      await page.locator('[data-open-map]').click();
      await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'district', { timeout: VERIFY_TIMEOUT_MS });
      await expect(panel.locator('[data-building-name]')).toHaveText('src/packing');

      // A viewer reaches Map as they reach Delivery.
      await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
      await signIn(page, '#map', 'test-viewer');
      await expect(header(page)).toContainText('Rolled back · showing earlier revision', { timeout: VERIFY_TIMEOUT_MS });
      await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(districts), { timeout: VERIFY_TIMEOUT_MS });
      await expect(page.locator('[data-map-rev-rolled-back]')).toHaveText(short(pending), { timeout: VERIFY_TIMEOUT_MS });
      await expect(destination(page, 'Delivery')).toHaveCount(1);
      await expect(destination(page, 'Map')).toHaveAttribute('aria-current', 'page');
    } finally {
      restoreEnv();
      await plane.close();
    }
  });
}

test('e2e:ui-architecture — a Map link to a building or district whose id carries : or / opens that id', () => {
  for (const id of ['external:node:fs', 'external:@scope/pkg']) {
    expect(mapFocus(mapHash({ kind: 'campus' }, { kind: 'building', id }))).toEqual({ zoom: { kind: 'campus' }, selection: { kind: 'building', id } });
    expect(mapFocus(mapHash({ kind: 'district', id }, null))).toEqual({ zoom: { kind: 'district', id }, selection: null });
  }
});

// GY-4979 AC-2, on the same Map over a real plane and checkout (pipeline-world): an item claimed with
// no observed files, no worktree diff and no planned files waits in the lobby with its key and the
// reason; a reviewer session on a submitted head stands at the head's building; a Builder arriving
// while a building is selected in its district moves no building and keeps the selection and the zoom.
const grace = account('worker-grace', 'Grace Hopper'), edsger = account('worker-edsger', 'Edsger Dijkstra');
/** One 5 s map poll, plus a read that began before the change landed. */
const onePoll = { timeout: 10_000 };
const tile = (page: Page, name: string) => page.locator(`[data-map-canvas] [data-name="${name}"]`);
const anchors = (page: Page) => page.locator('[data-map-canvas] [data-building] rect.map-footprint').evaluateAll(nodes => nodes.map(node => { const { x, y, width, height } = node.getBoundingClientRect(); return { id: node.parentElement!.getAttribute('data-building'), x, y, width, height }; }));

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }] as const) {
  test(`e2e:ui-architecture — the lobby names an unplaced item and why, a reviewer stands at the head's building, and a figure moves no building, selection or zoom, at ${viewport.width} px`, async ({ page, context }) => {
    test.setTimeout(150_000);
    await page.setViewportSize(viewport);
    const map = await architectureWorld(context, `ui-architecture-agents-${viewport.width}`);
    const { world } = map;
    try {
      const waiting = await map.unplaced('Rename the lease reader', edsger);
      // Six items in the lobby so the list shows five and a count that expands.
      for (const title of ['Rename the lease writer', 'Rename the lease timer', 'Rename the lease index', 'Rename the lease cache', 'Rename the lease guard']) {
        await map.unplaced(title, edsger);
      }
      const reviewed = await world.submit('Server answers the lease page', { 'src/server/a.ts': source('page') });
      await map.reviewing(reviewed);
      const next = await world.submit('Store keeps a second lease', { 'src/store/d.ts': source('second') });

      await map.signIn(page);
      // The lobby: five shown, expanding to all six; the key and the reason.
      const lobby = page.getByRole('region', { name: 'Lobby' });
      await expect(lobby.locator('[data-lobby]')).toHaveCount(5, { timeout: 15_000 });
      await lobby.getByRole('button', { name: 'Show 1 more' }).click();
      await expect(lobby.locator('[data-lobby]')).toHaveCount(6);
      await expect(lobby.locator(`[data-lobby="${waiting.key}"]`)).toContainText(`${waiting.key} Builder Edsger Dijkstra: No files observed: it has not registered a worktree yet`, { timeout: 15_000 });
      await expect(page.locator(`[data-figure="${waiting.key}"]`)).toHaveCount(0);

      // Select a building, which zooms into its district; the reviewer of the submitted head stands at its building.
      await map.open(page, 'src/store');
      await expect(tile(page, 'src/server').locator(`[data-figure="${reviewed.key}"]`)).toContainText('Reviewer reviewer', onePoll);
      const panel = page.locator('[data-map-panel="building"]');
      const selected = await panel.getAttribute('data-building');
      await expect(panel).toContainText('Nobody is changing it now.');
      const before = await anchors(page);
      expect(before.length).toBeGreaterThanOrEqual(3);

      // A Builder arrives on the selected building: no anchor moves, the selection and the zoom hold.
      await map.reworkedBy(next, grace);
      await expect(tile(page, 'src/store').locator(`[data-figure="${next.key}"]`)).toContainText('Builder Grace Hopper', onePoll);
      expect(await anchors(page), 'no building moved or changed size').toEqual(before);
      await expect(panel).toHaveAttribute('data-building', selected!);
      await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'district');
      await expect(panel.locator(`[data-working="${next.key}"]`)).toContainText('Builder Grace Hopper');

      await noSideScroll(page, `agents at ${viewport.width}`);
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: `${shots}/agents-${viewport.width}.png`, fullPage: true });
    } finally { await map.close(); }
  });
}

// GY-5166: on the live install the Map sat on 'Reading the map…' for good: each read of the map and of who is working loaded
// every stored graph of the last 1000 merges in full to pick one, and every 5 seconds it asked two more reads while the last
// pair still waited, so the reads queued behind the first buried the control plane; nothing said the Map was waiting.
// Over this repository's own graph (real-sized) at 1280 px: the Map draws within 10 s with its Builder, Reviewer and Producer,
// and a building's Working here list over five rows grows and shrinks; one read is asked at a time; a slow answer still draws;
// a read with no answer and a failed read each show in the header, again on a second failed read, and the Map draws again once
// the reads answer; the same lines at 390 px wrap inside the page.
test('e2e:ui-architecture — GY-5166: the real repository\'s graph draws within 10 s with Builder, Reviewer and Producer; one read is asked at a time, a slow answer still draws, and a read with no answer or a failure shows in the header at 1280 px', async ({ page, context }) => {
  // It waits out a 60 s unanswered read and stores 1001 graphs; a loaded test machine needs more than the usual 300 s.
  test.setTimeout(600_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const real = await extractArchitecture({ repo: process.cwd(), revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() });
  expect(real.components.length, 'a real-sized graph').toBeGreaterThanOrEqual(30);
  const store = real.components.find(component => component.paths.includes('src/store'))!;
  // As on the live install, the loop has posted a graph after each of the last 1000 merges to main.
  const map = await architectureWorld(context, 'ui-architecture-real-size', real, 1000);
  const { world } = map;
  // GY-5395: nobody renews these claims, as the loop would; the last Working here check runs minutes after them, so each
  // lease outlasts the test's whole budget rather than the engine's 120 s, which lapsed the earliest Builders under load.
  world.engine.leaseSeconds = 3600;
  // GY-5741: these counters outlive the reloads below, and the page being left asks one more read on its 5 s poll before the
  // reload takes it. Counted, that made a slow read look like two and started the wait for the header before the page
  // reloaded to had asked anything, so on a loaded host the line was still not there when its wait gave out. The document
  // the reload serves starts the count again, so a counter holds the reads of the page now shown.
  /** The page's reads of one /api path since the page's document was last served: how many, and a wait for the first. */
  const reads = (path: string) => {
    let count = 0, firstAt = 0;
    const listener = (request: { url(): string }) => { if (new URL(request.url()).pathname === path) { count++; firstAt ||= Date.now(); } };
    const served = (response: Response) => { if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) { count = 0; firstAt = 0; } };
    page.on('request', listener);
    page.on('response', served);
    return { count: () => count, firstAt: () => firstAt, arrived: () => expect.poll(() => firstAt, { timeout: 15_000 }).toBeGreaterThan(0), off: () => { page.off('request', listener); page.off('response', served); } };
  };
  /** A busy control plane: the read is answered only after `ms`. */
  const delayed = (ms: number) => async (route: Route) => { await new Promise(resolve => setTimeout(resolve, ms)); await route.fallback().catch(() => {}); };
  /** A refused read: the control plane's own error, as its routes answer. */
  const refusing = (error: string) => (route: Route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error }) });
  /** A read that is never answered. */
  const hung = () => { /* never fulfilled */ };
  const slowLabel = 'The control plane has not answered in 10 seconds; it keeps waiting.';
  // GY-5741: the page says so 10 s after its own read began, and a loaded host runs that timer late, so each wait for the
  // line allows 20 s; the answer that draws still comes first, or the line never shows and the wait fails.
  const slowWait = { timeout: 20_000 };
  const whoUnread = 'Who is working could not be read (The fleet is closed); it retries every 5 seconds.';
  /** The page's line for who is working while it is being read, or could not be read. */
  const whoNote = page.locator('[data-map-who]');
  const givenUp = 'The map could not be read (no answer in 60 seconds); it retries every 5 seconds.';
  /** The Map's drawn header over this graph names its districts. */
  const drawnLabel = 'district';
  try {
    const reviewed = await world.submit('Server answers the lease page', { 'src/server/a.ts': source('page') });
    await map.reviewing(reviewed);
    const proved = await world.submit('Merge writer keeps the lease', { 'src/merge-writer/a.ts': source('keep') });
    await map.producing(proved);
    const built = await world.submit('Store keeps a second lease', { 'src/store/d.ts': source('second') });
    await map.reworkedBy(built, grace);
    // Six more Builders at src/store: seven at work on one building.
    for (const [at, name] of ['Ada Lovelace', 'Alan Turing', 'Barbara Liskov', 'Radia Perlman', 'Ken Thompson', 'Margaret Hamilton'].entries()) {
      await map.reworkedBy(await world.submit(`Store keeps lease ${at}`, { [`src/store/lease-${at}.ts`]: source(`lease${at}`) }), account(`worker-list-${at}`, name));
    }

    // The real-sized graph is read, laid out and drawn within 10 s of the Map's first read, with who is working on it.
    const opening = reads('/api/architecture');
    await map.signIn(page);
    const drawn = Date.now();
    await expect(header(page)).not.toHaveText('Reading the map…');
    await expect(header(page)).not.toContainText('could not be read');
    expect(drawn - opening.firstAt(), 'the Map leaves Reading the map… within 10 s of its first read').toBeLessThan(10_000);
    await map.open(page, store.name);
    await expect(page.locator(`[data-figure="${built.key}"]`)).toContainText('Builder Grace Hopper', onePoll);
    await expect(page.locator(`[data-figure="${reviewed.key}"]`)).toContainText('Reviewer reviewer', onePoll);
    await expect(page.locator(`[data-figure="${proved.key}"]`)).toContainText('Producer producer', onePoll);
    await noSideScroll(page, 'real-sized map at 1280');
    // Its Working here list starts at five rows, Show 2 more reveals all seven, and Show fewer restores five.
    await checkBuilderList(page.locator('[data-map-panel="building"] section[aria-label="Working here"]'), '[data-working]', 7);
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: `${shots}/real-size-1280.png`, fullPage: true });
    opening.off();

    // A busy control plane answers after 14 s: the header says so at 10 s and is never a loading line, no second read is
    // asked behind the first, and the slow answer still draws.
    const slow = delayed(14_000), slowReads = reads('/api/architecture');
    await context.route('**/api/architecture', slow);
    await page.reload();
    await slowReads.arrived();
    await expect(header(page)).toHaveText(slowLabel, slowWait);
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: `${shots}/slow-read-1280.png`, fullPage: true });
    await page.waitForTimeout(1_500);
    expect(slowReads.count(), 'no read is asked behind one still waiting').toBe(1);
    await expect(header(page)).toContainText(drawnLabel, { timeout: 10_000 });
    await context.unroute('**/api/architecture', slow);
    slowReads.off();

    // The read is never answered: the header says so at 10 s, one read is asked, and at 60 s it is given up as failed.
    // Opened again, the Map reads afresh and draws.
    const never = reads('/api/architecture');
    await context.route('**/api/architecture', hung);
    await page.reload();
    await never.arrived();
    await expect(header(page)).toHaveText(slowLabel, slowWait);
    await page.waitForTimeout(1_500);
    expect(never.count(), 'no read is asked behind one that was never answered').toBe(1);
    await expect(header(page)).toHaveText(givenUp, { timeout: 60_000 });
    await context.unroute('**/api/architecture', hung);
    await page.reload();
    await expect(header(page)).toContainText(drawnLabel, { timeout: 15_000 });
    await expect(header(page)).not.toContainText('could not be read');
    never.off();

    // The read fails: the header shows the control plane's own error, again on a second refused read, and the Map draws again
    // once the read answers.
    const refuseMap = refusing('The map store is closed'), refused = reads('/api/architecture');
    const refusedLabel = 'The map could not be read (The map store is closed); it retries every 5 seconds.';
    await context.route('**/api/architecture', refuseMap);
    await page.reload();
    await refused.arrived();
    await expect(header(page)).toHaveText(refusedLabel, { timeout: 15_000 });
    await expect.poll(() => refused.count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    await expect(header(page)).toHaveText(refusedLabel);
    await context.unroute('**/api/architecture', refuseMap);
    await expect(header(page)).toContainText(drawnLabel, { timeout: 15_000 });
    await expect(header(page)).not.toContainText('could not be read');
    refused.off();

    // Who is working cannot be read: the page says so under its drawn base. At 1280 px first, then at 390 px, where a
    // building's card names nobody rather than claiming nobody is working and its Working here list returns.
    const refuseWho = refusing('The fleet is closed');
    await context.route('**/api/architecture/overlays', refuseWho);
    await page.reload();
    await expect(whoNote).toHaveText(whoUnread, { timeout: 15_000 });
    await expect(header(page)).toContainText(drawnLabel);
    await expect(header(page)).not.toContainText('could not be read');
    await page.screenshot({ path: `${shots}/overlays-unread-1280.png`, fullPage: true });
    await context.unroute('**/api/architecture/overlays', refuseWho);

    // The same lines at 390 px wrap inside the page, with nothing scrolled sideways.
    await page.setViewportSize({ width: 390, height: 844 });
    await context.route('**/api/architecture', refuseMap);
    await page.reload();
    await expect(header(page)).toHaveText(refusedLabel, { timeout: 15_000 });
    await noSideScroll(page, 'a refused read at 390');
    await context.unroute('**/api/architecture', refuseMap);
    await expect(header(page)).toContainText(drawnLabel, { timeout: 15_000 });
    const late = delayed(14_000);
    await context.route('**/api/architecture', late);
    await page.reload();
    await expect(header(page)).toHaveText(slowLabel, slowWait);
    await noSideScroll(page, 'a slow read at 390');
    await page.screenshot({ path: `${shots}/slow-read-390.png`, fullPage: true });
    await context.unroute('**/api/architecture', late);
    await expect(header(page)).toContainText(drawnLabel, { timeout: 15_000 });
    await context.route('**/api/architecture/overlays', refuseWho);
    await page.reload();
    await expect(whoNote).toHaveText(whoUnread, { timeout: 15_000 });
    await expect(header(page)).toContainText(drawnLabel);
    await expect(header(page)).not.toContainText('could not be read');
    await noSideScroll(page, 'who is working unreadable at 390');
    await map.open(page, store.name);
    await expect(page.locator('[data-map-panel="building"] [data-building-name]')).toHaveText(store.name);
    await expect(page.locator('[data-map-panel="building"] section[aria-label="Working here"]')).toHaveCount(0);
    await expect(page.locator('[data-map-panel="building"]')).not.toContainText('Nobody is changing it now.');
    await noSideScroll(page, 'a building card with who is working unreadable at 390');
    await page.screenshot({ path: `${shots}/overlays-unread-390.png`, fullPage: true });
    await context.unroute('**/api/architecture/overlays', refuseWho);
    await expect(whoNote).toHaveCount(0, { timeout: 15_000 });
    await checkBuilderList(page.locator('[data-map-panel="building"] section[aria-label="Working here"]'), '[data-working]', 7);
  } finally { await map.close(); }
});
