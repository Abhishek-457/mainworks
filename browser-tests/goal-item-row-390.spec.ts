import { test, expect, type Locator } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { openLivePlane, signInWithLink } from './signed-in';
import { serveXterm } from './xterm';
import { deployRecordPath } from '../src/deploy-watch';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { gitRepo } from '../tests/helpers/git-repo';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';

// GY-5199: at 390 px a goal's item row stacks its title above its stage label, the title shows in full
// (GY-5375: no longer cut at two lines), and the stage label and the Open in Work link are fully visible and never overlap.

const principals = [{ id: 'operator', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-operator' }] as const;
const title = 'Goal review: On mobile the goal page still shows the hotfix as \'Merged, not live yet\' with the outcome not measured, and the item title wraps over five lines in a cramped column while the build label';

type Box = { x: number; y: number; width: number; height: number };
const box = async (locator: Locator) => (await locator.boundingBox())!;
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test('GY-5199: a goal item row with a long real title reads at 390 px', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const repo = await gitRepo({ label: 'goal-item-row-390', files: { 'README.md': 'base\n' } });
  repo.git('commit', '-q', '--allow-empty', '-m', 'Serving release');
  const serving = repo.git('rev-parse', 'HEAD');
  repo.git('commit', '-q', '--allow-empty', '-m', 'Merge GY-1: hotfix');
  const mergeSha = repo.git('rev-parse', 'HEAD');
  const file = deployRecordPath(repo.root);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ tip: serving, failed: null, reason: null, at: new Date().toISOString(), repository: 'fixture/shop' }));
  const restore = pointRepositoryRoot(repo.root);
  const { url, store, close } = await openLivePlane(context, `goal_item_row_${Date.now()}`, { repository: 'fixture/shop', principals: principals as never, gitRunner: gitRunnerFor(repo.root) });
  await serveXterm(context);
  const goal = 'A red main never blocks a Builder';
  try {
    const response = await fetch(`${url}/api/work`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json', 'Idempotency-Key': `goal-item-row-${Date.now()}` },
      body: JSON.stringify({ title, goal, why: 'The goal page item row is unreadable on a phone', simplest: 'Stack the row at narrow widths', criteria: [], dependencies: [], policy: { review: true, checks: ['test'] } }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const created = await response.json() as { id: string; key: string };
    const mergedAt = new Date(Date.now() - 40 * 60_000).toISOString();
    const { rows } = await store.pool.query('SELECT document FROM work_items WHERE id = $1', [created.id]);
    await store.pool.query('UPDATE work_items SET document = $2 WHERE id = $1', [created.id, JSON.stringify({ ...rows[0].document, stage: 'done', stageEnteredAt: mergedAt, updatedAt: mergedAt, delivery: { mergeSha, mergedAt, authorizationRevision: 1 } })]);

    await signInWithLink(page, url, 'goals');
    await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await page.locator(`.goal-row[data-goal="${goal}"]`).click();
    const items = page.getByRole('region', { name: 'Milestone items' });
    const row = items.locator(`[data-item="${created.key}"]`);
    const name = row.locator('.goal-name'), stage = row.locator('.muted');
    await expect(stage).toContainText(/Merged, not live yet · \d/, { timeout: 15_000 });
    const link = items.getByRole('button', { name: 'Open in Work ›' });

    await expect(name).toHaveText(title);
    expect(await name.evaluate(el => el.scrollHeight - el.clientHeight), 'the title shows in full').toBeLessThanOrEqual(0);
    for (const [label, locator] of [['stage label', stage], ['Open in Work link', link]] as const) {
      const b = await box(locator);
      expect(b.x, `${label} starts on screen`).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width, `${label} ends on screen`).toBeLessThanOrEqual(390);
      expect(await locator.evaluate(el => el.scrollWidth - el.clientWidth), `${label} is not clipped`).toBeLessThanOrEqual(0);
    }
    expect(overlaps(await box(name), await box(stage)), 'title and stage label overlap').toBe(false);
    expect(overlaps(await box(stage), await box(link)), 'stage label and Open in Work overlap').toBe(false);
    expect(overlaps(await box(row), await box(link)), 'the row and Open in Work overlap').toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'the page scrolls sideways').toBeLessThanOrEqual(0);
    await page.screenshot({ path: 'test-results/screenshots/goal-item-row-390.png', fullPage: true });
  } finally {
    await page.close();
    await close();
    restore();
  }
});
