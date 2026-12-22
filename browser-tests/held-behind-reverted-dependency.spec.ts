import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Principal, Work } from '../src/model';
import type { Engine } from '../src/engine';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { apiOk } from '../tests/helpers/api';
import { git, gitRepo } from '../tests/helpers/git-repo';
import { filedAndDelivered, mergeDelivered } from '../tests/helpers/merge-ledger';
import { itemObservation } from '../tests/helpers/observation-fixture';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { lifecycle } from '../tests/helpers/work-lifecycle';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';
import { seededMap } from './seeded/seed';
import { clickFactory, expectHolds, expectStationsLegible, noSideScroll, withoutWebGL } from './map-scene';

// e2e:ui-goals — GY-5459 AC-1 and AC-2. A submitted item held out of the merge queue because the item it depends on
// was reverted was on no page: the Map's line counted it at Merge and the Work row said it was merging. Over a real
// control plane and a real repository: a delivered item the batch gate reverts (the revert lands on main and the
// coordinator records it on the item's ledger, naming the re-land it filed), a head that depends on it, and a second
// item the Lead held with --until-item on the same reverted item. With nothing reverted both rows show nothing extra
// and the Map's line has six stations; once the revert is recorded each reads 'Held: GY-M was reverted; merges after
// GY-M lands again' on its Work row, its page and the Map's line, without a reload; once the re-land's merge is
// delivered the gate's hold lifts the same way.

const principals = [
  { id: 'operator', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
  { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
] as const;
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
const sentence = (key: string) => `Held: ${key} was reverted; merges after ${key} lands again`;
const go = (page: Page, hash: string) => page.evaluate(link => { location.hash = link; }, hash);
const chips = (page: Page) => page.locator('[data-factory="true"] [data-station-count]').evaluateAll(nodes =>
  Object.fromEntries(nodes.map(node => [node.getAttribute('data-station-count'), node.textContent])) as Record<string, string>);
const state = (page: Page, key: string) => page.locator(`[data-row="${key}"] [data-col="state"]`);

/** A builder takes the filed re-land, hands in its head, and the merge writer delivers its merge: the records production writes. */
async function lands(engine: Engine, item: Work, merge: string, head: string, base: string): Promise<Work> {
  let current = await engine.execute(worker, 'claim', item.id, {}, randomUUID());
  const key = current.key.toLowerCase();
  current = await engine.execute(worker, 'workspace', current.id, { epoch: current.epoch, host: 'machine-a', path: `/tmp/${key}/${current.id}`, branch: `mainworks/${key}-${current.epoch}` }, randomUUID());
  current = await engine.execute(worker, 'submit', current.id, { epoch: current.epoch, pr: Number(current.key.slice(3)) }, randomUUID());
  current = await engine.observe(current.id, current.revision, itemObservation(current, head, base, { source: 'control-plane', files: ['src/a.ts'],
    scopeFiles: [{ path: 'src/a.ts', status: 'modified' as const, sha: null, additions: 1, deletions: 0, binary: false }] }));
  return mergeDelivered(engine, current, merge);
}

test('e2e:ui-goals — GY-5459: a submitted item held out of the merge queue behind a reverted dependency reads Held on its Work row, its page and the Map\'s line until that dependency lands again', async ({ page, context }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  // The 2D view carries this case, as it does the other Map cases: its factory board is the page's own.
  await withoutWebGL(context);
  await page.addInitScript(() => { (window as unknown as { loads: number }).loads = ((window as unknown as { loads?: number }).loads ?? 0) + 1; });
  const loads = () => page.evaluate(() => (window as unknown as { loads: number }).loads as number);

  const directory = await temporaryDirectory('ui-goals-held-reland');
  const world = await gitRepo({ root: join(directory, 'checkout'), origin: true, files: { 'README.md': 'base\n', 'src/a.ts': 'base\n' } });
  /** Lands `files` on main as its own commit, as the merge writer pushes one. */
  const land = async (message: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(world.root, path)), { recursive: true }); await writeFile(join(world.root, path), text); }
    git(world.root, 'add', '-A'); git(world.root, 'commit', '-qm', message, '--allow-empty'); git(world.root, 'push', '-q', 'origin', 'main');
    return git(world.root, 'rev-parse', 'HEAD');
  };
  const map = await seededMap();
  const plane = await openLivePlane(context, `ui_goals_held_reland_${Date.now()}`, { repository: 'owner/project', principals: principals as never, gitRunner: gitRunnerFor(world.root) });
  const { engine, url } = plane;
  // The Map's knowledge base is the seeded one, so the base is there to draw; every other read is the control plane's own.
  await page.route(/\/api\/architecture(\/overlays)?(\?.*)?$/, route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/overlays') ? map.overlays : map.architecture }));
  const aMerge = await land('Merge GY-1: Map the checkout route', { 'src/a.ts': 'shipped\n' });
  const a = await filedAndDelivered(engine, operator, worker, { type: 'chore', title: 'Map the checkout route', criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:works', 'e2e:fixture'] }] }, aMerge);
  const b = await lifecycle(engine, operator, { type: 'chore', title: 'Show the delivery date on each order', dependencies: [a.id], criteria: [{ id: 'AC-1', text: 'The date shows', proofs: ['e2e:case-b'] }] }, { claim: worker, submit: {} });
  await engine.observe(b.id, b.revision, itemObservation(b, 'f'.repeat(40), aMerge, { source: 'control-plane', reviews: [{ id: 1, reviewer: 'reviewer-1', state: 'APPROVED', sha: 'f'.repeat(40), baseSha: aMerge, submittedAt: new Date().toISOString() }] }));
  const c = await lifecycle(engine, operator, { type: 'chore', title: 'Keep the invoice total visible', dependencies: [a.id], criteria: [{ id: 'AC-1', text: 'The total stays', proofs: ['e2e:case-c'] }] }, {});
  // The Lead holds the second item until the first lands again, as `lead hold GY-C --until-item GY-A` does.
  expect((await apiOk(url, 'test-human-operator', `work/${c.id}/hold`, { body: { expectedRevision: (await engine.store.workItem(c.id))!.revision, reason: `Waits for ${a.key} to land`, until: { kind: 'item', key: a.key } } })).stage).toBe('ready');

  try {
    await signInWithLink(page, url, 'work');
    await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(state(page, b.key)).toBeVisible({ timeout: 15_000 });
    // With nothing reverted both rows show nothing extra, and the Map's line has its six stations.
    await expect(state(page, b.key), 'the approved head reads its plain state').not.toContainText('Held');
    await expect(state(page, c.key), "the Lead's hold reads what it waits for").toHaveText(`Waiting for ${a.key}`);
    await expect(page.locator('main [data-hold-reason]'), 'no hold reason on Work').toHaveCount(0);
    await go(page, 'map');
    await expect(page.locator('[data-map-canvas][data-view="2d"]'), 'the Map is drawn').toBeVisible({ timeout: 15_000 });
    await expect.poll(() => chips(page), { timeout: 15_000 }).toMatchObject({ Ready: 'Ready 1', Merge: 'Merge 1' });
    expect(Object.keys(await chips(page)), 'the line has its six stations').toEqual(['Ready', 'Build', 'Review', 'Merge', 'Gate', 'Live']);
    await go(page, 'work');
    await expect(state(page, b.key)).toBeVisible();
    const before = await loads();

    // The batch gate reverts GY-A: the revert lands on main, the loop files its re-land, and the coordinator records both on the ledger.
    const revert = await land(`Revert "Merge GY-1: Map the checkout route"\n\nThis reverts commit ${aMerge}.`, { 'src/a.ts': 'base\n' });
    const reland = await lifecycle(engine, operator, { type: 'chore', title: `Re-land ${a.key}: ${a.title}`, dependencies: [a.id], criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:works', 'e2e:fixture'] }] }, {});
    const recorded = await apiOk(url, 'test-loop', `work/${a.id}/merge-record`, { body: { kind: 'serve-revert', outcome: 'reverted', serve: aMerge, mergeSha: aMerge, at: new Date().toISOString(), revertSha: revert, reason: 'e2e:case-a failed on main', reland: reland.key, failingCase: 'case-a', failingStep: null, failingReason: null } });
    expect(recorded.mergeLedger.serveReverts.at(-1)).toMatchObject({ outcome: 'reverted', reland: reland.key });

    // Both reads reach the page already open: the gate's own hold, and the Lead's hold that names the reverted item.
    await expect(state(page, b.key), "the gate's hold reaches the open page").toHaveText(sentence(a.key), { timeout: 20_000 });
    await expect(state(page, b.key).getByRole('link')).toHaveAttribute('href', `#${a.key}`);
    await expect(state(page, c.key), "the Lead's hold names the revert").toHaveText(sentence(a.key));
    await expect(page.locator('main [data-hold-reason]'), 'each held row says it once').toHaveCount(2);
    await noSideScroll(page, 'Work with two held rows');

    // Its page says the same with the same link, which opens the reverted item.
    await page.locator(`[data-row="${b.key}"] a.card-open`).click();
    const task = page.locator('article.item-page');
    await expect(task.locator('h1')).toHaveText('Show the delivery date on each order');
    await expect(task.locator('[data-task-state] .badge')).toHaveText('Held');
    await expect(task.locator('[data-task-state]')).not.toContainText('Merging');
    await expect(task.locator('[data-stuck-why]')).toHaveText(sentence(a.key));
    await expect(task.locator('[data-stuck-why]').getByRole('link')).toHaveAttribute('href', `#${a.key}`);
    await expect(task.locator('[data-stuck-next]')).toHaveText('Next: Nobody yet');
    await task.locator('[data-stuck-why]').getByRole('link').click();
    await expect(page.locator('article.item-page h1'), 'the link opens the reverted item').toHaveText('Map the checkout route', { timeout: 15_000 });

    // The Map's line counts both as held, at none of the six stations, and names why under the factory.
    await go(page, 'map');
    await expect(page.locator('[data-map-canvas][data-view="2d"]'), 'the Map is drawn').toBeVisible({ timeout: 15_000 });
    await expect.poll(() => chips(page), { timeout: 15_000 }).toMatchObject({ Merge: 'Merge 0', Held: 'Held 2' });
    await clickFactory(page);
    const heldStation = page.locator('[data-map-panel="factory"] [data-station="Held"]');
    await expect(heldStation.locator('> [data-count]')).toHaveText('2');
    for (const key of [b.key, c.key]) {
      await expect(heldStation.locator(`[data-held-item="${key}"] [data-hold-reason]`), `${key} is listed as held with its reason`).toHaveText(sentence(a.key));
      await expect(heldStation.locator(`[data-held-item="${key}"]`).getByRole('link', { name: a.key }), 'the reverted item is linked once').toHaveCount(1);
      await expect(heldStation.locator(`[data-held-item="${key}"]`).getByRole('link', { name: a.key })).toHaveAttribute('href', `#${a.key}`);
    }
    for (const station of ['Ready', 'Build', 'Review', 'Merge', 'Gate', 'Live']) await expect(page.locator(`[data-map-panel="factory"] [data-station="${station}"]`), `${station}: a held item is counted at no station`).not.toContainText(new RegExp(`${b.key}|${c.key}`));
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      // The scene refits over a frame or two after the viewport changes, so the read is held until it stands.
      await expectHolds(async () => { await expectStationsLegible(page, `the Mainworks line with two held at ${width}`, 7); await noSideScroll(page, `the Map with two held at ${width}`); }, `the Mainworks line reads its seven counts whole at ${width} px`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // GY-A lands again through its re-land: a builder hands in the head and the merge writer delivers its merge.
    const kMerge = await land(`Merge ${reland.key}: ${reland.title}`, { 'src/a.ts': 'fixed\n' });
    expect((await lands(engine, reland, kMerge, 'd'.repeat(40), revert)).stage).toBe('done');
    await go(page, 'work');
    await expect(state(page, b.key), "the gate's hold lifts on the open page").not.toContainText('Held', { timeout: 20_000 });
    await expect(state(page, c.key), "the Lead's own hold is back to what it waits for").toHaveText(`Waiting for ${a.key}`);
    await expect(page.locator('main [data-hold-reason]'), 'no hold reason is left').toHaveCount(0);
    await go(page, 'map');
    await expect(page.locator('[data-map-canvas][data-view="2d"]'), 'the Map is drawn').toBeVisible({ timeout: 15_000 });
    await expect.poll(() => chips(page), { timeout: 15_000 }).toMatchObject({ Ready: 'Ready 1', Merge: 'Merge 1' });
    expect(Object.keys(await chips(page)), 'the line is back to its six stations').toEqual(['Ready', 'Build', 'Review', 'Merge', 'Gate', 'Live']);
    expect(await loads(), 'the page was never reloaded').toBe(before);
  } finally { await page.close(); await plane.close(); }
});
