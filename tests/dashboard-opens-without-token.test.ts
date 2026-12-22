import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser } from '@playwright/test';
import { startPlane } from '../browser-tests/signed-in.js';
import { patchEnv } from './helpers/env.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';

// GY-5657: a local dashboard holds no token, so it must not wait on a token check. The shell (header,
// navigation and the open page) renders at once, the Work table opens on its snapshot while
// /api/status is still held, and nothing on the page ever says "Verifying connection…", asks for a
// token or uses token wording. requireBrowserToken keeps the form, and an ended stored session
// returns to it.

const operator = { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json' };
const tokenWording = /\btoken\b/i;

/** A watched browser whose body text is sampled from before first paint for any token-check wording. */
async function watchedPage(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.addInitScript({ content: `(() => {
    const seen = [];
    window.__tokenCheckText = seen;
    const sample = () => {
      const text = document.body ? document.body.innerText : '';
      for (const phrase of ['Verifying connection', 'Access token', 'Reconnecting']) if (text.includes(phrase) && !seen.includes(phrase)) seen.push(phrase);
    };
    new MutationObserver(sample).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  })();` });
  return { context, page };
}

/** A gate one page read waits behind until the test releases it. */
function gate() {
  let release = () => {}, reach = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { reach = resolve; });
  return { held, release, state: { waited: 0, reached, reach } };
}

test('e2e:dashboard-opens-without-token — a tokenless local dashboard opens at once and its Work table reads while status is held; requireBrowserToken and an ended session still show the form', { timeout: 180_000 }, async () => {
  await ensureDashboardBuilt(process.cwd());
  const plane = await startPlane('dashboard_opens_without_token');
  const browser = await chromium.launch();
  try {
    const filed = await fetch(`${plane.url}/api/work`, { method: 'POST', headers: { ...operator, 'Idempotency-Key': 'dashboard-opens-without-token' },
      body: JSON.stringify({ title: 'The dashboard opens straight to the work', why: 'The owner sees the work at once.', simplest: 'Render the page while its reads land.', type: 'feature',
        criteria: [{ id: 'AC-1', text: 'It opens at once', proofs: ['e2e:dashboard-opens-without-token'] }] }) });
    assert.equal(filed.status, 200, await filed.clone().text());

    // AC-1: the first reads are all held; the shell is still there at once, with no sign-in and no token wording.
    const { context, page } = await watchedPage(browser);
    const snapshots = gate(), boards = gate(), statuses = gate();
    await page.route('**/api/work-snapshot', async route => { snapshots.state.waited++; snapshots.state.reach(); await snapshots.held; await route.continue(); });
    await page.route('**/api/board', async route => { boards.state.waited++; await boards.held; await route.continue(); });
    await page.route('**/api/status', async route => { statuses.state.waited++; statuses.state.reach(); await statuses.held; await route.continue(); });
    try {
      await page.goto(`${plane.url}/#work`);
      await page.locator('header.main-top-bar').waitFor({ state: 'visible', timeout: 5_000 });
      await page.getByRole('navigation', { name: 'Main' }).waitFor({ state: 'visible', timeout: 5_000 });
      await snapshots.state.reached;
      assert.deepEqual(await page.evaluate(() => (window as any).__tokenCheckText), [], 'no token-check wording and no Reconnecting is ever painted');
      assert.match(await page.locator('.caretaker-count').innerText(), /checking/, 'the caretaker pill says it is checking, not that the connection was lost');
      assert.equal(await page.getByLabel('Access token').count(), 0, 'no token field');
      assert.doesNotMatch(await page.locator('body').innerText(), tokenWording, 'no token wording before the first read answers');

      // The data lands while /api/status is still held: the Work table must be visible before the status answers.
      snapshots.release(); boards.release();
      await statuses.state.reached;
      const row = page.locator('table.work-table tbody [data-row]').first();
      await row.waitFor({ state: 'visible', timeout: 15_000 });
      await page.getByRole('heading', { name: 'Work', exact: true, level: 1 }).waitFor({ state: 'visible' });
      assert.ok(statuses.state.waited > 0, 'the Work table is visible while the status read is held');
      assert.deepEqual(await page.evaluate(() => (window as any).__tokenCheckText), [], 'no token-check wording while the table shows');
      assert.doesNotMatch(await page.locator('body').innerText(), tokenWording, 'no token wording while the table shows');

      statuses.release();
      await page.locator('header.main-top-bar .repo-pill').waitFor({ state: 'visible', timeout: 15_000 });
      assert.doesNotMatch(await page.locator('body').innerText(), tokenWording, 'no token wording once the status answers');
    } finally {
      snapshots.release(); boards.release(); statuses.release();
      await context.close();
    }

    // AC-1: a first read that fails (the control plane starting after a deploy, or the network) still opens the
    // Work page once the server answers, without a reload and without token wording.
    for (const failure of ['503', 'network'] as const) {
      const retried = await watchedPage(browser);
      let snapshotReads = 0;
      await retried.page.route('**/api/work-snapshot', async route => {
        if (snapshotReads++ > 0) return route.continue();
        if (failure === '503') return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'The control plane is starting' }) });
        await route.abort('failed');
      });
      try {
        await retried.page.goto(`${plane.url}/#work`);
        await retried.page.locator('header.main-top-bar').waitFor({ state: 'visible', timeout: 5_000 });
        await retried.page.locator('table.work-table tbody [data-row]').first().waitFor({ state: 'visible', timeout: 20_000 });
        assert.ok(snapshotReads > 1, `the first read (${failure}) failed and was read again`);
        assert.deepEqual(await retried.page.evaluate(() => (window as any).__tokenCheckText), [], 'no token-check wording while it recovers');
        assert.doesNotMatch(await retried.page.locator('body').innerText(), tokenWording, 'no token wording while it recovers');
      } finally { await retried.context.close(); }
    }

    // AC-2: requireBrowserToken leaves a tokenless browser on the form.
    const restoreRequire = patchEnv({ MAINWORKS_REQUIRE_BROWSER_TOKEN: 'true' });
    try {
      const required = await watchedPage(browser);
      try {
        await required.page.goto(`${plane.url}/#work`);
        await required.page.getByLabel('Access token').waitFor({ state: 'visible', timeout: 15_000 });
        assert.equal(await required.page.locator('header.main-top-bar').count(), 0, 'no dashboard without the required token');
      } finally { await required.context.close(); }

      // AC-2: a stored token whose session ended returns to the form too.
      const link = await (await fetch(`${plane.url}/api/sign-in-links`, { method: 'POST', headers: operator })).json() as { code: string };
      const redeemed = await (await fetch(`${plane.url}/api/sign-in`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: link.code }) })).json() as { token: string };
      assert.match(redeemed.token, /^gyh_/, 'the sign-in link opened a human session');
      assert.equal((await fetch(`${plane.url}/api/sign-out`, { method: 'POST', headers: { Authorization: `Bearer ${redeemed.token}` } })).status, 200);
      const endedContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await endedContext.addInitScript(token => localStorage.setItem('mainworks-token', token), redeemed.token);
      const ended = await endedContext.newPage();
      try {
        await ended.goto(`${plane.url}/#work`);
        await ended.getByLabel('Access token').waitFor({ state: 'visible', timeout: 15_000 });
        assert.equal(await ended.locator('header.main-top-bar').count(), 0, 'an ended session leaves the dashboard');
      } finally { await endedContext.close(); }
    } finally { restoreRequire(); }
  } finally {
    await browser.close();
    await plane.close();
  }
});
