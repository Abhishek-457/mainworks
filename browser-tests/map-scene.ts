import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test';

/**
 * GY-5117: what the Map's scene states in the DOM. The 3D view (Three.js, WebGL) and the 2D view
 * (SVG, no WebGL) draw the same town from the same knowledge base and answer the same attributes,
 * so a case reads either the same way.
 */

export interface SceneBuilding {
  id: string; name: string; district: string; shape: string; lines: number;
  width: number; depth: number; height: number; x: number; z: number; selected: boolean;
}
export interface SceneState {
  view: string | null; zoom: string | null; near: boolean; camera: number[];
  districts: { id: string; text: string }[];
  buildings: SceneBuilding[];
  blocks: { district: string; count: number; text: string }[];
  factory: { stations: Record<string, string | null | undefined> } | null;
  roads: { road: string; links: number; confidence: string }[];
}

/** Everything the scene states: its districts' signs, buildings with size and shape, overflow blocks, the factory's board and the roads. */
export const sceneState = (page: Page): Promise<SceneState> => page.locator('[data-map-canvas]').evaluate(canvas => {
  const number = (node: Element, name: string) => Number(node.getAttribute(name));
  return ({
  view: canvas.getAttribute('data-view'), zoom: canvas.getAttribute('data-zoom'), near: canvas.getAttribute('data-near') === 'true',
  camera: (canvas.getAttribute('data-camera') ?? '').split(',').map(Number),
  districts: [...canvas.querySelectorAll('[data-tag="district"][data-district]')].map(node => ({ id: node.getAttribute('data-district') ?? '', text: (node.textContent ?? '').trim() })).sort((a, b) => a.id.localeCompare(b.id)),
  buildings: [...canvas.querySelectorAll('[data-building]')].filter(node => node.getAttribute('data-factory') !== 'true').map(node => ({
    id: node.getAttribute('data-building') ?? '', name: node.getAttribute('data-name') ?? '', district: node.getAttribute('data-district') ?? '', shape: node.getAttribute('data-shape') ?? '',
    lines: number(node, 'data-lines'), width: number(node, 'data-width'), depth: number(node, 'data-depth'), height: number(node, 'data-height'),
    x: number(node, 'data-x'), z: number(node, 'data-z'), selected: node.classList.contains('selected'),
  })).sort((a, b) => a.id.localeCompare(b.id)),
  blocks: [...canvas.querySelectorAll('[data-block]')].map(node => ({ district: node.getAttribute('data-block') ?? '', count: number(node, 'data-count'), text: (node.textContent ?? '').trim() })).sort((a, b) => a.district.localeCompare(b.district)),
  factory: (() => {
    const node = canvas.querySelector('[data-factory="true"]');
    return node && { stations: Object.fromEntries([...node.querySelectorAll('[data-station-count]')].map(station => [station.getAttribute('data-station-count') ?? '', station.textContent])) };
  })(),
  roads: [...canvas.querySelectorAll('[data-road]')].map(node => ({ road: node.getAttribute('data-road') ?? '', links: number(node, 'data-links'), confidence: node.getAttribute('data-confidence') ?? '' })).sort((a, b) => a.road.localeCompare(b.road)),
  });
});

export interface TagBox { kind: string; id: string; text: string; x: number; y: number; right: number; bottom: number }

/** Every label the scene shows right now: a district sign, a building name, a block, the factory or the yard. */
export const visibleTags = (page: Page): Promise<TagBox[]> => page.locator('[data-map-canvas] .map-tag').evaluateAll(nodes => nodes.flatMap(node => {
  const rect = node.getBoundingClientRect();
  if (!rect.width || !rect.height || getComputedStyle(node).visibility === 'hidden' || getComputedStyle(node).display === 'none') return [];
  return [{ kind: node.getAttribute('data-tag') ?? '', id: node.getAttribute('data-tag-id') ?? '', text: node.textContent ?? '', x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom }];
}));

/** Whether two boxes on the page share a pixel. */
export const boxesOverlap = (a: Pick<TagBox, 'x' | 'y' | 'right' | 'bottom'>, b: Pick<TagBox, 'x' | 'y' | 'right' | 'bottom'>) =>
  Math.min(a.right, b.right) - Math.max(a.x, b.x) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 0.5;

/** No two shown labels share a pixel of the page. */
export function expectTagsApart(tags: TagBox[], what: string) {
  for (let i = 0; i < tags.length; i++) for (let j = i + 1; j < tags.length; j++) {
    const a = tags[i]!, b = tags[j]!;
    expect(boxesOverlap(a, b), `${what}: the ${a.kind} label "${a.text}" overlaps the ${b.kind} label "${b.text}"`).toBe(false);
  }
}

/** The minimap's box on the page, bottom left of the scene. */
export const minimapBox = (page: Page) => page.locator('[data-map-minimap]').evaluate(node => {
  const rect = node.getBoundingClientRect();
  return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom };
});

/** No shown label — a district sign, the factory's board, a block's or the yard's, a building's name — is under the minimap (AC-4). */
export function expectTagsClearOfMinimap(tags: TagBox[], minimap: Pick<TagBox, 'x' | 'y' | 'right' | 'bottom'>, what: string) {
  for (const tag of tags) expect(boxesOverlap(tag, minimap), `${what}: the ${tag.kind} label "${tag.text}" is covered by the minimap`).toBe(false);
}

/** Every label the scene shows lies inside the view, no two overlap and none is under the minimap. */
export async function expectLabelsPlaced(page: Page, what: string): Promise<TagBox[]> {
  const [tags, minimap] = await Promise.all([visibleTags(page), minimapBox(page)]);
  expectTagsApart(tags, what);
  expectTagsClearOfMinimap(tags, minimap, what);
  for (const tag of tags) { expect(tag.x, `${what}: "${tag.text}" starts inside the view`).toBeGreaterThanOrEqual(0); expect(tag.right, `${what}: "${tag.text}" ends inside the view`).toBeLessThanOrEqual(page.viewportSize()!.width); }
  return tags;
}

/** GY-5332: the districts' signs in a view: every one shows, no two share a pixel of the page and each lies whole inside the viewport. Returns them. */
export async function expectDistrictSignsPlaced(page: Page, what: string): Promise<TagBox[]> {
  const [tags, size] = [await visibleTags(page), page.viewportSize()!];
  const signs = tags.filter(tag => tag.kind === 'district');
  expect(signs.length, `${what}: the districts are named`).toBeGreaterThan(0);
  expectTagsApart(signs, what);
  for (const sign of signs) {
    expect(sign.x, `${what}: "${sign.text}" starts inside the viewport`).toBeGreaterThanOrEqual(0);
    expect(sign.right, `${what}: "${sign.text}" ends inside the viewport`).toBeLessThanOrEqual(size.width);
    expect(sign.y, `${what}: "${sign.text}" starts inside the viewport`).toBeGreaterThanOrEqual(0);
    expect(sign.bottom, `${what}: "${sign.text}" ends inside the viewport`).toBeLessThanOrEqual(size.height);
  }
  return signs;
}

/** GY-5332: the base's shape on the page against its plan's, over the buildings shown: how much of the plan's depth-to-width the drawn depth-to-width keeps. */
export const baseShape = (page: Page): Promise<{ shown: number; plan: number; drawn: number; kept: number }> => page.locator('[data-map-canvas]').evaluate(canvas => {
  const shown = [...canvas.querySelectorAll('[data-building][data-x][data-width]')].flatMap(node => {
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height || getComputedStyle(node).display === 'none') return [];
    const x = Number(node.getAttribute('data-x')), z = Number(node.getAttribute('data-z')), width = Number(node.getAttribute('data-width')), depth = Number(node.getAttribute('data-depth'));
    return [{ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, west: x - width / 2, east: x + width / 2, north: z - depth / 2, south: z + depth / 2 }];
  });
  const across = (high: 'right' | 'bottom' | 'east' | 'south', low: 'left' | 'top' | 'west' | 'north') => Math.max(...shown.map(box => box[high])) - Math.min(...shown.map(box => box[low]));
  const plan = shown.length ? across('south', 'north') / across('east', 'west') : 0, drawn = shown.length ? across('bottom', 'top') / across('right', 'left') : 0;
  return { shown: shown.length, plan, drawn, kept: plan ? drawn / plan : 0 };
});

/**
 * GY-5332 AC-1: the base is not squashed. Its depth on the page is at least nine tenths of what its plan's
 * depth-to-width gives, so it keeps its plan's shape: seen from a camera too low, a base loses a third of its depth.
 */
export async function expectBaseKeepsPlan(page: Page, what: string): Promise<void> {
  const shape = await baseShape(page);
  expect(shape.shown, `${what}: the base's buildings are on the page`).toBeGreaterThan(0);
  expect(shape.kept, `${what}: the base is squashed, its depth ${shape.drawn.toFixed(3)} of its width against its plan's ${shape.plan.toFixed(3)}`).toBeGreaterThanOrEqual(0.9);
}

/** GY-5332: reads `check` until it holds: the scene refits over a frame or two after the viewport changes. */
export async function expectHolds(check: () => Promise<unknown>, what: string): Promise<void> {
  await expect.poll(async () => { try { await check(); return 'holds'; } catch (error) { return String(error); } }, { timeout: 10_000, message: what }).toBe('holds');
}

/** The factory's board is legible: its six station counts (seven with GY-5459's held count) each render at 10 px or more, lie apart from each other and inside the board (AC-3). */
export async function expectStationsLegible(page: Page, what: string, count = 6) {
  const board = page.locator('[data-map-canvas] [data-factory="true"]');
  const [frame, chips] = await Promise.all([
    board.evaluate(node => { const rect = node.getBoundingClientRect(); return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom }; }),
    board.locator('[data-station-count]').evaluateAll(nodes => nodes.map(node => {
      const rect = node.getBoundingClientRect(), ctm = (node as unknown as SVGGraphicsElement).getScreenCTM?.();
      return { text: node.textContent ?? '', size: parseFloat(getComputedStyle(node).fontSize) * (ctm ? Math.max(Math.abs(ctm.a), Math.abs(ctm.d)) : 1), x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom };
    })),
  ]);
  expect(chips.map(chip => chip.text), `${what}: the board carries its ${count} station counts`).toHaveLength(count);
  for (const chip of chips) {
    expect(chip.size, `${what}: "${chip.text}" renders at 10 px or more`).toBeGreaterThanOrEqual(9.9);
    expect(chip.x, `${what}: "${chip.text}" starts inside the board`).toBeGreaterThanOrEqual(frame.x);
    expect(chip.right, `${what}: "${chip.text}" ends inside the board`).toBeLessThanOrEqual(frame.right);
    expect(chip.y, `${what}: "${chip.text}" starts inside the board`).toBeGreaterThanOrEqual(frame.y);
    expect(chip.bottom, `${what}: "${chip.text}" ends inside the board`).toBeLessThanOrEqual(frame.bottom);
  }
  for (let i = 0; i < chips.length; i++) for (let j = i + 1; j < chips.length; j++) expect(boxesOverlap(chips[i]!, chips[j]!), `${what}: the station counts "${chips[i]!.text}" and "${chips[j]!.text}" overlap`).toBe(false);
}

/** In the 2D view every district's lot lies whole inside the canvas, clipped at no edge and under no minimap (AC-3). */
export async function expectLotsWhole(page: Page, what: string) {
  const [canvas, minimap, lots] = await Promise.all([
    page.locator('[data-map-canvas]').evaluate(node => { const rect = node.getBoundingClientRect(); return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom }; }),
    minimapBox(page),
    page.locator('[data-map-canvas] [data-lot] .map-zone').evaluateAll(nodes => nodes.map(node => ({ id: node.parentElement!.getAttribute('data-lot') ?? '', ...(() => { const rect = node.getBoundingClientRect(); return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom }; })() }))),
  ]);
  expect(lots.length, `${what}: the lots are drawn`).toBeGreaterThan(0);
  for (const lot of lots) {
    expect(lot.x >= canvas.x - 0.5 && lot.right <= canvas.right + 0.5 && lot.y >= canvas.y - 0.5 && lot.bottom <= canvas.bottom + 0.5, `${what}: the lot ${lot.id} is clipped at the canvas edge`).toBe(true);
    expect(boxesOverlap(lot, minimap), `${what}: the lot ${lot.id} is under the minimap`).toBe(false);
  }
}

/** Makes the context's browser one without WebGL, before any page loads: the Map then draws its 2D view (AC-3). */
export async function withoutWebGL(context: BrowserContext) {
  await context.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) { return /^webgl/.test(type) ? null : (original as (this: HTMLCanvasElement, type: string, ...rest: unknown[]) => RenderingContext | null).call(this, type, ...rest); } as typeof original;
  });
}

/**
 * GY-5293: the browser refuses the Map's first ask for WebGL (every context it asks for at once) and answers the next:
 * a browser whose 3D is not ready at that moment, as one whose GPU process is still starting is. The Map asks as it opens.
 */
export async function webglRefusedAtFirstAsk(context: BrowserContext) {
  await context.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext as (this: HTMLCanvasElement, type: string, ...rest: unknown[]) => RenderingContext | null;
    let refusing = true;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      // The asks made together are all refused; one made later is the browser's own answer.
      if (!/^webgl/.test(type) || !refusing) return original.call(this, type, ...rest);
      setTimeout(() => { refusing = false; }, 0);
      return null;
    } as typeof HTMLCanvasElement.prototype.getContext;
  });
}

/**
 * GY-5746: the page's browser refuses its asks for WebGL for the page's first `ms`, as one whose GPU process is still
 * starting on a loaded host does; every later ask is the browser's own answer. This page's alone: another page of the
 * context asks the browser itself.
 */
export async function webglRefusedFor(page: Page, ms: number) {
  await page.addInitScript((refusedFor: number) => {
    const original = HTMLCanvasElement.prototype.getContext as (this: HTMLCanvasElement, type: string, ...rest: unknown[]) => RenderingContext | null;
    const until = performance.now() + refusedFor;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      return /^webgl/.test(type) && performance.now() < until ? null : original.call(this, type, ...rest);
    } as typeof HTMLCanvasElement.prototype.getContext;
  }, ms);
}

/**
 * GY-5398: the browser refuses the 3D scene's first renderer context, as a GPU process under load does; every later
 * ask is the browser's own. The renderer's ask carries a depth attribute; the Map's availability asks do not.
 */
export async function rendererRefusedOnce(context: BrowserContext) {
  await context.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext as (this: HTMLCanvasElement, type: string, ...rest: unknown[]) => RenderingContext | null;
    let refused = false;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      const attributes = rest[0] as WebGLContextAttributes | undefined;
      if (refused || type !== 'webgl2' || attributes?.depth === undefined) return original.call(this, type, ...rest);
      refused = true;
      return null;
    } as typeof HTMLCanvasElement.prototype.getContext;
  });
}

/**
 * GY-5508: the 3D scene's code fails to load once, as a fetch dropped on a loaded host does; every later fetch is the
 * server's own answer.
 */
export async function sceneChunkFailsOnce(context: BrowserContext) {
  let failed = false;
  await context.route(/\/assets\/map-3d-[^/]*\.js(\?.*)?$/, route => {
    if (failed) return route.fallback();
    failed = true;
    return route.abort('connectionreset');
  });
}

/**
 * GY-5585: the browser fails the 3D scene's first draw, as one whose WebGL context drops under load does; every later draw
 * is the browser's own. The scene places its records before any frame is drawn, so the page stands without that frame.
 */
export async function firstDrawFails(context: BrowserContext) {
  await context.addInitScript(() => {
    let failed = false;
    for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'] as const) {
      const original = WebGL2RenderingContext.prototype[name] as (...args: unknown[]) => void;
      WebGL2RenderingContext.prototype[name] = function (this: WebGL2RenderingContext, ...args: unknown[]) {
        if (!failed) { failed = true; throw new TypeError("the 3D scene's first draw failed"); }
        return original.apply(this, args);
      } as typeof original;
    }
  });
}

/**
 * GY-5405: the browser's GPU process crashes three times, as a starved one on a loaded host is killed by its watchdog;
 * after each crash the page asks for WebGL so the browser starts a new GPU process. Chromium's defaults then refuse
 * WebGL to the page for the rest of the browser's life; every later ask is the browser's own answer.
 */
export async function gpuProcessCrashes(page: Page, times = 3) {
  const browser = await page.context().browser()!.newBrowserCDPSession();
  for (let crash = 0; crash < times; crash++) {
    await browser.send('Browser.crashGpuProcess');
    await page.evaluate(() => { document.createElement('canvas').getContext('webgl2'); });
  }
  await browser.detach();
}

/**
 * GY-5379: delays any timer scheduled with `DOUBLE_CLICK_MS` past Playwright's default 5s expect window,
 * reproducing a stalled/throttled click timer on a loaded host without loading the host or lengthening timeouts.
 */
export async function clickTimerDelayed(context: BrowserContext, doubleClickMs: number) {
  await context.addInitScript((targetMs: number) => {
    const original = window.setTimeout.bind(window);
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) =>
      original(handler, timeout === targetMs ? 6000 : timeout, ...args)) as typeof window.setTimeout;
  }, doubleClickMs);
}

/** One building in the scene, in either view. */
export const building = (page: Page, id: string): Locator => page.locator(`[data-map-canvas] [data-building="${id}"]`);

/** Waits until the thing's record has stood still inside the view for a few frames: a fly (animated where the browser does not reduce motion) has brought the view to rest. */
export async function settled(page: Page, locator: Locator) {
  const viewport = page.viewportSize()!;
  let last = 'none', still = 0;
  for (let guard = 0; guard < 300 && still < 8; guard++) {
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const box = await locator.boundingBox();
    const inside = box && box.x + box.width > 0 && box.y + box.height > 0 && box.x < viewport.width && box.y < viewport.height;
    const key = box && inside ? [box.x, box.y, box.width, box.height].map(value => Math.round(value)).join(',') : 'none';
    still = key === last ? still + 1 : 0;
    last = key;
  }
}

/** The pointer rests on the building; in 3D the scene's own pointer handling reads it off the canvas. */
export const hoverBuilding = async (page: Page, id: string) => { const target = building(page, id); await settled(page, target); await target.hover({ force: true }); };

/**
 * GY-5332: where the pointer reaches `id` in 3D, and the pointer rests there. A building's record is its whole box on
 * the screen and what stands in front of it can cover the middle of that box — the town's layout follows the served
 * revision — so the point is the first down the box's middle that hovers `id`, its top first; the middle when none does.
 */
export async function reachBuilding(page: Page, id: string): Promise<{ x: number; y: number }> {
  const target = building(page, id);
  await settled(page, target);
  const box = (await target.boundingBox())!;
  const x = box.x + box.width / 2, tooltip = page.locator('[data-map-hover-card]');
  for (const part of [0.15, 0.3, 0.45, 0.6, 0.75]) {
    const y = box.y + box.height * part;
    await page.mouse.move(x, y);
    const hovers = await expect.poll(() => tooltip.getAttribute('data-map-hover-card').catch(() => null), { timeout: 500 }).toBe(id).then(() => true, () => false);
    if (hovers) return { x, y };
  }
  const middle = { x, y: box.y + box.height / 2 };
  await page.mouse.move(middle.x, middle.y);
  return middle;
}

/** What the WebGL canvas itself has painted around the building, with every label, card and record on top of it hidden. */
export async function paintedAround(page: Page, id: string): Promise<Buffer> {
  const box = (await building(page, id).boundingBox())!;
  const viewport = page.viewportSize()!;
  const pad = 40, x = Math.max(0, box.x - pad), y = Math.max(0, box.y - pad);
  const clip = { x, y, width: Math.min(viewport.width, box.x + box.width + pad) - x, height: Math.min(viewport.height, box.y + box.height + pad) - y };
  const hide = await page.addStyleTag({ content: '[data-map-canvas] *:not(canvas){visibility:hidden!important}[data-map-canvas] canvas{visibility:visible!important}' });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const shot = await page.screenshot({ clip });
  await hide.evaluate(node => (node as Element).remove());
  return shot;
}

/** Selects the building; in 3D the click lands on the canvas under the building's record. */
export const clickBuilding = async (page: Page, id: string) => { const target = building(page, id); await settled(page, target); await target.click({ force: true }); };

/** Selects the factory: its board in 3D, its building in 2D, once either has come to rest. */
export const clickFactory = async (page: Page) => {
  const target = page.locator('[data-map-canvas] [data-factory="true"]');
  await expect(target).toBeVisible();
  await settled(page, target);
  await target.click({ force: true });
};

/** Flies to the building with a double-click, once its record has come to rest. */
export const doubleClickBuilding = async (page: Page, id: string) => { const target = building(page, id); await settled(page, target); await target.dblclick({ force: true }); };

/** Selects the yard in either view, once its record has come to rest. */
export const clickYard = async (page: Page) => { const target = page.locator('[data-map-canvas] [data-yard]'); await settled(page, target); await target.click({ force: true }); };

/** Back to the whole base, which keeps any card open. */
export const wholeBase = async (page: Page) => { await page.getByRole('button', { name: 'Whole base' }).click(); await expect.poll(async () => (await sceneState(page)).near, { timeout: 10_000 }).toBe(false); };

export const noSideScroll = async (page: Page, label: string) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
};

/** GY-5330: the roads the scene draws now (the rest are folded away until an end is hovered or selected), and the buildings it names on the whole base. */
export const shownRoads = (page: Page): Promise<string[]> => page.locator('[data-map-canvas] [data-road]:not([data-shown="false"])').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-road') ?? '').sort());
export const mainBuildings = (page: Page): Promise<string[]> => page.locator('[data-map-canvas] [data-building][data-main="true"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-building') ?? '').sort());

/** The roads the knowledge base states, one per pair of buildings: how many links it carries and whether any is inferred. */
export function expectedRoads(edges: readonly { from: string; to: string; confidence: string }[]): SceneState['roads'] {
  const roads = new Map<string, { road: string; links: number; confidence: string }>();
  for (const edge of edges) {
    const key = [edge.from, edge.to].sort().join('->');
    const road = roads.get(key) ?? { road: key, links: 0, confidence: edge.confidence };
    road.links += 1;
    if (edge.confidence === 'inferred') road.confidence = 'inferred';
    roads.set(key, road);
  }
  return [...roads.values()].sort((a, b) => a.road.localeCompare(b.road));
}

/**
 * GY-5331 / GY-5389: no OverviewBrief status card floats over the Map, and while main is red the gate alarm over the
 * scene's top left covers no part of the base. The factory's board and the yard's 'Waiting · N' (when anything waits)
 * show whole inside the scene, clear of the minimap. Returns the labels.
 */
export async function expectBaseClearOfBrief(page: Page, what: string): Promise<TagBox[]> {
  await expect(page.locator('[data-map-brief]'), `${what}: OverviewBrief is not rendered on the Map`).toHaveCount(0);
  const boxOf = (node: Element) => { const rect = node.getBoundingClientRect(); return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom }; };
  const [canvas, minimap, tags, things] = await Promise.all([
    page.locator('[data-map-canvas]').evaluate(boxOf),
    minimapBox(page),
    visibleTags(page),
    page.locator('[data-map-canvas] .map-pin, [data-map-canvas] [data-building], [data-map-canvas] [data-block], [data-map-canvas] .map-yard').evaluateAll(nodes => nodes.flatMap(node => {
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height || getComputedStyle(node).display === 'none') return [];
      const name = node.getAttribute('data-building') ?? node.getAttribute('data-block') ?? node.getAttribute('aria-label') ?? 'the yard';
      return [{ name, x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom }];
    })),
  ]);
  expect(things.length, `${what}: the base's buildings are on the page`).toBeGreaterThan(0);
  expect(tags.some(tag => tag.kind === 'factory'), `${what}: the factory's board shows`).toBe(true);
  // While main is red the gate alarm sits in the top left: it hides no part of the base.
  const alarm = page.locator('[data-map-gate-alarm]:visible');
  if (await alarm.count()) {
    const box = await alarm.evaluate(boxOf);
    for (const thing of things) expect(boxesOverlap(thing, box), `${what}: the gate alarm covers "${thing.name}"`).toBe(false);
    for (const tag of tags) expect(boxesOverlap(tag, box), `${what}: the gate alarm covers the ${tag.kind} label "${tag.text}"`).toBe(false);
  }
  for (const tag of tags.filter(entry => entry.kind === 'factory' || entry.kind === 'yard')) {
    expect(tag.x >= canvas.x && tag.right <= canvas.right && tag.y >= canvas.y && tag.bottom <= canvas.bottom, `${what}: "${tag.text}" shows whole inside the scene`).toBe(true);
    expect(boxesOverlap(tag, minimap), `${what}: "${tag.text}" is under the minimap`).toBe(false);
  }
  // The yard's sign wears an opaque badge of its own, so the yard's building behind it never washes it out.
  const yard = page.locator('[data-map-canvas] [data-tag="yard"]');
  if (await yard.count()) expect(await yard.evaluate(node => {
    const paint = node instanceof SVGElement ? getComputedStyle(node.querySelector('rect')!).fill : getComputedStyle(node).backgroundColor;
    const alpha = /rgba\(.*,\s*([\d.]+)\)$/.exec(paint)?.[1];
    return paint.startsWith('rgb') && (alpha === undefined || Number(alpha) === 1);
  }), `${what}: the yard's 'Waiting' sign has an opaque badge`).toBe(true);
  return tags;
}

/**
 * GY-5335: on a phone the Map — its scene, the Production depot at the end of the railway and the lowest of the
 * factory's station badges shown on it — sits wholly above the fixed bottom bar, not a pixel under it (GY-5362: the version label sits in the account menu).
 * `stations: false` where the view has no room for the line's board (the 2D view of a phone), as on the base before GY-5335.
 */
export async function expectMapClearOfBottomBars(page: Page, what: string, { stations = true } = {}): Promise<void> {
  const boxes = await page.evaluate(withStations => {
    const box = (node: Element) => { const r = node.getBoundingClientRect(); return { x: r.left, y: r.top, right: r.right, bottom: r.bottom }; };
    const scene = document.querySelector('[data-map-scene]');
    const depot = document.querySelector('[data-map-depot]');
    const bars = ['.main-nav'].map(selector => ({ selector, box: box(document.querySelector(selector)!) }));
    const sceneBox = scene && box(scene);
    const badges = sceneBox ? [...document.querySelectorAll('[data-map-canvas] .map-stations span')].map(box)
      .filter(b => b.right > b.x && b.y >= sceneBox.y && b.bottom <= sceneBox.bottom && b.x >= sceneBox.x && b.right <= sceneBox.right) : [];
    const lowest = badges.sort((a, b) => b.bottom - a.bottom)[0];
    return { bars, parts: [['the Map', sceneBox], ['the Production badge', depot && box(depot)], ...(withStations ? [['the lowest station badge', lowest ?? null]] : [])] as [string, { x: number; y: number; right: number; bottom: number } | null][] };
  }, stations);
  for (const [name, part] of boxes.parts) {
    expect(part, `${what}: ${name} is shown`).not.toBeNull();
    for (const bar of boxes.bars) expect(boxesOverlap(part!, bar.box), `${what}: ${name} (bottom ${Math.round(part!.bottom)}) is clear of ${bar.selector} (top ${Math.round(bar.box.y)})`).toBe(false);
  }
}
