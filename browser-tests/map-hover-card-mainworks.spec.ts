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
import type { AskView, Ruling } from '../src/architecture/rulings';
import type { ArchitectureReply } from '../web/pages/map';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';
import { withoutWebGL } from './map-scene';

// e2e:map-hover-card-mainworks — GY-5112 AC-1. On this repository's served revision (the candidate
// checkout's HEAD, cloned without a working tree): hovering src/merge-writer on Map shows its KB
// purpose, "depends on N / used by M" and its last 3 merged GY items matching knowledgeAt(served),
// without opening the building panel.

const repository = 'mainworks/map-hover-card';
const coordinatorToken = `map-hover-coordinator-${'x'.repeat(32)}`;
const adminToken = 'test-human-operator';
const shots = 'test-results/screenshots/map-hover-card-mainworks';

const go = (page: Page, hash: string) => page.evaluate(link => { location.hash = link; }, hash);
const noSideScroll = async (page: Page, label: string) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
};

test('e2e:map-hover-card-mainworks — hovering src/merge-writer shows its KB purpose, depends on / used by counts and last 3 merged GY items matching knowledgeAt(served)', async ({ page, context }) => {
  test.setTimeout(480_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });
  // The Map's 2D view carries this case, as it does the older Map cases: its buildings are SVG groups a pointer reaches directly.
  await withoutWebGL(context);
  const shot = (name: string) => page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

  const checkout = process.cwd();
  const scratch = await temporaryDirectory('map-hover-card-mainworks');
  const { clone, served } = await servedClone(checkout, scratch);
  expect(git(clone, 'rev-parse', 'HEAD')).toBe(served);

  const restoreRoot = pointRepositoryRoot(clone);
  const plane = await openLivePlane(context, `map_hover_card_${Date.now()}`, { repository, gitRunner: 'default', principals: [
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

    await servingFixture(clone)(served);
    const reply = await read<ArchitectureReply>('architecture');
    expect([reply.served, reply.shown]).toEqual([served, served]);
    const rulings = (await read<{ rulings: Ruling[] }>('architecture/rulings')).rulings;
    const asks = (await read<{ asks: AskView[] }>('investigator-asks')).asks;
    const knowledge: Knowledge = knowledgeAt(document, rulings, asks);
    expect(reply.knowledge).toEqual(knowledge);

    const mergeWriter = knowledge.components.find(component => component.name === 'src/merge-writer')!;
    expect(mergeWriter, 'src/merge-writer exists in knowledgeAt(served)').toBeTruthy();
    const expectedDependsOn = new Set(knowledge.edges.filter(edge => edge.from === mergeWriter.id && edge.to !== mergeWriter.id).map(edge => edge.to)).size;
    const expectedUsedBy = new Set(knowledge.edges.filter(edge => edge.to === mergeWriter.id && edge.from !== mergeWriter.id).map(edge => edge.from)).size;
    const expectedRecent = mergeWriter.recent.slice(0, 3);
    expect(expectedRecent.length, 'src/merge-writer has at least 3 recent merged GY items').toBe(3);

    await signInWithLink(page, plane.url, 'map');
    await expect(page.locator('[data-map-page]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await go(page, `map/district/${encodeURIComponent(mergeWriter.district)}`);

    const building = page.locator(`[data-map-canvas] g[data-building="${mergeWriter.id}"]`);
    await expect(building).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('[data-map-panel="building"]')).toHaveCount(0);

    await building.hover();
    const card = page.locator(`[data-map-hover-card="${mergeWriter.id}"]`);
    await expect(card).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('[data-map-panel="building"]')).toHaveCount(0);

    await expect(card.locator('[data-hover-name]')).toHaveText(mergeWriter.name);
    await expect(card.locator('[data-hover-purpose]')).toHaveText(mergeWriter.purpose);
    await expect(card.locator('[data-hover-links]')).toHaveText(`depends on ${expectedDependsOn} / used by ${expectedUsedBy}`);

    const recentRows = card.locator('[data-hover-recent-item]');
    await expect(recentRows).toHaveCount(3);
    for (let i = 0; i < 3; i++) {
      await expect(recentRows.nth(i)).toHaveAttribute('data-hover-recent-item', expectedRecent[i]!.key);
      await expect(recentRows.nth(i)).toContainText(expectedRecent[i]!.key);
      await expect(recentRows.nth(i)).toContainText(expectedRecent[i]!.title);
    }
    await noSideScroll(page, 'hover card at 1280');
    await shot('hover-1280');

    // Moving the pointer off the building hides the hover card.
    await page.mouse.move(0, 0);
    await expect(page.locator('[data-map-hover-card]')).toHaveCount(0);

    // Narrow viewport (390 px): hovering still shows the card without horizontal scroll.
    await page.setViewportSize({ width: 390, height: 844 });
    await building.hover();
    await expect(card).toBeVisible({ timeout: 5_000 });
    await noSideScroll(page, 'hover card at 390');
    await shot('hover-390');
  } finally {
    restoreRoot();
    await plane.close();
  }
});
