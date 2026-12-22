import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import type { Principal } from '../src/model.js';
import { localRequest } from './helpers/local-request.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5743: e2e:tailscale-tokenless-login failed on main e4c5881 at "Require browser token stays on: false !== true". Its fresh
// browser signs in with a token and reads Settings › Access for people's toggle as soon as the toggle is visible; the panel
// rendered that toggle unchecked, under "Off by default.", from its first paint, before it had read the setting, so on a
// loaded host the read answered after the assertion. The panel now shows the toggle only once the setting is read. This pin
// holds that first read, as a loaded control plane holds it, over a real control plane whose setting the owner turns on
// and off through the real route and the real page.

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const owner: Principal = { id: 'owner-admin', role: 'admin', sessionKind: 'human', displayName: 'Owner' };
const adminToken = `owner-${'y'.repeat(32)}`;
let url = '';
useTestStore('tokenless-login-pinned', { repository: 'owner/project', credentials: [{ ...owner, token: adminToken }] }, context => { url = context.url; });

/**
 * The seam: the panel's first read of the setting is held until released, as a loaded control plane holds it, then answered by
 * the real control plane. `asked` settles once the panel has asked for the setting.
 */
async function holdFirstRead(context: BrowserContext) {
  let release = () => {}, hasAsked = () => {};
  const held = new Promise<void>(done => { release = done; }), asked = new Promise<void>(done => { hasAsked = done; });
  let first = true;
  await context.route('**/api/browser-access', async route => {
    if (first && route.request().method() === 'GET') { first = false; hasAsked(); await held; }
    await route.continue();
  });
  return { asked, release };
}

const accessRow = (page: Page) => {
  const row = page.locator('details.settings-row[data-setting="access"]');
  return { row, toggle: row.getByLabel('Require browser token') };
};

test('unit:e2e-tailscale-tokenless-login-pinned — a "Require browser token" toggle a browser can see shows the saved setting: none shows while the read is held, then the saved one, on and off', { timeout: 180_000 }, async () => {
  await ensureDashboardBuilt(process.cwd());
  // A real write: the owner turns the setting on through the real route.
  const turnedOn = await localRequest(url, '/api/browser-access', { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` }, body: { requireBrowserToken: true } });
  assert.deepEqual([turnedOn.status, turnedOn.body.requireBrowserToken], [200, true]);
  const browser = await chromium.launch();
  const releases: (() => void)[] = [];
  try {
    // As the case's fresh browser: signed in with a token, on Settings › Access for people, the toggle read as soon as it is visible.
    const signedIn = await browser.newContext();
    const on = await holdFirstRead(signedIn); releases.push(on.release);
    const page = await signedIn.newPage();
    await page.goto(`${url}/#access`);
    await page.getByLabel('Access token').fill(adminToken);
    await page.getByRole('button', { name: 'Open control plane' }).click();
    await page.locator('header.main-top-bar').waitFor({ state: 'visible', timeout: 20_000 });
    const { row, toggle } = accessRow(page);
    await on.asked;
    assert.equal(await toggle.count(), 0, 'no toggle is shown before the setting is read');
    assert.doesNotMatch(await row.innerText(), /Off by default|Anyone on your tailnet|Every browser must sign in/, 'nothing claims a state before the setting is read');
    on.release();
    await toggle.waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await toggle.isChecked(), true, 'Require browser token stays on');
    await row.getByText('Every browser must sign in with a token.').waitFor({ state: 'visible', timeout: 10_000 });
    // The inverse action: the owner turns it off in the page, a real write the control plane keeps.
    await toggle.uncheck();
    await row.getByText('Off by default.').waitFor({ state: 'visible', timeout: 10_000 });
    const saved = await localRequest(url, '/api/browser-access', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.deepEqual([saved.status, saved.body.requireBrowserToken], [200, false]);
    await signedIn.close();

    // A browser on this machine with no token is the owner: an off setting is shown the same way, once read.
    const local = await browser.newContext();
    const off = await holdFirstRead(local); releases.push(off.release);
    const localPage = await local.newPage();
    await localPage.goto(`${url}/#access`);
    await localPage.locator('header.main-top-bar').waitFor({ state: 'visible', timeout: 20_000 });
    const localAccess = accessRow(localPage);
    await off.asked;
    assert.equal(await localAccess.toggle.count(), 0, 'no toggle is shown before an off setting is read either');
    off.release();
    await localAccess.toggle.waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await localAccess.toggle.isChecked(), false, 'Require browser token defaults to off');
    await local.close();
  } finally {
    for (const release of releases) release();
    await browser.close();
  }
});

test('unit:e2e-tailscale-tokenless-login-pinned — a read that fails shows the failure, no setting, and reloading reads it', { timeout: 120_000 }, async () => {
  await ensureDashboardBuilt(process.cwd());
  // A browser on this machine opens without a token only while the setting is off.
  const turnedOff = await localRequest(url, '/api/browser-access', { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` }, body: { requireBrowserToken: false } });
  assert.deepEqual([turnedOff.status, turnedOff.body.requireBrowserToken], [200, false]);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    // The control plane's own answer while it starts after a deploy (src/server/main.ts).
    const starting = '**/api/browser-access';
    await context.route(starting, route => route.fulfill({ status: 503, json: { error: 'Startup initialization has not completed; retry shortly', retryable: true } }));
    const page = await context.newPage();
    await page.goto(`${url}/#access`);
    const { row, toggle } = accessRow(page);
    const failure = row.getByRole('alert');
    await failure.waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await toggle.count(), 0, 'a setting that was not read is not shown as off');
    assert.doesNotMatch(await row.innerText(), /Off by default|Anyone on your tailnet/, 'nothing claims a state the panel could not read');
    assert.equal(await failure.innerText(), 'Browser sign-in settings could not be read (Startup initialization has not completed; retry shortly). Reload to try again.');
    // The line's advice holds: once the control plane answers, a reload reads the setting.
    await context.unroute(starting);
    await page.reload();
    await toggle.waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await toggle.isChecked(), false);
    assert.equal(await row.getByRole('alert').count(), 0);
  } finally { await browser.close(); }
});
