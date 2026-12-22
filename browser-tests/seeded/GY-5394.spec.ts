import { test, expect, type Locator, type Page } from '@playwright/test';
import { NOW, boardWork, featureMapSeed, realDeliveredWork } from '../ui-board';
import { dashboardCounts } from '../../src/model/dashboard-snapshot';
import { openSignedIn } from '../signed-in';
import { checkBuilderList } from '../builder-ui-preflight';

// GY-5394 AC-1: #features' Graph mode over the realistic seed (browser-tests/ui-board.ts featureMapSeed). At 1280 and 390 px
// it draws a left-to-right tree — All features, then its pillars, then their features, then a feature's capabilities — joined by
// SVG Bezier edges that never cross; +/− opens and folds a node's children, five at most until its '+N more' node is pressed,
// so Fit view on an opened group stays readable; zoom in, zoom out, Fit view and dragging move it;
// the status chips, search and inspector are the Story Map's own; every card is one short line; the page never scrolls
// sideways; and a live update lands in the open inspector while the graph keeps its folds and its place.
const seed = featureMapSeed();
const listRows = 5;
const features = seed.pillars.flatMap(pillar => pillar.features);
const liveItem = { ...realDeliveredWork()[0], id: '00000000-0000-4000-8000-000000009997', key: 'GY-9997', title: 'Feature Map 3/3: Show live changes in the graph', goal: 'Ship checkout', slice: 'product',
  updatedAt: new Date(NOW).toISOString(), delivery: { ...realDeliveredWork()[0].delivery, mergedAt: new Date(NOW).toISOString() } };

const transform = (canvas: Locator) => canvas.evaluate(element => (element as HTMLElement).style.transform);
const scale = async (canvas: Locator) => Number(/scale\(([\d.]+)\)/.exec(await transform(canvas))![1]);

/** Every edge is a cubic Bezier from its parent's right side to its child's left side, and no two edges between the same columns cross. */
async function expectTree(page: Page, width: number, when: string) {
  const report = await page.evaluate(() => {
    const graph = document.querySelector<HTMLElement>('[aria-label="Feature graph"]')!;
    const nodes = [...graph.querySelectorAll<HTMLElement>('[data-graph-node]')];
    const edges = [...graph.querySelectorAll<SVGPathElement>('svg path')].map(path => path.getAttribute('d') ?? '');
    const problems: string[] = [];
    const parsed = edges.map(d => {
      const match = /^M ([\d.-]+) ([\d.-]+) C [\d.-]+ [\d.-]+, [\d.-]+ [\d.-]+, ([\d.-]+) ([\d.-]+)$/.exec(d);
      if (!match) problems.push(`edge ${d} is not one Bezier curve`);
      return match ? match.slice(1).map(Number) as [number, number, number, number] : [0, 0, 0, 0];
    });
    for (let i = 0; i < parsed.length; i++) for (let j = i + 1; j < parsed.length; j++) {
      const [ax1, ay1, ax2, ay2] = parsed[i]!, [bx1, by1, bx2, by2] = parsed[j]!;
      if (ax1 === bx1 && ax2 === bx2 && (ay1 - by1) * (ay2 - by2) < 0) problems.push(`edges ${edges[i]} and ${edges[j]} cross`);
    }
    const lefts = nodes.map(node => ({ kind: node.dataset.graphNode!, left: parseFloat(node.style.left) }));
    const column = (kind: string) => new Set(lefts.filter(node => node.kind === kind).map(node => node.left));
    const order = ['product', 'pillar', 'feature', 'capability'].map(column).filter(set => set.size);
    order.forEach((set, n) => { if (set.size !== 1) problems.push(`one column holds each depth, not ${set.size}`); if (n && [...set][0]! <= [...order[n - 1]!][0]!) problems.push('depths run left to right'); });
    for (const node of nodes) {
      const name = node.querySelector<HTMLElement>('.fm-node-name');
      if (node.offsetHeight > 40) problems.push(`${node.textContent} is ${node.offsetHeight} px tall, not one line`);
      if (node.offsetWidth > 240) problems.push(`${node.textContent} is ${node.offsetWidth} px wide`);
      if (name && name.offsetLeft + name.offsetWidth > node.clientWidth + 0.5) problems.push(`${node.textContent} title spills out of its card`);
    }
    return { problems, nodes: nodes.length, edges: edges.length, sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
  expect(report.sideways, `#features Graph never scrolls sideways ${when} at ${width} px`).toBeLessThanOrEqual(0);
  expect(report.problems, `#features Graph is a clean tree ${when} at ${width} px`).toEqual([]);
  expect(report.edges, `one edge per child ${when}`).toBe(report.nodes - 1);
  return report.nodes;
}

/** Whether every node sits inside the graph's box, as Fit view promises. */
const allInside = (graph: Locator) => graph.evaluate(element => {
  const frame = element.getBoundingClientRect();
  return [...element.querySelectorAll('[data-graph-node]')].every(node => {
    const box = node.getBoundingClientRect();
    return box.left >= frame.left - 0.5 && box.right <= frame.right + 0.5 && box.top >= frame.top - 0.5 && box.bottom <= frame.bottom + 0.5;
  });
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5394: the Feature Map's Graph opens, folds, zooms, pans and filters at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    let moved = false;
    const work = () => moved ? [...boardWork(), liveItem] : boardWork();
    await openSignedIn(page, { board: true, hash: '#features', routes: {
      'feature-map': () => moved ? featureMapSeed([liveItem]) : seed,
      'work-snapshot': () => ({ work: work(), jobs: [], now: new Date(NOW).toISOString(), counts: dashboardCounts(work(), NOW, NOW) }), work,
    } });
    const main = page.getByRole('main');
    await expect(main.getByRole('button', { name: 'Story Map' })).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await main.getByRole('button', { name: 'Graph', exact: true }).click();
    await expect(main.getByRole('button', { name: 'Graph', exact: true })).toHaveAttribute('aria-pressed', 'true');
    const graph = main.getByRole('region', { name: 'Feature graph' });
    const canvas = graph.locator('[data-graph-canvas]');
    const nodes = graph.locator('[data-graph-node]');
    const featureNodes = graph.locator('[data-graph-node="feature"]');

    // It opens zoomed out on the product and its pillars, fitted inside its frame.
    await expect(graph.locator('[data-graph-node="product"]')).toHaveCount(1);
    await expect(graph.locator('[data-graph-node="pillar"]')).toHaveCount(seed.pillars.length);
    await expect(featureNodes).toHaveCount(0);
    expect(await expectTree(page, viewport.width, 'on open')).toBe(1 + seed.pillars.length);
    expect(await allInside(graph), 'the opening view fits its frame').toBe(true);

    // The frame never scrolls, so a node out of view is reached the way a reader does: Fit view, then its button.
    const press = async (name: string) => { await graph.getByRole('button', { name: 'Fit view' }).click(); await graph.getByRole('button', { name, exact: true }).click(); };
    // + opens a pillar's first five features and a '+N more' node, as a Story Map column shows five; Fit view stays readable.
    const few = (pillar: { features: unknown[] }) => Math.min(listRows, pillar.features.length);
    const [first, second] = seed.pillars;
    expect(first!.features.length, 'the seed has a group larger than five').toBeGreaterThan(listRows);
    await press(`Expand ${first!.name}`);
    await expect(featureNodes).toHaveCount(listRows);
    const more = graph.getByRole('button', { name: `Show ${first!.features.length - listRows} more`, exact: true });
    await expect(more).toHaveText(`+${first!.features.length - listRows} more`);
    await graph.getByRole('button', { name: 'Fit view' }).click();
    expect(await allInside(graph), 'Fit view shows the opened group').toBe(true);
    expect(await scale(canvas), 'Fit view keeps an opened group readable').toBeGreaterThanOrEqual(viewport.width > 600 ? 1 : 0.45);
    // '+N more' shows the whole group as a clean tree, and 'Show fewer' folds back to five.
    await more.click();
    await expectTree(page, viewport.width, 'with a whole group shown');
    await graph.getByRole('button', { name: 'Show fewer', exact: true }).click();
    await checkBuilderList(graph, '[data-graph-node="feature"]', first!.features.length);
    // − folds a pillar, and the product's − folds every pillar.
    await graph.getByRole('button', { name: 'Fit view' }).click();
    const pillarNode = graph.locator('[data-graph-node="pillar"]', { hasText: second!.name });
    const still = (await pillarNode.boundingBox())!;
    await graph.getByRole('button', { name: `Expand ${second!.name}` }).click();
    const opened = (await pillarNode.boundingBox())!;
    expect([Math.round(opened.x - still.x), Math.round(opened.y - still.y)], 'a pillar stays put on screen as it opens').toEqual([0, 0]);
    await expect(featureNodes).toHaveCount(few(first!) + few(second!));
    await expectTree(page, viewport.width, 'with two pillars open');
    await press(`Collapse ${second!.name}`);
    await expect(featureNodes).toHaveCount(few(first!));
    await press('Collapse All features');
    await expect(nodes).toHaveCount(1);
    await press('Expand All features');
    await expect(featureNodes).toHaveCount(few(first!));
    for (const pillar of seed.pillars.slice(1)) await press(`Expand ${pillar.name}`);
    await expect(featureNodes).toHaveCount(seed.pillars.reduce((sum, pillar) => sum + few(pillar), 0));
    for (const pillar of seed.pillars.filter(pillar => pillar.features.length > listRows)) await press(`Show ${pillar.features.length - listRows} more`);
    await expect(featureNodes).toHaveCount(features.length);

    // A feature's + opens its capabilities.
    const checkout = features.find(feature => feature.name === 'Ship checkout')!;
    await press('Expand Ship checkout');
    await expect(graph.locator('[data-graph-node="capability"]')).toHaveCount(checkout.capabilities.length);
    const moreNodes = seed.pillars.filter(pillar => pillar.features.length > listRows).length;
    expect(await expectTree(page, viewport.width, 'with every pillar and a feature open')).toBe(1 + seed.pillars.length + features.length + moreNodes + checkout.capabilities.length);

    // Fit view shows the whole open tree; zoom in and out change the scale; dragging pans.
    await graph.getByRole('button', { name: 'Fit view' }).click();
    expect(await allInside(graph), 'Fit view shows every node').toBe(true);
    const fitted = await scale(canvas);
    await graph.getByRole('button', { name: 'Zoom in' }).click();
    expect(await scale(canvas)).toBeGreaterThan(fitted);
    await graph.getByRole('button', { name: 'Zoom out' }).click();
    await graph.getByRole('button', { name: 'Zoom out' }).click();
    expect(await scale(canvas)).toBeLessThan(fitted);
    const product = graph.locator('[data-graph-node="product"]');
    const before = (await product.boundingBox())!, frame = (await graph.boundingBox())!;
    await page.mouse.move(frame.x + 90, frame.y + 70);
    await page.mouse.down();
    await page.mouse.move(frame.x + 30, frame.y + 30, { steps: 5 });
    await page.mouse.up();
    const after = (await product.boundingBox())!;
    expect(Math.round(after.x - before.x), 'dragging pans left').toBe(-60);
    expect(Math.round(after.y - before.y), 'dragging pans up').toBe(-40);
    await expectTree(page, viewport.width, 'zoomed and panned');

    // The status chips and search are the Story Map's: they narrow the graph too.
    const building = features.filter(feature => feature.status === 'building').length;
    await main.getByRole('button', { name: /^Building/ }).click();
    await expect(featureNodes).toHaveCount(building);
    await main.getByRole('button', { name: /^All/ }).click();
    await main.getByLabel('Search features').fill('checkout');
    await expect(featureNodes).toHaveCount(1);
    await main.getByLabel('Search features').fill('');
    await expect(featureNodes).toHaveCount(features.length);

    // A feature card opens the shared inspector, and a live update lands in it while the graph keeps its folds and place.
    await graph.getByRole('button', { name: 'Fit view' }).click();
    await graph.locator('[data-graph-node="feature"]', { hasText: 'Ship checkout' }).getByRole('button', { name: /^Ship checkout/ }).click();
    const inspector = page.getByRole('complementary', { name: 'Feature details' });
    await expect(inspector.getByRole('heading', { name: 'Ship checkout' })).toBeVisible();
    const place = await transform(canvas);
    moved = true;
    await expect(inspector, 'the live change reaches the inspector').toContainText('Show live changes in the graph', { timeout: 20_000 });
    await expect(featureNodes).toHaveCount(features.length);
    await expect(graph.locator('[data-graph-node="capability"]')).toHaveCount(featureMapSeed([liveItem]).pillars.flatMap(pillar => pillar.features).find(feature => feature.name === 'Ship checkout')!.capabilities.length);
    expect(await transform(canvas), 'a live update keeps the graph where it was').toBe(place);
    await expectTree(page, viewport.width, 'after a live update');
    await inspector.getByRole('button', { name: 'Close' }).click();

    // The Story Map is one click back, and the Graph keeps its folds when reopened.
    await main.getByRole('button', { name: 'Story Map' }).click();
    await expect(graph).toHaveCount(0);
    await main.getByRole('button', { name: 'Graph', exact: true }).click();
    await expect(featureNodes).toHaveCount(features.length);
    expect(await allInside(graph), 'reopening fits the graph').toBe(true);
  });
}
