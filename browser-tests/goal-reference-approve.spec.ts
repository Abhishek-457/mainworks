import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { gitRepo } from '../tests/helpers/git-repo';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { checkBuilderList } from './builder-ui-preflight';
import { openLivePlane, signIn, signInWithLink } from './signed-in';
import { serveXterm } from './xterm';

// e2e:goal-reference-approve — GY-5107 AC-1: a goal that carries a reference design
// (docs/references/<goal>.html in its repository) shows it on its page in a frame, with its state
// and Approve and Request changes. Choosing one records the decision with its note in the goal's
// history and the state changes; the Lead's decision from chat lands in the same history; a viewer
// sees the frame and the state but no controls.

const principals = [
  { id: 'operator', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
  { id: 'viewer', displayName: 'Vic', role: 'reader', sessionKind: 'human', token: 'test-viewer' },
  { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
] as const;

const goal = 'Star base';
/** The goal's items: its own item and seven more, so its list shows five and a count that expands. */
const items = 8;
const reference = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Star base</title>
<style>body{margin:0;padding:24px;font:16px system-ui;background:#14232a;color:#ecf2e9}h1{margin:0 0 8px}</style></head>
<body><h1>Star base</h1><p>The repository as a base seen from above.</p></body></html>`;
const shots = 'test-results/screenshots/goal-reference-approve';
// GY-5234: the goal's seam spec, one row per line on its page; the long path must wrap at 390 px.
const seam = 'Code goes in web/pages/goals.tsx and src/server/goal-references-and-their-decisions-recorded-on-the-ledger.ts.\nReuse the reference panel.\nOut of scope: the Work page.';
const header = (page: Page) => page.locator('header.main-top-bar');

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:goal-reference-approve — AC-1: a goal's reference design shows in a frame at ${viewport.width}x${viewport.height} with its state, and Approve and Request changes record decisions in its history`, async ({ page, context }) => {
    test.setTimeout(180_000);
    await page.setViewportSize(viewport);
    // The repository the control plane reads: one commit on main with the goal's reference file.
    const repository = await gitRepo({ label: 'goal-reference-repo', files: { 'docs/references/star-base.html': reference }, origin: true });
    const { url, close } = await openLivePlane(context, `goal_reference_${viewport.width}_${Date.now()}`, { principals: principals as never, gitRunner: gitRunnerFor(repository.root) });
    await serveXterm(context);
    const call = (token: string, path: string, body?: unknown) => fetch(`${url}/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `goal-reference-${path}-${Math.random()}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const panel = page.getByRole('region', { name: 'Reference design', exact: true });
    const state = panel.locator('[data-reference-state]');
    const history = panel.getByRole('list', { name: 'Reference history' });
    const openGoal = async () => {
      await page.locator(`.goal-row[data-goal="${goal}"]`).click();
      await expect(page.locator('main.main h1')).toHaveText(goal);
      await expect(panel).toBeVisible();
      await expect(page.frameLocator('iframe[title="Reference design for Star base"]').getByRole('heading', { name: goal })).toBeVisible({ timeout: 15_000 });
    };
    try {
      const filed = await call('test-human-operator', 'work', { title: goal, goal, why: 'The owner sees the base they asked for', simplest: 'One goal item carrying the reference', seam, criteria: [], dependencies: [], policy: { review: true, checks: ['test'] } });
      expect(filed.status, await filed.clone().text()).toBe(200);
      for (let n = 2; n <= items; n++) {
        const more = await call('test-human-operator', 'work', { title: `${goal} part ${n}`, goal, why: 'The owner sees the base they asked for', simplest: 'One more item in the goal', criteria: [], dependencies: [], policy: { review: true, checks: ['test'] } });
        expect(more.status, await more.clone().text()).toBe(200);
      }

      // ── Owner: the frame, the state and the two decisions. ──
      await signInWithLink(page, url, 'goals');
      await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await openGoal();
      await expect(state).toHaveText('Draft');
      await expect(page.getByRole('region', { name: 'Seam spec', exact: true }).getByRole('listitem')).toHaveText(seam.split('\n'));
      const frame = panel.locator('iframe');
      await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
      await expect(frame).toHaveAttribute('src', '/reference/star-base.html');
      // The frame sits inside the page at this width: nothing scrolls sideways.
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${viewport.width} scrolls sideways`).toBeLessThanOrEqual(0);
      const box = (await frame.boundingBox())!;
      expect(box.x, 'the frame starts inside the page').toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, 'the frame ends inside the page').toBeLessThanOrEqual(viewport.width);
      expect(box.height, 'the frame shows a picture, not a sliver').toBeGreaterThanOrEqual(300);
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: `${shots}/goal-draft-${viewport.width}.png`, fullPage: true });
      await expect(history).toHaveCount(0);
      // Under the new panel the goal's item list keeps its own rule: five rows, then a count that expands to all of them and folds again.
      await checkBuilderList(page.getByRole('region', { name: 'Milestone items' }), '.goal-row', items);

      await panel.getByLabel('Note').fill('The base as I want it');
      await panel.getByRole('button', { name: 'Approve', exact: true }).click();
      await expect(state).toHaveText('Approved');
      await expect(history.locator('li')).toHaveText([/Approved · The base as I want it/]);
      await page.screenshot({ path: `${shots}/goal-approved-${viewport.width}.png`, fullPage: true });

      // Requesting changes says what should change: it waits for a note.
      await expect(panel.getByRole('button', { name: 'Request changes' })).toBeDisabled();
      await panel.getByLabel('Note').fill('Make the base bigger');
      await panel.getByRole('button', { name: 'Request changes' }).click();
      await expect(state).toHaveText('Changes requested');
      await expect(history.locator('li')).toHaveCount(2);
      await expect(history.locator('li').nth(1)).toContainText('Changes requested · Make the base bigger');

      // ── The Lead records the owner's words from chat: the same history, and the page follows at its next poll. ──
      const relayed = await call('test-loop', 'goal-references', { goal, decision: 'approved', note: 'The owner said in chat: the base is right' });
      expect(relayed.status, await relayed.clone().text()).toBe(200);
      await expect(history.locator('li')).toHaveCount(3, { timeout: 15_000 });
      await expect(state).toHaveText('Approved');
      const stored = await (await call('test-viewer', `goal-references?goal=${encodeURIComponent(goal)}`)).json() as { references: { path: string; state: string; history: { decision: string; note: string; by: string }[] }[] };
      expect(stored.references).toHaveLength(1);
      expect(stored.references[0]!.path).toBe('docs/references/star-base.html');
      expect(stored.references[0]!.state).toBe('approved');
      expect(stored.references[0]!.history.map(entry => [entry.decision, entry.note, entry.by])).toEqual([
        ['approved', 'The base as I want it', 'operator'],
        ['changes-requested', 'Make the base bigger', 'operator'],
        ['approved', 'The owner said in chat: the base is right', 'loop'],
      ]);

      // ── Viewer: the picture and its state, and no decision to make. ──
      await page.getByLabel('Account menu').click();
      await page.getByRole('button', { name: 'Sign out' }).click();
      await expect(header(page)).toHaveCount(0, { timeout: 15_000 });
      await signIn(page, '#goals', 'test-viewer');
      await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await openGoal();
      await expect(state).toHaveText('Approved');
      await expect(panel.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
      await expect(panel.getByRole('button', { name: 'Request changes' })).toHaveCount(0);
      await expect(history.locator('li')).toHaveCount(3);
      expect((await call('test-viewer', 'goal-references', { goal, decision: 'changes-requested', note: 'A viewer decides nothing' })).status).toBe(403);
    } finally {
      await page.close();
      await close();
    }
  });
}
