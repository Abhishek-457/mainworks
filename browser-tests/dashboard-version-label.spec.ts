import { test, expect, type Page } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { freePort } from '../src/cli/test-isolation';
import { deployRecordPath } from '../src/deploy-watch';
import { PRODUCT_NAME } from '../src/model/product';
import { signInDatabase } from '../tests/helpers/sign-in-database';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { serveXterm } from './xterm';

const stub = resolve('fixtures/herdr-terminal-stub');
const settled = { timeout: 15_000 };
const follows = { timeout: 30_000 };
const first = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';
const second = 'f0e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d';

/**
 * A deploy of SHA at AT: the deploy record names it serving, then the real control plane restarts on port serving the built
 * dashboard at build commit SHA, with the stub herdr for the Lead terminal.
 */
async function deploy(database: string, site: string, sha: string, at: Date, port: number) {
  await mkdir(join(site, '.mainworks'), { recursive: true });
  await writeFile(deployRecordPath(site), JSON.stringify({ tip: sha, failed: null, reason: null, at: at.toISOString(), repository: 'owner/project' }));
  const child = fork(resolve('tests/helpers/terminal-server.ts'), [database, site, String(port)], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, MAINWORKS_BUILD_SHA: sha, MAINWORKS_REPOSITORY_ROOT: site, PATH: `${stub}${delimiter}${process.env.PATH}`, HERDR_STUB_LOG: join(site, 'herdr.log'), MAINWORKS_HERDR_CONFIG_HOME: '', MAINWORKS_HERDR_SESSION: '' } });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  return { url, close: async () => { const ended = once(child, 'exit'); child.send('stop'); await ended; } };
}

/** The label reads at 12 px or more, not in the faintest text colour, and hovering it gives the full commit and the exact deploy time. */
async function checkReadable(page: Page, sha: string, at: Date) {
  const label = page.locator('.version-label');
  const look = await label.evaluate(node => {
    const probe = document.body.appendChild(Object.assign(document.createElement('span'), { style: 'color:var(--text-3)' }));
    const faintest = getComputedStyle(probe).color; probe.remove();
    return { size: parseFloat(getComputedStyle(node).fontSize), color: getComputedStyle(node).color, faintest };
  });
  expect(look.size).toBeGreaterThanOrEqual(12);
  expect(look.color).not.toBe(look.faintest);
  await label.hover();
  const exact = await page.evaluate(time => new Date(time).toLocaleString(), at.toISOString());
  const title = await label.getAttribute('title');
  expect(title).toContain(sha);
  expect(title).toContain(exact);
}

/** GY-5362: the label sits in the account menu, never pinned over the page: closed, it shows nowhere; opened, it flows inside the menu, fits the window and covers no control. */
async function checkInMenu(page: Page, sha: string, at: Date) {
  const label = page.locator('.version-label');
  await expect(label).toBeHidden();
  const menu = page.locator('details.account-menu');
  await menu.locator('summary').click();
  await expect(menu.locator('.account-menu-panel .version-label')).toBeVisible();
  const placement = await label.evaluate(node => {
    const box = node.getBoundingClientRect();
    const controls = [...document.querySelectorAll('.account-menu-panel button, .account-menu-panel a[href], .account-menu-panel input, .account-menu-panel [tabindex]:not([tabindex="-1"])')]
      .filter(other => !other.contains(node) && (() => { const r = other.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left < box.right && r.right > box.left && r.top < box.bottom && r.bottom > box.top; })())
      .map(other => other.outerHTML.slice(0, 120));
    return { position: getComputedStyle(node).position, left: box.left, right: box.right, top: box.top, bottom: box.bottom, controls };
  });
  expect(placement.position).not.toBe('fixed');
  expect(placement.left).toBeGreaterThanOrEqual(0);
  expect(placement.right).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(placement.top).toBeGreaterThanOrEqual(0);
  expect(placement.bottom).toBeLessThanOrEqual(page.viewportSize()!.height);
  expect(placement.controls).toEqual([]);
  await checkReadable(page, sha, at);
  await menu.locator('summary').click();
  await expect(label).toBeHidden();
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 380, height: 844 }]) {
  test(`e2e:dashboard-version-label — the label names the served commit and when it was updated, readable in the account menu at ${viewport.width} px, and lights up on a new deploy`, async ({ browser }) => {
    test.setTimeout(120_000);
    const database = await signInDatabase();
    const site = await temporaryDirectory('version-label');
    await symlink(process.env.MAINWORKS_BROWSER_DIST!, join(site, 'dist'));
    // Both planes listen on one port, as one URL does across a deploy; the page talks to whichever is serving it.
    const port = await freePort();
    const deployedAt = new Date(Date.now() - 5 * 60_000);
    let http = await deploy(database.url, site, first, deployedAt, port);
    const page = await browser.newPage({ viewport }); await serveXterm(page);
    try {
      const served = async () => (await (await fetch(`${http.url}/api/status`, { headers: { Authorization: 'Bearer test-human-operator' } })).json() as { build: { commit: string } }).build.commit;
      expect(await served()).toBe(first);
      const { code } = await (await fetch(`${http.url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator' } })).json() as { code: string };
      await page.goto(`${http.url}/#sign-in=${code}&work`);
      await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible(settled);
      const label = page.locator('.version-label');
      await expect(label).toHaveText(new RegExp(`^${PRODUCT_NAME} ${first.slice(0, 7)} · Updated [56]m ago$`), settled);
      await checkInMenu(page, first, deployedAt);
      const calm = await label.evaluate(node => getComputedStyle(node).color);

      // The Lead page's live session.
      await page.locator('[data-nav="lead"]').click();
      await page.getByRole('tab', { name: 'Live session' }).click();
      await expect(page.locator('.xterm-rows')).toContainText('screen of w1:master', settled);
      await expect(label).toHaveText(new RegExp(`${first.slice(0, 7)} · Updated [56]m ago$`));
      await checkInMenu(page, first, deployedAt);

      // A deploy: the plane restarts at a new commit on the same port; the label follows on the page's own poll, with no reload, and stands out.
      await http.close();
      const redeployedAt = new Date();
      http = await deploy(database.url, site, second, redeployedAt, port);
      expect(await served()).toBe(second);
      await expect(label).toHaveText(`${PRODUCT_NAME} ${second.slice(0, 7)} · Updated just now`, follows);
      await expect(label).toHaveClass(/\bfresh\b/);
      expect(await label.evaluate(node => getComputedStyle(node).color)).not.toBe(calm);
      await checkInMenu(page, second, redeployedAt);
      expect(await page.evaluate(() => performance.getEntriesByType('navigation').length)).toBe(1);
    } finally { await page.close(); await http.close(); await database.close(); }
  });
}
