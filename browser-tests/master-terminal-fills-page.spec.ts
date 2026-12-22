import { test, expect, type Browser, type Page } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFile, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { withDatabase } from '../tests/helpers/postgres';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { bridgeTerminals } from '../src/master/terminal-bridge';
import { terminalSessionReader } from '../src/master/terminal-session';
import type { MasterConfig } from '../src/master/profiles';
import { serveXterm } from './xterm';
import { fillsThePage } from './terminal-fill';

const settled = { timeout: 15_000 };

async function fixture() {
  const site = await temporaryDirectory('master-fills');
  await symlink(process.env.MAINWORKS_BROWSER_DIST!, join(site, 'dist'));
  const database = await withDatabase('master_fills'); await database.init();
  const child = fork(resolve('tests/helpers/terminal-server.ts'), [(database.pool.options as { connectionString: string }).connectionString, site], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, PATH: join(site, 'empty'), HOME: site, MAINWORKS_HERDR_CONFIG_HOME: '', MAINWORKS_HERDR_SESSION: '' },
  });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  const original = { ...process.env };
  process.env.PATH = `${resolve('fixtures/herdr-terminal-stub')}${delimiter}${process.env.PATH}`;
  process.env.HERDR_STUB_LOG = join(site, 'herdr.log');
  process.env.HERDR_STUB_STATE = join(site, 'master.daemon.json');
  process.env.MAINWORKS_HERDR_CONFIG_HOME = ''; process.env.MAINWORKS_HERDR_SESSION = '';
  // The pane Herdr laid out at 70 columns, as in the owner's report.
  await writeFile(join(site, 'master.daemon.json'), JSON.stringify({
    master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'idle', pane: { cols: 70, rows: 20 },
  }));
  const stopping = new AbortController();
  await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', stopping.signal, done, terminalSessionReader(() => ({ credentialFile: join(site, 'master.token') }) as MasterConfig)));
  const inputs = async () => (await readFile(join(site, 'herdr.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.command?.type === 'terminal.input');
  return { url, child, inputs, stop: async () => {
    stopping.abort();
    const ended = once(child, 'exit'); child.send('stop'); await ended; await database.close();
    process.env = original;
  } };
}

async function open(browser: Browser, url: string, width: 1280 | 390, viewer: 'typing' | 'read-only') {
  const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 } });
  await serveXterm(context);
  const page = await context.newPage();
  await page.addInitScript(() => {
    let original: any;
    Object.defineProperty(window, 'Terminal', { configurable: true, get: () => original, set: value => {
      original = class extends value { constructor(options: unknown) { super(options); (window as any).testTerminal = this; } };
    } });
  });
  if (viewer === 'typing') {
    const { code } = await (await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator' } })).json() as { code: string };
    await page.goto(`${url}/#sign-in=${code}&master`);
    await openLiveSession(page);
  } else {
    await page.addInitScript(() => sessionStorage.setItem('mainworks-token', 'test-reader'));
    await page.goto(`${url}/#master/live`);
  }
  await expect(page.getByRole('status')).toContainText(viewer === 'typing' ? 'You can type here' : 'View only', settled);
  return { page, close: () => context.close() };
}


/** The sign-in link opens the Lead page on its conversation; its live session is its own address. */
const openLiveSession = async (page: Page) => {
  await expect(page.getByRole('heading', { name: 'Lead', exact: true })).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => { location.hash = '#master/live'; });
};

test('e2e:master-terminal-fills-page — the Lead live terminal fills the page on open, after navigating back and after a reconnect, for typing and read-only viewers at 1280 px and 390 px', async ({ browser }) => {
  test.setTimeout(240_000);
  const f = await fixture();
  try {
    for (const width of [1280, 390] as const) for (const viewer of ['typing', 'read-only'] as const) {
      const { page, close } = await open(browser, f.url, width, viewer);
      try {
        // First open.
        await fillsThePage(page);
        // Away to Work and back to Lead: the page mounts a new terminal.
        const menu = page.getByRole('navigation', { name: 'Main' });
        await menu.getByRole('link', { name: 'Work', exact: true }).click();
        await expect(page.locator('.terminal-host')).toHaveCount(0);
        await menu.getByRole('link', { name: /^Lead/ }).click();
        await openLiveSession(page);
        await fillsThePage(page);
        // A reconnect: the server drops the socket and the page dials back in.
        f.child.send('drop-terminals');
        await expect(page.locator('.live-terminal')).toHaveAttribute('data-terminal', 'reconnecting', settled);
        await expect(page.locator('.live-terminal')).toHaveAttribute('data-terminal', viewer === 'typing' ? 'control' : 'observe', settled);
        await fillsThePage(page);
        if (viewer === 'read-only') {
          // Still no way to send input: typed keys never reach the pane and the phone keys stay disabled.
          await page.locator('.terminal-host').click();
          await page.keyboard.type('rm -rf'); await page.keyboard.press('Enter');
          await page.waitForTimeout(300);
          expect((await f.inputs()).map(entry => entry.command.text).join('')).not.toContain('rm -rf');
          if (width === 390) await expect(page.getByRole('group', { name: 'Terminal keys' }).getByRole('button', { name: 'Enter' })).toBeDisabled();
        }
      } finally { await close(); }
    }
  } finally { await f.stop(); }
});
