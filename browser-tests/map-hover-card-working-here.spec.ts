import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { apiOk } from '../tests/helpers/api';
import { git, gitRepo } from '../tests/helpers/git-repo';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { loopConfig, loopEffects, loopState } from '../tests/helpers/loop-fixture';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { lifecycle } from '../tests/helpers/work-lifecycle';
import { runCycle } from '../src/daemon/cycle';
import type { ArchitectureEffects } from '../src/daemon/architecture-step';
import type { Principal } from '../src/model';
import type { ArchitectureReply } from '../web/pages/map';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';
import { withoutWebGL } from './map-scene';

// e2e:map-hover-card-working-here — GY-5112 AC-2. While a Builder holds a lease on an item whose
// worktree touches a component, hovering that component on the Map names the Builder and item;
// untouched components show no active worker, and releasing the lease clears it on the next poll.

const repository = 'owner/hover-working-here';
const hostId = 'hover-worker-host';
const adminToken = 'test-human-operator';
const coordinatorToken = `hover-working-coordinator-${'x'.repeat(32)}`;
const builderToken = `hover-working-builder-${'x'.repeat(32)}`;
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const builder: Principal = { id: 'worker-ada', role: 'worker', displayName: 'Ada Lovelace', runtime: 'claude' };

const go = (page: Page, hash: string) => page.evaluate(link => { location.hash = link; }, hash);

test('e2e:map-hover-card-working-here — hovering a component touched by a Builder\'s live worktree names the Builder and item, and clears when the lease ends', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  // The Map's 2D view carries this case, as it does the older Map cases: its buildings are SVG groups a pointer reaches directly.
  await withoutWebGL(context);

  const repo = await gitRepo({
    label: 'hover-working-repo',
    files: {
      'package.json': '{"name":"hover-fixture"}\n',
      'mainworks.json': `${JSON.stringify({ e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } })}\n`,
      'src/merge-writer/push.ts': 'export function push() { return 1; }\n',
      'src/merge-writer/trial.ts': 'export function trial() { return 1; }\n',
      'src/store/rows.ts': 'export function rows() { return 1; }\n',
    },
  });
  const restoreRoot = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, `map_hover_working_${Date.now()}`, {
    repository,
    gitRunner: null,
    principals: [
      { ...operator, token: adminToken },
      { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
      { ...builder, token: builderToken },
    ],
  });
  const read = async <T>(path: string): Promise<T> => (await (await fetch(`${plane.url}/api/${path}`, { headers: { Authorization: `Bearer ${adminToken}` } })).json()) as T;
  const cacheDir = await temporaryDirectory('hover-working-cache');
  const effects: ArchitectureEffects = {
    repo: repo.root,
    ref: 'refs/heads/main',
    repository,
    cacheDir,
    postGraph: async body => { await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body }); },
    postOverlays: async body => { await apiOk(plane.url, coordinatorToken, 'architecture/overlays', { body }); },
  };
  const config = loopConfig({ hostId });
  const snapshot = async () => {
    const body = await apiOk(plane.url, coordinatorToken, 'work-snapshot?view=coordination');
    return { work: body.work, now: body.now ?? new Date().toISOString() };
  };

  try {
    // Builder claims an item and edits src/merge-writer/ in a real git worktree.
    const item = await lifecycle(
      plane.engine,
      operator,
      { type: 'chore', title: 'Teach merge writer to retry pushes', criteria: [{ id: 'AC-1', text: 'Retries pushes', proofs: ['unit:declared', 'e2e:fixture'] }] },
      { claim: builder },
    );
    const space = join(await temporaryDirectory('hover-working-tree'), `${item.key}-1`);
    const branch = `mainworks/${item.key.toLowerCase()}-1`;
    repo.git('worktree', 'add', '-q', '-b', branch, space, 'main');
    await plane.engine.execute(builder, 'workspace', item.id, { epoch: item.epoch, host: hostId, path: space, branch }, `ws-${item.id}`);
    mkdirSync(join(space, 'src/merge-writer'), { recursive: true });
    writeFileSync(join(space, 'src/merge-writer/retry.ts'), 'export function retry() { return 2; }\n');
    git(space, 'add', '-A');
    git(space, 'commit', '-qm', 'Add merge writer retry');

    // One loop cycle posts both the architecture graph and the live worktree overlays.
    await runCycle(config, loopState(config), loopEffects({ snapshot, architecture: effects }), Date.now);
    await servingFixture(repo.root)(repo.head);

    const reply = await read<ArchitectureReply>('architecture');
    const mergeWriter = reply.knowledge!.components.find(component => component.name === 'src/merge-writer')!;
    const store = reply.knowledge!.components.find(component => component.name === 'src/store')!;
    expect(mergeWriter).toBeTruthy();
    expect(store).toBeTruthy();

    await signInWithLink(page, plane.url, 'map');
    await expect(page.locator('[data-map-page]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await go(page, `map/district/${encodeURIComponent(mergeWriter.district)}`);

    const mergeWriterTile = page.locator(`[data-map-canvas] g[data-building="${mergeWriter.id}"]`);
    const storeTile = page.locator(`[data-map-canvas] g[data-building="${store.id}"]`);
    await expect(mergeWriterTile).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('[data-map-panel="building"]')).toHaveCount(0);

    // Wait for the overlays poll to place the Builder figure, then hover src/merge-writer.
    await expect(mergeWriterTile.locator(`[data-figure="${item.key}"]`)).toContainText('Builder Ada Lovelace', { timeout: 15_000 });
    await mergeWriterTile.hover();
    const card = page.locator(`[data-map-hover-card="${mergeWriter.id}"]`);
    await expect(card).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('[data-map-panel="building"]')).toHaveCount(0);
    await expect(card.locator('[data-hover-working]')).toContainText('Builder Ada Lovelace');
    await expect(card.locator('[data-hover-working]')).toContainText(item.key);
    await expect(card.locator('[data-hover-working]')).toContainText('Teach merge writer to retry pushes');

    // Hovering an untouched component shows no active worker.
    await storeTile.hover();
    const storeCard = page.locator(`[data-map-hover-card="${store.id}"]`);
    await expect(storeCard).toBeVisible({ timeout: 5_000 });
    await expect(storeCard.locator('[data-hover-working]')).toHaveCount(0);

    // Inverse action: release the Builder's lease; after the next poll, hovering src/merge-writer no longer lists the worker.
    await plane.engine.execute(builder, 'release', item.id, { epoch: item.epoch }, `rel-${item.id}`);
    await expect(mergeWriterTile.locator(`[data-figure="${item.key}"]`)).toHaveCount(0, { timeout: 10_000 });
    await mergeWriterTile.hover();
    await expect(card).toBeVisible({ timeout: 5_000 });
    await expect(card.locator('[data-hover-working]')).toHaveCount(0);
  } finally {
    restoreRoot();
    await plane.close();
  }
});
