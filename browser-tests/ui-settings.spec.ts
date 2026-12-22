import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { openLivePlane, signIn, signInWithLink } from './signed-in';
import { serveXterm } from './xterm';
import { proposedRuntimes } from '../src/model/registry';
import { boardFromStatus } from '../src/model/board';
import { dashboardCounts } from '../src/model/dashboard-snapshot';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';

// e2e:ui-settings — GY-4959 (Factory UI 7/7): one Settings destination with five tabs — Workers, Costs,
// Accounts, Delivery and More — holding every control the old Agents, Workers, Costs, Slack, Release,
// Setup, Environments, Help and Operator automation pages served, each with the same role check.

const tabs = ['Workers', 'Costs', 'Accounts', 'Delivery', 'More'] as const;
type Tab = typeof tabs[number];

/** Every row each tab holds for the operator, and the ones the viewer may not see (owner-only, as before). */
const rows: Record<Tab, { label: string; owner?: boolean }[]> = {
  Workers: [{ label: 'Agent sessions' }, { label: 'Fleet and hosts' }],
  Costs: [{ label: 'Spend and usage' }],
  Accounts: [{ label: 'Provider accounts' }],
  Delivery: [{ label: 'Release settings', owner: true }, { label: 'Environments' }],
  More: [{ label: 'Setup', owner: true }, { label: 'Access for people' }, { label: 'Slack', owner: true }, { label: 'Operator automation', owner: true }, { label: 'Help' }, { label: 'SRE actions', owner: true }, { label: 'Pause team' }, { label: 'Theme and account' }],
};

/** Every route the replaced pages served (inventoried in the GY-4959 commit), the tab it opens and the row it unfolds. */
const routes: [hash: string, tab: Tab, row: string | null][] = [
  ['#settings', 'Workers', null],
  ['#workers', 'Workers', 'Agent sessions'], ['#fleet', 'Workers', 'Fleet and hosts'],
  ['#costs', 'Costs', 'Spend and usage'],
  ['#agents', 'Accounts', 'Provider accounts'],
  ['#release', 'Delivery', 'Release settings'], ['#environments', 'Delivery', 'Environments'],
  ['#setup', 'More', 'Setup'], ['#access', 'More', 'Access for people'], ['#slack', 'More', 'Slack'], ['#automation', 'More', 'Operator automation'], ['#guide', 'More', 'Help'], ['#sre', 'More', 'SRE actions'],
];

const shots = 'test-results/screenshots/ui-settings';
const settings = (page: Page) => page.getByRole('region', { name: 'Settings', exact: true });
const tabList = (page: Page) => settings(page).getByRole('tablist', { name: 'Settings view' });
/** GY-5362: a tab of one setting (Costs, Accounts; Delivery for a viewer) shows that setting's page at once, with no row to unfold. */
const idOf: Record<string, string> = { 'Spend and usage': 'costs', 'Provider accounts': 'agents', Environments: 'environments' };
const shownRows = (tab: Tab, owner: boolean) => rows[tab].filter(entry => owner || !entry.owner).map(entry => entry.label);
const direct = (page: Page, label: string) => settings(page).locator(`.settings-body[data-setting="${idOf[label]}"]`);
const row = (page: Page, label: string) => settings(page).locator('details.settings-row').filter({ has: page.locator(`summary .settings-label:text-is("${label}")`) }).or(direct(page, label));
const destination = (page: Page) => page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Settings$/ });

async function noSideScroll(page: Page, label: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
}

async function openTab(page: Page, tab: Tab) {
  await tabList(page).getByRole('tab', { name: tab, exact: true }).click();
  await expect(tabList(page).getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true');
}

/** Unfold a row (once) and return it. */
async function openRow(page: Page, label: string) {
  if (idOf[label] && await direct(page, label).count()) { await expect(direct(page, label)).toBeVisible(); return direct(page, label); }
  const target = row(page, label);
  if (await target.getAttribute('open') === null) await target.locator('summary').click();
  await expect(target).toHaveAttribute('open', '');
  return target;
}

/** The tab shows exactly ROWS, in order, each a label with a short status (a few words, never a sentence). */
async function assertRows(page: Page, tab: Tab, owner: boolean) {
  const expected = shownRows(tab, owner);
  if (expected.length === 1) { await expect(settings(page).locator('details.settings-row')).toHaveCount(0); await expect(direct(page, expected[0]!)).toBeVisible(); return; }
  await expect(settings(page).locator('details.settings-row summary .settings-label')).toHaveText(expected);
  for (const status of await settings(page).locator('details.settings-row summary .settings-status').allTextContents()) {
    expect(status.trim().split(/\s+/).filter(Boolean).length, `"${status}" is a short status`).toBeLessThanOrEqual(5);
    expect(status, `"${status}" is not a sentence`).not.toMatch(/\.$/);
  }
}

const principals = [
  { id: 'operator', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
  { id: 'viewer', displayName: 'Vic', role: 'reader', sessionKind: 'human', token: 'test-viewer' },
  { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
] as const;

for (const width of [1280, 390]) {
  test(`e2e:ui-settings — AC-1/2/3: five tabs hold every old Settings control, each with its role check, at ${width}px`, async ({ page, context }) => {
    test.setTimeout(300_000);
    await page.setViewportSize({ width, height: width >= 1280 ? 800 : 844 });
    const { url, close } = await openLivePlane(context, `ui_settings_${width}_${Date.now()}`, { principals: principals as never });
    await serveXterm(context);
    const call = (token: string, path: string, body?: unknown) => fetch(`${url}/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `ui-settings-${width}-${path}-${Math.random()}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = async (token: string, path: string) => (await call(token, path)).json() as Promise<any>;
    try {
      // A real fleet (a worker role on one account) and a real operator automation identity.
      const apply = await call('test-human-operator', 'agent-registry/apply', {
        runtimes: [proposedRuntimes.find(entry => entry.name === 'claude')!], models: [{ name: 'opus', id: 'claude-opus-5' }],
        accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: 'build-host', home: '/home/operator/.coding_agents/claude-a' } }],
        roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 2 }], reason: 'ui settings fleet',
      });
      expect(apply.status, await apply.clone().text()).toBe(200);
      const automation = await call('test-human-operator', 'operator-agents', { id: 'master', displayName: 'Master', capabilities: [], scope: { repositories: ['fixture/shop'], workItems: ['*'] }, token: `ui-settings-master-token-${width}-long-enough-123456789`, reason: 'Scoped master loop' });
      expect(automation.status, await automation.clone().text()).toBe(200);

      // ── Operator ──
      await signInWithLink(page, url, 'overview');
      await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await destination(page).click();
      await expect(settings(page).getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
      await expect(tabList(page).getByRole('tab')).toHaveText([...tabs]);
      await expect(tabList(page).getByRole('tab', { name: 'Workers' })).toHaveAttribute('aria-selected', 'true');
      // The old section tab bar is gone: Settings is one page.
      await expect(page.getByRole('navigation', { name: 'Pages in this section' })).toHaveCount(0);
      for (const tab of tabs) { await openTab(page, tab); await assertRows(page, tab, true); await noSideScroll(page, `${tab} as operator`); }

      // Every old route opens Settings on its tab with its row unfolded; #settings itself opens on Workers.
      for (const [hash, tab, label] of routes) {
        if (!label) { await page.evaluate(() => { location.hash = '#work'; }); await expect(settings(page)).toHaveCount(0); }
        await page.evaluate(h => { location.hash = h; }, hash);
        await expect(tabList(page).getByRole('tab', { name: tab, exact: true }), hash).toHaveAttribute('aria-selected', 'true');
        if (label && shownRows(tab, true).length === 1) { await expect(direct(page, label), hash).toBeVisible(); continue; }
        await expect(settings(page).locator('details.settings-row[open]'), hash).toHaveCount(label ? 1 : 0);
        if (label) await expect(settings(page).locator('details.settings-row[open] summary .settings-label'), hash).toHaveText(label);
      }

      // Workers: sessions, hosts and the fleet's roles.
      await openTab(page, 'Workers');
      await expect((await openRow(page, 'Agent sessions')).getByRole('heading', { name: 'Workers', level: 1 })).toBeVisible();
      const fleet = await openRow(page, 'Fleet and hosts');
      await expect(fleet.getByRole('heading', { name: 'Fleet', level: 1 })).toBeVisible();
      await expect(fleet.locator('[data-role-launch="worker"]')).toBeVisible({ timeout: 15_000 });
      // Costs.
      await openTab(page, 'Costs');
      await expect((await openRow(page, 'Spend and usage')).getByRole('heading', { name: 'Costs', level: 1 })).toBeVisible();

      // Accounts: the provider accounts, the connect wizard and a real registry write and its inverse.
      await openTab(page, 'Accounts');
      const accounts = await openRow(page, 'Provider accounts');
      await expect(accounts.getByRole('heading', { name: 'Accounts', level: 1 })).toBeVisible();
      await expect(accounts.locator('tr', { hasText: 'claude-a' }).first()).toBeVisible({ timeout: 15_000 });
      await accounts.getByRole('button', { name: 'Connect an account' }).click();
      await expect(accounts.getByRole('region', { name: 'Connect an account' }).or(accounts.getByRole('heading', { name: 'Connect an account' })).first()).toBeVisible();
      await accounts.locator('details.advanced > summary').click();
      const quota = accounts.getByRole('form', { name: "Mark an account's quota" });
      const markQuota = async (state: string) => {
        await quota.getByLabel('Account').selectOption('claude-a');
        await quota.getByLabel('Quota').selectOption(state);
        await quota.getByLabel('Audit reason').fill(`ui settings ${state}`);
        await quota.getByRole('button', { name: 'Mark quota' }).click();
        await expect.poll(async () => (await json('test-human-operator', 'agent-registry')).accounts.find((entry: any) => entry.name === 'claude-a')?.quota, { timeout: 15_000 }).toBe(state);
      };
      await markQuota('exhausted');
      await markQuota('available');

      // Delivery: release settings saved for real, with the GY-4901 approval rule, then turned off again.
      await openTab(page, 'Delivery');
      const release = await openRow(page, 'Release settings');
      await expect(release.getByRole('region', { name: 'Release', exact: true })).toBeVisible();
      await release.getByLabel('Test stage before production').check();
      await release.getByLabel('Test address').fill('https://test.example.com');
      await release.getByLabel('Live address').fill('https://example.com');
      await release.getByLabel(/Who may approve/).fill('Avery');
      await release.getByRole('button', { name: 'Save' }).click();
      await expect(release.getByRole('status', { name: 'Release result' })).toHaveText('Saved. The next verified commit goes to the test stage.', { timeout: 15_000 });
      expect((await json('test-human-operator', 'release-stage')).settings).toMatchObject({ enabled: true, testUrl: 'https://test.example.com', liveUrl: 'https://example.com', approvers: ['Avery'] });
      // Recorded approval as before: an approval needs a commit waiting on test.
      const early = await call('test-human-operator', 'release-stage/approve', { commit: 'a'.repeat(40) });
      expect(early.status, await early.clone().text()).toBe(409);
      await release.getByLabel('Test stage before production').uncheck();
      await release.getByRole('button', { name: 'Save' }).click();
      await expect(release.getByRole('status', { name: 'Release result' })).toHaveText('Saved. Each verified commit goes straight to production.', { timeout: 15_000 });
      expect((await json('test-human-operator', 'release-stage')).settings.enabled).toBe(false);
      await expect((await openRow(page, 'Environments')).getByRole('heading', { name: 'Environments', level: 1 })).toBeVisible();

      // More: setup, access for people (a real owner write), Slack, automation, help, pause, theme and sign-out.
      await openTab(page, 'More');
      await expect((await openRow(page, 'Setup')).getByRole('region', { name: 'Setup checklist' })).toBeVisible();
      const access = await openRow(page, 'Access for people');
      const owner = access.getByRole('form', { name: 'Name the owner' });
      // A fresh plane has no owner named yet, so the form shows at once.
      await expect(owner).toBeVisible();
      await owner.getByLabel('Name').fill(`Avery ${width}`);
      await owner.getByLabel('Email').fill(`avery${width}@example.com`);
      await owner.getByRole('button', { name: /Save|Name the owner/ }).click();
      await expect(access.locator('[data-owner-name]')).toHaveText(`Avery ${width}`, { timeout: 15_000 });
      expect((await json('test-human-operator', 'owner')).owner).toMatchObject({ name: `Avery ${width}`, email: `avery${width}@example.com` });
      await expect((await openRow(page, 'Slack')).getByRole('button', { name: 'Copy manifest' })).toBeVisible({ timeout: 15_000 });
      await expect((await openRow(page, 'Operator automation')).locator('[data-identity]')).toContainText('Master', { timeout: 15_000 });
      await expect((await openRow(page, 'Help')).getByRole('button', { name: 'Show the first-time checklist' })).toBeVisible();
      const concurrency = async () => (await json('test-human-operator', 'status')).fleet.roles.find((entry: any) => entry.role === 'worker')?.concurrency;
      const pause = (await openRow(page, 'Pause team')).locator('.pause-team-btn');
      await expect(pause).toHaveText('Pause team', { timeout: 20_000 });
      await pause.click();
      await expect.poll(concurrency, { timeout: 20_000 }).toBe(0);
      await expect(pause).toHaveText('Resume team', { timeout: 20_000 });
      await expect(row(page, 'Pause team').locator('.settings-status')).toHaveText('Paused');
      await pause.click();
      await expect.poll(concurrency, { timeout: 20_000 }).toBe(2);
      await expect(row(page, 'Pause team').locator('.settings-status')).toHaveText('Running', { timeout: 20_000 });
      const look = await openRow(page, 'Theme and account');
      const theme = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
      await look.getByRole('button', { name: /Switch theme/ }).click();
      expect(await page.evaluate(() => document.documentElement.dataset.theme ?? '')).not.toBe(theme);
      await look.getByRole('button', { name: 'Sign out' }).click();
      await expect(page.locator('header.main-top-bar')).toHaveCount(0, { timeout: 15_000 });

      // ── Viewer ──
      await signIn(page, '#settings', 'test-viewer');
      await expect(settings(page).getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      for (const tab of tabs) { await openTab(page, tab); await assertRows(page, tab, false); await noSideScroll(page, `${tab} as viewer`); }
      // Owner-only rows stay closed to the viewer even by address.
      for (const hash of ['#release', '#setup', '#slack', '#automation']) {
        await page.evaluate(h => { location.hash = h; }, hash);
        await expect(settings(page).locator('details.settings-row[open]'), hash).toHaveCount(0);
      }
      await openTab(page, 'Workers');
      await expect((await openRow(page, 'Agent sessions')).getByRole('heading', { name: 'Workers', level: 1 })).toBeVisible();
      await expect((await openRow(page, 'Fleet and hosts')).locator('[data-role-launch="worker"]')).toBeVisible({ timeout: 15_000 });
      await openTab(page, 'Costs');
      await expect((await openRow(page, 'Spend and usage')).getByRole('heading', { name: 'Costs', level: 1 })).toBeVisible();
      await openTab(page, 'Accounts');
      const viewerAccounts = await openRow(page, 'Provider accounts');
      await expect(viewerAccounts.locator('tr', { hasText: 'claude-a' }).first()).toBeVisible({ timeout: 15_000 });
      await expect(viewerAccounts.getByRole('button', { name: 'Connect an account' })).toHaveCount(0);
      await expect(viewerAccounts.locator('details.advanced')).toHaveCount(0);
      await openTab(page, 'Delivery');
      await expect((await openRow(page, 'Environments')).getByRole('heading', { name: 'Environments', level: 1 })).toBeVisible();
      await openTab(page, 'More');
      const viewerAccess = await openRow(page, 'Access for people');
      await expect(viewerAccess.locator('[data-owner-name]')).toHaveText(`Avery ${width}`);
      await expect(viewerAccess.getByRole('form', { name: 'Name the owner' })).toHaveCount(0);
      await expect(viewerAccess.getByText('Change owner')).toHaveCount(0);
      await expect((await openRow(page, 'Help')).getByRole('button', { name: 'Show the first-time checklist' })).toBeVisible();
      const viewerPause = (await openRow(page, 'Pause team')).locator('.pause-team-btn');
      await expect(viewerPause).toBeDisabled();
      await expect(viewerPause).toHaveAttribute('title', 'Only the owner can pause the team');
      // The API refuses each operator action to the viewer, as before.
      const refused: [string, unknown][] = [
        ['agent-registry/apply', { roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 0 }], reason: 'viewer pause' }],
        ['agent-registry/accounts/claude-a/quota', { quota: { state: 'exhausted', resetsAt: null }, reason: 'viewer quota' }],
        ['agent-registry/connect', { host: 'build-host', provider: 'claude', reason: 'viewer connect' }],
        ['release-stage/settings', { enabled: false, testUrl: '', liveUrl: '', approvers: [] }],
        ['release-stage/approve', { commit: 'a'.repeat(40) }],
        ['owner', { name: 'Vic', email: 'vic@example.com' }],
        ['slack/connect', { appToken: 'xapp-1', botToken: 'xoxb-1' }],
        ['operator-agents', { id: 'viewer-bot', displayName: 'Viewer bot', capabilities: [], scope: { repositories: [], workItems: [] }, token: 'viewer-token-long-enough-123456789012345', reason: 'viewer' }],
      ];
      for (const [path, body] of refused) expect((await call('test-viewer', path, body)).status, `viewer POST ${path}`).toBe(403);
      for (const path of ['slack', 'principals']) expect((await call('test-viewer', path)).status, `viewer GET ${path}`).toBe(403);
      const viewerLook = await openRow(page, 'Theme and account');
      const viewerTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
      await viewerLook.getByRole('button', { name: /Switch theme/ }).click();
      expect(await page.evaluate(() => document.documentElement.dataset.theme ?? '')).not.toBe(viewerTheme);
      await viewerLook.getByRole('button', { name: 'Sign out' }).click();
      await expect(page.locator('header.main-top-bar')).toHaveCount(0, { timeout: 15_000 });
    } finally {
      await page.close();
      await close();
    }
  });
}

// ── AC-4/AC-5: a crowded project with failed and stale states ──
const minute = 60_000, hour = 60 * minute;
const NOW = Date.parse('2026-12-05T10:00:00Z');
const at = (offset: number) => new Date(NOW + offset).toISOString();
const sha = (seed: string) => seed.repeat(40).slice(0, 40);
const item = (n: number, title: string, fields: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, key: `GY-${n}`, title, description: title, type: 'feature', priority: 2, dependencies: [],
  criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }], policy: { checks: ['test'], review: true }, policyRevision: 1, revision: 1, ready: true, epoch: 1,
  lease: null, gates: [], violations: [], workspaces: [], evidence: [], scenarioRequirements: [], sessions: [], candidate: null, submission: null, observation: null,
  blocker: null, reworkRequested: false, createdAt: at(-30 * hour), updatedAt: at(-5 * minute), stage: 'build', stageEnteredAt: at(-20 * minute), ...fields,
});

function crowdedProject() {
  const stuck = Array.from({ length: 25 }, (_, n) => item(100 + n, `Not moving ${n + 1}`, { stage: n % 3 ? 'test' : 'build', stageEnteredAt: at(-(n + 2) * hour), blocker: 'Trial host unreachable', blockedAt: at(-(n + 2) * hour) }));
  const held = Array.from({ length: 5 }, (_, n) => item(200 + n, `Held ${n + 1}`, { stage: 'ready', stageEnteredAt: at(-3 * hour), hold: true, holdReason: 'Waiting for goal order' }));
  const failed = item(300, 'Shorten the browser check', {
    stage: 'test', stageEnteredAt: at(-18 * hour), gates: [{ name: 'test', passed: false, reasons: ['Merge trial failed: local browser check'] }],
    lastAssignment: { owner: 'worker-a', epoch: 1, displayName: 'Hopper', runtime: 'claude', claimedAt: at(-19 * hour) },
  });
  const stale = item(301, 'Clarify queued and running states', {
    stage: 'build', stageEnteredAt: at(-26 * hour), lease: { owner: 'worker-b', epoch: 1, expiresAt: at(-24 * hour) },
    sessions: [{ id: 's-301', owner: 'worker-b', state: 'running', lastActivityAt: at(-25 * hour) }],
  });
  const delivered = Array.from({ length: 4000 }, (_, n) => item(1000 + n, `Shipped ${n + 1}`, { stage: 'done', stageEnteredAt: at(-n * minute), delivery: { mergedAt: at(-n * minute), mergeSha: sha(String(n % 10)), authorizationRevision: 1 } }));
  return { open: [...stuck, ...held, failed, stale], delivered };
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:ui-settings — AC-4/5: every Settings tab over a crowded project with failed and stale states at ${viewport.width}x${viewport.height}`, async ({ page, context }) => {
    test.setTimeout(240_000);
    const { open, delivered } = crowdedProject();
    const counts = dashboardCounts([...open, ...delivered] as never[], NOW, new Date(NOW).setHours(0, 0, 0, 0));
    expect(counts.delivered).toBeGreaterThanOrEqual(4000);
    await page.setViewportSize(viewport);
    const { url, close } = await openLivePlane(context, `ui_settings_crowd_${viewport.width}_${Date.now()}`, { principals: principals as never });
    await serveXterm(context);
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    // A failed account sign-in and a stale host read sit over the real status and connect reads.
    const failedConnect = { id: 'c1', at: at(-2 * hour), updatedAt: at(-2 * hour), host: 'build-host', provider: 'claude', state: 'failed', name: null, home: null, url: null, code: null, error: 'Sign-in timed out: connect it again', detail: null, placement: null, worker: null };
    await page.route('**/api/**', async route => {
      const request = new URL(route.request().url()), path = request.pathname.replace(/^\/api\//, '');
      if (path === 'agent-registry/connect' && route.request().method() === 'GET') return route.fulfill({ json: { connects: [failedConnect] } });
      if (path === 'work-snapshot') return route.fulfill({ json: { work: request.searchParams.get('view') === 'closed' ? delivered.slice(0, 200) : open, counts, now: at(0), jobs: [] } });
      if (path === 'board') return route.fulfill({ json: boardFromStatus(open as never[], NOW, null) });
      if (path === 'status' && route.request().method() === 'GET') {
        const real = await (await route.fetch({ url: `${url}/api/status` })).json();
        return route.fulfill({ json: { ...real, now: at(0),
          connects: [failedConnect],
          hosts: [{ host: 'build-2', away: true, reason: 'not answering since 6 h', at: at(-6 * hour), cores: null, celsius: null, steal: null, runs: null }],
          production: { observedAt: at(-6 * hour), serving: sha('c'), error: 'Production watch has not answered for 6 h', incidents: [] } } });
      }
      return route.fallback();
    });
    try {
      const automation = await fetch(`${url}/api/operator-agents`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json', 'Idempotency-Key': `ui-settings-crowd-${viewport.width}` },
        body: JSON.stringify({ id: 'master', displayName: 'Master', capabilities: [], scope: { repositories: ['fixture/shop'], workItems: ['*'] }, token: `ui-settings-crowd-token-${viewport.width}-long-enough-123456789`, reason: 'Scoped master loop' }) });
      expect(automation.status, await automation.clone().text()).toBe(200);
      await signInWithLink(page, url, 'settings');
      await expect(settings(page).getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      mkdirSync(shots, { recursive: true });
      for (const tab of tabs) {
        await openTab(page, tab);
        await assertRows(page, tab, true);
        // Short by default: no row is unfolded, every row sits above the fold, one alert at most.
        await expect(settings(page).locator('details.settings-row[open]')).toHaveCount(0);
        if (shownRows(tab, true).length > 1) {
        const last = (await settings(page).locator('details.settings-row').last().boundingBox())!;
        expect(last.y + last.height, `${tab} rows above the fold`).toBeLessThanOrEqual(viewport.height);
        }
        expect(await page.locator('[role="alert"]:visible').count(), `${tab} shows at most one alert`).toBeLessThanOrEqual(1);
        await noSideScroll(page, `${tab} at ${viewport.width}px`);
        await page.screenshot({ path: `${shots}/${tab.toLowerCase()}-${viewport.width}.png`, fullPage: true });
      }
      // The failed sign-in is due on Accounts, and the page's fact says so in a few words.
      await openTab(page, 'Accounts');
      await expect(row(page, 'Provider accounts').locator('.page-fact').first()).toContainText('1 sign-in due');
      // Diagnostics sit behind the row: unfolded, the stale host and the failed sign-in show without sideways scroll.
      const accounts = await openRow(page, 'Provider accounts');
      await expect(accounts.locator('[data-connect-error]')).toHaveText('Sign-in timed out: connect it again');
      await noSideScroll(page, `Provider accounts unfolded at ${viewport.width}px`);
      await page.screenshot({ path: `${shots}/accounts-open-${viewport.width}.png`, fullPage: true });
      await openTab(page, 'Workers');
      // The stale host is a short status with its age on the Fleet row.
      await expect(row(page, 'Fleet and hosts').locator('.settings-status')).toHaveText('1 host away · 6h');
      const workers = await openRow(page, 'Agent sessions');
      await workers.locator('details.machine-details > summary').click();
      await expect(workers.locator('[data-host="build-2"]')).toContainText('Away');
      await noSideScroll(page, `Agent sessions unfolded at ${viewport.width}px`);
      await page.screenshot({ path: `${shots}/workers-open-${viewport.width}.png`, fullPage: true });
    } finally {
      await page.close();
      await close();
    }
  });
}
