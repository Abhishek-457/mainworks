import { test, expect, type Page } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile, symlink } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { signInDatabase } from '../tests/helpers/sign-in-database';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { installApiFixture, signIn } from './signed-in';
import { openSetting } from './settings-row';

// e2e:help-opens-how-mainworks-works — GY-5190 / GY-5351: Help's guide link and the first-time checklist's guide link both
// read 'How Mainworks works' and open /how-mainworks-works.html, served by the dashboard itself, in a new tab.
// That page answers 200 as text/html, shows 'Version 10 · updated 8 Dec 2026' in its bottom-left corner, is titled
// 'How Mainworks works', says every page is checked at many screen widths, draws eight steps from Idea to Live,
// and choosing Combine shows Combine in its readout, with no script errors at 1280 and 380 px wide. No link to
// the old artifact remains under web/.

/** The real control plane serving the built dashboard from site/dist, as an install serves it. */
async function plane(database: string, site: string) {
  const child = fork(resolve('tests/helpers/terminal-server.ts'), [database, site], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, PATH: `${resolve('fixtures/herdr-terminal-stub')}${delimiter}${process.env.PATH}`, HERDR_STUB_LOG: join(site, 'herdr.log'), MAINWORKS_HERDR_CONFIG_HOME: '', MAINWORKS_HERDR_SESSION: '' } });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  return { url, close: async () => { const ended = once(child, 'exit'); child.send('stop'); await ended; } };
}

const hour = 3_600_000;
const at = (ago: number) => new Date(Date.now() - ago).toISOString();
const merged = { dependencies: [], scenarioRequirements: [], id: 'fixture-GY-1', key: 'GY-1', title: 'Earlier change', description: 'Earlier change', type: 'feature', priority: 2,
  stage: 'done', stageEnteredAt: at(hour), createdAt: at(2 * hour), ready: true, policy: { review: true, checks: ['test'] }, policyRevision: 1, revision: 1, violations: [], workspaces: [], criteria: [], evidence: [], gates: [], sessions: [], lease: null,
  delivery: { mergedAt: at(hour), mergeSha: 'a'.repeat(40) } };
const status = { actor: { id: 'operator', role: 'admin', sessionKind: 'human' }, repository: 'fixture/repository', jobs: [] };
const steps = ['Idea', 'Plan', 'Ready', 'Build', 'Check', 'Combine', 'Test', 'Live'];
const oldArtifact = 'claude.ai/artifact/WdyKuULnFYMx8qF5eTmFbg';

/** The link opens the served page in a new tab on this origin; that tab shows Version 10, says every page is checked, draws the steps, and Combine shows in the readout. */
async function opensTheGuide(page: Page, link: ReturnType<Page['getByRole']>, width: number) {
  await expect(link).toHaveText('How Mainworks works');
  await expect(link).toHaveAttribute('target', '_blank');
  const errors: string[] = [];
  const onPage = (tab: Page) => { tab.on('pageerror', error => errors.push(error.message)); };
  page.context().once('page', onPage);
  const [tab] = await Promise.all([page.context().waitForEvent('page'), link.click()]);
  await tab.setViewportSize({ width, height: 900 });
  await tab.waitForLoadState('load');
  const opened = new URL(tab.url());
  expect(opened.origin).toBe(new URL(page.url()).origin);
  expect(opened.pathname).toBe('/how-mainworks-works.html');
  await expect(tab).toHaveTitle('How Mainworks works');
  const version = tab.locator('#page-version');
  await expect(version).toBeVisible();
  await expect(version).toHaveText('Version 10 · updated 8 Dec 2026');
  await expect(tab.locator('body')).toContainText('Every page is checked the way you use it.');
  await expect(tab.locator('body')).toContainText('opens every page at many screen widths');
  const box = await version.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x).toBeLessThan(40);
  expect(box!.y + box!.height).toBeGreaterThan(900 - 40);
  expect(box!.y + box!.height).toBeLessThanOrEqual(900);
  const line = tab.locator('svg#line .station');
  await expect(line).toHaveCount(8);
  expect(await line.evaluateAll(groups => groups.map(group => group.getAttribute('aria-label')))).toEqual(steps);
  await tab.locator('svg#line .station[aria-label="Combine"]').click();
  await expect(tab.locator('#readout h3')).toHaveText('Combine');
  await expect(tab.locator('#readout')).toContainText('Step 6 of 8');
  expect(await tab.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `no sideways scroll at ${width} px`).toBe(0);
  expect(errors, `no script errors at ${width} px`).toEqual([]);
  await tab.close();
}

test('e2e:help-opens-how-mainworks-works — Help and the first-time checklist open How Mainworks works from this dashboard at 1280 and 380 px', async ({ page, context }) => {
  test.setTimeout(120_000);
  const webEntries = await readdir(resolve('web'), { recursive: true, withFileTypes: true });
  for (const entry of webEntries) {
    if (!entry.isFile()) continue;
    const text = await readFile(join(entry.parentPath, entry.name), 'utf8');
    expect(text, `${join(entry.parentPath, entry.name)} must not link to the old artifact`).not.toContain(oldArtifact);
  }

  const database = await signInDatabase();
  const site = await temporaryDirectory('how-mainworks-works');
  await symlink(process.env.MAINWORKS_BROWSER_DIST!, join(site, 'dist'));
  const http = await plane(database.url, site);
  try {
    // The page's web font is decoration; the case must not depend on reaching Google.
    await context.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort());

    const served = await fetch(`${http.url}/how-mainworks-works.html`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toMatch(/^text\/html/);
    const html = await served.text();
    expect(html).toContain('<title>How Mainworks works</title>');
    expect(html).toContain('Version 10 · updated 8 Dec 2026');

    await installApiFixture(page, { work: [merged], now: () => new Date().toISOString(), status: () => ({ ...status, now: new Date().toISOString() }) });
    await page.goto(`${http.url}/?sign-in#home`);
    await signIn(page, null);
    await expect(page.getByRole('heading', { name: 'Overview', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
    for (const width of [1280, 380]) {
      await page.setViewportSize({ width, height: 900 });
      await openSetting(page, 'guide');
      const help = page.locator('[data-setting="guide"] .page-heading').getByRole('link', { name: 'How Mainworks works', exact: true });
      await opensTheGuide(page, help, width);

      await page.getByRole('button', { name: 'Show the first-time checklist', exact: true }).click();
      const checklist = page.getByRole('region', { name: 'First time here?', exact: true });
      await expect(checklist).toBeVisible({ timeout: 15_000 });
      await opensTheGuide(page, checklist.getByRole('link', { name: 'How Mainworks works', exact: true }), width);
      await checklist.getByRole('button', { name: 'Got it' }).click();
    }
  } finally { await http.close(); await database.close(); }
});
