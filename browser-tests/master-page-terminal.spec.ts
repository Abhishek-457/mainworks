import { test, expect, type Page } from '@playwright/test';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rm, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import { delimiter, join, resolve } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { signInDatabase } from '../tests/helpers/sign-in-database';
import { serveXterm } from './xterm';
import { openSetting } from './settings-row';

// This spec proves motion, so it asks for it over the suite's reduced-motion default.
test.use({ reducedMotion: 'no-preference' });

const stub = resolve('fixtures/herdr-terminal-stub');
const settled = { timeout: 15_000 };

/** The status a WebSocket handshake to /api/terminal answers with, carrying TOKEN as the dashboard does. */
const handshake = (url: string, token?: string) => new Promise<number>((done, fail) => {
  const call = request(`${url}/api/terminal`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'), ...(token ? { 'Sec-WebSocket-Protocol': `mainworks, ${token}` } : {}) } });
  call.on('upgrade', (response, socket) => { socket.destroy(); done(response.statusCode!); });
  call.on('response', response => { response.resume(); done(response.statusCode!); });
  call.on('error', fail); call.end();
});

test('e2e:master-page-terminal — the operator types into the master pane live; others watch read-only; closing detaches; workers offer no terminal', async ({ browser }) => {
  // Three cold browser sessions run in sequence here (operator, reader, Workers), each with its own
  // sign-in and terminal handshake, beside a suite that runs in parallel: like master-page-paste it
  // carries a budget that load cannot eat.
  test.setTimeout(90_000);
  const database = await signInDatabase();
  const site = await temporaryDirectory('master-terminal');
  const log = join(site, 'herdr.log');
  // The server serves ./dist: the bundle Playwright's web server built.
  await symlink(process.env.MAINWORKS_BROWSER_DIST!, join(site, 'dist'));
  const child = fork(resolve('tests/helpers/terminal-server.ts'), [database.url, site], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, PATH: `${stub}${delimiter}${process.env.PATH}`, HERDR_STUB_LOG: log, MAINWORKS_HERDR_CONFIG_HOME: '', MAINWORKS_HERDR_SESSION: '' } });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const rows = (page: Page) => page.locator('.xterm-rows');
  try {
    // With no token, a client that is no browser is the local viewer, who may not open the pane (GY-5349); a
    // token nobody holds is refused as unauthenticated. Each is refused before any upgrade.
    expect(await handshake(url)).toBe(403);
    expect(await handshake(url, 'not-a-token')).toBe(401);

    // The operator signs in from a link straight to the Lead's live session and sees the master's screen.
    const { code } = await (await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator' } })).json() as { code: string };
    const operator = await browser.newPage(); await serveXterm(operator);
    await operator.goto(`${url}/#sign-in=${code}&master`);
    await expect(operator.getByRole('heading', { name: 'Lead', exact: true })).toBeVisible(settled);
    await operator.evaluate(() => { location.hash = '#master/live'; });
    await expect(rows(operator)).toContainText('screen of w1:master', settled);
    await expect(operator.getByRole('status')).toContainText('You can type here', settled);
    // The master is at work, and the pane stays interactive; GY-5363 removed the terminal's scanlines and scanning line.
    await expect(operator.locator('.live-terminal')).toHaveClass(/working/, settled);
    expect(await operator.locator('.terminal-host').evaluate(host => getComputedStyle(host, '::before').animationName)).toBe('none');
    // It types a line and sees it echoed back through the WebSocket.
    await operator.locator('.terminal-host').click();
    await operator.keyboard.type('status please');
    await operator.keyboard.press('Enter');
    await expect(rows(operator)).toContainText('status please', settled);
    expect((await calls()).some(entry => entry.args?.slice(0, 4).join(' ') === 'terminal session control w1:master')).toBe(true);
    // The typed line is in history, attributed to the human who typed it.
    await expect.poll(async () => (await database.store.pool.query("SELECT actor, payload FROM events WHERE kind='master.terminal.input'")).rows, settled)
      .toEqual([{ actor: 'operator', payload: { pane: 'w1:master', line: 'status please' } }]);

    // A reader's session sees the same screen, read-only: what it types never reaches the pane.
    const reader = await browser.newPage(); await serveXterm(reader);
    await reader.addInitScript(() => sessionStorage.setItem('mainworks-token', 'test-reader'));
    await reader.goto(`${url}/#master/live`);
    await expect(rows(reader)).toContainText('screen of w1:master', settled);
    await expect(reader.getByRole('status')).toContainText('View only', settled);
    await reader.locator('.terminal-host').click();
    await reader.keyboard.type('rm -rf');
    await reader.keyboard.press('Enter');
    expect((await calls()).some(entry => entry.args?.slice(0, 4).join(' ') === 'terminal session observe w1:master')).toBe(true);
    expect((await calls()).filter(entry => entry.command?.type === 'terminal.input').map(entry => entry.command.text).join('')).not.toContain('rm -rf');
    await reader.close();

    // The operator leaves for Workers: the page detaches, Herdr is released, and no pane is closed.
    await operator.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true }).click();
    await openSetting(operator, 'workers');
    await expect.poll(async () => (await calls()).some(entry => entry.pane === 'w1:master' && entry.command?.type === 'terminal.release'), settled).toBe(true);
    expect((await calls()).some(entry => entry.args?.[0] === 'pane' && entry.args?.[1] === 'close')).toBe(false);

    // GY-3259: terminal attachment is the master's alone; a worker's output is its item's run log,
    // and its Workers row (GY-3314) opens that log read-only — no terminal, nothing to type.
    await expect(operator.getByRole('row', { name: /Building/ })).toBeVisible(settled);
    await expect(operator.getByRole('button', { name: 'Watch', exact: true })).toHaveCount(0);
    await operator.close();
  } finally {
    const ended = once(child, 'exit'); child.send('stop'); await ended;
    await database.close(); await rm(site, { recursive: true, force: true });
  }
});
