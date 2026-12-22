import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { openLivePlane, openPlace, signIn, signInWithLink } from './signed-in';
import { boardFromStatus } from '../src/model/board';
import { serveXterm } from './xterm';
import { proposedRuntimes } from '../src/model/registry';
import { dashboardCounts } from '../src/model/dashboard-snapshot';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';

// e2e:ui-shell-six-destinations — GY-4953 + GY-4978: one shell with seven destinations (Map added),
// a left sidebar at 1280 px and a bottom bar at 390 px, every old route under one of them, each
// role's controls as before, and the layout over a crowded project with failed and stale states.

const destinations = ['Overview', 'Work', 'Milestones', 'Delivery', 'Map', 'Lead', 'Settings'] as const;
type Destination = typeof destinations[number];

/** Every route the old shell served (inventoried in the GY-4953 commit) and the destination it opens under. */
const routes: [hash: string, destination: Destination][] = [
  ['#home', 'Overview'], ['#start', 'Overview'], ['#overview', 'Overview'],
  ['#work', 'Work'], ['#now', 'Work'], ['#shipped', 'Work'], ['#needs-you', 'Work'],
  ['#milestones', 'Milestones'], ['#goals', 'Milestones'],
  ['#delivery', 'Delivery'], ['#releases', 'Delivery'], ['#tests', 'Delivery'], ['#scenarios', 'Delivery'],
  ['#map', 'Map'],
  ['#lead', 'Lead'], ['#master', 'Lead'], ['#product', 'Lead'],
  ['#settings', 'Settings'], ['#agents', 'Settings'], ['#workers', 'Settings'], ['#costs', 'Settings'], ['#slack', 'Settings'],
  ['#release', 'Settings'], ['#setup', 'Settings'], ['#environments', 'Settings'], ['#guide', 'Settings'], ['#automation', 'Settings'],
];
const routeIds = new Set(routes.map(([hash]) => hash.slice(1)));

const shots = 'test-results/screenshots/ui-shell-six-destinations';

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
// GY-5362: a phone's bottom bar holds five; Delivery and Map sit in the account menu there.
const shown = (width: number) => width <= 575 ? destinations.filter(name => name !== 'Delivery' && name !== 'Map') : [...destinations];
const destination = (page: Page, name: Destination) => nav(page).locator(`[data-nav="${name.toLowerCase()}"]`);

async function noSideScroll(page: Page, label: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
}

/** Exactly the seven destinations, the current one marked, laid out as a left sidebar (1280) or a bottom bar (390). */
async function assertShell(page: Page, current: Destination, width: number) {
  const links = nav(page).getByRole('link');
  await expect(links).toHaveCount(shown(width).length);
  expect((await links.allTextContents()).map(text => text.replace(/\s+\d+$/, '').trim())).toEqual(shown(width));
  await expect(destination(page, current)).toHaveAttribute('aria-current', 'page');
  const box = (await nav(page).boundingBox())!, header = (await page.locator('header.main-top-bar').boundingBox())!, viewport = page.viewportSize()!;
  if (width >= 1280) {
    expect(box.x, 'the sidebar sits at the left edge').toBeLessThanOrEqual(1);
    expect(box.width, 'the sidebar is a narrow column').toBeLessThan(260);
    expect(box.y, 'the sidebar starts under the header').toBeGreaterThanOrEqual(header.y + header.height - 1);
    expect(box.height, 'the sidebar stacks the seven destinations').toBeGreaterThan(7 * 30);
    const main = (await page.locator('main.main').boundingBox())!;
    expect(main.x, 'the page sits right of the sidebar').toBeGreaterThanOrEqual(box.x + box.width - 1);
  } else {
    expect(box.y + box.height, 'the bottom bar sits at the bottom').toBeGreaterThanOrEqual(viewport.height - 4);
    expect(box.height, 'the bottom bar is compact').toBeLessThan(80);
  }
  await noSideScroll(page, `${current} at ${width}px`);
}

/** Header: command palette, pause/resume, theme and sign-out, and Delegate goal. */
async function assertHeader(page: Page) {
  const header = page.locator('header.main-top-bar');
  await expect(header.getByRole('button', { name: /Command palette/ })).toBeVisible();
  await expect(header.getByRole('button', { name: /Pause team|Resume team/ })).toBeVisible();
  await expect(header.getByRole('button', { name: 'Delegate milestone' })).toBeVisible();
  await header.getByLabel('Account menu').click();
  await expect(header.getByRole('button', { name: /Switch theme/ })).toBeVisible();
  await expect(header.getByRole('button', { name: /^Sign (out|in)$/ })).toBeVisible();
  await header.getByLabel('Account menu').click();
}

/** Every in-app hash link on the page names a known route or a work item, so none opens nowhere. */
async function noDeadLinks(page: Page, label: string) {
  const hrefs = await page.locator('a[href^="#"]').evaluateAll(links => links.map(link => link.getAttribute('href') ?? ''));
  for (const href of hrefs) {
    const id = href.slice(1).split(/[/?&]/)[0];
    expect(routeIds.has(id) || /^[A-Z][A-Z0-9]*-[A-Z0-9]+$/.test(id) || id === '', `${label}: link ${href} opens a route`).toBe(true);
  }
}

const principals = [
  { id: 'operator', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
  { id: 'viewer', displayName: 'Vic', role: 'reader', sessionKind: 'human', token: 'test-viewer' },
  { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
] as const;

for (const width of [1280, 390]) {
  test(`e2e:ui-shell-six-destinations — AC-1/2/3: six destinations, every old route and each control by role at ${width}px`, async ({ page, context }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width, height: width >= 1280 ? 800 : 844 });
    const { url, close } = await openLivePlane(context, `ui_shell_${width}_${Date.now()}`, { principals: principals as never });
    await serveXterm(context);
    const call = (token: string, path: string, body?: unknown) => fetch(`${url}/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `ui-shell-${width}-${path}-${Math.random()}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    try {
      // A worker role gives Pause team something real to pause.
      const apply = await call('test-human-operator', 'agent-registry/apply', {
        runtimes: [proposedRuntimes.find(entry => entry.name === 'claude')!], models: [{ name: 'opus', id: 'claude-opus-5' }],
        accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: 'build-host', home: '/home/operator/.coding_agents/claude-a' } }],
        roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 2 }], reason: 'ui shell pause',
      });
      expect(apply.status, await apply.clone().text()).toBe(200);

      // ── Operator ──
      const link = await (await call('test-human-operator', 'sign-in-links', {})).json() as { code: string };
      await page.goto(`/#sign-in=${link.code}&overview`);
      await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await assertShell(page, 'Overview', width);
      await assertHeader(page);
      for (const name of destinations) {
        await openPlace(page, name);
        await assertShell(page, name, width);
        await noDeadLinks(page, `${name} as operator`);
      }
      for (const [hash, expected] of routes) {
        await page.evaluate(h => { location.hash = h; }, hash);
        await assertShell(page, expected, width);
        await expect(page.locator('main.main'), `${hash} renders a page`).not.toBeEmpty();
      }
      // A work item's own address opens it under Work.
      const created = await (await call('test-human-operator', 'work', { title: 'Shell route item', why: 'Owner opens it', simplest: 'One item', criteria: [], dependencies: [], policy: { review: true, checks: ['test'] } })).json() as { id: string; key: string };
      await page.evaluate(key => { location.hash = `#${key}`; }, created.key);
      await expect(page.locator('main.main')).toContainText('Shell route item', { timeout: 15_000 });
      await assertShell(page, 'Work', width);

      // Cmd/Ctrl-K opens the palette, which offers File a goal to the operator.
      await page.keyboard.press('Control+k');
      const palette = page.getByRole('dialog', { name: 'Command palette' });
      await expect(palette).toBeVisible();
      await palette.getByLabel('Search commands').fill('milestone');
      await expect(palette.getByRole('option', { name: /File a milestone/ })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(palette).toHaveCount(0);

      // Delegate goal files a real goal through the control plane (GY-4956: outcome, success criterion, priority, then the plan).
      await page.locator('header.main-top-bar').getByRole('button', { name: 'Delegate milestone' }).click();
      const form = page.getByRole('dialog', { name: 'Delegate milestone' });
      await form.getByLabel('Outcome').fill(`Delegated from the shell at ${width}`);
      await form.getByLabel('Success criterion').fill('The owner hands a goal to the factory');
      await form.getByRole('button', { name: 'Preview plan' }).click();
      await form.getByRole('button', { name: 'Delegate', exact: true }).click();
      await expect(form).toHaveCount(0, { timeout: 15_000 });
      await expect.poll(async () => ((await (await call('test-human-operator', 'work')).json()) as { title: string }[]).some(item => item.title === `Delegated from the shell at ${width}`), { timeout: 15_000 }).toBe(true);

      // Pause team really pauses, and Resume team brings the concurrency back.
      const concurrency = async () => ((await (await call('test-human-operator', 'status')).json()) as { fleet: { roles: { role: string; concurrency: number }[] } }).fleet.roles.find(role => role.role === 'worker')?.concurrency;
      const pause = page.locator('header.main-top-bar .pause-team-btn');
      await expect(pause).toBeEnabled({ timeout: 20_000 });
      await pause.click();
      await expect.poll(concurrency, { timeout: 20_000 }).toBe(0);
      await expect(pause).toHaveText('Resume team', { timeout: 20_000 });
      await pause.click();
      await expect.poll(concurrency, { timeout: 20_000 }).toBe(2);

      // Theme switches from the account menu.
      const before = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
      await page.getByLabel('Account menu').click();
      await page.getByRole('button', { name: /Switch theme/ }).click();
      expect(await page.evaluate(() => document.documentElement.dataset.theme ?? '')).not.toBe(before);

      // Sign out returns to the sign-in page (the menu stays open after a theme switch).
      if (await page.locator('details.account-menu').getAttribute('open') === null) await page.getByLabel('Account menu').click();
      await page.getByRole('button', { name: 'Sign out' }).click();
      await expect(page.locator('header.main-top-bar')).toHaveCount(0, { timeout: 15_000 });

      // ── Viewer ──
      await signIn(page, '#overview', 'test-viewer');
      await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await assertShell(page, 'Overview', width);
      const header = page.locator('header.main-top-bar');
      await expect(header.getByRole('button', { name: 'Delegate milestone' })).toBeDisabled();
      await expect(header.getByRole('button', { name: 'Delegate milestone' })).toHaveAttribute('title', 'Only the owner can delegate a milestone');
      await expect(header.locator('.pause-team-btn')).toBeDisabled();
      await expect(header.locator('.pause-team-btn')).toHaveAttribute('title', 'Only the owner can pause the team');
      for (const name of destinations) {
        await openPlace(page, name);
        await assertShell(page, name, width);
        await noDeadLinks(page, `${name} as viewer`);
      }
      for (const [hash, expected] of routes) {
        await page.evaluate(h => { location.hash = h; }, hash);
        await assertShell(page, expected, width);
      }
      // Owner-only pages stay out of the viewer's tabs.
      await openPlace(page, 'Settings');
      const tabs = page.getByRole('navigation', { name: 'Pages in this section' });
      for (const owner of ['Slack', 'Release', 'Setup']) await expect(tabs.getByRole('button', { name: owner, exact: true })).toHaveCount(0);
      await page.keyboard.press('Control+k');
      await page.getByRole('dialog', { name: 'Command palette' }).getByLabel('Search commands').fill('milestone');
      await expect(page.getByRole('option', { name: /File a milestone/ })).toHaveCount(0);
      await page.keyboard.press('Escape');
      // The API refuses the viewer's operator actions as before.
      expect((await call('test-viewer', 'work', { title: 'Viewer goal', why: 'x', simplest: 'y', criteria: [], dependencies: [], policy: { review: true, checks: ['test'] } })).status).toBe(403);
      expect((await call('test-viewer', 'agent-registry/apply', { roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 0 }], reason: 'viewer pause' })).status).toBe(403);
      // The viewer keeps theme and sign-out.
      const viewerTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
      await page.getByLabel('Account menu').click();
      await page.getByRole('button', { name: /Switch theme/ }).click();
      expect(await page.evaluate(() => document.documentElement.dataset.theme ?? '')).not.toBe(viewerTheme);
      await page.getByRole('button', { name: 'Sign out' }).click();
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
  const stuck = Array.from({ length: 25 }, (_, n) => item(100 + n, `Not moving ${n + 1}`, { goal: n % 2 ? 'Faster trials' : 'Factory clarity', stage: n % 3 ? 'test' : 'build', stageEnteredAt: at(-(n + 2) * hour), blocker: 'Trial host unreachable', blockedAt: at(-(n + 2) * hour) }));
  const held = Array.from({ length: 5 }, (_, n) => item(200 + n, `Held ${n + 1}`, { stage: 'ready', stageEnteredAt: at(-3 * hour), hold: true, holdReason: 'Waiting for goal order' }));
  const failed = item(300, 'Shorten the browser check', {
    goal: 'Faster trials', stage: 'test', stageEnteredAt: at(-18 * hour),
    gates: [{ name: 'test', passed: false, reasons: ['Merge trial failed: local browser check'] }],
    lastAssignment: { owner: 'worker-a', epoch: 1, displayName: 'Hopper', runtime: 'claude', claimedAt: at(-19 * hour) },
  });
  // Stale: a lease that expired a day ago with its session gone quiet.
  const stale = item(301, 'Clarify queued and running states', {
    stage: 'build', stageEnteredAt: at(-26 * hour), lease: { owner: 'worker-b', epoch: 1, expiresAt: at(-24 * hour) },
    sessions: [{ id: 's-301', owner: 'worker-b', state: 'running', lastActivityAt: at(-25 * hour) }],
  });
  const delivered = Array.from({ length: 4000 }, (_, n) => item(1000 + n, `Shipped ${n + 1}`, { goal: 'Factory clarity', stage: 'done', stageEnteredAt: at(-n * minute), delivery: { mergedAt: at(-n * minute), mergeSha: sha(String(n % 10)), authorizationRevision: 1 } }));
  return { open: [...stuck, ...held, failed, stale], delivered };
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:ui-shell-six-destinations — AC-4/5: crowded project with failed and stale states at ${viewport.width}x${viewport.height}`, async ({ page, context }) => {
    test.setTimeout(180_000);
    const { open, delivered } = crowdedProject();
    const every = [...open, ...delivered];
    const counts = dashboardCounts(every as never[], NOW, new Date(NOW).setHours(0, 0, 0, 0));
    expect(counts.delivered).toBeGreaterThanOrEqual(4000);
    await page.setViewportSize(viewport);
    // A real control plane answers every read; the crowded workload, its not-moving list and a
    // stale production watch are laid over the work and status reads.
    const { url, close } = await openLivePlane(context, `ui_shell_crowd_${viewport.width}_${Date.now()}`, { principals: principals as never });
    await serveXterm(context);
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    const notMoving = open.slice(0, 25).map(row => ({ key: row.key, title: row.title, stage: row.stage, ageMs: NOW - Date.parse(row.stageEnteredAt as string), owner: 'nobody', blocker: row.blocker }));
    const held = open.slice(25, 30).map(row => ({ key: row.key, title: row.title, stage: 'ready', ageMs: 3 * hour, reason: 'Waiting for goal order' }));
    await page.route('**/api/**', async route => {
      const request = new URL(route.request().url()), path = request.pathname.replace(/^\/api\//, '');
      if (path === 'work-snapshot') {
        const closed = request.searchParams.get('view') === 'closed';
        return route.fulfill({ json: { work: closed ? delivered.slice(0, 200) : open, counts, now: at(0), jobs: [] } });
      }
      if (path === 'board') return route.fulfill({ json: boardFromStatus(open as never[], NOW, null) });
      if (path === 'not-moving') return route.fulfill({ json: { notMoving, held } });
      if (path === 'status' && route.request().method() === 'GET') {
        const real = await (await route.fetch({ url: `${url}/api/status` })).json();
        return route.fulfill({ json: { ...real, now: at(0), live: { commit: sha('c'), waiting: ['GY-1000'] }, production: { observedAt: at(-6 * hour), serving: sha('c'), error: 'Production watch has not answered for 6 h', incidents: [] } } });
      }
      return route.fallback();
    });
    try {
    await signInWithLink(page, url, 'overview');
    await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    mkdirSync(shots, { recursive: true });
    for (const name of destinations) {
      await openPlace(page, name);
      await assertShell(page, name, viewport.width);
      // Primary content: the page heading sits above the fold, under the header.
      const heading = page.locator('main.main h1').first();
      await expect(heading).toBeVisible({ timeout: 15_000 });
      const box = (await heading.boundingBox())!;
      expect(box.y + box.height, `${name} heading above the fold`).toBeLessThanOrEqual(viewport.height);
      // One alert at most.
      expect(await page.locator('[role="alert"]:visible').count(), `${name} shows at most one alert`).toBeLessThanOrEqual(1);
      await noSideScroll(page, `${name} at ${viewport.width}px`);
      await page.screenshot({ path: `${shots}/${name.toLowerCase()}-${viewport.width}.png`, fullPage: true });
    }
    } finally {
      await page.close();
      await close();
    }
  });
}

test('e2e:ui-shell-six-destinations — AC-6: the owner design handoff is in the repository unchanged', () => {
  // The owner handoff's own bytes (/home/operator/factory-ui-review-2026-12-04/lead-handoff on 12-05).
  const handoff: Record<string, string> = {
    'BUILD.md': '68f10ac9473386b7f888b618eee1350ba6dd5161fc1bafd97a8941f89ccb40a7',
    'index.html': '0bb4757e89f1ccfa4c7dc1a8a3834bc288fbc12a8c2b061731cb9a5ca34ab0d9',
    'parity-delivery.png': 'dab9b1c047341d1737a7abb7362fba5053e9f72c2910aa8f7fe76ccbf7a3aa12',
    'parity-goals.png': '9327d6c5ec2af29b8eeaeb1243fbb75f0b7f6048f556f56b8a772431c27df248',
    'parity-lead.png': 'db953d8d18c4dc391d9f3e266af92c3afe63450d1858d4379611877103298c1f',
    'parity-overview.png': '6a2cc4cd5a3053a37f716d459a1c9fbdb36d770bec6d7e2c559d540602ada7ac',
    'parity-settings.png': 'e5ff63806005785b09e57c032f458f4274887cd66729d63db420827cb758e7fa',
    'parity-work.png': '172112301d5c0abb5684fa4fe0edb571a4a3e806b0b79e077c007142e62e1e0c',
  };
  for (const [file, digest] of Object.entries(handoff)) expect(createHash('sha256').update(readFileSync(`docs/design/factory-ui/${file}`)).digest('hex'), file).toBe(digest);
  const html = readFileSync('docs/design/factory-ui/index.html', 'utf8');
  // The handoff predates Map (GY-4978) and renaming Goals to Milestones (GY-5356).
  for (const name of ['Overview', 'Work', 'Goals', 'Delivery', 'Lead', 'Settings']) expect(html).toContain(`data-view="${name}"`);
  expect(readFileSync('docs/design/factory-ui/BUILD.md', 'utf8')).toContain('Keep the desktop sidebar and compact phone navigation.');
});
