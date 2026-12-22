import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { apiOk } from '../tests/helpers/api';
import { until } from '../tests/helpers/until';
import { adminToken, coordinatorToken, cycleUntil, deployPass, pipelineWorld, worldLoop } from '../tests/helpers/pipeline-world';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import type { ArchitectureEffects, GraphPost } from '../src/daemon/architecture-step';
import type { ArchitectureDocument } from '../src/architecture/extract';
import { knowledgeAt, type Knowledge } from '../src/architecture/knowledge';
import { layoutArchitecture } from '../src/architecture/layout';
import type { AskView, Ruling } from '../src/architecture/rulings';
import type { ArchitectureReply } from '../web/pages/map';
import { proxyApi, source } from './architecture-world';

// e2e:map-knowledge-follows-merge — GY-5109 AC-3. A real control plane, a real checkout and the loop's
// own cycle (the merge writer's step, then the architecture step). A merge that adds
// src/merge-writer/retrier.ts lands; the next loop pass extracts the new tip and posts the knowledge base
// revision whose merge-writer component lists it; once the deploy watch serves the merge,
// GET /api/architecture answers that revision and the Map in a real browser shows the module.

const shots = 'test-results/screenshots/map-knowledge-follows-merge';
const short = (sha: string) => sha.slice(0, 12);

test('e2e:map-knowledge-follows-merge — after a merge adds a module to src/merge-writer, the next loop pass serves a knowledge base revision that lists it and the Map shows it', async ({ page, context }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });
  const shot = (name: string) => page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

  const world = await pipelineWorld('map-knowledge-follows-merge', {
    'src/merge-writer/push.ts': source('push'), 'src/merge-writer/trial.ts': source('trial'), 'src/store/rows.ts': source('rows'),
  });
  const repository = world.config.repository;
  // The control plane serves from the world's checkout, as a production plane serves from its managed checkout: that is where the deploy watch's record lies.
  const restoreRoot = pointRepositoryRoot(world.checkout);
  // The loop's architecture step as the daemon runs it: the base tip's ref the merge writer fetches, posted to the world's plane.
  const posts: GraphPost[] = [];
  const architecture: ArchitectureEffects = {
    repo: world.checkout, ref: 'refs/remotes/origin/main', repository, cacheDir: join(world.root, 'architecture'),
    postGraph: async body => { posts.push(structuredClone(body)); await apiOk(world.url, coordinatorToken, 'architecture/graphs', { body }); },
    postOverlays: async () => {},
  };
  const loop = worldLoop(world, { gate: false, architecture });
  const read = async <T>(path: string): Promise<T> => (await (await fetch(`${world.url}/api/${path}`, { headers: { Authorization: `Bearer ${adminToken}` } })).json()) as T;
  /** The knowledge base the control plane answers, which must be knowledgeAt of the document the loop posted for what serves. */
  const served = async (): Promise<{ reply: ArchitectureReply; knowledge: Knowledge }> => {
    const reply = await read<ArchitectureReply>('architecture');
    const document = posts.flatMap(post => 'document' in post ? [post.document] : []).find(entry => entry.revision === reply.knowledge?.revision);
    expect(document, `the loop posted the knowledge base of revision ${reply.knowledge?.revision}`).toBeDefined();
    const knowledge = knowledgeAt(document!, (await read<{ rulings: Ruling[] }>('architecture/rulings')).rulings, (await read<{ asks: AskView[] }>('investigator-asks')).asks);
    expect(reply.knowledge).toEqual(knowledge);
    return { reply, knowledge };
  };
  const module = 'src/merge-writer/retrier.ts';
  try {
    // A first change merges and the deploy watch serves it: the Map has a served revision and its knowledge base.
    const first = await world.submit('The site says hello', { 'site/index.html': '<!doctype html><title>hello</title>\n' });
    await cycleUntil(loop, 'the first change merges', async () => (await world.work()).find(item => item.id === first.id)?.stage === 'done');
    await deployPass(world);
    const before = await served();
    expect([before.reply.served, before.reply.shown, before.reply.pending]).toEqual([world.main(), world.main(), null]);
    const mergeWriter = before.knowledge.components.find(component => component.name === 'src/merge-writer')!;
    expect(mergeWriter.modules).toEqual(['src/merge-writer/push.ts', 'src/merge-writer/trial.ts']);

    // The dashboard over the plane: its reads without a token are the local viewer's.
    await proxyApi(context, world.url);
    await page.goto('/#map');
    const header = page.locator('[data-map-header]');
    await expect(header).toContainText('Live revision', { timeout: 15_000 });
    await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(before.reply.served!), { timeout: 15_000 });
    await page.locator('[data-map-canvas]').waitFor({ timeout: 15_000 });
    await page.evaluate(link => { location.hash = link; }, `map/building/${encodeURIComponent(mergeWriter.id)}`);
    const panel = page.locator('[data-map-panel="building"]');
    await expect(panel).toHaveAttribute('data-building', mergeWriter.id);
    const sources = panel.locator('[data-source-path]');
    await expect(sources).toHaveText(['src/merge-writer/push.ts', 'src/merge-writer/trial.ts']);
    const tile = page.locator(`[data-map-canvas] g[data-building="${mergeWriter.id}"]`);
    await expect(tile).toHaveAttribute('data-size-class', 'shed');
    await shot('before-the-merge-1280');

    // A merge adds the module. The loop lands it, and the pass of the cycle that landed it maps the new tip.
    const landed = await world.submit('Merge writer retries a push', { [module]: source('retrier') });
    await cycleUntil(loop, 'the merge lands', async () => (await world.work()).find(item => item.id === landed.id)?.stage === 'done');
    const merge = world.main();
    await until(() => posts.some(post => 'document' in post && post.revision === merge), `the next loop pass posts the knowledge base of the merge ${short(merge)}`, 20_000);
    const mapped = (posts.find(post => 'document' in post && post.revision === merge) as { document: ArchitectureDocument }).document;
    const listed = mapped.components.find(component => component.name === 'src/merge-writer')!.modules;
    expect(listed).toEqual(['src/merge-writer/push.ts', 'src/merge-writer/retrier.ts', 'src/merge-writer/trial.ts']);
    // The component keeps its id across the merge, so the Map's selection and place hold.
    expect(mapped.components.find(component => component.name === 'src/merge-writer')!.id).toBe(mergeWriter.id);
    // What serves has not moved yet, so the Map still shows the served revision's knowledge base.
    expect((await served()).reply.shown).toBe(before.reply.served);

    // The deploy watch serves the merge: the control plane answers the knowledge base revision that lists the module, and the Map shows it.
    await deployPass(world);
    const after = await served();
    expect([after.reply.served, after.reply.shown, after.reply.pending]).toEqual([merge, merge, null]);
    expect(after.knowledge.components.find(component => component.id === mergeWriter.id)!.modules).toContain(module);
    await expect(header).toContainText('Live revision', { timeout: 15_000 });
    await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(merge), { timeout: 15_000 });
    await expect(panel).toHaveAttribute('data-building', mergeWriter.id);
    await expect(sources).toHaveText(['src/merge-writer/push.ts', 'src/merge-writer/retrier.ts', 'src/merge-writer/trial.ts'], { timeout: 15_000 });
    await expect(tile).toHaveAttribute('data-size-class', 'house');
    // Three modules now: the building grows from a shed to a house, and its panel says so from the knowledge base.
    await expect(panel.locator('[data-size-class]')).toHaveText(layoutArchitecture(after.knowledge, null, { seed: repository }).panels.find(entry => entry.id === mergeWriter.id)!.size_summary, { timeout: 15_000 });
    await shot('after-the-merge-1280');
  } finally { await world.close(); restoreRoot(); }
});
