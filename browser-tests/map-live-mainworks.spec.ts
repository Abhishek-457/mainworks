import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { servedClone } from '../tests/helpers/served-clone';
import { apiOk } from '../tests/helpers/api';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { loopConfig, loopEffects, loopState } from '../tests/helpers/loop-fixture';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { lifecycle } from '../tests/helpers/work-lifecycle';
import { itemObservation } from '../tests/helpers/observation-fixture';
import { deliverThroughLedger } from '../tests/helpers/ledger-delivery';
import { gatePortsFixture } from '../tests/helpers/gate-world';
import { until } from '../tests/helpers/until';
import { runCycle } from '../src/daemon/cycle';
import { bootstrapGate, gateRecordPath, readGateRecord, runGate, writeGateRecord } from '../src/batch-gate';
import { buildingOf } from '../src/architecture/overlays';
import type { ArchitectureEffects, GraphPost, OverlayPost } from '../src/daemon/architecture-step';
import type { Principal } from '../src/model';
import type { ArchitectureReply } from '../web/pages/map';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';
import { noSideScroll, withoutWebGL } from './map-scene';

// e2e:map-live-mainworks — GY-5119 AC-1 and AC-3. On this repository's own checkout, with Builders
// holding leases on real attempt worktrees: each running Builder is a bot at the building its changed
// paths belong to (two items at one building, one at another), the item the stall detector names wears
// a red tag with its age, and the factory's stage counts equal the Work page's rows for the same
// snapshot. A merge recorded while the Map is open plays the train and names the item; once the batch
// gate verifies it and main serves it, Trace an item steps through its recorded stations — released,
// dispatched, built, reviewed, merged, verified, live — on the buildings that did each one.

const repository = 'mainworks/map-live';
const hostId = 'map-live-host';
const adminToken = 'test-human-operator';
const coordinatorToken = `map-live-coordinator-${'x'.repeat(32)}`;
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const builders: Principal[] = ['ada', 'grace', 'linus', 'mae'].map(name => ({ id: `worker-${name}`, role: 'worker', displayName: name[0]!.toUpperCase() + name.slice(1), runtime: 'claude' }));
const shots = 'test-results/screenshots/map-live-mainworks';
const hour = 3_600_000;
const go = (page: Page, hash: string) => page.evaluate(link => { location.hash = link; }, hash);

test('e2e:map-live-mainworks — Builders are bots at their buildings, a stuck item wears its age, the factory counts the Work page\'s rows, a merge plays the train, and Trace steps through a real merged item\'s stations', async ({ page, context }) => {
  test.setTimeout(600_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  // The 2D view carries this case, as it does the other Map cases that reach buildings: its buildings are SVG groups.
  await withoutWebGL(context);
  mkdirSync(shots, { recursive: true });

  // This repository at its checkout's HEAD, in a clone that holds no working tree.
  const checkout = process.cwd();
  const scratch = await temporaryDirectory('map-live-mainworks');
  const { clone, served } = await servedClone(checkout, scratch);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(scratch, 'gitconfig'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const inClone = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  // The repository's policy is read from its checkout: its mainworks.json says how a head is served for an e2e proof.
  inClone(clone, 'checkout', served, '--', 'mainworks.json');
  // The batch gate has verified the checkout's HEAD.
  await writeGateRecord(gateRecordPath(clone), bootstrapGate(repository, served));

  const restoreRoot = pointRepositoryRoot(clone);
  const plane = await openLivePlane(context, `map_live_mainworks_${Date.now()}`, {
    repository, gitRunner: 'default', configure: engine => { engine.leaseSeconds = 3600; },
    principals: [{ ...operator, token: adminToken }, { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
      ...builders.map(builder => ({ ...builder, token: `map-live-${builder.id}-${'x'.repeat(32)}` }))],
  });
  const read = async <T>(path: string): Promise<T> => (await (await fetch(`${plane.url}/api/${path}`, { headers: { Authorization: `Bearer ${adminToken}` } })).json()) as T;
  // GY-5704: a loaded host answers the deliveries read slowly. The pinned test holds every closed-deliveries read
  // MAP_LIVE_CLOSED_DELAY_MS before the plane answers, as the host did when the merge banner was missed.
  const closedDelayMs = Number(process.env.MAP_LIVE_CLOSED_DELAY_MS ?? 0);
  if (closedDelayMs) await context.route(url => url.pathname === '/api/work-snapshot' && url.searchParams.get('view') === 'closed', async route => {
    console.log(`map-live-mainworks: late closed read ${closedDelayMs} ms`);
    await new Promise(resolve => setTimeout(resolve, closedDelayMs));
    await route.fallback().catch(() => {});
  });
  const posts: GraphPost[] = [], overlayPosts: OverlayPost[] = [];
  const effects: ArchitectureEffects = {
    repo: clone, ref: served, repository, cacheDir: join(scratch, 'architecture'),
    postGraph: async body => { posts.push(structuredClone(body)); await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body }); },
    postOverlays: async body => { overlayPosts.push(structuredClone(body)); await apiOk(plane.url, coordinatorToken, 'architecture/overlays', { body }); },
  };
  const snapshot = async () => { const body = await apiOk(plane.url, coordinatorToken, 'work-snapshot?view=coordination'); return { work: body.work, now: body.now ?? new Date().toISOString() }; };
  // One serve pass for the run: it restarts the app it started when main serves the next commit.
  const serve = servingFixture(clone);
  const file = (title: string) => ({ type: 'chore', title, criteria: [{ id: 'AC-1', text: title, proofs: ['e2e:map-live-mainworks'] }] });

  try {
    // Three Builders change real attempt worktrees: two items in src/merge-writer, one in src/store.
    const building = async (builder: Principal, title: string, path: string) => {
      const item = await lifecycle(plane.engine, operator, file(title), { claim: builder });
      const space = join(scratch, `${item.key}-1`), branch = `mainworks/${item.key.toLowerCase()}-1`;
      inClone(clone, 'worktree', 'add', '-q', '-b', branch, space, served);
      await plane.engine.execute(builder, 'workspace', item.id, { epoch: item.epoch, host: hostId, path: space, branch }, randomUUID());
      mkdirSync(join(space, path, '..'), { recursive: true });
      writeFileSync(join(space, path), 'export const change = 1;\n');
      inClone(space, 'add', '-A');
      inClone(space, 'commit', '-qm', title);
      return item;
    };
    const retry = await building(builders[0]!, 'Teach the merge writer to retry pushes', 'src/merge-writer/map-live-retry.ts');
    const trial = await building(builders[1]!, 'Time each merge trial', 'src/merge-writer/map-live-trial.ts');
    const rows = await building(builders[2]!, 'Read rows in pages', 'src/store/map-live-rows.ts');
    // One released item has no files yet: it waits in the yard.
    const waiting = await lifecycle(plane.engine, operator, file('Plan the next Map pass'));

    // The loop's pass posts the knowledge base and the changed paths of this host's live worktrees.
    const config = loopConfig({ hostId });
    await runCycle(config, loopState(config), loopEffects({ snapshot, architecture: effects }), Date.now);
    await until(() => overlayPosts.some(post => post.overlays.length === 3), 'the loop pass posts the three worktrees\' changed paths', 300_000, 200);
    await serve(served);
    const reply = await read<ArchitectureReply>('architecture');
    expect(reply.shown).toBe(served);
    const knowledge = reply.knowledge!;
    const internals = knowledge.components.filter(component => component.kind !== 'external');
    const at = (path: string) => buildingOf(internals, path)!;
    const mergeWriter = at('src/merge-writer/map-live-retry.ts'), store = at('src/store/map-live-rows.ts');
    expect(knowledge.components.find(component => component.id === mergeWriter)!.name).toBe('src/merge-writer');
    expect(mergeWriter).not.toBe(store);

    // The stall detector names the src/store item: nothing has moved on it for two hours.
    const ago = (iso: string) => new Date(Date.parse(iso) - 2 * hour).toISOString();
    const { rows: [stalled] } = await plane.store.pool.query('SELECT document FROM work_items WHERE id = $1', [rows.id]);
    await plane.store.pool.query('UPDATE work_items SET document = $2 WHERE id = $1', [rows.id, JSON.stringify({ ...stalled.document,
      createdAt: ago(stalled.document.createdAt), stageEnteredAt: ago(stalled.document.stageEnteredAt), updatedAt: ago(stalled.document.updatedAt) })]);
    // Its ledger rows move back with it; the ledger refuses updates, so this test database's triggers rest on this one connection while they do.
    const client = await plane.store.pool.connect();
    try {
      await client.query("SET session_replication_role = 'replica'");
      await client.query("UPDATE events SET created_at = created_at - interval '2 hours' WHERE work_id = $1", [rows.id]);
      await client.query("SET session_replication_role = 'origin'");
    } finally { client.release(); }
    const notMoving = await read<{ notMoving: { key: string; ageMs: number }[] }>('not-moving');
    expect(notMoving.notMoving.map(row => row.key)).toEqual([rows.key]);
    expect(notMoving.notMoving[0]!.ageMs).toBeGreaterThanOrEqual(2 * hour);

    await signInWithLink(page, plane.url, 'map');
    await expect(page.locator('[data-map-page]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await go(page, `map/district/${encodeURIComponent(knowledge.components.find(component => component.id === mergeWriter)!.district)}`);
    const canvas = page.locator('[data-map-canvas][data-view="2d"]');
    const tile = (id: string) => canvas.locator(`g[data-building="${id}"]`);

    // AC-1: each running Builder is a bot at the building its changed paths belong to: two at src/merge-writer, one per item, and one at src/store.
    await expect(tile(mergeWriter).locator(`[data-figure="${retry.key}"]`)).toContainText('Builder Ada', { timeout: 20_000 });
    await expect(tile(mergeWriter).locator(`[data-figure="${trial.key}"]`)).toContainText('Builder Grace');
    await expect(tile(mergeWriter).locator('[data-figure]')).toHaveCount(2);
    await expect(tile(store).locator(`[data-figure="${rows.key}"]`)).toContainText('Builder Linus');
    await expect(canvas.locator(`[data-figure="${rows.key}"]`)).toHaveCount(1);
    // The item the stall detector names wears a red tag with its age; the others wear none.
    const tag = tile(store).locator(`[data-stuck="${rows.key}"]`);
    await expect(tag).toHaveText(new RegExp(`^${rows.key} · stuck 2h`), { timeout: 20_000 });
    expect(await tag.evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgb(229, 72, 77)');
    await expect(canvas.locator('[data-stuck]')).toHaveCount(1);
    // The yard holds the released item with no files yet.
    await expect(canvas.locator('[data-yard]')).toHaveAttribute('data-count', '1');
    // Night follows the viewer's clock.
    const night = await page.evaluate(() => { const hours = new Date().getHours(); return hours < 6 || hours >= 19; });
    await expect(page.locator('[data-map-scene]')).toHaveAttribute('data-night', night ? 'true' : 'false');
    await page.screenshot({ path: `${shots}/bots-1280.png`, fullPage: true });

    // A merge is recorded while the Map is open: the train runs to the Production depot and a banner names the item.
    const shipped = await lifecycle(plane.engine, operator, file('Show the line on the Map'), { claim: builders[3]!, workspace: { host: hostId }, submit: {} });
    const head = 'c'.repeat(40), base = served;
    await plane.engine.observe(shipped.id, shipped.revision, itemObservation(shipped, head, base, { reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }], files: ['src/merge-writer/executor.ts'] }));
    const mergeSha = inClone(clone, 'commit-tree', `${served}^{tree}`, '-p', served, '-m', `Merge ${shipped.key}: Show the line on the Map`);
    inClone(clone, 'update-ref', 'HEAD', mergeSha);
    inClone(clone, 'update-ref', 'refs/remotes/origin/main', mergeSha);
    // Its proof passes on its head, as a producer records it, so the merge writer may land it.
    const proof = 'e2e:map-live-mainworks', observed = (await plane.store.workItem(shipped.id))!;
    await plane.engine.execute({ id: 'map-live-producer', role: 'producer', proofs: [proof] }, 'evidence', shipped.id, { proof, sha: observed.candidate!.sha, baseSha: observed.candidate!.baseSha,
      policyRevision: observed.policyRevision, result: 'pass', executed: 1, skipped: 0, exercise: { behaviour: 'the Map shows the line', result: 'fail', executed: 1 } }, randomUUID());
    const merged = await deliverThroughLedger(plane.engine, shipped.id, mergeSha);
    expect(merged.stage).toBe('done');
    // GY-5704: the banner comes on the Map's closed-deliveries read after the dashboard sees the delivery, and on a loaded
    // host that read outlasts 20 s. The Map itself waits up to a minute for a read before giving up.
    await expect(page.locator(`[data-map-banner="${shipped.key}"]`)).toHaveText(`${shipped.key} merged · Show the line on the Map`, { timeout: 60_000 });
    await expect(page.locator(`[data-map-train="${shipped.key}"]`)).toHaveAttribute('data-arrived', 'true', { timeout: 15_000 });
    await expect(page.locator('[data-map-depot]')).toHaveText('Production');

    // The batch gate verifies main with the merge on it, and main serves it.
    const record = readGateRecord(gateRecordPath(clone))!;
    const outcome = await runGate(gatePortsFixture({
      fetch: async () => mergeSha,
      landings: async (from, to) => inClone(clone, 'rev-list', '--reverse', '--first-parent', `${from}..${to}`).split('\n').filter(Boolean)
        .map(sha => ({ sha, before: inClone(clone, 'rev-parse', `${sha}^`), subject: inClone(clone, 'log', '-1', '--format=%s', sha), item: sha === mergeSha ? merged : null })),
      files: async () => [], catalog: async () => ['test:check'], core: async () => ['test:check'], run: async () => [],
      checkpoint: () => writeGateRecord(gateRecordPath(clone), record),
    }), record);
    await writeGateRecord(gateRecordPath(clone), record);
    expect(outcome.outcome).toBe('verified');
    expect(record.merges).toEqual([expect.objectContaining({ sha: mergeSha, item: shipped.key, reverted: false })]);
    await serve(mergeSha);

    // AC-1: the factory's stage counts are the Work page's rows by stage for the same snapshot.
    const board = page.locator('[data-factory="true"]');
    await expect(board.locator('[data-station-count="Live"]')).toHaveText('Live 1', { timeout: 30_000 });
    const stations = Object.fromEntries(await board.locator('[data-station-count]').evaluateAll(nodes => nodes.map(node => [node.getAttribute('data-station-count'), Number(node.textContent!.split(' ').pop())])));
    expect(stations).toEqual({ Ready: 1, Build: 3, Review: 0, Merge: 0, Gate: 0, Live: 1 });
    await go(page, 'work');
    await expect(page.locator(`[data-row="${waiting.key}"]`)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator(`tr[data-row="${shipped.key}"][data-stage="done"]`)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    const byStage = async (...stages: string[]) => (await Promise.all(stages.map(stage => page.locator(`tr[data-stage="${stage}"]`).count()))).reduce((sum, count) => sum + count, 0);
    expect({ Ready: await byStage('ready'), Build: await byStage('build'), Review: await byStage('review'), Merge: await byStage('test', 'acceptance', 'merge'), shipped: await byStage('done') })
      .toEqual({ Ready: stations.Ready, Build: stations.Build, Review: stations.Review, Merge: stations.Merge, shipped: stations.Gate + stations.Live });

    // AC-3: Trace an item steps through the merged item's recorded stations on the buildings that did each.
    await go(page, 'map');
    await expect(canvas).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    const expected: [string, string][] = [
      ['released', 'yard'], ['dispatched', at('src/daemon/cycle-dispatch.ts')], ['built', mergeWriter], ['reviewed', at('src/reviewer.ts')],
      ['merged', at('src/merge-writer/executor.ts')], ['verified', at('src/batch-gate.ts')], ['live', at('src/deploy-watch.ts')],
    ];
    const button = page.locator('[data-map-trace-button]');
    await expect(button).toHaveText('Trace an item');
    for (const [index, [station, place]] of expected.entries()) {
      await button.click();
      const line = page.locator('[data-map-trace]');
      await expect(line).toHaveAttribute('data-trace-station', station);
      await expect(line).toHaveAttribute('data-map-trace', shipped.key);
      await expect(line).toHaveAttribute('data-trace-place', place);
      await expect(line).toHaveAttribute('data-trace-reached', 'true');
      await expect(line).toContainText(`Step ${index + 1} of 7: ${shipped.key} ${station} at `);
      // The view goes to the building that did the step, and its card opens.
      if (place === 'yard') await expect(page.locator('[data-map-panel="yard"]')).toBeVisible();
      else {
        await expect(page.locator(`[data-map-panel="building"][data-building="${place}"]`)).toBeVisible();
        await expect(tile(place)).toHaveClass(/selected/);
      }
      await expect(button).toHaveText(index === expected.length - 1 ? 'Finish trace' : 'Next step');
    }
    await page.screenshot({ path: `${shots}/trace-1280.png`, fullPage: true });
    await button.click();
    await expect(page.locator('[data-map-trace]')).toHaveCount(0);

    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await page.screenshot({ path: `${shots}/map-${width}.png`, fullPage: true });
      await noSideScroll(page, `the Map at ${width}`);
    }
  } finally {
    restoreRoot();
    await plane.close();
  }
});
