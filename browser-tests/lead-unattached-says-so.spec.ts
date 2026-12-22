import { test, expect, type Page } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { signInDatabase } from '../tests/helpers/sign-in-database';
import { serveXterm } from './xterm';
import { saveMasterState } from './master-state';

// The page this proof captures is the not-attached one (below), so the runner's own end-of-test
// capture, which would show the delivered state, stays off here.
test.use({ screenshot: 'off' });

const settled = { timeout: 15_000 };
const lines = ['What do you need from me?', 'The release check is stuck again.'];

/**
 * e2e:lead-unattached-says-so (GY-4822): the Lead page never again says Lead is connecting… forever.
 * A real browser signs in as the operator to the real control plane serving the built dashboard with
 * the stub herdr Lead pane, and the plane never answers a terminal upgrade, as on 12-04. After 15 s
 * without a Lead session the status line says the Lead is not attached here and when it last was, the
 * box says messages queue until it attaches, and two messages sent meanwhile show as Queued, typed
 * into no pane, and survive a reload. When the plane answers again each queued line is typed into the
 * Lead's pane, recorded in the typed history, and shows once as Delivered.
 */
test('e2e:lead-unattached-says-so — after 15 s with no Lead session the Lead page says so and queues the owner’s messages, then delivers them when the Lead attaches, at 1280x800', async ({ browser }, testInfo) => {
  test.setTimeout(240_000);
  const site = await temporaryDirectory('lead-unattached');
  await symlink(process.env.MAINWORKS_BROWSER_DIST!, join(site, 'dist'));
  const database = await signInDatabase();
  // The Lead's pane exists on its host the whole time (the stub's daemon state); only the page's terminal never reaches it.
  const stateFile = join(site, 'master.daemon.json');
  await saveMasterState(stateFile, { master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'working', since: new Date().toISOString() });
  const logFile = join(site, 'herdr.log');
  const child = fork(resolve('tests/helpers/terminal-server.ts'), [database.url, site], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, PATH: `${resolve('fixtures/herdr-terminal-stub')}${delimiter}${process.env.PATH}`, HOME: site, HERDR_STUB_LOG: logFile, HERDR_STUB_STATE: stateFile, MAINWORKS_TEST_BRIDGE_STATE: stateFile, MAINWORKS_HERDR_CONFIG_HOME: '', MAINWORKS_HERDR_SESSION: '' } });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  const terminals = async (type: 'hold-terminals' | 'release-terminals') => {
    const answered = once(child, 'message'); child.send({ type });
    await answered;
  };
  /** What reached the Lead's pane, as the stub recorded every terminal.input command. */
  const paneInput = async () => (await readFile(logFile, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(entry => JSON.parse(entry)).filter(entry => entry.command?.type === 'terminal.input').map(entry => entry.command.text as string).join('');
  /** The typed history, as the control plane records each line a person types into the Lead's pane. */
  const history = async () => ((await (await fetch(`${url}/api/typed-input`, { headers: { Authorization: 'Bearer test-human-operator' } })).json() as { typed: { who: string; text: string }[] }).typed);
  const messages = (page: Page, text: string) => page.locator('.lead-entry[data-kind="message"]').filter({ hasText: text });
  const marks = async (page: Page, mark: 'Queued' | 'Delivered') => {
    for (const text of lines) {
      await expect(messages(page, text), `${text} shows once`).toHaveCount(1);
      await expect(messages(page, text).locator('[data-lead-mark]'), `${text} is marked ${mark}`).toHaveText(mark);
    }
  };

  let context: import('@playwright/test').BrowserContext | undefined;
  try {
    // The plane never answers a terminal upgrade, as the owner saw on 12-04.
    await terminals('hold-terminals');
    const { code } = await (await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator' } })).json() as { code: string };
    context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await serveXterm(context);
    const page = await context.newPage();
    await page.goto(`${url}/#sign-in=${code}&master`);
    const status = page.locator('.lead-status');
    const conversation = page.getByRole('region', { name: 'Conversation with the Lead' });
    await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
    await expect(conversation).toBeVisible(settled);

    // AC-1: after 15 s without a Lead session, one line says so and when the Lead last was, instead of connecting.
    await expect(status).toHaveAttribute('data-lead-state', 'unattached', { timeout: 40_000 });
    await expect(status).toContainText('Lead is not attached here');
    await expect(status).toContainText(/last attached (just now|\d+m)/);
    await expect(status).not.toContainText('connecting');
    await expect(page.locator('.lead-box-note').filter({ hasText: 'queued' })).toBeVisible(settled);
    await expect(page.locator('.lead-box-note').filter({ hasText: 'queued' })).toContainText('when it attaches');

    // The messages sent meanwhile are queued: marked so, typed into no pane, in no history.
    for (const [index, text] of lines.entries()) {
      await page.locator('#lead-message').fill(text);
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(page.locator('#lead-message')).toHaveValue('', settled);
      await expect(messages(page, text).locator('[data-lead-mark]')).toHaveText('Queued', settled);
      if (index) await expect(messages(page, lines[0]!)).toHaveCount(1);
    }
    expect(await paneInput(), 'nothing is typed while no Lead session is attached').not.toContain(lines[0]);
    expect((await history()).some(entry => lines.includes(entry.text)), 'the history holds nothing until the Lead receives it').toBe(false);
    // AC-2: the page works at 1280 px, and the state is kept for product review.
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal scroll at 1280 px').toBe(0);
    expect(page.viewportSize()).toEqual({ width: 1280, height: 800 });
    const shots = process.env.E2E_SCREENSHOTS_DIR ?? 'test-results/screenshots/lead-unattached-says-so';
    await mkdir(shots, { recursive: true });
    const shot = join(shots, 'lead-unattached-1280x800.png');
    await page.screenshot({ path: shot });
    await testInfo.attach('lead-unattached-1280x800', { path: shot, contentType: 'image/png' });
    // The same state at 390 px fits with no horizontal scroll (kept beside the shot, as a JPEG so the 1280x800 one stays the case's).
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(status).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal scroll at 390 px').toBe(0);
    await testInfo.attach('lead-unattached-390x844', { body: await page.screenshot({ type: 'jpeg', quality: 70 }), contentType: 'image/jpeg' });
    await page.setViewportSize({ width: 1280, height: 800 });

    // A reload loses nothing: both messages are still queued, each once. (A sign-in link leaves no address, so the page is opened again.)
    await page.reload();
    await page.evaluate(() => { location.hash = '#master'; });
    await expect(messages(page, lines[1]!).locator('[data-lead-mark]')).toHaveText('Queued', { timeout: 15_000 });
    await marks(page, 'Queued');

    // AC-1: the plane answers again and the Lead's pane attaches; each queued line is delivered, once.
    await terminals('release-terminals');
    await expect(status).toContainText('Lead is working', { timeout: 40_000 });
    await expect(messages(page, lines[0]!).locator('[data-lead-mark]')).toHaveText('Delivered', { timeout: 20_000 });
    await expect(messages(page, lines[1]!).locator('[data-lead-mark]')).toHaveText('Delivered', { timeout: 20_000 });
    for (const text of lines) {
      await expect.poll(paneInput, settled).toContain(`\x1b[200~${text}\x1b[201~`);
      await expect.poll(async () => (await history()).filter(entry => entry.who === 'operator' && entry.text === text).length, settled).toBe(1);
    }
    await marks(page, 'Delivered');
    await context.close();
  } finally {
    for (const open of context?.pages() ?? []) await open.close().catch(() => {});
    await context?.close().catch(() => {});
    const ended = once(child, 'exit'); child.send('stop'); await ended;
    await database.close(); await rm(site, { recursive: true, force: true });
  }
});
