import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { openLivePlane } from './signed-in';

// e2e:tests-list-one-screen — GY-4829: the Tests list fits one screen. A real control plane and its
// Postgres hold 600 cases in 6 groups, written through the operator's own routes: 597 passed, one
// failed and two never ran. At 1280x800 the Tests page lists the failing case and the two never-run
// cases above one collapsed line per group with its counts, all inside the first screen; a group's
// line expands it on click and folds it again; the search box leaves only the cases whose name
// matches, from every group, and clearing it brings the six lines back. A full-page screenshot is
// kept for product review.

const repository = 'fixture/shop';
const viewport = { width: 1280, height: 800 };
const operator = { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json' };
const groups = ['api', 'board', 'cli', 'deploy', 'other', 'review'];
const perGroup = 100;
const idOf = (group: string, n: number) => `one-screen-${group}-${String(n).padStart(3, '0')}`;
/** The first case of three groups is the sign-in case, so one search reaches into groups that are folded. */
const signInGroups = ['api', 'deploy', 'other'];
const cases = groups.flatMap(group => Array.from({ length: perGroup }, (_, index) => { const n = index + 1; return { group, n, id: index === 0 && signInGroups.includes(group) ? `${idOf(group, 1)}-signs-in` : idOf(group, n) }; }));
const failing = idOf('other', 57);
const neverRun = [idOf('board', perGroup), idOf('other', perGroup)];
const signInCases = cases.map(entry => entry.id).filter(id => id.endsWith('-signs-in'));

/** Each write answered 200; 25 are in flight at a time, each batch done before the next starts. */
async function written(writes: (() => Promise<Response>)[]) {
  for (let at = 0; at < writes.length; at += 25)
    for (const answer of await Promise.all(writes.slice(at, at + 25).map(write => write())))
      if (answer.status !== 200) throw new Error(`${answer.url}: ${answer.status} ${await answer.text()}`);
}

/** The 600 cases, then their 598 runs, through the operator's routes; the batch gate's record adds each case's Main and Nightly cell. */
async function seed(url: string, root: string) {
  const post = (path: string, body: unknown, key?: string) => fetch(url + path, { method: 'POST', headers: { ...operator, ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
  const definition = ({ id, group, n }: { id: string; group: string; n: number }) => ({ id, title: `The ${group} case ${n} runs as its file says`, purpose: 'One case of the Tests list fixture.', steps: ['run the case'], expected: ['the case passes'],
    environment: 'any', runner: 'mainworks-e2e', testPath: `e2e/cases/${id}.json`, tags: [group], required: false });
  const run = (id: string, outcome: 'pass' | 'fail') => ({ revision: 1, runId: `one-screen:${id}`, baseUrl: 'http://127.0.0.1:4310', sha: 'c'.repeat(40), environment: 'local', durationMs: 1200, outcome, executed: 1,
    failingStep: outcome === 'fail' ? { index: 0, name: 'run the case', reason: 'expected status 200, got 500' } : null });
  const ran = cases.filter(entry => !neverRun.includes(entry.id));
  await written(ran.map(entry => () => post('/api/scenarios', definition(entry), `one-screen:define:${entry.id}`)));
  await written(ran.map(({ id }) => () => post(`/api/scenarios/${id}/runs`, run(id, id === failing ? 'fail' : 'pass'))));
  // The batch gate passed every case on main, and the nightly run after it passed them too.
  const gate = bootstrapGate(repository, 'b'.repeat(40));
  gate.lastOutcome = { tip: 'b'.repeat(40), outcome: 'verified', reason: null, finishedAt: new Date().toISOString(), cases: Object.fromEntries(ran.map(entry => [entry.id, 'pass'])) };
  gate.diagnosticsAt = new Date().toISOString(); gate.diagnosticFailures = {};
  await writeGateRecord(gateRecordPath(root), gate);
  // The two cases defined since that nightly ran have run nowhere yet: defined strictly after its time.
  while (Date.now() <= Date.parse(gate.diagnosticsAt)) await new Promise(resolve => setTimeout(resolve, 1));
  await written(cases.filter(entry => neverRun.includes(entry.id)).map(entry => () => post('/api/scenarios', definition(entry), `one-screen:define:${entry.id}`)));
}

/** The box of an element that is rendered, failing in seconds when it is not. */
async function shown(locator: Locator, what = 'element') {
  await expect(locator, `${what} is rendered`).toBeVisible();
  return (await locator.boundingBox())!;
}
/** An element rendered inside the first screen of an unscrolled page: its box, in pixels from the top. */
async function inFirstScreen(page: Page, locator: Locator, what: string) {
  const box = await shown(locator, what);
  expect(await page.evaluate(() => window.scrollY), 'nothing was scrolled').toBe(0);
  expect(box.y, `${what} starts inside the first screen`).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height, `${what} ends inside the first screen`).toBeLessThanOrEqual(viewport.height);
  return box;
}
const bottom = async (locator: Locator) => { const { y, height } = await shown(locator); return y + height; };
const row = (page: Page, id: string) => page.locator(`main tr[data-case="${id}"]`);
const line = (page: Page, group: string) => page.locator(`main tbody[data-category="${group}"] tr.matrix-group`);
const lines = (page: Page) => page.locator('main tr.matrix-group');

test('e2e:tests-list-one-screen — at 1280x800, 600 cases in 6 groups read as six collapsed lines under the failing and never-run cases; a line expands its group; the search box filters by name', async ({ page, context }, testInfo) => {
  test.setTimeout(120_000);
  await page.setViewportSize(viewport);
  const { url, close } = await openLivePlane(context, 'tests_list_one_screen', { repository });
  const root = await temporaryDirectory('tests-list-one-screen');
  const restoreEnv = pointRepositoryRoot(root);
  try {
    await seed(url, root);
    const { code } = await (await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: operator })).json() as { code: string };
    await page.goto(`/#sign-in=${code}&tests`);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Delivery', level: 1 })).toBeVisible({ timeout: 15_000 });
    await page.locator('summary').filter({ hasText: 'Latest test runs' }).click();
    await expect(page.locator('summary').filter({ hasText: 'Latest test runs' })).toContainText('1 failing');
    await expect(lines(page)).toHaveCount(groups.length);

    // AC-1: the failing case, then the never-run cases, then one collapsed line per group with its counts, all in the first screen.
    const failingTop = (await inFirstScreen(page, row(page, failing), 'the failing case')).y;
    await expect(row(page, failing).locator('td[data-column="served"]')).toHaveText(/× failed/);
    for (const [n, id] of neverRun.entries()) {
      expect((await inFirstScreen(page, row(page, id), `never-run case ${id}`)).y, `${id} is listed after the failing case`).toBeGreaterThan(failingTop + n * 20);
      await expect(row(page, id).locator('td[data-column="served"]')).toHaveText('—');
    }
    const listedLast = Math.max(...await Promise.all(neverRun.map(id => bottom(row(page, id)))));
    const tops: number[] = [];
    for (const group of groups) {
      const box = await inFirstScreen(page, line(page, group), `the ${group} line`);
      expect(box.y, `the ${group} line sits below the listed cases`).toBeGreaterThanOrEqual(listedLast);
      tops.push(box.y);
      await expect(line(page, group).getByRole('button')).toHaveAttribute('aria-expanded', 'false');
    }
    expect(tops, 'the lines follow each other top to bottom').toEqual([...tops].sort((a, b) => a - b));
    await expect(line(page, 'other')).toContainText('98 passing · 1 failing · 1 not run');
    await expect(line(page, 'board')).toContainText('99 passing · 0 failing · 1 not run');
    await expect(line(page, 'api')).toContainText('100 passing · 0 failing');
    // Nothing of a folded group is listed.
    await expect(page.locator('main tr[data-case]')).toHaveCount(1 + neverRun.length);
    console.log(`tests-list-one-screen: the page is ${await page.evaluate(() => document.documentElement.scrollHeight)} px tall in an ${viewport.height} px screen`);

    // AC-1: a group's line expands it on click, right under the line, and folds it again.
    await line(page, 'api').getByRole('button').click();
    await expect(line(page, 'api').getByRole('button')).toHaveAttribute('aria-expanded', 'true');
    const apiRows = page.locator('main tbody[data-category="api"] tr[data-case]');
    await expect(apiRows).toHaveCount(perGroup);
    await expect(apiRows.first()).toContainText('signs-in');
    expect((await shown(apiRows.first(), "the group's first case")).y - await bottom(line(page, 'api')), "the group's first case sits right under its line").toBeLessThan(8);
    await line(page, 'api').getByRole('button').click();
    await expect(line(page, 'api').getByRole('button')).toHaveAttribute('aria-expanded', 'false');
    await expect(apiRows).toHaveCount(0);

    // AC-2: the search box leaves only the cases whose name matches, from every group, folded or not, each in the first screen.
    const search = main.getByRole('searchbox', { name: 'Search cases' });
    await inFirstScreen(page, search, 'the search box');
    await search.fill('signs-in');
    await expect(page.locator('main tr[data-case]')).toHaveCount(signInCases.length);
    await expect(lines(page)).toHaveCount(signInGroups.length);
    expect(await page.locator('main tr[data-case]').evaluateAll(rows => rows.map(element => element.getAttribute('data-case')).sort())).toEqual([...signInCases].sort());
    for (const id of signInCases) await inFirstScreen(page, row(page, id), `search result ${id}`);
    await expect(row(page, failing)).toHaveCount(0);
    await expect(line(page, 'board')).toHaveCount(0);
    await expect(line(page, 'api')).toContainText('1 passing');
    // A name nothing has leaves the empty state, naming the search.
    await search.fill('no-case-has-this-name');
    await expect(main.getByText('No test case matches this search.')).toBeVisible();
    await expect(lines(page)).toHaveCount(0);
    // Clearing it brings the failing case and the six lines back.
    await search.fill('');
    await expect(lines(page)).toHaveCount(groups.length);
    await inFirstScreen(page, row(page, failing), 'the failing case again');
    await expect(page.locator('main tr[data-case]')).toHaveCount(1 + neverRun.length);

    // The page works on a phone: nothing scrolls sideways, and the search box is in view.
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no sideways scroll at 390 px').toBeLessThanOrEqual(0);
    await expect(search).toBeInViewport();
    await expect(lines(page)).toHaveCount(groups.length);
    await page.setViewportSize(viewport);
    expect(await page.evaluate(() => window.scrollY), 'back at the top').toBe(0);

    // The full page as the owner first sees it, kept for product review.
    await search.blur();
    const shot = join(testInfo.outputDir, 'tests-list-one-screen.png');
    await mkdir(testInfo.outputDir, { recursive: true });
    await page.screenshot({ path: shot, fullPage: true });
    await testInfo.attach('tests-list-one-screen', { path: shot, contentType: 'image/png' });
    // Closed before the test ends, so the run's own last-page capture does not replace this one as the case's newest screenshot.
    await page.close();
  } finally { restoreEnv(); await close(); }
});
