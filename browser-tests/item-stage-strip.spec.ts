import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { openLivePlane, signInWithLink } from './signed-in';
import { apiOk } from '../tests/helpers/api';
import { gitRepo } from '../tests/helpers/git-repo';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { bootstrapGate, readGateRecord, runGate, writeGateRecord, gateRecordPath } from '../src/batch-gate';
import { gatePortsFixture } from '../tests/helpers/gate-world';
import { deployRecordPath } from '../src/deploy-watch';
import type { Work } from '../src/model';

// GY-5163: the item page's stage strip and the Guide show the delivery that runs now — merged by the merge
// writer with no per-item trial, verified in batches by the batch gate on main, then served.
const operator = 'test-human-operator', loop = 'master-' + 'm'.repeat(32);

test('e2e:item-stage-strip — Built, Reviewed, Queued, Merged, then Verified by the batch gate, then Shipped once served; a batch-gate revert shows Verified failed; no Test merge anywhere', async ({ page, context }) => {
  test.setTimeout(180_000); page.setDefaultTimeout(15_000);
  const repo = await gitRepo({ label: 'item-stage-strip', origin: true, files: { 'check.mjs': 'process.exit(0);\n' } });
  const commit = (message: string) => { repo.git('commit', '-q', '--allow-empty', '-m', message); repo.git('push', '-q', 'origin', 'main'); return repo.git('rev-parse', 'HEAD'); };
  const base = repo.head, file = gateRecordPath(repo.root);
  await writeGateRecord(file, bootstrapGate('owner/project', base));
  const restore = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, `item_stage_strip_${Date.now()}`, { repository: 'owner/project', gitRunner: gitRunnerFor(repo.root) });
  try {
    await apiOk(plane.url, operator, 'operator-agents', { method: 'POST', body: { id: 'master', displayName: 'Master', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: loop, reason: 'The loop reopens reverted items' } });
    // Two items reach main the way the merge writer lands them: a merge commit on main and the item done with its delivery, no trial.
    const merged = async (title: string) => {
      const created = await apiOk(plane.url, operator, 'work', { method: 'POST', body: { title, goal: 'Statuses tell the truth', why: title, simplest: title, criteria: [], dependencies: [], policy: { review: true, checks: ['test'] } } }) as { id: string; key: string };
      const mergeSha = commit(`Merge ${created.key}: ${title}`), mergedAt = new Date().toISOString();
      const { rows } = await plane.store.pool.query('SELECT document FROM work_items WHERE id = $1', [created.id]);
      await plane.store.pool.query('UPDATE work_items SET document = $2 WHERE id = $1', [created.id, JSON.stringify({ ...rows[0].document, stage: 'done', stageEnteredAt: mergedAt, updatedAt: mergedAt, delivery: { mergeSha, mergedAt, authorizationRevision: 1 } })]);
      return { ...created, mergeSha };
    };
    const kept = await merged('Show where each change is');
    const work = async (id: string) => await apiOk(plane.url, operator, `work/${id}`) as Work;
    const gate = async (fail: string | null, revert: (sha: string) => Promise<string>) => {
      const record = readGateRecord(file)!, tip = repo.git('rev-parse', 'HEAD');
      const items = await Promise.all([kept, ...extra].map(async entry => ({ ...entry, item: await work(entry.id) })));
      return runGate(gatePortsFixture({
        fetch: async () => repo.git('rev-parse', 'HEAD'),
        landings: async (from, to) => repo.git('rev-list', '--reverse', '--first-parent', `${from}..${to}`).split('\n').filter(Boolean).map(sha => ({ sha, before: repo.git('rev-parse', `${sha}^`), subject: repo.git('log', '-1', '--format=%s', sha), item: items.find(entry => entry.mergeSha === sha)?.item ?? null })),
        files: async () => ['check.mjs'],
        catalog: async () => ['test:check.mjs'], core: async () => ['test:check.mjs'],
        run: async (commit, checks) => fail && commit === fail && tip === fail ? [...checks] : [],
        revert: async landing => ({ revertSha: await revert(landing.sha) }),
        checkpoint: () => writeGateRecord(file, record),
      }), record).then(async outcome => { await writeGateRecord(file, record); return outcome; });
    };
    const extra: { id: string; key: string; mergeSha: string }[] = [];
    const strip = async (key: string) => {
      await page.evaluate(hash => { location.hash = hash; }, `#${key}`);
      return page.getByRole('region', { name: 'Pipeline' }).locator('[data-stage]');
    };
    // GY-5354: the seam for each late stage update — the server already holds it, so the test opens the page and
    // waits for the page's own status and snapshot reads, which carry it, instead of racing the 5 s poll on a wall clock.
    const read = (path: string) => page.waitForResponse(response => new URL(response.url()).pathname === `/api/${path}` && response.ok());
    const load = async (open: () => Promise<unknown>) => { await Promise.all([read('status'), read('work-snapshot'), open()]); };
    const states = async (key: string, expected: string[]) => {
      const stages = await strip(key);
      await expect(stages).toHaveText([/^Built/, /^Reviewed/, /^Queued/, /^Merged/, /^Verified/, /^Shipped/]);
      await expect.poll(async () => await stages.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-state')))).toEqual(expected);
    };
    const noTestMerge = async () => { await expect(page.locator('body')).not.toContainText(/test merge/i); };

    // Merged, not yet verified: the batch gate has not run on a commit containing it.
    await load(() => signInWithLink(page, plane.url, kept.key));
    await states(kept.key, ['done', 'done', 'done', 'done', 'current', 'pending']);
    await noTestMerge();

    // The batch gate verifies main's tip, which contains it: Verified done, Shipped next.
    expect((await gate(null, async () => { throw new Error('nothing to revert'); })).outcome).toBe('verified');
    await load(() => page.reload());
    await states(kept.key, ['done', 'done', 'done', 'done', 'done', 'current']);

    // Main serves the verified commit: Shipped.
    const served = repo.git('rev-parse', 'HEAD'), deploy = deployRecordPath(repo.root);
    mkdirSync(dirname(deploy), { recursive: true });
    writeFileSync(deploy, JSON.stringify({ tip: served, failed: null, reason: null, at: new Date().toISOString(), repository: 'owner/project' }));
    await load(() => page.reload());
    await states(kept.key, ['done', 'done', 'done', 'done', 'done', 'done']);
    await noTestMerge();

    // A second item fails the batch gate: the gate reverts it on main and the loop reopens it, as the merge writer's rework does.
    const culprit = await merged('Break the release check');
    extra.push(culprit);
    const outcome = await gate(culprit.mergeSha, async sha => {
      const revertSha = commit(`Revert "Merge ${culprit.key}"\n\nThis reverts commit ${sha}.`);
      await apiOk(plane.url, loop, `work/${culprit.id}/rework`, { method: 'POST', body: { reason: `The batch gate reverted ${culprit.key}: test:check.mjs failed`, previousWorkerStopped: true, revertedBy: revertSha } });
      return revertSha;
    });
    expect(outcome.outcome).toBe('reverted');
    expect((await work(culprit.id)).delivery).toBeUndefined();
    await load(() => page.reload());
    await states(culprit.key, ['done', 'done', 'done', 'done', 'failed', 'pending']);
    await noTestMerge();
    // The strip fits a phone and a laptop with no side scroll.
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.getByRole('region', { name: 'Pipeline' })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    }

    // The Guide describes the same flow: no per-item test merge.
    await page.evaluate(() => { location.hash = '#guide'; });
    await expect(page.getByRole('heading', { name: /works$/ }).first()).toBeVisible();
    await expect(page.locator('body')).toContainText('Verified in batches');
    await noTestMerge();
  } finally { await plane.close(); restore(); }
});
