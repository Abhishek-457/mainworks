import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { deployPass, worldLoop, cycleUntil } from '../tests/helpers/pipeline-world';
import { account, architectureWorld, source } from './architecture-world';

// e2e:architecture-agent-overlay-handoff — GY-4979. A real plane over a real checkout, the dashboard in
// a real browser on Map at 1280x800, zoomed into the district that holds the three buildings:
// AC-1: a Builder whose observed files lie in one component stands at that building under the
// account's display name; one touching three stands at the largest with markers at the other two, and
// the building's panel lists all three with counts; two items on one file both carry the shared-file
// badge naming it.
// AC-3: the lease lapses and another account claims the item: within one poll the figure at the same
// building shows the new name and 'previously <name>'. The new account submits, the loop merges the
// head: the figure leaves and the building's panel lists the item under 'Changed since served' until
// a deploy serves the merge.

const ada = account('worker-ada', 'Ada Lovelace'), grace = account('worker-grace', 'Grace Hopper'), linus = account('worker-linus', 'Linus Torvalds'), edsger = account('worker-edsger', 'Edsger Dijkstra');
/** One 5 s map poll, plus a read that began before the change landed. */
const onePoll = { timeout: 10_000 };
const tile = (page: Page, name: string) => page.locator(`[data-map-canvas] [data-name="${name}"]`);
const shots = process.env.UI_REVIEW_SHOTS ? new URL('../verification/ui-review/after/', import.meta.url) : null;

test('e2e:architecture-agent-overlay-handoff — figures at their buildings, markers, counts and the shared-file badge; a hand-off shows the new name and previously; a merge moves the item under changed since served until it is served', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const map = await architectureWorld(context, 'architecture-overlay-handoff');
  const { world } = map;
  // GY-5138: BROWSER_BURST_LATE_LOAD_MS holds the page's first overlays read past 5 s, as a loaded trial host does.
  let late = Number(process.env.BROWSER_BURST_LATE_LOAD_MS ?? 0);
  if (late) await context.route('**/api/architecture/overlays', async route => {
    if (late) { console.log(`architecture-agent-overlay-handoff: late load ${late} ms`); const hold = late; late = 0; await new Promise(resolve => setTimeout(resolve, hold)); }
    await route.fallback();
  });
  try {
    // A first change merges and the deploy watch serves it, so the map has a served revision.
    const loop = worldLoop(world, { gate: false });
    const first = await world.submit('The site says hello', { 'site/index.html': '<!doctype html><title>hello</title>\n' });
    await cycleUntil(loop, 'the first change merges', async () => (await world.work()).find(item => item.id === first.id)?.stage === 'done');
    await deployPass(world);
    const three = await map.reworkedBy(await world.submit('Store, server and merge writer share a lease reader', { 'src/store/b.ts': source('lease'), 'src/store/c.ts': source('lease'), 'src/server/b.ts': source('lease'), 'src/merge-writer/b.ts': source('lease') }), grace);
    const same = await map.reworkedBy(await world.submit('Store reads leases in one query', { 'src/store/b.ts': source('query') }), linus);

    await map.signIn(page);
    await expect(page.getByRole('heading', { name: 'Map', level: 1 })).toBeVisible({ timeout: 15_000 });
    await map.open(page, 'src/store');
    // GY-5138: Ada claims last, with the map open and polling: her lease of two polls lapses on its own
    // (nobody releases it) for the hand-off below, and whatever the host's load, the next poll draws her.
    world.engine.leaseSeconds = 10;
    const one = await map.reworkedBy(await world.submit('Merge writer retries a push', { 'src/merge-writer/a.ts': source('retry') }), ada);
    world.engine.leaseSeconds = 120;
    const panel = page.locator('[data-map-panel="building"]');
    // AC-1: one component: one Builder figure there, under the display name.
    await expect(tile(page, 'src/merge-writer').locator(`[data-figure="${one.key}"]`)).toContainText('Builder Ada Lovelace', { timeout: 15_000 });
    await expect(page.locator(`[data-figure="${one.key}"]`)).toHaveCount(1);
    // AC-1: three components: the figure at the largest, markers at the other two.
    await expect(tile(page, 'src/store').locator(`[data-figure="${three.key}"]`)).toContainText('Builder Grace Hopper');
    await expect(page.locator(`[data-figure="${three.key}"]`)).toHaveCount(1);
    for (const other of ['src/server', 'src/merge-writer']) await expect(tile(page, other).locator(`[data-marker="${three.key}"]`)).toBeVisible();
    // AC-1: two items on one file: both figures carry the badge naming it.
    for (const key of [three.key, same.key]) await expect(page.locator(`[data-figure="${key}"] .contested`)).toHaveText('Shared file: src/store/b.ts');
    await expect(page.locator(`[data-figure="${one.key}"] .contested`)).toHaveCount(0);
    // AC-1: the panel lists all three with counts.
    await expect(panel.locator(`[data-working="${three.key}"]`)).toContainText('src/store 2 · src/server 1 · src/merge-writer 1');
    await expect(panel.locator(`[data-working="${same.key}"]`)).toContainText('Shared file: src/store/b.ts');
    // Adjacent buildings' canvas figure boxes stay within their slot bounds and never overlap.
    const boxes = await page.locator('[data-map-canvas] .map-figure-box').evaluateAll(nodes =>
      nodes.map(node => {
        const r = node.getBoundingClientRect();
        return { building: node.closest('[data-building]')?.getAttribute('data-building') ?? '', x: r.x, y: r.y, right: r.right, bottom: r.bottom };
      }),
    );
    expect(boxes.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!, b = boxes[j]!;
        const overlaps = a.x < b.right && a.right > b.x && a.y < b.bottom && a.bottom > b.y;
        expect(overlaps, `${a.building} and ${b.building} figure boxes overlap`).toBe(false);
      }
    }
    if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: new URL('architecture-overlays-1280.jpg', shots).pathname, fullPage: true, quality: 70 }); }

    // AC-3: Ada's lease lapses; Edsger claims the item.
    const figure = tile(page, 'src/merge-writer').locator(`[data-figure="${one.key}"]`);
    const corner = async () => { const box = (await figure.boundingBox())!; return [Math.round(box.x), Math.round(box.y)]; };
    const before = { at: await corner(), building: (await tile(page, 'src/merge-writer').boundingBox())! };
    await expect.poll(() => Date.now() > Date.parse(one.lease!.expiresAt), { timeout: 15_000 }).toBe(true);
    const handed = await map.claimedBy(one, edsger);
    await expect(figure).toContainText('Builder Edsger Dijkstra', onePoll);
    await expect(figure).toContainText('previously Ada Lovelace');
    // GY-4981 AC-2: relabelled in place: still one figure, at the same corner of the same, unmoved building.
    await expect(page.locator(`[data-figure="${one.key}"]`)).toHaveCount(1);
    expect(await corner(), 'the figure keeps its place').toEqual(before.at);
    expect(await tile(page, 'src/merge-writer').boundingBox(), 'the building does not move').toEqual(before.building);

    // AC-3: Edsger submits, a reviewer takes the head, the loop merges it.
    const submitted = await map.submittedBy(handed, edsger, { 'src/merge-writer/a.ts': source('retried') });
    await map.reviewing(submitted);
    await expect(figure).toContainText('Reviewer reviewer', onePoll);
    await map.open(page, 'src/merge-writer');
    await cycleUntil(loop, `${one.key} merges`, async () => (await world.work()).find(item => item.id === one.id)?.stage === 'done');
    await expect(page.locator(`[data-figure="${one.key}"]`)).toHaveCount(0, onePoll);
    await expect(panel.locator(`[data-changed="${one.key}"]`)).toContainText('Merge writer retries a push');
    await expect(panel.getByRole('heading', { name: 'Changed since served' })).toBeVisible();
    // Served: the deploy picks up main, which holds the merge.
    await deployPass(world);
    await expect(panel.locator(`[data-changed="${one.key}"]`)).toHaveCount(0, onePoll);
  } finally { await map.close(); }
});
