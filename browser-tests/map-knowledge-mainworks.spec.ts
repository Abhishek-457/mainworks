import { test, expect, type Locator, type Page } from '@playwright/test';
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
import { buildTown, largestModuleLines, shapeOf } from '../web/pages/map-town';
import type { ArchitectureReply } from '../web/pages/map';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';
import { withoutWebGL } from './map-scene';
import { checkBuilderList } from './builder-ui-preflight';

// e2e:map-knowledge-mainworks — GY-5109 AC-2. On this repository's served revision: the candidate
// checkout's HEAD, cloned without a working tree so the checkout's own state stays untouched. The loop's
// real architecture pass extracts it and posts the knowledge base, the real serve pass marks it served,
// and a real browser on Map (the built dashboard over a real control plane, in the 2D view of a browser
// without WebGL since GY-5117) shows one lot and one sign per district, every component once as a building
// with its name and size class, one road per linked pair, and every component's panel with its name, text,
// sources and links with their file:line evidence, all equal to knowledgeAt(served). Screenshots at 1280
// and 390 px, with no sideways scroll.

const repository = 'mainworks/map-knowledge';
const coordinatorToken = `map-knowledge-coordinator-${'x'.repeat(32)}`;
const adminToken = 'test-human-operator';
const shots = 'test-results/screenshots/map-knowledge-mainworks';
const short = (sha: string) => sha.slice(0, 12);

/** Everything the canvas draws, in the 2D view. */
const canvasState = (page: Page) => page.locator('[data-map-canvas]').evaluate(canvas => ({
  zoom: canvas.getAttribute('data-zoom'),
  lots: [...canvas.querySelectorAll('[data-lot]')].map(lot => lot.getAttribute('data-lot')),
  signs: [...canvas.querySelectorAll('[data-tag="district"][data-district]')].map(sign => ({ id: sign.getAttribute('data-district'), text: sign.textContent })),
  buildings: [...canvas.querySelectorAll('g[data-building]:not([data-factory])')].map(tile => ({ id: tile.getAttribute('data-building'), name: tile.getAttribute('data-name'), district: tile.getAttribute('data-district'), size: tile.getAttribute('data-size-class'), shape: tile.getAttribute('data-shape'), lines: tile.getAttribute('data-lines') })),
  labels: [...canvas.querySelectorAll('[data-tag="building"]')].map(label => ({ id: label.getAttribute('data-tag-id'), text: label.textContent })),
  roads: [...canvas.querySelectorAll('[data-road]')].map(road => ({ road: road.getAttribute('data-road'), links: road.getAttribute('data-links'), confidence: road.getAttribute('data-confidence'), kind: road.getAttribute('class') })).sort((a, b) => (a.road ?? '').localeCompare(b.road ?? '')),
}));

/** Minimum rendered font size in CSS pixels of the text each element matching `selector` draws inside the SVG canvas. */
const minRenderedFontPx = (page: Page, selector: string) => page.locator('[data-map-canvas] svg').evaluate((svg, sel) => {
  const ctm = (svg as SVGSVGElement).getScreenCTM();
  const scale = ctm ? Math.min(Math.abs(ctm.a), Math.abs(ctm.d)) : 1;
  const sizes = [...svg.querySelectorAll(sel)].flatMap(node => node.matches('text') ? [node] : [...node.querySelectorAll('text')])
    .filter(node => node.getBoundingClientRect().width > 0).map(node => parseFloat(getComputedStyle(node).fontSize) * scale);
  return sizes.length ? Math.min(...sizes) : 0;
}, selector);

/** Everything the open building's panel states. */
const panelState = (page: Page) => page.locator('[data-map-panel="building"]').evaluate(panel => ({
  building: panel.getAttribute('data-building'),
  name: panel.querySelector('[data-building-name]')?.textContent,
  purpose: panel.querySelector('[data-responsibility]')?.textContent,
  size: panel.querySelector('[data-size-class]')?.getAttribute('data-size-class'),
  sizeSummary: panel.querySelector('[data-size-class]')?.textContent,
  sources: [...panel.querySelectorAll('[data-source-path]')].map(button => button.getAttribute('data-source-path')),
  links: [...panel.querySelectorAll('[data-edge]')].map(li => ({ edge: li.getAttribute('data-edge'), confidence: li.getAttribute('data-confidence'), evidence: li.querySelector('[data-evidence]')?.textContent, link: li.querySelector('[data-trace-edge]')?.textContent })),
  ruledOut: [...panel.querySelectorAll('[data-ruled-out-edge]')].map(li => ({ edge: li.getAttribute('data-ruled-out-edge'), reason: li.querySelector('[data-ruled-out-reason]')?.textContent })),
}));

/** Opens every list the panel cut to five, so the panel states all of it. */
async function expand(panel: Locator) {
  const more = panel.getByRole('button', { name: /^Show \d+ more$/ });
  for (let guard = 0; guard < 40 && await more.count(); guard++) await more.first().click();
}

const go = (page: Page, hash: string) => page.evaluate(link => { location.hash = link; }, hash);
const noSideScroll = async (page: Page, label: string) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
};

test('e2e:map-knowledge-mainworks — on this repository\'s served revision the Map\'s districts, buildings, names and link evidence equal knowledgeAt(served) for every component', async ({ page, context }) => {
  test.setTimeout(480_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  // GY-5117: the Map's 2D view, in a browser without WebGL.
  await withoutWebGL(context);
  mkdirSync(shots, { recursive: true });
  const shot = (name: string) => page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

  // This repository at its served revision: the candidate checkout's HEAD, in a clone that holds no working tree.
  const checkout = process.cwd();
  const scratch = await temporaryDirectory('map-knowledge-mainworks');
  const { clone, served } = await servedClone(checkout, scratch);
  expect(git(clone, 'rev-parse', 'HEAD')).toBe(served);

  // The loop's architecture pass extracts the revision and posts the knowledge base to a real control plane, as it does after every merge.
  const restoreRoot = pointRepositoryRoot(clone);
  const plane = await openLivePlane(context, `map_knowledge_mainworks_${Date.now()}`, { repository, gitRunner: 'default', principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
  ] });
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

    // The real serve pass marks the revision served; the control plane then answers its knowledge base.
    await servingFixture(clone)(served);
    const reply = await read<ArchitectureReply>('architecture');
    expect([reply.served, reply.shown, reply.pending, reply.rolledBackFrom]).toEqual([served, served, null, null]);
    expect(reply).not.toHaveProperty('graph');
    expect(reply).not.toHaveProperty('view');
    const rulings = (await read<{ rulings: Ruling[] }>('architecture/rulings')).rulings;
    const asks = (await read<{ asks: AskView[] }>('investigator-asks')).asks;
    const knowledge: Knowledge = knowledgeAt(document, rulings, asks);
    expect(reply.knowledge).toEqual(knowledge);
    expect(knowledge.components.length).toBeGreaterThan(30);

    // The layout the page computes from the same knowledge base: where each district and building stands.
    const layout = layoutArchitecture(knowledge, null, { seed: repository });
    const nameOf = (id: string) => knowledge.components.find(component => component.id === id)!.name;
    const districts = [...new Set(knowledge.components.map(component => component.district))].filter(id => id !== 'external').sort();
    expect(districts.length).toBeGreaterThan(5);

    await signInWithLink(page, plane.url, 'map');
    await expect(page.locator('[data-map-page]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    const internalCount = knowledge.components.filter(component => component.kind !== 'external').length;
    await expect(page.locator('[data-map-header]')).toHaveText(`Live revision · ${districts.length} districts · ${internalCount} buildings`, { timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(served));

    // The whole base: one lot and one sign per district of the knowledge base, external packages' included.
    await expect(page.locator('[data-map-canvas][data-view="2d"]')).toBeVisible();
    const campus = await canvasState(page);
    expect(campus.zoom).toBe('campus');
    expect(campus.lots).toEqual(layout.districts.map(entry => entry.id));
    expect(campus.signs).toEqual(layout.districts.map(entry => ({ id: entry.id, text: entry.label })));
    expect(layout.districts.some(entry => ['Dockerfile', 'compose.yaml', 'package.json'].includes(entry.id))).toBe(false);
    expect(await minRenderedFontPx(page, '[data-tag="district"]'), 'district signs at 1280').toBeGreaterThanOrEqual(11);
    await shot('base-1280');
    await noSideScroll(page, 'the base at 1280');

    // Every component once as a building, in its district, named and sized as the knowledge base and the layout state it.
    const sorted = <T,>(entries: T[]) => [...entries].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
    const largest = largestModuleLines(knowledge);
    expect(sorted(campus.buildings)).toEqual(sorted(layout.placements.map(placed => {
      const component = knowledge.components.find(entry => entry.id === placed.id)!;
      return { id: component.id, name: component.name, district: component.district, size: placed.size_class, shape: shapeOf(component, largest), lines: String(component.size.lines) };
    })));
    expect(sorted(campus.labels)).toEqual(sorted(knowledge.components.map(component => ({ id: component.id, text: component.name.split('/').pop()! }))));
    // Each building stands where the layout engine's district and slot put it.
    const town = buildTown(knowledge, layout);
    const places = await page.locator('[data-map-canvas] g[data-building]:not([data-factory])').evaluateAll(nodes => nodes.map(node => [node.getAttribute('data-building'), Number(node.getAttribute('data-x')), Number(node.getAttribute('data-z'))]));
    expect(sorted(places)).toEqual(sorted(town.buildings.map(entry => [entry.id, entry.x, entry.z])));
    // Links are roads: one per pair of buildings, carrying the knowledge base's links with their confidence.
    const pairs = new Map<string, { road: string; links: number; confidence: string }>();
    for (const link of knowledge.edges) {
      const key = [link.from, link.to].sort().join('->');
      const road = pairs.get(key) ?? { road: key, links: 0, confidence: link.confidence };
      road.links += 1;
      if (link.confidence === 'inferred') road.confidence = 'inferred';
      pairs.set(key, road);
    }
    expect(campus.roads).toEqual([...pairs.values()].map(road => ({ road: road.road, links: String(road.links), confidence: road.confidence, kind: road.confidence === 'inferred' ? 'map-road map-road-inferred' : 'map-road' })).sort((x, y) => x.road.localeCompare(y.road)));

    // Every component, external packages included: its panel states the knowledge base's name, text, sources and links with their evidence.
    const panel = page.locator('[data-map-panel="building"]');
    for (const component of knowledge.components) {
      await go(page, `map/building/${encodeURIComponent(component.id)}`);
      await expect(panel).toHaveAttribute('data-building', component.id);
      await expand(panel);
      const stated = await panelState(page);
      expect(stated).toEqual({
        building: component.id,
        name: component.name,
        purpose: component.purpose,
        size: layout.placements.find(entry => entry.id === component.id)!.size_class,
        sizeSummary: layout.panels.find(entry => entry.id === component.id)!.size_summary,
        sources: component.modules.length ? component.modules : component.paths,
        links: knowledge.edges.filter(link => link.from === component.id || link.to === component.id).map(link => ({
          edge: `${link.from}->${link.to}`, confidence: link.confidence,
          evidence: link.evidence[0] ? `${link.evidence[0].path}:${link.evidence[0].line}` : undefined,
          link: `${link.from === component.id ? '→' : '←'} ${nameOf(link.from === component.id ? link.to : link.from)} · ${link.kind}${link.table ? ` (${link.table})` : ''}`,
        })),
        ruledOut: knowledge.ruled_out.filter(link => link.from === component.id || link.to === component.id).map(link => ({ edge: `${link.from}->${link.to}`, reason: link.ruling.reason })),
      });
    }

    // Screenshots for the record: the merge writer's district, its building's panel, and the whole base at 390 px.
    const mergeWriter = knowledge.components.find(component => component.name === 'src/merge-writer')!;
    // Its lists over five rows: five shown, a count that names every remaining row, and Show fewer restoring five.
    await page.reload();
    await expect(page.locator('[data-map-canvas][data-view="2d"]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await go(page, `map/building/${encodeURIComponent(mergeWriter.id)}`);
    await expect(panel).toHaveAttribute('data-building', mergeWriter.id, { timeout: VERIFY_TIMEOUT_MS });
    await checkBuilderList(panel.locator('section[aria-label="Source paths"]'), '[data-source-path]', mergeWriter.modules.length);
    await checkBuilderList(panel.locator('section[aria-label="Links"]'), '[data-edge]', knowledge.edges.filter(link => link.from === mergeWriter.id || link.to === mergeWriter.id).length);
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'district');
    await expect(page.locator(`[data-map-canvas] g[data-building="${mergeWriter.id}"]`)).toBeVisible();
    await expect(page.locator(`[data-map-canvas] [data-tag="building"][data-tag-id="${mergeWriter.id}"]`)).toBeVisible();
    expect(await minRenderedFontPx(page, '[data-tag="building"]'), 'the names of the buildings around at 1280').toBeGreaterThanOrEqual(11);
    await shot('district-src-1280');
    await shot('src-merge-writer-1280');
    await noSideScroll(page, 'a building panel at 1280');

    // The same page at 390 px: a building's panel under the base, then the whole base with every sign legible, and nothing scrolls sideways.
    await page.setViewportSize({ width: 390, height: 844 });
    await noSideScroll(page, 'a building panel at 390');
    // The view refits to the new width over a frame or two; the names are measured once it has (GY-5330: it failed 1 in 3 on main when measured mid-refit).
    await expect.poll(() => minRenderedFontPx(page, '[data-tag="building"]'), { message: 'the selected building\'s name at 390', timeout: VERIFY_TIMEOUT_MS }).toBeGreaterThanOrEqual(11);
    await shot('src-merge-writer-390');
    await go(page, 'map');
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'campus');
    await expect(page.locator('[data-map-panel]')).toHaveCount(0);
    expect(await minRenderedFontPx(page, '[data-tag="district"]'), 'district signs at 390').toBeGreaterThanOrEqual(11);
    expect((await canvasState(page)).signs.map(sign => sign.id as string).sort()).toEqual(layout.districts.map(entry => entry.id).sort());
    await noSideScroll(page, 'the base at 390');
    await shot('base-390');
  } finally {
    await plane.close();
    restoreRoot();
  }
});
