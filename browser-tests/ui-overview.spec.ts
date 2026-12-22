import { checkBuilderList } from './builder-ui-preflight';
import { test, expect } from '@playwright/test';
import { answered, openLivePlane, signIn } from './signed-in';
import { serveXterm } from './xterm';

test('e2e:ui-overview — real Overview opens state details and unfinished onboarding', async ({ page, context }) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(15_000);
  const plane = await openLivePlane(context, 'ui-overview');
  let visits = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/home-visit') visits++; });
  try {
    await signIn(page, '#overview', 'test-human-operator');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
    await expect.poll(() => visits).toBe(1);
    await expect(page.getByRole('region', { name: 'Details', exact: true })).toHaveCount(0);
    for (const label of ['Building', 'In review', 'Queued', 'Held', 'Awaiting release']) {
      await page.getByRole('button', { name: new RegExp(`^0 ${label}$`) }).click();
      await expect(page.getByRole('region', { name: 'Details', exact: true })).toContainText(label);
    }
    await page.getByRole('region', { name: 'Details', exact: true }).getByRole('button', { name: 'Close', exact: true }).click(); // GY-5362: Close shuts the open list.
    await expect(page.getByRole('region', { name: 'Details', exact: true })).toHaveCount(0);
    await page.route('**/api/work-snapshot?view=closed&unreleased=1', route => route.fulfill({ status: 503, json: { error: 'History unavailable' } }));
    await page.getByRole('button', { name: '0 Awaiting release', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Details', exact: true })).toContainText('Could not load work.');
    await page.getByRole('button', { name: '0 Held', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Details', exact: true })).toContainText('No changes.');
    await page.unroute('**/api/work-snapshot?view=closed&unreleased=1');
    const guide = page.getByRole('button', { name: 'Manager guide', exact: true });
    expect(await guide.evaluate(el => getComputedStyle(el).backgroundColor)).toBe(await page.locator('.overview-stations button').first().evaluate(el => getComputedStyle(el).backgroundColor));
    await page.getByText('Onboarding', { exact: true }).click();
    await expect(page.getByRole('button', { name: 'Onboarding', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-first-run-step]')).toBeVisible();
  } finally { await plane.close(); }
});

import { overviewWorkload, verifyOverviewDelivery } from './overview-workload';
import { api, apiOk } from '../tests/helpers/api';

test('e2e:ui-overview — full workload, operator and viewer controls, failure and recovery', async ({ page, context }, testInfo) => {
  test.setTimeout(1_800_000);
  page.setDefaultTimeout(15_000);
  const plane = await openLivePlane(context, 'ui-overview-workload', { principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
    { id: 'viewer', role: 'reader', token: 'test-viewer' },
  ] });
  await serveXterm(context);
  try {
    const workload = await overviewWorkload(plane.engine);
    const verification = await verifyOverviewDelivery(plane.engine, workload.recent);
    expect((await verification.observe(false)).verification.status).not.toBe('verified');
    const snapshot = await apiOk(plane.url, 'test-human-operator', 'work-snapshot', { headers: { 'X-Mainworks-View': 'dashboard' } });
    expect(snapshot.counts.delivered).toBe(4000);
    for (const token of ['test-human-operator', 'test-viewer']) {
      await workload.heartbeat();
      await apiOk(plane.url, token, 'home-visit');
      const obsolete = await apiOk(plane.url, 'test-human-operator', 'work', { body: { type: 'chore', title: 'Retire an old request', why: 'Remove work the owner no longer needs', simplest: 'Close the obsolete request', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] } });
      await apiOk(plane.url, 'test-human-operator', `work/${obsolete.id}/close`, { body: { kind: 'obsolete', reason: 'The original request no longer applies' } });
      await signIn(page, '#overview', token);
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '5 Held', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '25 Queued', exact: true })).toBeVisible();
      // The five held changes are the Lead's deliberate holds, not blockers: no banner.
      await expect(page.locator('[data-overview-alert]')).toHaveCount(0);
      await expect(page.locator('[data-goal="Reliable delivery"]')).toContainText('of 4031 merged · 0 live-verified');
      for (const [width, height] of [[1280, 800], [390, 844]]) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const bottom = await page.getByRole('region', { name: 'Active milestones', exact: true }).evaluate(el => el.getBoundingClientRect().bottom);
        expect(bottom).toBeLessThan(height);
        await page.screenshot({ path: testInfo.outputPath(`overview-${token}-${width}.png`), fullPage: true });
      }
      for (const label of ['Building', 'In review', 'Queued', 'Held', 'Awaiting release']) {
        await page.getByRole('button', { name: new RegExp(`^\\d+ ${label}$`) }).click();
        await expect(page.getByRole('region', { name: 'Details', exact: true })).toContainText(label);
        const expectedRows: Record<string, number> = { Building: 1, 'In review': 0, Queued: 25, Held: 5, 'Awaiting release': 4000 };
        const panel = page.getByRole('region', { name: 'Details', exact: true });
        await expect(panel.locator('.overview-items > li')).toHaveCount(Math.min(5, expectedRows[label]));
        if (expectedRows[label] > 5) {
          for (const [width, height] of [[1280, 800], [390, 844]]) {
            await page.setViewportSize({ width, height });
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await page.screenshot({ path: testInfo.outputPath(`overview-list-${label}-${token}-${width}.png`), fullPage: true });
          }
          await checkBuilderList(panel, '.overview-items > li', expectedRows[label]);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      await page.locator('[data-goal="Reliable delivery"]').click();
      await expect(page.getByRole('region', { name: 'Details', exact: true }).locator('.overview-items > li')).toHaveCount(5);
      await page.getByRole('button', { name: 'Show 26 more', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Details', exact: true }).locator('.overview-items > li')).toHaveCount(31);
      await expect(page.getByRole('button', { name: 'Onboarding', exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: 'Incidents and health' }).click();
      await expect(page.getByRole('region', { name: 'Factory health' })).toBeVisible();
      await page.getByRole('button', { name: 'Activity since last visit' }).click();
      await expect(page.getByRole('region', { name: 'Details', exact: true }).getByRole('region', { name: 'Since you last looked' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Activity since last visit' })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('button', { name: 'Incidents and health' })).toHaveAttribute('aria-pressed', 'false');
      for (const [width, height] of [[1280, 800], [390, 844]]) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`overview-activity-${token}-${width}.png`), fullPage: true });
      }
      const form = page.getByRole('form', { name: 'Tell the Lead' });
      if (token === 'test-human-operator') {
        await page.getByRole('button', { name: 'Ask why', exact: true }).first().click();
        await expect(form.getByRole('textbox')).toHaveValue('Why did you close “Retire an old request”?');
        await page.getByRole('button', { name: 'Do it differently', exact: true }).first().click();
        await expect(form.getByRole('textbox')).toHaveValue('Instead of closing “Retire an old request”, ');
        await form.getByRole('textbox').fill('Keep release recovery first.');
        await form.getByRole('button', { name: 'Send', exact: true }).click();
        await expect(form).toContainText('Sent to the Lead.');
        const messages = await apiOk(plane.url, token, 'master/messages');
        expect(messages.messages.some((message: { text: string }) => message.text === 'Keep release recovery first.')).toBe(true);
      } else {
        await expect(form).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Ask why', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Do it differently', exact: true })).toHaveCount(0);
        expect((await api(plane.url, token, 'master/messages', { body: { text: 'Forbidden steering' } })).status).toBe(403);
        expect((await api(plane.url, token, `work/${workload.held[0].id}/ready`, { body: {} })).status).toBe(403);
      }
      await page.getByRole('button', { name: 'Manager guide', exact: true }).click();
      // GY-5276: GY-5190 serves the guide from the dashboard; the checklist's link opens it in a new tab.
      const guide = page.getByRole('region', { name: 'First time here?', exact: true }).getByRole('link', { name: 'How Mainworks works', exact: true });
      await expect(guide).toHaveAttribute('href', '/how-mainworks-works.html');
      await expect(guide).toHaveAttribute('target', '_blank');
      for (const [href, heading] of [['#home', 'Overview'], ['#needs-you', 'Needs you'], ['#work', 'Work'], ['#lead', 'Lead'], ['#product', 'Lead']]) {
        await page.getByRole('region', { name: 'First time here?', exact: true }).locator(`a[href="${href}"]`).first().click();
        await expect(page.getByRole('heading', { name: heading, exact: true, level: 1 })).toBeVisible();
        if (href === '#product') await expect(page.getByRole('tabpanel', { name: 'Product', exact: true })).toBeVisible();
        await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
        await page.getByRole('button', { name: 'Manager guide', exact: true }).click();
      }
      await page.getByRole('button', { name: 'Got it', exact: true }).click();
      await expect(page.getByRole('region', { name: 'First time here?' })).toHaveCount(0);
      await page.getByRole('region', { name: 'Human decisions', exact: true }).getByRole('button').click();
      await expect(page.getByRole('heading', { name: 'Needs you', exact: true, level: 1 })).toBeVisible();
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
      await page.getByRole('button', { name: 'Work lists', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Details', exact: true }).locator('.overview-items > li')).toHaveCount(5);
      await page.getByRole('button', { name: 'Show 26 more', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Details', exact: true }).locator('.overview-items > li')).toHaveCount(31);
      await page.getByRole('button', { name: 'Show fewer', exact: true }).click();
      await page.getByRole('button', { name: 'View active work', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible();
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
      await page.getByRole('button', { name: 'Work lists', exact: true }).click();
      await page.getByRole('button', { name: 'Open blocked work', exact: true }).click();
      await expect(page).toHaveURL(/filter=blocked#work/);
      await page.getByLabel('Account menu').click();
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    }
    expect((await verification.observe(true)).verification.status).toBe('verified');
    // The inverse action is a real ready write; a refused reader write above did not clear it.
    await workload.heartbeat();
    await workload.step('ready', workload.held[0], { reason: 'Recovery completed' });
    await signIn(page, '#overview', 'test-human-operator');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await expect(page.locator('[data-goal="Reliable delivery"]')).toContainText('of 4031 merged · 1 live-verified');
    await expect(page.getByRole('button', { name: '4 Held', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '26 Queued', exact: true })).toBeVisible();
    await page.route('**/api/status', route => route.fulfill({ status: 503, json: { error: 'Offline' } }));
    await expect(page.locator('header.main-top-bar')).toContainText('Reconnecting', { timeout: 20_000 });
    await expect(page.getByRole('button', { name: '4 Held', exact: true })).toBeVisible();
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`overview-stale-${width}.png`), fullPage: true });
    }
    await page.unroute('**/api/status');
    await expect(page.locator('header.main-top-bar')).not.toContainText('Reconnecting', { timeout: 20_000 });
    // Failed transport leaves the last known state visible; retry recovers without fabricated data.
    await page.route('**/api/work-snapshot?view=closed&unreleased=1', route => route.fulfill({ status: 503, json: { error: 'Temporary read failure' } }));
    await page.getByRole('button', { name: /^3999 Awaiting release$/ }).click();
    await expect(page.getByRole('region', { name: 'Details', exact: true })).toContainText('Could not load work.');
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`overview-failed-read-${width}.png`), fullPage: true });
    }
    await page.unroute('**/api/work-snapshot?view=closed&unreleased=1');
    await page.getByRole('region', { name: 'Details', exact: true }).getByRole('button', { name: 'Close', exact: true }).click(); // GY-5362: Close shuts the open list.
    await page.getByRole('button', { name: /^3999 Awaiting release$/ }).click();
    await expect(page.getByRole('region', { name: 'Details', exact: true })).toContainText('Delivered change');
  } finally { await plane.close(); }
});

import { randomUUID } from 'node:crypto';
import { lifecycle } from '../tests/helpers/work-lifecycle';
import { requestHumanDecision } from '../src/server/waits';
import type { Services } from '../src/server/routes';
import { operator } from './overview-workload';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy';

test('e2e:ui-overview — a real human decision opens for both roles and only the operator answers', async ({ page, context }) => {
  test.setTimeout(120_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  page.setDefaultTimeout(15_000);
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const plane = await openLivePlane(context, 'overview-human', { principals: [
    { ...operator, token: 'test-human-operator' }, { id: 'viewer', role: 'reader', token: 'test-viewer' },
  ] });
  try {
    const worker = { id: 'builder', role: 'worker' as const };
    const item = await lifecycle(plane.engine, operator, { type: 'chore', title: 'Connect error tracking', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] }, { claim: worker });
    const parked = await requestHumanDecision({ engine: plane.engine } as Services, worker, item.id, { epoch: item.epoch, kind: 'money-or-accounts', needed: 'A paid plan on the error-tracking vendor', reason: 'The integration needs a paid plan', ask: 'Upgrade the error-tracking account.', recommendation: 'Approve the paid plan', why: 'The free plan has no API access.', choices: [{ id: 'upgrade', label: 'Approve the paid plan', outcome: 'provided', input: 'none' }, { id: 'decline', label: 'Keep the free plan', outcome: 'declined', input: 'none' }] }, randomUUID());
    for (const token of ['test-viewer', 'test-human-operator']) {
      await signIn(page, '#overview', token);
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
      await page.getByRole('region', { name: 'Human decisions', exact: true }).getByRole('button', { name: /Upgrade the error-tracking account/ }).click();
      await expect(page.getByRole('heading', { name: 'Connect error tracking', exact: true })).toBeVisible();
      await page.getByRole('button', { name: `Copy ${item.key}`, exact: true }).first().click();
      await expect(page.getByRole('button', { name: `Copied ${item.key}`, exact: true })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(item.key);
      if (token === 'test-viewer') {
        await expect(page.getByRole('button', { name: /Approve the paid plan$/ })).toHaveCount(0);
        expect((await api(plane.url, token, `work/${item.id}/answer`, { body: { request: parked.humanRequest!.id, choice: 'upgrade' } })).status).toBe(403);
      } else {
        // GY-5277: on a loaded host the answer's write outlasted the 5 s a poll allows; wait for its response from before the click.
        const written = answered(page, `work/${item.id}/answer`);
        await page.getByRole('button', { name: /Approve the paid plan$/ }).click();
        await written;
        expect((await plane.store.workItem(item.id))?.humanRequest ?? null).toBeNull();
        expect((await plane.store.workItem(item.id))?.humanRequests?.at(-1)?.answer?.outcome).toBe('provided');
      }
      await page.getByLabel('Account menu').click();
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    }
    await signIn(page, '#overview', 'test-human-operator');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Human decisions', exact: true })).toContainText('0 open');
  } finally { await plane.close(); }
});

import { loopPresenceHeader, loopFetchRefusalHeader, loopHostsHeader } from '../src/model/loop-presence';
import { proposedRuntimes } from '../src/model/registry';

for (const role of ['admin', 'reader'] as const) test(`e2e:ui-overview — onboarding and configured accounts remain reachable as ${role}`, async ({ page, context }, testInfo) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(15_000);
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const plane = await openLivePlane(context, `overview-onboarding-${role}`, { principals: [
    { ...operator, token: 'test-human-operator' }, { id: 'viewer', role: 'reader', token: 'test-viewer' },
    { id: 'loop', role: 'coordinator', token: 'test-loop' },
  ] });
  const token = role === 'admin' ? 'test-human-operator' : 'test-viewer';
  const onboarding = async () => {
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await page.getByRole('button', { name: 'Onboarding', exact: true }).click();
  };
  // GY-5135: a recheck reads the snapshot, status and board together, and the page changes only once all
  // three have answered; on a loaded host that outlasted the 5 s an expect allows. Each click waits for all
  // three reads, as refresh() does, so the expect after it covers only the render (GY-4922).
  const recheck = async (button: 'Check connection' | 'Refresh status') => {
    const reads = Promise.all([answered(page, 'work-snapshot', query => !query.has('view') && !query.has('since')), answered(page, 'status'), answered(page, 'board')]);
    await page.getByRole('button', { name: button, exact: true }).click();
    await reads;
  };
  try {
    await apiOk(plane.url, 'test-loop', 'work-snapshot', { headers: { [loopPresenceHeader]: '5', [loopFetchRefusalHeader]: 'Repository access failed.' } });
    await signIn(page, '#overview', token);
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await page.getByRole('button', { name: 'Onboarding', exact: true }).click();
    await expect(page.locator('[data-first-run-step]')).toHaveAttribute('data-first-run-step', '1');
    await page.locator('[data-terminal-equivalent] summary').click();
    await expect(page.locator('[data-terminal-equivalent]')).toContainText('mainworks up --repo fixture/shop');
    await recheck('Check connection');
    await expect(page.locator('.first-run')).toContainText('Repository access failed.');
    await expect(page.getByRole('button', { name: 'Check connection', exact: true })).toBeEnabled();
    await apiOk(plane.url, 'test-loop', 'work-snapshot', { headers: { [loopPresenceHeader]: '5' } });
    await recheck('Check connection');
    await expect(page.locator('[data-first-run-step]')).toHaveAttribute('data-first-run-step', '2');
    await page.getByRole('button', { name: 'Connect Builder account', exact: true }).click();
    await expect(page).toHaveURL(/#connect$/);
    await onboarding();
    const since = new Date(Date.now() - 3_600_000).toISOString();
    await apiOk(plane.url, 'test-loop', 'work-snapshot', { headers: { [loopPresenceHeader]: '5', [loopHostsHeader]: encodeURIComponent(JSON.stringify([
      { host: 'test-away', away: true, since },
      { host: 'test-update', away: true, update: true, since },
      { host: 'test-owner-add', away: false, updateError: 'MAINWORKS_SIGNERS is unset', updateFailedAt: since, login: 'owner@test-owner-add' },
    ])) } });
    await recheck('Refresh status');
    await expect(page.getByRole('button', { name: 'Machine setup', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Machine setup', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Details', exact: true }).locator('[data-host-action="test-update"]')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Machine setup', exact: true })).toHaveAttribute('aria-pressed', 'true');
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`overview-machines-${role}-${width}.png`), fullPage: true });
    }
    await expect(page.locator('[data-host-action="test-update"]')).toContainText('mainworks host add YOU@test-update');
    await expect(page.locator('[data-host-owner-add]')).toContainText('mainworks host add owner@test-owner-add');
    await page.getByRole('button', { name: 'Incidents and health' }).click();
    await page.locator('[data-incident="machine-away"]').getByRole('button', { name: 'Open machines', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Workers', exact: true, level: 1 })).toBeVisible();
    await onboarding();
    await apiOk(plane.url, 'test-human-operator', 'agent-registry/apply', { body: {
      runtimes: [proposedRuntimes.find(runtime => runtime.name === 'claude')!], models: [{ name: 'opus', id: 'claude-opus-5-5' }],
      accounts: [{ name: 'builder', runtime: 'claude', model: 'opus', credential: { host: 'build-host', home: '/home/builder' } }],
      roles: [{ name: 'worker', accounts: ['builder'], concurrency: 1 }], reason: 'Connect test Builder',
    } });
    await apiOk(plane.url, 'test-loop', 'agent-registry/observe', { body: { host: 'build-host', observations: [{ account: 'builder', quota: { loggedIn: true, state: 'broken', usage: [], resetsAt: null, reason: 'Account rejected.' }, smoke: { result: 'fail', reason: 'Account rejected.' } }] } });
    await recheck('Refresh status');
    await expect(page.locator('.first-run')).toContainText('Account rejected.');
    // Diagnostics retains the configured account incident and its route for both roles.
    await page.getByRole('button', { name: 'Incidents and health' }).click();
    await page.locator('[data-incident="accounts"]').getByRole('button', { name: 'Open accounts' }).click();
    await expect(page.getByRole('heading', { name: 'Accounts', exact: true, level: 1 })).toBeVisible();
    await expect(page.locator('[data-setting="agents"]')).toContainText('Account rejected.');
    await onboarding();
    await apiOk(plane.url, 'test-loop', 'first-run/issues', { body: { issues: [{ number: 1, title: 'Fix the About typo', body: 'Correct teh to the.', labels: ['small'], url: 'https://github.com/fixture/shop/issues/1' }] } });
    await apiOk(plane.url, 'test-loop', 'agent-registry/observe', { body: { host: 'build-host', observations: [{ account: 'builder', quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null }, smoke: { result: 'pass', reason: null } }] } });
    await recheck('Refresh status');
    await expect(page.locator('[data-first-run-step]')).toHaveAttribute('data-first-run-step', '3');
    await page.getByLabel('Or describe a change').fill('Correct the footer spelling');
    if (role === 'reader') {
      await page.getByRole('button', { name: 'Start task', exact: true }).click();
      await expect(page.locator('.first-run [role="alert"]')).toBeVisible();
      expect(await plane.store.list()).toHaveLength(0);
    }
    await page.getByRole('list', { name: 'Small issues' }).getByRole('button', { name: 'Start', exact: true }).click();
    if (role === 'reader') {
      await expect(page.locator('.first-run [role="alert"]')).toBeVisible();
      expect(await plane.store.list()).toHaveLength(0);
    } else {
      await expect(page.locator('[data-first-run-step]')).toHaveAttribute('data-first-run-step', '4');
      expect((await plane.store.list())[0].title).toBe('Fix the About typo');
      await page.getByRole('button', { name: 'Open the task', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Fix the About typo', exact: true })).toBeVisible();
      const first = (await plane.store.list())[0];
      await apiOk(plane.url, token, `work/${first.id}/close`, { body: { kind: 'obsolete', reason: 'Replace the issue with the owner’s typed request' } });
      await page.reload();
      await onboarding();
      await expect(page.locator('[data-first-run-step]')).toHaveAttribute('data-first-run-step', '3');
      await page.getByLabel('Or describe a change').fill('Correct the footer spelling');
      await page.getByRole('button', { name: 'Start task', exact: true }).click();
      await expect(page.locator('[data-first-run-step]')).toHaveAttribute('data-first-run-step', '4');
      expect((await plane.store.list()).some(item => item.title === 'Correct the footer spelling' && item.stage !== 'done')).toBe(true);
    }
    const active = (await plane.store.list()).find(item => item.stage !== 'done') ?? await lifecycle(plane.engine, operator, { type: 'chore', title: 'Watch the first build', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] });
    const builder = { id: 'builder', role: 'worker' as const };
    const claimed = await plane.engine.execute(builder, 'claim', active.id, {}, randomUUID());
    await plane.engine.execute(builder, 'session', active.id, { id: `builder:${claimed.epoch}`, kind: 'implementation', epoch: claimed.epoch, runtime: 'claude', host: 'build-host', transcript: `run:${randomUUID()}`, subject: active.key, state: 'running' }, randomUUID());
    await page.reload();
    await onboarding();
    await expect(page.locator('.first-run-body .steps-bar')).toBeVisible();
    await expect(page.locator('.first-run-body')).toContainText('session on build-host, read-only.');
    await page.locator('[data-terminal-equivalent] summary').click();
    await expect(page.locator('[data-terminal-equivalent]')).toContainText(`mainworks status ${active.key}`);
    await page.getByRole('button', { name: 'Open the task', exact: true }).click();
    await expect(page.getByRole('heading', { name: active.title, exact: true })).toBeVisible();
  } finally { await plane.close(); }
});

import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { itemObservation } from '../tests/helpers/observation-fixture';
import { head, base } from './overview-workload';
import { mergeIntent } from '../tests/helpers/merge-ledger';
import { recordMergeEvent } from '../src/server/merge-record';

test('e2e:ui-overview — diagnostic change, Lead and recovery links open for both roles', async ({ page, context }) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(15_000);
  const plane = await openLivePlane(context, 'overview-incident-links', { principals: [
    { ...operator, token: 'test-human-operator' }, { id: 'viewer', role: 'reader', token: 'test-viewer' },
  ] });
  await serveXterm(context);
  try {
    setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
    const builder = { id: 'incident-builder', role: 'worker' as const };
    const input = (title: string) => ({ type: 'chore', title, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] });
    let approved = await lifecycle(plane.engine, operator, input('Push the approved change'), { claim: builder, workspace: { path: await temporaryDirectory('overview-approved') }, submit: { pr: 1 } });
    approved = await plane.engine.observe(approved.id, approved.revision, itemObservation(approved, head, base, { files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED' }] }));
    approved = await mergeIntent(plane.engine, approved);
    expect(approved.stage).toBe('merge');
    const diagnostics = async (token: string, width: number) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      if (await page.getByLabel('Account menu').isVisible()) {
        await page.getByLabel('Account menu').click();
        await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      }
      await signIn(page, '#overview', token);
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
      await page.getByRole('button', { name: 'Incidents and health' }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    };
    // Advance only the snapshot clock; the approved item itself came through real writes.
    await page.route('**/api/work-snapshot*', async route => {
      const { pathname, search } = new URL(route.request().url());
      const response = await route.fetch({ url: plane.url + pathname + search });
      const snapshot = await response.json();
      await route.fulfill({ response, json: { ...snapshot, now: new Date(Date.now() + 31 * 60_000).toISOString() } });
    });
    for (const token of ['test-human-operator', 'test-viewer']) for (const width of [1280, 390]) {
      await diagnostics(token, width);
      await page.locator('[data-incident="not-pushed"]').getByRole('button', { name: 'Open the change', exact: true }).click();
      await expect(page.getByRole('heading', { name: approved.title, exact: true })).toBeVisible();
    }
    await page.unroute('**/api/work-snapshot*');
    for (let index = 0; index < 3; index++) {
      let item = await lifecycle(plane.engine, operator, input(`Investigate failed build ${index}`), { claim: builder, workspace: { path: await temporaryDirectory('overview-failed-trial') }, submit: { pr: index + 2 } });
      item = await plane.engine.observe(item.id, item.revision, itemObservation(item, head, base, { files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED' }] }));
      item = await mergeIntent(plane.engine, item);
      await recordMergeEvent({ engine: plane.engine } as Services, { id: 'merge-writer', role: 'coordinator' }, item.id, { kind: 'refused', head, cause: 'trial-failed', reason: 'Compiler service unavailable' }, randomUUID());
    }
    for (const token of ['test-human-operator', 'test-viewer']) {
      await diagnostics(token, 390);
      await page.locator('[data-incident="repeated-failure"]').getByRole('button', { name: 'Ask the Lead', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible();
    }
    const recovery = await lifecycle(plane.engine, operator, input('Repair Compiler service unavailable'));
    for (const token of ['test-human-operator', 'test-viewer']) for (const width of [1280, 390]) {
      await diagnostics(token, width);
      await page.locator('[data-incident="repeated-failure"]').getByRole('button', { name: 'Open the item', exact: true }).click();
      await expect(page.getByRole('heading', { name: recovery.title, exact: true })).toBeVisible();
    }
  } finally { await plane.close(); }
});

import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate';
import { restartWouldKill } from '../src/cli/upgrade';
import { deployOnce, deployRecordPath } from '../src/deploy-watch';
import { takeIdleSlot } from '../src/master/verification-slots';
import { loopStateContext } from '../src/loop-state';
import { storedLoopState } from '../src/server/loop-state';
import { deployPorts } from '../tests/helpers/deploy-ports';
import { gitRepo } from '../tests/helpers/git-repo';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';

// GY-5148: on 12-06 the Overview's next action read 'Fix the release check on main' while the check was green and the
// verified commit waited in the deploy watch. The wait the deploy watch records is what the release line names.
test('e2e:ui-overview — a verified deploy waiting in the deploy watch is what the release line names for operator and viewer, never a fix for the release check', async ({ page, context }, testInfo) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(15_000);
  const scratch = await temporaryDirectory('overview-deploy-wait'), a = 'a'.repeat(40), b = 'b'.repeat(40), repository = 'fixture/shop';
  const { root } = await gitRepo({ root: await temporaryDirectory('checkout', scratch) });
  const slots = await temporaryDirectory('slots', scratch);
  // The release check verified b 31 minutes ago and has the next batch in flight, so a release stands delayed.
  const since = new Date(Date.now() - 31 * 60_000).toISOString();
  await writeGateRecord(gateRecordPath(root), { ...bootstrapGate(repository, a), verified: b, verifiedAt: since, inFlight: { tip: 'c'.repeat(40), startedAt: since } });
  const restore = pointRepositoryRoot(root);
  const plane = await openLivePlane(context, 'overview-deploy-wait', { repository, gitRunner: gitRunnerFor(root), principals: [
    { ...operator, token: 'test-human-operator' }, { id: 'viewer', role: 'reader', token: 'test-viewer' },
  ] });
  // A Builder trial check's local part runs on this machine, so the deploy watch holds the verified tip for it: its real pass writes the wait.
  const check = await takeIdleSlot(slots, 'builder trial check GY-5104', repository, undefined, 10);
  const ledger = (scope: string) => storedLoopState(plane.store, { id: 'overview-coordinator', role: 'coordinator' }, scope);
  const pass = () => loopStateContext.run(ledger, () =>
    deployOnce(deployRecordPath(root), deployPorts(b, a, { settling: () => restartWouldKill(root, repository, slots) }), () => {}, repository));
  /** Opens the Overview's recovery for `token`: the release banner, and its next action. */
  const openRecovery = async (token: string) => {
    if (await page.getByLabel('Account menu').isVisible()) {
      await page.getByLabel('Account menu').click();
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    }
    await signIn(page, '#overview', token);
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    const alert = page.locator('[data-overview-alert]');
    await expect(alert).toContainText('Release delayed');
    await alert.click();
    const next = page.locator('[data-bottleneck-next]');
    await expect(next).toBeVisible();
    return next;
  };
  const widthsFit = async (name: string) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`overview-deploy-wait-${name}-${width}.png`), fullPage: true });
    }
  };
  const details = page.getByRole('region', { name: 'Details', exact: true });
  try {
    expect(await pass()).toBe('unchanged');
    // While the verified tip waits, the release line names the wait and its holder, and never a fix for the release check.
    for (const token of ['test-human-operator', 'test-viewer']) {
      await expect(await openRecovery(token)).toHaveText(`Deploy of ${b.slice(0, 12)} waits for builder trial check GY-5104, up to 30 min`);
      await expect(details).not.toContainText('Fix the release check');
      await widthsFit(token);
    }
    // The check ends and the tip deploys: the release check is still running the next batch, so the line says so (GY-5388).
    check.release();
    expect(await pass()).toBe('deployed');
    await expect(await openRecovery('test-human-operator')).toHaveText('The release check is still running; finished work goes live once it passes');
    await expect(page.locator('[data-overview-alert]')).toContainText('Release delayed: release check still running');
    await widthsFit('deployed');
  } finally { check.release(); await plane.close(); restore(); }
});

// GY-5347: Overview at 1024/1280/1440px with a long Caretaker fault pill ('Reconnecting… · Caretaker: 7 faults'),
// all 5 stat cards, a bottleneck banner naming the accounts' state with its age ('Builder accounts failing · 0m'), and /api/flow retry on reconnect.
test('e2e:ui-overview — mid-desktop widths fit without clipping, omit Age unknown, and retry flow on reconnect', async ({ page, context }) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(15_000);
  const plane = await openLivePlane(context, 'overview-mid-desktop', {
    repository: 'cryptob1/mainworks',
    principals: [
      { ...operator, token: 'test-human-operator' },
      { id: 'loop', role: 'coordinator', token: 'test-loop' },
    ],
  });
  try {
    // Register two broken Builder accounts so 'Pause team' is enabled, fleet.attention adds 2 faults,
    // and overviewBottleneck names them 'Builder accounts failing', aged from their observation (GY-5378).
    await apiOk(plane.url, 'test-human-operator', 'agent-registry/apply', {
      body: {
        runtimes: [proposedRuntimes.find(runtime => runtime.name === 'claude')!],
        models: [{ name: 'opus', id: 'claude-opus-5-5' }],
        accounts: [
          { name: 'builder-1', runtime: 'claude', model: 'opus', credential: { host: 'build-host', home: '/home/builder-1' } },
          { name: 'builder-2', runtime: 'claude', model: 'opus', credential: { host: 'build-host', home: '/home/builder-2' } },
        ],
        roles: [{ name: 'worker', accounts: ['builder-1', 'builder-2'], concurrency: 2 }],
        reason: 'Connect test Builders',
      },
    });
    await apiOk(plane.url, 'test-loop', 'agent-registry/observe', {
      body: {
        host: 'build-host',
        observations: [
          { account: 'builder-1', quota: { loggedIn: true, state: 'broken', usage: [], resetsAt: null, reason: 'Account 1 rejected.' }, smoke: { result: 'fail', reason: 'Account 1 rejected.' } },
          { account: 'builder-2', quota: { loggedIn: true, state: 'broken', usage: [], resetsAt: null, reason: 'Account 2 rejected.' }, smoke: { result: 'fail', reason: 'Account 2 rejected.' } },
        ],
      },
    });
    // Add loop presence with an outdated host so Caretaker reports 7 faults total (with the broken accounts + flow outage).
    const since = new Date(Date.now() - 3_600_000).toISOString();
    await apiOk(plane.url, 'test-loop', 'work-snapshot', {
      headers: {
        [loopPresenceHeader]: '5',
        [loopHostsHeader]: encodeURIComponent(JSON.stringify([{ host: 'test-update', away: true, update: true, since }])),
      },
    });

    // Simulate /api/flow failing on first load; it must retry and clear when the connection recovers.
    let failFlow = true;
    await page.route('**/api/flow', async route => {
      if (failFlow) return route.fulfill({ status: 503, json: { error: 'Temporary flow outage' } });
      const response = await route.fetch({ url: `${plane.url}/api/flow` });
      await route.fulfill({ response });
    });

    // GY-5445: the flow outage is the 7th fault only once the page has reported it (web/beacon.ts) and a status read sent
    // after that report has answered; the dashboard reads status every 5 s, which a loaded host outlasts within the 5 s an
    // expect allows. The test waits for both, so the expect covers only the render.
    const reported = page.waitForResponse(response => new URL(response.url()).pathname === '/api/caretaker/faults' && !!response.request().postData()?.includes('/api/flow answered 503'));
    await signIn(page, '#overview', 'test-human-operator');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
    await reported;
    await (await page.waitForRequest(request => new URL(request.url()).pathname === '/api/status')).response().then(response => response?.finished());
    await expect(page.locator('header.main-top-bar .caretaker-pill')).toHaveAttribute('data-caretaker-faults', '7');

    // Trigger Reconnecting… so the Caretaker pill reads 'Reconnecting… · Caretaker: 7 faults'.
    await page.route('**/api/status', route => route.fulfill({ status: 503, json: { error: 'Offline' } }));
    const pill = page.locator('header.main-top-bar .caretaker-pill');
    await expect(pill).toContainText('Reconnecting', { timeout: 20_000 });
    await expect(pill).toContainText('7 faults');

    const alert = page.locator('[data-overview-alert]');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Builder accounts failing · ');
    await expect(alert).not.toContainText('Age unknown');

    for (const [width, height] of [[900, 800], [1024, 800], [1280, 800], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `no horizontal overflow at ${width}x${height}`).toBeLessThanOrEqual(0);
      const pause = (await page.getByRole('button', { name: 'Pause team', exact: true }).boundingBox())!;
      expect(pause.x, `Pause team starts inside viewport at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(pause.x + pause.width, `Pause team not right-clipped at ${width}px`).toBeLessThanOrEqual(width + 0.5);
      const fifth = (await page.getByRole('button', { name: /Awaiting release$/ }).boundingBox())!;
      expect(fifth.x, `5th stat card starts inside viewport at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(fifth.x + fifth.width, `5th stat card not right-clipped at ${width}px`).toBeLessThanOrEqual(width + 0.5);
      for (const control of await page.locator('header.main-top-bar > *').all()) {
        if (!await control.isVisible()) continue;
        const box = (await control.boundingBox())!;
        expect(box.x + box.width, `top-bar control fits inside ${width}px`).toBeLessThanOrEqual(width + 0.5);
      }
      for (const card of await page.locator('.overview-stations button').all()) {
        const box = (await card.boundingBox())!;
        expect(box.x + box.width, `stat card fits inside ${width}px`).toBeLessThanOrEqual(width + 0.5);
      }
    }

    // Reconnect: /api/flow retries and clears the loading/error text to show real goal velocity.
    failFlow = false;
    await page.unroute('**/api/status');
    await expect(pill).not.toContainText('Reconnecting', { timeout: 20_000 });
    // GY-5426: with no milestone merge the strip shows live speed alone; the day's milestone figure is the header pill's.
    await expect(page.locator('[data-velocity]')).toContainText('0.0 merges/hr', { timeout: 20_000 });
    await expect(page.locator('[data-velocity]')).not.toContainText('Reading milestone merges');
  } finally { await plane.close(); }
});

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { startSeededPostgres } from '../src/e2e/realistic-seed';
import { serveSeeded } from '../src/e2e/realistic-seed-server';
import { measuredFlow } from '../tests/helpers/api';
import { ensureDashboardBuilt } from '../tests/helpers/run-tests';

// GY-5456 AC-1: GET /api/flow never computes in a read. On 12-08 the first read after each restart waited on the
// computation (49 s under load) and the Overview gave up on it at 15 s. On the realistic seed, with the computation
// held as a loaded host held it, every read answers in under 2 s: `measured: false` until the first report, then the
// stored report with `asOf` and `ageSeconds`, a minute old while the next one is computed.
test('e2e:ui-overview — GY-5456: on the realistic seed GET /api/flow answers in under 2 s while its report is computed, and says how old the report it serves is', async ({}) => {
  test.setTimeout(600_000);
  const originalCwd = process.cwd();
  if (!existsSync(join(originalCwd, 'dist/index.html'))) await ensureDashboardBuilt(originalCwd);
  const postgres = await startSeededPostgres();
  let plane: Awaited<ReturnType<typeof serveSeeded>> | undefined, lock: pg.Client | undefined;
  try {
    const database = await postgres.restore(`overview_flow_${randomUUID().replaceAll('-', '')}`);
    plane = await serveSeeded(database, join(originalCwd, 'dist'));
    process.chdir(originalCwd);
    // The computation's first read is of the work index: a table lock holds it for as long as this test needs.
    lock = new pg.Client({ connectionString: database });
    await lock.connect(); await lock.query('BEGIN');
    const hold = async () => { await lock!.query('BEGIN'); await lock!.query('LOCK TABLE work_index IN ACCESS EXCLUSIVE MODE'); };
    const read = async () => {
      const started = performance.now();
      const response = await fetch(`${plane!.url}/api/flow`, { headers: { Authorization: `Bearer ${plane!.ownerToken}` }, signal: AbortSignal.timeout(10_000) });
      return { status: response.status, ms: performance.now() - started, body: await response.json() as Record<string, any> };
    };
    const quick = (answer: { status: number; ms: number }) => {
      expect(answer.status, 'GET /api/flow answers').toBe(200);
      expect(answer.ms, 'GET /api/flow answers in under 2 s').toBeLessThan(2_000);
    };
    // The first read starts the computation and does not wait for it; nor do the reads that follow it.
    await hold();
    const first = await read();
    quick(first);
    expect(first.body).toEqual({ measured: false, error: null });
    for (const answer of await Promise.all(Array.from({ length: 10 }, read))) { quick(answer); expect(answer.body).toEqual({ measured: false, error: null }); }
    await lock.query('ROLLBACK');
    // The computation lands: the report says when it was computed and how old it is.
    const report = await measuredFlow(plane.url, plane.ownerToken);
    for (const window of ['6h', '24h', '7d']) expect(typeof report[window].mergesPerHour, `the ${window} window is measured`).toBe('number');
    expect(Date.parse(report.asOf), 'asOf names when the report was computed').toBeGreaterThan(Date.now() - 120_000);
    const soon = await read();
    quick(soon);
    expect([soon.body.asOf, soon.body.ageSeconds >= report.ageSeconds], 'a read serves the same report, older').toEqual([report.asOf, true]);

    // A minute on, with the next computation held: reads still answer in under 2 s, from the report they have, naming its age.
    await hold();
    let aged = await read();
    for (let wait = 0; aged.body.ageSeconds < 60; wait++) {
      quick(aged);
      expect(wait, 'the report ages past a minute').toBeLessThan(120);
      await new Promise(resolve => setTimeout(resolve, 1_000));
      aged = await read();
    }
    quick(aged);
    expect([aged.body.asOf, aged.body.ageSeconds >= 60], 'a read a minute on serves the stored report with its age').toEqual([report.asOf, true]);
    await lock.query('ROLLBACK');
    let next = await read();
    for (let wait = 0; next.body.asOf === report.asOf && wait < 100; wait++) { quick(next); await new Promise(resolve => setTimeout(resolve, 100)); next = await read(); }
    quick(next);
    expect(next.body.asOf, 'the next computation replaces the report').not.toBe(report.asOf);
  } finally {
    await lock?.end().catch(() => {});
    process.chdir(originalCwd);
    await plane?.close();
    await postgres.stop();
  }
});

import { flowLedgerSql } from '../src/server/flow';
import { deliverThroughLedger } from '../tests/helpers/ledger-delivery';
import type { Principal } from '../src/model';

// GY-5456 AC-2: while the server computes the flow, Overview says goal merges are not measured yet, in a line that is
// not an error, and reads again within a minute; a merge that lands while the page is open shows without a reload; a
// failed read keeps the figures with their age until a read succeeds. The page clock fires the strip's reads.
for (const width of [1280, 390]) test(`e2e:ui-overview — GY-5456: Overview says goal merges are not measured yet while the server computes them, shows them and a merge that lands without a reload, and keeps them with their age through a failed read, at ${width} px`, async ({ page, context }) => {
  test.setTimeout(300_000);
  page.setDefaultTimeout(15_000);
  await page.clock.install();
  await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
  const plane = await openLivePlane(context, `overview-flow-${width}`, { principals: [{ ...operator, token: 'test-human-operator' }] });
  // The flow's computation waits on its ledger read for as long as a loaded host held it on 12-08.
  let held = true, release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const query = plane.engine.store.pool.query.bind(plane.engine.store.pool) as (...args: any[]) => Promise<unknown>;
  (plane.engine.store.pool as unknown as { query: (...args: any[]) => Promise<unknown> }).query = (...args: any[]) => args[0] === flowLedgerSql && held ? gate.then(() => query(...args)) : query(...args);
  let fail = false;
  await page.route('**/api/flow', async route => {
    if (fail) return route.fulfill({ status: 503, json: { error: 'Flow unavailable' } });
    await route.fulfill({ response: await route.fetch({ url: `${plane.url}/api/flow` }) }).catch(() => {});
  });
  try {
    setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
    const strip = page.locator('[data-velocity]'), planned = page.locator('[data-velocity-planned]'), speed = page.locator('[data-velocity-speed]');
    await signIn(page, '#overview', 'test-human-operator');
    // With no report ever read, the strip says so.
    await expect(strip).toHaveText('Milestone merges not measured yet', { timeout: 20_000 });
    await expect(strip).not.toContainText('Could not read milestone merges');
    // The computation ends: the next read, within a minute, shows the figures.
    held = false; release();
    await expect(speed, 'the strip reads again within a minute').toContainText('0.0 merges/hr', { timeout: 60_000 });
    // GY-5426: with no milestone merge the strip has no trend; the day's figure is the header pill's alone.
    await expect(planned).toHaveCount(0);
    await page.evaluate(() => { (window as unknown as { opened: boolean }).opened = true; });
    // The page clock runs with real time, so a minute may already have passed since the strip's last read: each pass fires the read that is due, or waits for the next.
    const pollStrip = async () => { for (let pass = 0; pass < 4; pass++) { await page.clock.fastForward(60_000); await page.waitForTimeout(1_500); } };

    // A merge for a goal lands while the page is open: once the server's report is a minute old, the strip's next read shows it, on the same page.
    const worker: Principal = { id: 'builder', role: 'worker' };
    let item = await lifecycle(plane.engine, operator, { type: 'feature', title: 'Ship the goal merge', goal: 'Faster trials', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] },
      { claim: worker, workspace: { path: await temporaryDirectory(`overview-flow-${width}`) }, submit: { pr: 1 } });
    item = await plane.engine.observe(item.id, item.revision, itemObservation(item, head, base, { files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED' }] }));
    await deliverThroughLedger(plane.engine, item.id, 'c'.repeat(40), new Date().toISOString());
    for (let wait = 0; ; wait++) {
      const { body } = await api(plane.url, 'test-human-operator', 'flow');
      if (body?.ageSeconds >= 60) break;
      expect(wait, "the server's report ages past a minute").toBeLessThan(120);
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
    await pollStrip();
    await expect(planned, 'a merge that lands while the page is open shows without a reload').toContainText('Milestone merges ↑ 0.9 a day above the 7-day average of 0.1', { timeout: 20_000 });
    expect(await page.evaluate(() => (window as unknown as { opened?: boolean }).opened), 'the page was not reloaded').toBe(true);

    // A failed read keeps the figures with their age, never the bare error; the read that follows restores the strip.
    fail = true;
    await pollStrip();
    await expect(strip.locator('[data-velocity-age]')).toHaveText(/as of (?:just now|\d+ min ago)/, { timeout: 20_000 });
    await expect(planned).toContainText('Milestone merges ↑ 0.9 a day above the 7-day average of 0.1');
    await expect(strip).not.toContainText('Could not read milestone merges');
    await expect(strip).not.toContainText('not measured yet');
    fail = false;
    await pollStrip();
    await expect(strip.locator('[data-velocity-age]')).toHaveCount(0, { timeout: 20_000 });
    await expect(planned).toContainText('Milestone merges ↑ 0.9 a day above the 7-day average of 0.1');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `the strip fits at ${width} px`).toBe(true);
  } finally { await plane.close(); }
});
