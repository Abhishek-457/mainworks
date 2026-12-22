import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { openLivePlane, signIn, signInWithLink } from './signed-in';
import { boardFromStatus } from '../src/model/board';
import { serveXterm } from './xterm';
import { dashboardCounts } from '../src/model/dashboard-snapshot';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { checkoutRepositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy';

// The fixture files E2E criteria through the real API; use this checkout's serve declaration,
// independent of the trial host's policy or another browser case's process-wide override.
test.beforeEach(() => setRepositoryPolicy(checkoutRepositoryPolicy(process.cwd())));
test.afterEach(() => setRepositoryPolicy(null));

// e2e:ui-work — GY-4955 (Factory UI 3/7, docs/design/factory-ui/index.html, parity-work.png): Work is
// filter tabs, a search by title, key or commit, one short card per item (key · goal, title, Builder ·
// revision, a status of at most three words and an age), Flow details folded, and Human requests as a
// row. An item opens on four tabs — Checks and diff, Live session, Lead, Details — and Details holds
// requirements, review and gates and deployment, so each is two clicks from its row. Every control the
// old Work page served (inventoried in the GY-4955 commit) is opened as operator and as viewer, and
// the API still refuses the viewer's operator actions.

const shots = 'test-results/screenshots/ui-work';
const principals = [
  { id: 'operator', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
  { id: 'viewer', displayName: 'Vic', role: 'reader', sessionKind: 'human', token: 'test-viewer' },
  { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
] as const;
const filters = ['In flight', 'Blocked', 'Up next', 'Shipped today', 'All'] as const;
const tabs = ['Checks and diff', 'Live session', 'Lead', 'Details'] as const;

const main = (page: Page) => page.locator('main.main');
const filterTab = (page: Page, name: string) => page.getByRole('group', { name: 'Filter work' }).getByRole('button', { name: new RegExp(`^${name}(\\s+\\d+)?$`) });

async function noSideScroll(page: Page, label: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
}

/** Each row: key, goal (or No goal), title link, Builder, revision, a status of at most three words and an age — and never a sentence. */
async function assertRows(page: Page) {
  const rows = await page.locator('[data-row]').evaluateAll(list => list.map(row => ({
    key: row.getAttribute('data-row'),
    top: row.querySelector('.row-top')?.textContent ?? '',
    title: row.querySelector('.card-open')?.textContent ?? '',
    builder: row.querySelector('[data-col="builder"]')?.textContent ?? null,
    revision: row.querySelector('[data-col="pr"], [data-col="builder"]')?.textContent ?? null,
    state: row.querySelector('[data-col="state"]')?.textContent?.trim() ?? '',
    age: row.querySelector('[data-col="now"]')?.textContent?.trim() ?? '',
    height: row.getBoundingClientRect().height,
  })));
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.top, `${row.key} names its key and goal`).toMatch(new RegExp(`^${row.key} · .+`));
    expect(row.title, `${row.key} has a title`).not.toBe('');
    expect(row.builder, `${row.key} names its Builder`).not.toBeNull();
    expect(row.revision, `${row.key} names its revision`).not.toBeNull();
    expect(row.state.split(/\s+/).length, `${row.key} status "${row.state}" is at most three words`).toBeLessThanOrEqual(3);
    expect(row.state, `${row.key} status is no sentence`).not.toMatch(/[.:;]/);
    expect(row.age, `${row.key} shows an age`).toMatch(/\d/);
    expect(row.height, `${row.key} is a short card`).toBeLessThan(110);
  }
  return rows;
}

const create = (title: string, goal?: string) => ({ title, why: 'Owners find their work', simplest: 'One list', type: 'feature', criteria: [{ id: 'AC-1', text: 'It shows', proofs: ['e2e:ui-work'] }], dependencies: [], policy: { review: true, checks: ['test'] }, ...(goal ? { goal } : {}) });

for (const width of [1280, 390]) {
  test(`e2e:ui-work — AC-1/2/3/4: Work's filters, search, goals, rows, Flow details, Human requests and creation, and the item's four tabs, as operator and viewer at ${width}px`, async ({ page, context }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width, height: width >= 1280 ? 800 : 844 });
    const { url, close } = await openLivePlane(context, `ui_work_${width}_${Date.now()}`, { principals: principals as never });
    await serveXterm(context);
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    const call = (token: string, path: string, body?: unknown) => fetch(`${url}/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `ui-work-${width}-${path}-${Math.random()}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const file = async (title: string, goal?: string) => { const response = await call('test-human-operator', 'work', create(title, goal)); expect([200, 201], await response.clone().text()).toContain(response.status); return await response.json() as { id: string; key: string; revision: number }; };
    const read = async (key: string) => await (await call('test-human-operator', `work/${key}`)).json() as { hold?: boolean; ready: boolean; revision: number; priority: number };
    try {
      const listed = await file('Owners see one line per item', 'Factory clarity');
      const other = await file('Search finds the item by key', 'Faster trials');
      for (const item of [listed, other]) expect((await call('test-human-operator', `work/${item.id}/ready`, { reason: 'ui-work', expectedRevision: item.revision })).status).toBe(200);

      // ── Operator ──
      await signInWithLink(page, url, 'work');
      await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await expect(page.locator(`[data-row="${listed.key}"]`)).toBeVisible({ timeout: 15_000 });
      await assertRows(page);
      await expect(page.locator(`[data-row="${listed.key}"] .row-top`)).toHaveText(`${listed.key} · Factory clarity`);
      // Filter tabs: each one opens its view and names itself in the address.
      for (const name of filters) {
        await filterTab(page, name).click();
        await expect(filterTab(page, name)).toHaveAttribute('aria-pressed', 'true');
        if (name !== 'All') expect(new URL(page.url()).search).toContain('filter=');
        else expect(new URL(page.url()).search).not.toContain('filter=');
      }
      // Goal grouping: a goal chip narrows the list to that goal and back.
      await page.locator('[data-goal-filter="Factory clarity"]').click();
      await expect(page.locator('[data-row]')).toHaveCount(1);
      await page.locator('[data-goal-filter="Factory clarity"]').click();
      await expect(page.locator(`[data-row="${other.key}"]`)).toBeVisible();
      // Search by title and by key.
      const search = page.getByRole('searchbox', { name: 'Search work' });
      await expect(search).toHaveAttribute('placeholder', 'Search title, key or commit');
      await search.fill('one line per item');
      await expect(page.locator('[data-row]')).toHaveCount(1);
      await search.fill(other.key);
      await expect(page.locator(`[data-row="${other.key}"]`)).toBeVisible();
      await expect(page.locator(`[data-row="${listed.key}"]`)).toHaveCount(0);
      await search.fill('');
      // Flow metrics: one fact in the header, the rest behind Flow details.
      await expect(page.locator('[data-work-header]')).toContainText('merges/hour');
      const flow = page.locator('[data-flow-details]');
      if (await flow.count()) { await flow.locator('summary').click(); await expect(flow.locator('[data-flow-attempts]')).toBeVisible(); await flow.locator('summary').click(); }
      // Work creation files a real item.
      await page.getByRole('button', { name: '＋ New work item' }).click();
      const form = page.getByRole('dialog', { name: 'New work item' });
      await form.getByLabel('Title').fill(`Filed from Work at ${width}`);
      await form.getByLabel('Why it helps users').fill('The owner files work from the list');
      await form.getByLabel('Why it is the simplest thing that works').fill('It reuses the work form');
      await form.getByRole('button', { name: /File|Create|Submit/ }).last().click();
      await expect(form).toHaveCount(0, { timeout: 15_000 });
      await expect.poll(async () => ((await (await call('test-human-operator', 'work')).json()) as { title: string }[]).some(item => item.title === `Filed from Work at ${width}`), { timeout: 15_000 }).toBe(true);
      // Filing opens the new item; Back returns to Work.
      await expect(page.locator('article.item-page h1')).toHaveText(`Filed from Work at ${width}`, { timeout: 15_000 });
      await page.getByRole('button', { name: '← Back' }).click();
      // Request history: the Human requests row opens every request and answer.
      await page.getByRole('button', { name: /^Human requests/ }).click();
      await expect(page.getByRole('heading', { name: 'Needs you', level: 1 })).toBeVisible({ timeout: 15_000 });
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Work/ }).click();
      await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible();

      // The item: one click on its row, then one on a tab.
      await page.locator(`[data-row="${listed.key}"] .card-open`).click();
      const article = page.locator('article.item-page');
      await expect(article.locator('h1')).toHaveText('Owners see one line per item');
      for (const name of tabs) {
        await article.getByRole('tab', { name }).click();
        await expect(article.getByRole('tabpanel', { name })).toBeVisible();
      }
      // Details: requirements, review and gates, deployment, the Lead's record, history — each visible in the tab.
      await article.getByRole('tab', { name: 'Details' }).click();
      for (const section of ['Requirements', 'Review and gates', 'Deployment', 'Activity']) await expect(article.getByRole('region', { name: section })).toBeVisible();
      await expect(article.getByRole('region', { name: 'Review and gates' })).toContainText('review');
      await expect(article.locator('details.edit-menu')).toHaveCount(1);
      // Hold task and its inverse Release task write through the control plane.
      await article.getByRole('button', { name: 'Hold task' }).click();
      await expect.poll(async () => (await read(listed.key)).hold, { timeout: 15_000 }).toBe(true);
      await article.getByRole('button', { name: 'Release task' }).click();
      await expect.poll(async () => (await read(listed.key)).hold ?? false, { timeout: 15_000 }).toBe(false);
      await article.getByRole('button', { name: '← Back' }).click();
      await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible();
      await noSideScroll(page, `Work as operator at ${width}`);

      // ── Viewer ──
      await page.getByLabel('Account menu').click();
      await page.getByRole('button', { name: 'Sign out' }).click();
      await expect(page.locator('header.main-top-bar')).toHaveCount(0, { timeout: 15_000 });
      await signIn(page, '#work', 'test-viewer');
      await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await expect(page.locator(`[data-row="${listed.key}"]`)).toBeVisible({ timeout: 15_000 });
      await assertRows(page);
      const newItem = page.getByRole('button', { name: '＋ New work item' });
      await expect(newItem).toBeDisabled();
      await expect(newItem).toHaveAttribute('title', 'Only the owner can create work');
      for (const name of filters) { await filterTab(page, name).click(); await expect(filterTab(page, name)).toHaveAttribute('aria-pressed', 'true'); }
      await page.getByRole('searchbox', { name: 'Search work' }).fill(listed.key);
      await expect(page.locator('[data-row]')).toHaveCount(1);
      await page.getByRole('searchbox', { name: 'Search work' }).fill('');
      await page.getByRole('button', { name: /^Human requests/ }).click();
      await expect(page.getByRole('heading', { name: 'Needs you', level: 1 })).toBeVisible({ timeout: 15_000 });
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Work/ }).click();
      await page.locator(`[data-row="${listed.key}"] .card-open`).click();
      for (const name of tabs) { await article.getByRole('tab', { name }).click(); await expect(article.getByRole('tabpanel', { name })).toBeVisible(); }
      for (const section of ['Requirements', 'Review and gates', 'Deployment']) await expect(article.getByRole('region', { name: section })).toBeVisible();
      // The viewer sees no operator action, and the API refuses each one as before.
      for (const action of ['Hold task', 'Release task', 'Unblock task']) await expect(article.getByRole('button', { name: action })).toHaveCount(0);
      await expect(article.locator('details.edit-menu')).toHaveCount(0);
      const current = await read(listed.key);
      expect((await call('test-viewer', 'work', create('Viewer item'))).status).toBe(403);
      expect((await call('test-viewer', `work/${listed.id}/hold`, { reason: 'viewer', expectedRevision: current.revision })).status).toBe(403);
      expect((await call('test-viewer', `work/${listed.id}/priority`, { priority: 1, source: 'dashboard' })).status).toBe(403);
      expect((await read(listed.key)).hold ?? false, 'the refused hold changed nothing').toBe(false);
      await noSideScroll(page, `item as viewer at ${width}`);
    } finally {
      await page.close();
      await close();
    }
  });
}

// ── AC-4/AC-5: 25 not moving, 5 held and 4,000 delivered, with a failed and a stale state ──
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
  const stuck = Array.from({ length: 25 }, (_, n) => item(100 + n, `Not moving ${n + 1}`, { goal: n % 2 ? 'Faster trials' : 'Factory clarity', stage: n % 3 ? 'test' : 'build', stageEnteredAt: at(-(n + 2) * hour), blocker: 'Trial host unreachable', blockedAt: at(-(n + 2) * hour) }));
  const held = Array.from({ length: 5 }, (_, n) => item(200 + n, `Held ${n + 1}`, { stage: 'ready', stageEnteredAt: at(-3 * hour), hold: true, heldAt: at(-3 * hour), holdReason: 'Waiting for goal order' }));
  const failed = item(300, 'Shorten the browser check', {
    goal: 'Faster trials', stage: 'test', stageEnteredAt: at(-18 * hour),
    candidate: { sha: sha('4'), baseSha: sha('b'), pr: 0, branch: 'mainworks/gy-300-1', createdAt: at(-19 * hour) }, observation: { source: 'control-plane', candidate: { sha: sha('4'), baseSha: sha('b') }, mergeSha: null, observedAt: at(-18 * hour) },
    gates: [{ name: 'test', passed: false, reasons: ['Merge trial failed: local browser check'] }],
    lastAssignment: { owner: 'worker-a', epoch: 1, displayName: 'Hopper', runtime: 'claude', claimedAt: at(-19 * hour) },
  });
  // Stale: a lease that expired a day ago with its session gone quiet.
  const stale = item(301, 'Clarify queued and running states', {
    stage: 'build', stageEnteredAt: at(-26 * hour), lease: { owner: 'worker-b', epoch: 1, expiresAt: at(-24 * hour) },
    sessions: [{ id: 's-301', owner: 'worker-b', state: 'running', lastActivityAt: at(-25 * hour) }],
  });
  const delivered = Array.from({ length: 4000 }, (_, n) => item(1000 + n, `Shipped ${n + 1}`, { goal: 'Factory clarity', stage: 'done', stageEnteredAt: at(-n * minute), delivery: { mergedAt: at(-n * minute), mergeSha: `f${String(n).padStart(4, '0')}${sha('e').slice(5)}`, authorizationRevision: 1 } }));
  return { open: [...stuck, ...held, failed, stale], delivered };
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:ui-work — AC-4/5: Work and an item over 25 not moving, 5 held, 4,000 delivered, a failed and a stale item at ${viewport.width}x${viewport.height}`, async ({ page, context }) => {
    test.setTimeout(180_000);
    const { open, delivered } = crowdedProject();
    const counts = dashboardCounts([...open, ...delivered] as never[], NOW, new Date(NOW).setHours(0, 0, 0, 0));
    expect(counts.delivered).toBeGreaterThanOrEqual(4000);
    await page.setViewportSize(viewport);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    // A real control plane answers every read and write; the crowded workload is laid over the work, board and status reads.
    const { url, close } = await openLivePlane(context, `ui_work_crowd_${viewport.width}_${Date.now()}`, { principals: principals as never });
    await serveXterm(context);
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.route('**/api/**', async route => {
      const request = new URL(route.request().url()), path = request.pathname.replace(/^\/api\//, '');
      if (path === 'work-snapshot') {
        const closed = request.searchParams.get('view') === 'closed';
        return route.fulfill({ json: { work: closed ? delivered : open, counts, now: at(0), jobs: [] } });
      }
      if (path === 'board') return route.fulfill({ json: boardFromStatus(open as never[], NOW, null) });
      if (path === 'status' && route.request().method() === 'GET') {
        const real = await (await route.fetch({ url: `${url}/api/status` })).json();
        return route.fulfill({ json: { ...real, now: at(0), live: { commit: sha('c'), waiting: ['GY-1000'] }, production: { observedAt: at(-6 * hour), serving: sha('c'), error: 'Production watch has not answered for 6 h', incidents: [] } } });
      }
      const opened = /^work\/([^/]+)$/.exec(path) && open.find(entry => entry.key === path.slice(5) || entry.id === path.slice(5));
      if (opened && route.request().method() === 'GET') return route.fulfill({ json: opened });
      return route.fallback();
    });
    try {
      await signInWithLink(page, url, 'work');
      await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await expect(page.locator('[data-row="GY-300"]')).toBeVisible({ timeout: 15_000 });
      mkdirSync(shots, { recursive: true });
      for (const name of filters) {
        await filterTab(page, name).click();
        await expect(filterTab(page, name)).toHaveAttribute('aria-pressed', 'true');
        // A filter with nothing in it says so in one line.
        if (/\s0$/.test((await filterTab(page, name).innerText()).trim())) { await expect(main(page).getByText('Nothing here right now; clear a filter to see other tasks.')).toBeVisible(); continue; }
        await expect(page.locator('[data-row]').first()).toBeVisible();
        const rows = await assertRows(page);
        expect(rows.length, `${name} shows one page of rows`).toBeLessThanOrEqual(50);
        // Primary content above the fold: the heading, the tabs, the search and the first row.
        for (const locator of [page.locator('main.main h1'), filterTab(page, name), page.getByRole('searchbox', { name: 'Search work' }), page.locator('[data-row]').first()]) {
          const box = (await locator.boundingBox())!;
          expect(box.y + box.height, `${name}: primary content above the fold`).toBeLessThanOrEqual(viewport.height);
        }
        expect(await page.locator('[role="alert"]:visible').count(), `${name} shows at most one alert`).toBeLessThanOrEqual(1);
        await noSideScroll(page, `Work ${name} at ${viewport.width}px`);
      }
      // The failed and the stale item read as short statuses, not sentences.
      await filterTab(page, 'All').click();
      await expect(page.locator('[data-row="GY-300"] [data-col="state"]')).toHaveText(/^\S+(\s\S+){0,2}$/);
      await expect(page.locator('[data-row="GY-301"] [data-col="state"]')).toHaveText(/^\S+(\s\S+){0,2}$/);
      // Diagnostics stay behind Flow details: nothing of it shows until opened.
      if (await page.locator('[data-flow-details]').count()) await expect(page.locator('[data-flow-details] [data-flow-attempts]')).toBeHidden();
      await page.screenshot({ path: `${shots}/work-${viewport.width}.png`, fullPage: true });
      // Search by commit finds a delivered item among the 4,000.
      await page.getByRole('searchbox', { name: 'Search work' }).fill('f3999');
      await expect(page.locator('[data-row="GY-4999"]')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('[data-row]')).toHaveCount(1);
      await page.getByRole('searchbox', { name: 'Search work' }).fill('');
      // The failed item opens on Checks and diff; every tab fits the width; Details holds the rest.
      await page.locator('[data-row="GY-300"] .card-open').click();
      const article = page.locator('article.item-page');
      await expect(article.locator('h1'), errors.join('\n')).toHaveText('Shorten the browser check');
      await expect(article.getByRole('tab', { name: 'Checks and diff' })).toHaveAttribute('aria-selected', 'true');
      const title = (await article.locator('h1').boundingBox())!;
      expect(title.y + title.height, 'item title above the fold').toBeLessThanOrEqual(viewport.height);
      for (const name of tabs) {
        await article.getByRole('tab', { name }).click();
        await expect(article.getByRole('tabpanel', { name })).toBeVisible();
        await noSideScroll(page, `item ${name} at ${viewport.width}px`);
        expect(await page.locator('[role="alert"]:visible').count(), `item ${name} shows at most one alert`).toBeLessThanOrEqual(1);
      }
      await expect(article.getByRole('region', { name: 'Review and gates' })).toContainText('Merge trial failed: local browser check');
      await page.screenshot({ path: `${shots}/item-details-${viewport.width}.png`, fullPage: true });
      await article.getByRole('tab', { name: 'Checks and diff' }).click();
      await page.screenshot({ path: `${shots}/item-checks-${viewport.width}.png`, fullPage: true });
    } finally {
      await page.close();
      await close();
    }
  });
}
