import { test, expect, type Page } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { withDatabase } from '../tests/helpers/postgres';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { gitRepo } from '../tests/helpers/git-repo';
import { listen } from '../tests/helpers/http-server';
import { deployEnvFile, deployProject, promoteApproved, type ReleaseStageCall } from '../src/deploy-commands';

const settled = { timeout: 15_000 };

const noSideScroll = (page: Page) => page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth);

// GY-4901: on an empty project the owner opens Settings › Release, turns the test stage on with the test
// and live addresses and who may approve, and reads in plain words what is on test, on live and what
// waits; the loop deploys a verified commit to test, the owner presses the one Approve button, and the
// loop takes that same commit live — at 1280 px and 390 px with no horizontal scroll.
test('e2e:release-stage-settings — Settings › Release sets up a test stage from an empty project, shows test, live and what waits, and one Approve takes the commit live, at 1280 and 390 px', async ({ browser }) => {
  test.setTimeout(120_000);
  const site = await temporaryDirectory('release-stage-site');
  await symlink(process.env.MAINWORKS_BROWSER_DIST!, join(site, 'dist'));
  const stages = await temporaryDirectory('release-stage-stages', site);
  const command = (stage: string) => `echo "${stage} $MAINWORKS_CANDIDATE_SHA" >> "$STAGES/log"; echo "$MAINWORKS_CANDIDATE_SHA" > "$STAGES/${stage}"`;
  const repo = await gitRepo({ label: 'release-stage-repo', origin: true,
    files: { 'mainworks.json': JSON.stringify({ delivery: { deploy: { adapter: 'command', uat: command('uat'), production: command('production') } } }) } });
  const install = await temporaryDirectory('release-stage-install', site);
  await writeFile(deployEnvFile(install), `STAGES=${stages}\n`); await chmod(deployEnvFile(install), 0o600);
  const app = await listen(createServer((req, res) => {
    const file = join(stages, req.url === '/test/version' ? 'uat' : req.url === '/live/version' ? 'production' : 'none');
    res.end(existsSync(file) ? readFileSync(file, 'utf8') : 'none');
  }));
  const database = await withDatabase('release_stage_settings'); await database.init();
  const child = fork(resolve('tests/helpers/release-stage-plane.ts'), [(database.pool.options as { connectionString: string }).connectionString, site, repo.root], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: { ...process.env, HOME: site },
  });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  const post = async (bearer: string, path: string, body: unknown) => {
    const response = await fetch(`${url}/api/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body) });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json() as Promise<any>;
  };
  // The loop, as the control plane's coordinator: the batch gate's deploy of a verified commit, and its 15-second pass.
  const asLoop: ReleaseStageCall = (path, body) => post('test-coordinator', path, body);
  const commit = (message: string) => { repo.git('commit', '-q', '--allow-empty', '-m', message); repo.git('push', '-q', 'origin', 'main'); repo.git('fetch', '-q', 'origin'); return repo.git('rev-parse', 'HEAD'); };
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${url}/#sign-in=${(await post('test-human-operator', 'sign-in-links', {})).code}&release`);
    const release = page.getByRole('region', { name: 'Release', exact: true });
    await expect(release.locator('.page-fact')).toHaveText('Test stage off: each verified commit goes straight to production.', settled);
    await expect(page.getByRole('region', { name: 'Now', exact: true })).toHaveCount(0);

    // Turned on without anyone to approve: one line says what to add.
    await page.getByLabel('Test stage before production').check();
    await page.getByLabel('Test address').fill(`${app.url}/test`);
    await page.getByLabel('Live address').fill(`${app.url}/live`);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('alert')).toHaveText('Name at least one person who may approve', settled);
    await page.getByLabel(/Who may approve/).fill('Alex, Ada');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('status', { name: 'Release result' })).toHaveText('Saved. The next verified commit goes to the test stage.', settled);
    await expect(release.locator('.page-fact')).toHaveText('Test stage on: the next verified commit goes to test.', settled);
    await expect(page.getByLabel('On test')).toContainText('On test: nothing yet');

    // A verified commit reaches the test stage only; it waits for the owner's approval.
    const c1 = commit('c1');
    await deployProject(repo.root, install, c1, asLoop);
    expect((await readFile(join(stages, 'log'), 'utf8')).trim().split('\n')).toEqual([`uat ${c1}`]);
    await expect(release.locator('.page-fact')).toHaveText(`${c1.slice(0, 12)} is on test and waits for approval.`, settled);
    await expect(page.getByLabel('On test')).toContainText(`On test: ${c1.slice(0, 12)}, deployed`);
    await expect(page.getByLabel('On live')).toContainText('On live: nothing yet');
    await expect(page.getByLabel('Waiting')).toHaveText(`Waiting: ${c1.slice(0, 12)} for your approval. Approve`);
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(1);
    expect(await noSideScroll(page), 'no horizontal page scroll at 1280 px').toBe(true);

    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('status', { name: 'Release result' })).toHaveText('Approved. It goes live within a minute.', settled);
    await expect(page.getByLabel('Waiting')).toHaveText(`Waiting: ${c1.slice(0, 12)} approved by Alex; going live within a minute.`);
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);

    // The loop's pass takes that same commit live.
    await promoteApproved(repo.root, install, asLoop);
    expect((await readFile(join(stages, 'log'), 'utf8')).trim().split('\n')).toEqual([`uat ${c1}`, `production ${c1}`]);
    await expect(release.locator('.page-fact')).toHaveText('Test and live run the same commit.', settled);
    await expect(page.getByLabel('On live')).toContainText(`On live: ${c1.slice(0, 12)}, deployed`);
    await expect(page.getByLabel('Waiting')).toHaveText('Waiting: nothing.');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.locator('summary', { hasText: 'History' }).click();
    await expect(page.locator('.release-history li')).toHaveCount(3);
    await expect(page.locator('.release-history li').first()).toContainText(`Live moved to ${c1.slice(0, 12)} by control-plane: Approved by Alex`);
    expect(await noSideScroll(page), 'no horizontal page scroll at 1280 px').toBe(true);
    await page.screenshot({ path: 'test-results/screenshots/after/release-stage-1280.png', fullPage: true });
    await context.close();

    // At 390 px: the next verified commit waits on test, with the same plain words and the one Approve button.
    const c2 = commit('c2');
    await deployProject(repo.root, install, c2, asLoop);
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const small = await phone.newPage();
    await small.goto(`${url}/#sign-in=${(await post('test-human-operator', 'sign-in-links', {})).code}&release`);
    await expect(small.getByRole('region', { name: 'Release', exact: true }).locator('.page-fact')).toHaveText(`${c2.slice(0, 12)} is on test and waits for approval.`, settled);
    await expect(small.getByLabel('On live')).toContainText(`On live: ${c1.slice(0, 12)}`);
    await expect(small.getByRole('button', { name: 'Approve' })).toHaveCount(1);
    await expect(small.getByLabel('Test address')).toHaveValue(`${app.url}/test`);
    expect(await noSideScroll(small), 'no horizontal page scroll at 390 px').toBe(true);
    await small.screenshot({ path: 'test-results/screenshots/after/release-stage-390.png', fullPage: true });

    // Turned off: the page says each verified commit goes straight to production again.
    await small.getByLabel('Test stage before production').uncheck();
    await small.getByRole('button', { name: 'Save' }).click();
    await expect(small.getByRole('region', { name: 'Release', exact: true }).locator('.page-fact')).toHaveText('Test stage off: each verified commit goes straight to production.', settled);
    await expect(small.getByRole('region', { name: 'Now', exact: true })).toHaveCount(0);
    await phone.close();

    // The guide under docs/ explains it in under one page.
    const guide = await readFile('docs/release-stage.md', 'utf8');
    expect(guide.split(/\s+/).length, 'docs/release-stage.md stays under one page').toBeLessThan(500);
    for (const fact of ['Settings › Release', 'Who may approve', 'Approve', '/version', 'forward']) expect(guide).toContain(fact);
  } finally {
    const ended = once(child, 'exit'); child.send('stop'); await ended; await database.close(); await app.close();
  }
});
