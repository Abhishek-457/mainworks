import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { checkBuilderList } from './builder-ui-preflight';
import { answered, holdStatus, openLivePlane, signIn, signInWithLink } from './signed-in';
import { serveXterm } from './xterm';
import { deployRecordPath } from '../src/deploy-watch';
import { flowNumbers, reworkCauses, type FlowItem } from '../src/flow-numbers';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { boardFromStatus } from '../src/model/board';
import type { Principal, Work } from '../src/model';
import { dashboardCounts } from '../src/model/dashboard-snapshot';
import { gitRepo } from '../tests/helpers/git-repo';
import { apiOk } from '../tests/helpers/api';
import { filedAndDelivered } from '../tests/helpers/merge-ledger';
import { delivered as ledgerDelivered, insertInto, open as ledgerOpen } from '../tests/helpers/locked-read-bench';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { servedReleaseWorld } from '../tests/helpers/served-release';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { observedServing } from '../src/deploy-watch';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { runGoalReview } from '../src/goal-review';
import { goalReviewStep } from '../src/daemon/goal-review';
import { goalReviewViewports, goalShotName } from '../src/model/goal-review';
import { expectGoalTitlesRead } from './goal-titles';
import { expectRowsHoldTheirText } from './rows';
import { LONG_GOAL, longGoalTitles } from './ui-board';

// e2e:ui-goals — GY-4956 (Factory UI 4/7): Goals lets the owner delegate an outcome with a success
// criterion and a priority, previews the plan, files it through the work route as the caller, and
// shows each goal's verified-live count and outcome check as two facts with its items.

const principals = [
  { id: 'operator', displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
  { id: 'viewer', displayName: 'Vic', role: 'reader', sessionKind: 'human', token: 'test-viewer' },
  { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
] as const;

const shots = 'test-results/screenshots/ui-goals';
const header = (page: Page) => page.locator('header.main-top-bar');
const goalsNav = (page: Page) => page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Milestones/ });

/**
 * GY-5593: the seam behind GY-5220 and GY-5430. BROWSER_BURST_LATE_LOAD_MS holds each page load, a sign-in link's code exchange, an
 * opened goal's done-items read (work-snapshot?goal=) and an item's read (work/KEY, the goal's anchor) that long before the real plane
 * answers, as a loaded trial host does: while a reload's page is held, the page it leaves keeps running. A test's own routes, registered
 * after this one, answer first, so a fixture that holds its reads itself (GY-5569, GY-5243) holds them at least as long.
 */
const heldMs = Number(process.env.BROWSER_BURST_LATE_LOAD_MS ?? 0);
const itemRead = (url: URL) => /^\/api\/work\/[^/]+$/.test(url.pathname);
test.beforeEach(async ({ page }) => {
  if (!heldMs) return;
  await page.route(url => url.pathname === '/' || url.pathname === '/api/sign-in' || (url.pathname === '/api/work-snapshot' && url.searchParams.has('goal')) || itemRead(url), async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const kind = path === '/api/sign-in' ? (request.method() === 'POST' ? 'sign-in exchange' : null) : path === '/' ? (request.resourceType() === 'document' ? 'page load' : null)
      : itemRead(url) ? (request.method() === 'GET' ? 'item read' : null) : 'goal read';
    if (kind) {
      console.log(`ui-goals: late ${kind} ${heldMs} ms`);
      await new Promise(resolve => setTimeout(resolve, heldMs));
    }
    await route.fallback().catch(() => {});
  });
});

/**
 * GY-5569, GY-5593: a goal's facts render once its done items are read, and its Target and Outcome check once its anchor item is
 * read after them; this returns once both are answered, so a 5 s check after it covers only the render.
 */
async function openGoal(page: Page, goal: string) {
  const done = answered(page, 'work-snapshot', query => query.get('view') === 'closed' && query.get('goal') === goal);
  const anchor = page.waitForResponse(response => response.request().method() === 'GET' && itemRead(new URL(response.url()))).then(response => response.finished());
  await page.locator(`.goal-row[data-goal="${goal}"]`).click();
  await done;
  await anchor;
}

async function noSideScroll(page: Page, label: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
}

type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box | null, b: Box | null) => !!a && !!b && a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

/**
 * GY-5168: no part of the main navigation bar overlaps any Goals card (GY-5362: the version label sits in the account menu) when the
 * card is in view. On a phone the bar is fixed to the bottom of every page, so each card is scrolled
 * to the bottom edge the browser picks for it (as a tap, a link or keyboard focus does), and the page
 * is scrolled to its end: in both, the card must sit clear of the bar, and no version label stands over the page at all.
 */
async function clearOfNavigation(page: Page, cards: Locator, label: string) {
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav, `${label}: main navigation shows`).toBeVisible();
  await expect(page.locator('.version-label:visible'), `${label}: no version label stands over the page`).toHaveCount(0);
  const allCards = await cards.all();
  expect(allCards.length, `${label}: at least one Goals card shows`).toBeGreaterThan(0);
  const span = (rect: Box | null) => rect ? `y ${Math.round(rect.y)}–${Math.round(rect.y + rect.height)}` : 'none';
  const clear = async (card: Locator, where: string) => {
    const [box, bar] = await Promise.all([card.boundingBox(), nav.boundingBox()]);
    expect(box && bar, `${label} (${where}): card and navigation have boxes`).toBeTruthy();
    expect(overlaps(box, bar), `${label} (${where}): card sits under the navigation (card ${span(box)}, nav ${span(bar)})`).toBe(false);
  };
  for (let i = 0; i < allCards.length; i++) {
    await allCards[i].evaluate(el => el.scrollIntoView({ block: 'end' }));
    await clear(allCards[i], `card #${i + 1} scrolled into view`);
  }
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await clear(allCards[allCards.length - 1], 'end of page');
  await page.evaluate(() => window.scrollTo(0, 0));
}

/**
 * GY-5243: where the page stands, in pixels from the top of the screen — how far it is scrolled, where the top bar
 * ends and the side menu starts, the first (Overview) and last (Settings) destination, and the page's title.
 */
const standing = (page: Page) => page.evaluate(() => {
  const box = (element: Element) => element.getBoundingClientRect();
  const links = [...document.querySelectorAll('nav.main-nav a')];
  return {
    scroll: Math.round(scrollY), barBottom: Math.round(box(document.querySelector('header.main-top-bar')!).bottom), menuTop: Math.round(box(document.querySelector('nav.main-nav')!).top),
    overviewTop: Math.round(box(links[0]!).top), settingsBottom: Math.round(box(links.at(-1)!).bottom), titleBottom: Math.round(box(document.querySelector('main.main h1') ?? document.querySelector('main.main')!).bottom),
  };
});
/** Every destination, and the page's own title, is whole on the first screen. */
const firstScreen = ({ overviewTop, settingsBottom, titleBottom }: Awaited<ReturnType<typeof standing>>) => overviewTop >= 48 && settingsBottom <= 800 && titleBottom <= 800;
/** The page is unscrolled and the side menu starts where the top bar ends. */
const atTop = { scroll: 0, barBottom: 48, menuTop: 48 };

const outcome = 'Owners find the bottleneck fast';
const criterion = 'The owner names the bottleneck within 30 seconds of opening Overview';

test('e2e:ui-goals — AC-1/2/3: delegate a goal with its plan, read its two facts, and every control by role', async ({ page, context }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const { url, store, close } = await openLivePlane(context, `ui_goals_${Date.now()}`, { principals: principals as never });
  await serveXterm(context);
  const call = (token: string, path: string, body?: unknown) => fetch(`${url}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `ui-goals-${path}-${Math.random()}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const filed = async () => ((await (await call('test-human-operator', 'work')).json()) as { id: string; key: string; title: string; goal?: string; priority: number }[]).filter(item => item.title === outcome);
  try {
    // ── Operator ──
    // #goals remains a working route alias for the Milestones destination.
    await signInWithLink(page, url, 'goals');
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(goalsNav(page)).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('main.main h1')).toHaveText('Milestones');
    await expect(page.locator('main.main')).toContainText('No open milestones.');

    // Overview shows 'Active milestones' and its nav link opens #milestones.
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Active milestones' }).getByRole('heading', { name: 'Active milestones' })).toBeVisible();
    await goalsNav(page).click();
    await expect(page).toHaveURL(/#milestones$/);
    await expect(page.locator('main.main h1')).toHaveText('Milestones');

    // The empty state's Delegate milestone opens the Delegate milestone form, not the old work form.
    await page.locator('main.main').getByRole('button', { name: 'Delegate milestone' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delegate milestone' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Outcome').fill('A first wording');
    await dialog.getByLabel('Success criterion').fill(criterion);
    await dialog.getByLabel('Priority').selectOption({ label: 'P1 · High' });
    await dialog.getByRole('button', { name: 'Preview plan' }).click();
    // The plan shows before anything is filed; Edit goes back with every field kept.
    const plan = dialog.getByRole('region', { name: 'Plan' });
    await expect(plan).toContainText('A first wording');
    await expect(plan).toContainText(criterion);
    await expect(plan).toContainText('P1 · High');
    await expect(plan.getByRole('listitem')).toHaveText(['The Lead writes the checks', 'A builder builds it', 'An independent review', 'Merge', 'Verified live']);
    expect(await filed()).toHaveLength(0);
    await plan.getByRole('button', { name: 'Edit' }).click();
    await expect(dialog.getByLabel('Success criterion')).toHaveValue(criterion);
    await expect(dialog.getByLabel('Priority')).toHaveValue('1');
    await dialog.getByLabel('Outcome').fill(outcome);
    await dialog.getByRole('button', { name: 'Preview plan' }).click();

    // A refused create says so in one line, keeps the plan open and files nothing.
    await page.route('**/api/work', route => route.request().method() === 'POST' ? route.fulfill({ status: 409, json: { error: 'The control plane refused the goal' } }) : route.fallback());
    await plan.getByRole('button', { name: 'Delegate', exact: true }).click();
    await expect(dialog.getByRole('alert')).toHaveText('The control plane refused the goal');
    await expect(dialog).toBeVisible();
    expect(await filed()).toHaveLength(0);
    await page.unroute('**/api/work');
    // Edit clears the stale alert; Preview again starts clean before Delegate.
    await plan.getByRole('button', { name: 'Edit' }).click();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Preview plan' }).click();
    await expect(dialog.getByRole('alert')).toHaveCount(0);

    // Confirm files it through the work route under the operator's own session.
    await plan.getByRole('button', { name: 'Delegate', exact: true }).click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(async () => (await filed()).length, { timeout: 15_000 }).toBe(1);
    const [item] = await filed();
    expect(item!.goal).toBe(outcome);
    expect(item!.priority).toBe(1);
    const document = await (await call('test-human-operator', `work/${item!.key}`)).json() as { why: string; policyRevision: number };
    expect(document.why).toBe(criterion);
    const { rows } = await store.pool.query('SELECT actor FROM events WHERE work_id = $1 ORDER BY seq LIMIT 1', [item!.id]);
    expect(rows[0]?.actor, 'the goal is filed as the signed-in operator').toBe('operator');

    // The goal lists with its verified-live count, and opens to its two separate facts and its items.
    const row = page.locator(`.goal-row[data-goal="${outcome}"]`);
    await expect(row).toContainText('0/1 verified live', { timeout: 15_000 });
    await openGoal(page, outcome);
    await expect(page.locator('main.main h1')).toHaveText(outcome);
    const facts = page.getByRole('region', { name: 'Milestone', exact: true });
    await expect(facts).toContainText(criterion);
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('0 of 1 changes');
    // GY-5220: no item states the target yet, so the check reads the items' delivery: none live.
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('0 of 1 live');
    const itemRow = page.getByRole('region', { name: 'Milestone items' }).locator(`[data-item="${item!.key}"]`);
    await expect(itemRow).toContainText(/Not started · \d/);

    // Once an item states the success criterion as a checked criterion, the outcome check reads it: pending.
    const revised = await call('test-human-operator', `work/${item!.id}/requirements`, { criteria: [{ id: 'AC-1', text: criterion, proofs: ['e2e:ui-goals'] }], expectedPolicyRevision: document.policyRevision, dependencies: [], exclusiveResources: [], reason: 'Lead writes the checks' });
    expect(revised.status, await revised.clone().text()).toBe(200);
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Pending', { timeout: 20_000 });
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('0 of 1 changes');

    // Each item opens its own page; Open in Work shows the goal's items in Work.
    await itemRow.click();
    await expect(page.locator('main.main')).toContainText('← Back', { timeout: 15_000 });
    await page.locator('main.main').getByRole('button', { name: /Back/ }).first().click();
    await goalsNav(page).click();
    await openGoal(page, outcome);
    await page.getByRole('button', { name: 'Open in Work ›' }).click();
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Work/ })).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('main.main')).toContainText(outcome);

    // The header's Delegate milestone opens the same form; the old work form stays in the palette and on Work.
    await header(page).getByRole('button', { name: 'Delegate milestone' }).click();
    await expect(page.getByRole('dialog', { name: 'Delegate milestone' })).toBeVisible();
    await page.getByRole('dialog', { name: 'Delegate milestone' }).getByRole('button', { name: 'Close form' }).click();
    await page.keyboard.press('Control+k');
    await page.getByRole('dialog', { name: 'Command palette' }).getByLabel('Search commands').fill('File a milestone');
    await expect(page.getByRole('option', { name: /File a milestone/ })).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'New work item' })).toBeVisible();
    await page.getByRole('dialog', { name: 'New work item' }).getByRole('button', { name: 'Close form' }).click();
    await expect(page.locator('main.main').getByRole('button', { name: '＋ New work item' })).toBeVisible();

    await page.getByLabel('Account menu').click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(header(page)).toHaveCount(0, { timeout: 15_000 });

    // ── Viewer ──
    await signIn(page, '#goals', 'test-viewer');
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(header(page).getByRole('button', { name: 'Delegate milestone' })).toBeDisabled();
    await expect(header(page).getByRole('button', { name: 'Delegate milestone' })).toHaveAttribute('title', 'Only the owner can delegate a milestone');
    await openGoal(page, outcome);
    await expect(facts).toContainText(criterion);
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Pending');
    await page.getByRole('region', { name: 'Milestone items' }).locator(`[data-item="${item!.key}"]`).click();
    await expect(page.locator('main.main')).toContainText('← Back', { timeout: 15_000 });
    await goalsNav(page).click();
    await openGoal(page, outcome);
    await page.getByRole('button', { name: 'Open in Work ›' }).click();
    await expect(page.locator('main.main')).toContainText(outcome);
    // Work keeps New work item visible and disabled for a viewer (same role check as Delegate milestone).
    await expect(page.locator('main.main').getByRole('button', { name: '＋ New work item' })).toBeDisabled();
    await expect(page.locator('main.main').getByRole('button', { name: '＋ New work item' })).toHaveAttribute('title', 'Only the owner can create work');
    await page.keyboard.press('Control+k');
    await page.getByRole('dialog', { name: 'Command palette' }).getByLabel('Search commands').fill('milestone');
    await expect(page.getByRole('option', { name: /File a milestone/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    // The API refuses the viewer's create as before.
    expect((await call('test-viewer', 'work', { title: 'Viewer goal', goal: 'Viewer goal', why: 'x', simplest: 'y', criteria: [], dependencies: [], policy: { review: true, checks: ['test'] } })).status).toBe(403);
    expect(await filed()).toHaveLength(1);
  } finally {
    await page.close();
    await close();
  }
});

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
const trialsTarget = 'A merge trial finishes within 20 minutes';
const flowGoal = 'Red main never blocks Builders', flowTarget = 'Attempts per merge under 1.5';
// The flow numbers lead status reports: 24 attempts for 10 merges over 6 h, 42 for 20 over 24 h.
// GY-5252: small fix to live from the real flow numbers: fixes live 30, 50 and 80 minutes after filing, features 10 to 12 hours after.
const smallFixTarget = 'Small fix to live under 60 minutes';
const liveItem = (key: string, reactive: boolean, filed: number): FlowItem => ({ key, title: key, stage: 'done', createdAt: at(-filed * minute), stageEnteredAt: at(-20 * minute), mergedAt: at(-20 * minute), deployedAt: at(-10 * minute), reactive, attempts: [], events: [] });
const liveItems = [liveItem('GY-1', true, 40), liveItem('GY-2', true, 60), liveItem('GY-3', true, 90), liveItem('GY-4', false, 610), liveItem('GY-5', false, 660), liveItem('GY-6', false, 730)];
// GY-5538: nothing in this crowd was sent back, so each window carries the server's rework counts at zero.
const flowWindow = (attempts: number, merges: number, hours: number) => ({ goalMergesPerDay: merges / hours * 24, goalChainLeadMinutes: 120, hours, attempts, merges, attemptsPerHour: attempts / hours, mergesPerHour: merges / hours, firstPassYield: 0.4, rework: Object.fromEntries(reworkCauses.map(cause => [cause, 0])) as Record<(typeof reworkCauses)[number], number>, smallFixToLive: flowNumbers(liveItems, hours, NOW).smallFixToLive });

function crowdedProject() {
  const goalItem = item(99, 'Faster trials', { goal: 'Faster trials', createdAt: at(-40 * hour), stage: 'ready', stageEnteredAt: at(-40 * hour), why: trialsTarget });
  const stuck = Array.from({ length: 25 }, (_, n) => item(100 + n, `Not moving ${n + 1}`, { goal: n % 2 ? 'Faster trials' : 'Factory clarity', stage: n % 3 ? 'test' : 'build', stageEnteredAt: at(-(n + 2) * hour), blocker: 'Trial host unreachable', blockedAt: at(-(n + 2) * hour) }));
  const held = Array.from({ length: 5 }, (_, n) => item(200 + n, `Held ${n + 1}`, { stage: 'ready', stageEnteredAt: at(-3 * hour), hold: true, holdReason: 'Waiting for goal order' }));
  // Extra open goals so the Goals list is longer than five rows and must collapse.
  // GY-5177: the first is a goal whose target is a flow number, so its outcome check reads the flow numbers.
  const extraGoals = Array.from({ length: 5 }, (_, n) => item(400 + n, n ? `Extra goal ${n + 1}` : flowGoal, {
    goal: n ? `Extra goal ${n + 1}` : flowGoal, stage: 'ready', stageEnteredAt: at(-(n + 1) * hour), createdAt: at(-(n + 1) * hour), ...(n < 2 ? { why: [flowTarget, smallFixTarget][n] } : {}),
  }));
  // Failed: the item that checks the goal's target failed its trusted check on its current head.
  const failed = item(300, 'Shorten the browser check', {
    goal: 'Faster trials', stage: 'test', stageEnteredAt: at(-18 * hour), candidate: { sha: sha('f'), createdAt: at(-18 * hour) },
    criteria: [{ id: 'AC-1', text: trialsTarget, proofs: ['e2e:trial-time'] }],
    evidence: [{ id: 'ev-1', proof: 'e2e:trial-time', result: 'fail', sha: sha('f'), trusted: true, policyRevision: 1, at: at(-17 * hour), producer: 'trial', executed: 1, skipped: 0 }],
    gates: [{ name: 'test', passed: false, reasons: ['Merge trial failed: local browser check'] }],
  });
  const stale = item(301, 'Clarify queued and running states', {
    goal: 'Factory clarity', stage: 'build', stageEnteredAt: at(-26 * hour), lease: { owner: 'worker-b', epoch: 1, expiresAt: at(-24 * hour) },
    sessions: [{ id: 's-301', owner: 'worker-b', state: 'running', lastActivityAt: at(-25 * hour) }],
  });
  // 4,000 delivered; every fourth verified live in production, so merged and verified live differ.
  const delivered = Array.from({ length: 4000 }, (_, n) => item(1000 + n, `Shipped ${n + 1}`, {
    goal: 'Factory clarity', stage: 'done', stageEnteredAt: at(-n * minute), delivery: { mergedAt: at(-n * minute), mergeSha: sha(String(n % 10)), authorizationRevision: 1 },
    ...(n % 4 ? {} : { releaseDeliveries: [{ environment: 'production', policyRevision: 1, releaseId: 'r1', releaseRevision: 1, generation: 1, verifiedAt: at(-n * minute + 5 * minute), interval: { from: at(-n * minute), to: at(0) } }] }),
  }));
  // GY-5104: a goal whose items are all live, reviewed on the live install with one shortfall filed under it,
  // and one whose review found none, so it is delivered.
  const shot = 'goal-review-map-1280.png';
  const mapGoal = item(500, 'Readable map', { goal: 'Readable map', stage: 'done', why: 'The owner reads the whole Map at a glance', delivery: { mergedAt: at(-2 * hour), mergeSha: sha('5'), authorizationRevision: 1 },
    goalReview: { goal: 'Readable map', state: 'shortfalls', at: at(-hour), items: ['GY-500', 'GY-501'], screenshots: [shot, 'goal-review-map-390.png'], shortfalls: [{ text: 'The Map is an unreadable 270 px column at 1280 px.', screenshot: shot, key: 'GY-502' }] } });
  const mapItem = item(501, 'Map columns fit 390 px', { goal: 'Readable map', stage: 'done', delivery: { mergedAt: at(-90 * minute), mergeSha: sha('6'), authorizationRevision: 1 } });
  const mapShortfall = item(502, 'Goal review: The Map is an unreadable 270 px column at 1280 px.', { goal: 'Readable map', stage: 'ready' });
  const shipped = item(503, 'Clear deploys', { goal: 'Clear deploys', stage: 'done', delivery: { mergedAt: at(-3 * hour), mergeSha: sha('7'), authorizationRevision: 1 },
    releaseDeliveries: [{ environment: 'production', policyRevision: 1, releaseId: 'r1', releaseRevision: 1, generation: 1, verifiedAt: at(-2 * hour), interval: { from: at(-3 * hour), to: at(0) } }],
    goalReview: { goal: 'Clear deploys', state: 'delivered', at: at(-hour), items: ['GY-503'], screenshots: [], shortfalls: [], evidence: { reading: '0 failed deploys today', at: at(-hour) } } });
  // GY-5214: a review that says delivered while its item is not verified live leaves the goal open.
  const notLive = item(505, 'Quiet alerts', { goal: 'Quiet alerts', stage: 'done', delivery: { mergedAt: at(-3 * hour), mergeSha: sha('9'), authorizationRevision: 1 },
    goalReview: { goal: 'Quiet alerts', state: 'delivered', at: at(-hour), items: ['GY-505'], screenshots: [], shortfalls: [], evidence: { reading: '1 alert today', at: at(-hour) } } });
  // One whose items are all live but which no goal review has looked at yet: it waits, in the row.
  const waiting = item(504, 'Speedy setup', { goal: 'Speedy setup', stage: 'done', delivery: { mergedAt: at(-2 * hour), mergeSha: sha('8'), authorizationRevision: 1 } });
  return { open: [goalItem, ...stuck, ...held, ...extraGoals, failed, stale, mapShortfall], delivered: [...delivered, mapGoal, mapItem, shipped, waiting, notLive] };
}
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:ui-goals — AC-2/4/5: crowded goals with failed and stale states at ${viewport.width}x${viewport.height}`, async ({ page, context }) => {
    test.setTimeout(180_000);
    const { open, delivered } = crowdedProject();
    const counts = dashboardCounts([...open, ...delivered] as never[], NOW, new Date(NOW).setHours(0, 0, 0, 0));
    expect(counts.goals['Factory clarity']).toEqual({ total: 4014, shipped: 4000, verifiedLive: 1000, state: 'open', review: null });
    await page.setViewportSize(viewport);
    const { url, close } = await openLivePlane(context, `ui_goals_crowd_${viewport.width}_${Date.now()}`, { principals: principals as never });
    await serveXterm(context);
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.route('**/api/**', async route => {
      const request = new URL(route.request().url()), path = request.pathname.replace(/^\/api\//, '');
      if (path === 'work-snapshot') {
        const closed = request.searchParams.get('view') === 'closed';
        // GY-5214: the done items answer after the open ones, as on a large install, so a count taken early shows.
        if (closed) await new Promise(resolve => setTimeout(resolve, 1500));
        // GY-5569: BROWSER_BURST_LATE_LOAD_MS holds an opened goal's done-items read past 5 s, as a loaded trial host does.
        const goal = request.searchParams.get('goal');
        if (goal && heldMs) { console.log(`ui-goals: late goal read ${heldMs} ms`); await new Promise(resolve => setTimeout(resolve, heldMs)); }
        return route.fulfill({ json: { work: closed ? delivered : open, counts, now: at(0), jobs: [] } });
      }
      if (path === 'board') return route.fulfill({ json: boardFromStatus(open as never[], NOW, null) });
      if (path === 'work/GY-99') return route.fulfill({ json: open[0] });
      if (path === 'work/GY-400') return route.fulfill({ json: open.find(w => w.key === 'GY-400') });
      if (path === 'work/GY-401') return route.fulfill({ json: open.find(w => w.key === 'GY-401') });
      if (path === 'flow') return route.fulfill({ json: { '6h': flowWindow(24, 10, 6), '24h': flowWindow(42, 20, 24), '7d': flowWindow(100, 50, 168), asOf: at(0), ageSeconds: 30 } });
      if (path.includes('/product-review/screenshots/')) return route.fulfill({ contentType: 'image/png', body: png });
      if (path === 'work/GY-500') return route.fulfill({ json: delivered.find(w => w.key === 'GY-500') });
      if (path === 'status' && route.request().method() === 'GET') {
        const real = await (await route.fetch({ url: `${url}/api/status` })).json();
        // The served commit, as on a live install, so the version label shows.
        return route.fulfill({ json: { ...real, build: { ...real.build, commit: sha('c') }, now: at(0), production: { observedAt: at(-6 * hour), serving: sha('c'), error: 'Production watch has not answered for 6 h', incidents: [] } } });
      }
      return route.fallback();
    });
    // GY-5214: every count the Goals header ever shows, so one taken before the done items arrive is caught.
    await page.addInitScript(() => {
      const seen: string[] = ((window as any).goalFacts = []);
      new MutationObserver(() => {
        const fact = document.querySelector('main.main .page-heading h1')?.textContent === 'Milestones' ? document.querySelector('main.main .page-fact')?.textContent : null;
        if (fact && seen.at(-1) !== fact) seen.push(fact);
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    try {
      await signInWithLink(page, url, 'goals');
      await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      mkdirSync(shots, { recursive: true });
      const main = page.locator('main.main');
      const check = async (label: string) => {
        const heading = main.locator('h1').first();
        await expect(heading).toBeVisible({ timeout: 15_000 });
        const box = (await heading.boundingBox())!;
        expect(box.y + box.height, `${label} heading above the fold`).toBeLessThanOrEqual(viewport.height);
        expect(await page.locator('[role="alert"]:visible').count(), `${label} shows at most one alert`).toBeLessThanOrEqual(1);
        await noSideScroll(page, `${label} at ${viewport.width}px`);
      };
      // The list: five short rows by default, then a count that expands; never a sentence.
      const goalsList = page.getByRole('region', { name: 'Open milestones' });
      const rows = goalsList.locator('.goal-row');
      await expect(rows).toHaveCount(5, { timeout: 15_000 });
      for (const text of await rows.allTextContents()) expect(text, 'a goal row is a name and a count').toMatch(/^[^.]+\d+\/\d+ verified live ›$/);
      await check('Goals');
      await clearOfNavigation(page, main.locator('.goal-row'), 'Goals');
      const firstRow = (await rows.first().boundingBox())!;
      expect(firstRow.y + firstRow.height, 'the first goal sits above the fold').toBeLessThanOrEqual(viewport.height);
      await page.screenshot({ path: `${shots}/goals-${viewport.width}.png`, fullPage: true });
      // GY-5104: this crowded fixture holds ten open goals — five rows, then all ten, then five again.
      await checkBuilderList(goalsList, '.goal-row', 10);
      // GY-5214: the header counts the list it shows, at every width, and never an earlier partial count:
      // ten open, and one delivered — the one goal whose review found nothing short and whose items are all live.
      await expect(main.locator('.page-fact').first()).toHaveText('10 open · 1 delivered');
      expect((await page.evaluate(() => (window as any).goalFacts as string[])).filter(fact => fact !== 'Loading milestones…')).toEqual(['10 open · 1 delivered']);
      await goalsList.getByRole('button', { name: 'Show 5 more', exact: true }).click();
      await expect(rows).toHaveCount(10);
      // A goal whose items are all live and which no review has looked at yet says it waits for one.
      await expect(rows.filter({ hasText: 'Speedy setup' })).toContainText('Milestone review waits for the deploy ›');
      await expect(main, 'the Milestones page never says Goal').not.toContainText(/\bGoals?\b/);
      await check('Goals');
      // GY-5104: a goal is delivered only once its goal review found nothing short; it lists apart.
      const deliveredList = page.getByRole('region', { name: 'Delivered milestones' });
      await checkBuilderList(deliveredList, '.goal-row', 1);
      await expect(deliveredList.locator('.goal-row[data-goal="Clear deploys"]')).toContainText('verified live ›');
      await expect(rows.filter({ hasText: 'Clear deploys' })).toHaveCount(0);
      await expect(rows.filter({ hasText: 'Quiet alerts' })).toContainText('0/1 verified live ›');
      await expect(page.locator('.goal-row[data-goal="Factory clarity"]')).toContainText('1000/4014 verified live');
      await expect(page.locator('.goal-row[data-goal="Faster trials"]')).toContainText('0/14 verified live');

      // A goal with 4,000 delivered: verified live and merged are separate numbers; items start at five.
      await openGoal(page, 'Factory clarity');
      const facts = page.getByRole('region', { name: 'Milestone', exact: true });
      await expect(facts.locator('[data-fact="verified"]')).toHaveText('1000 of 4014 changes');
      // GY-5220: no item states the target, so the check counts the items live instead of reading not measured.
      await expect(facts.locator('[data-fact="outcome"]')).toHaveText('1000 of 4014 live');
      const goalItems = page.getByRole('region', { name: 'Milestone items' });
      const items = goalItems.locator('.goal-row');
      await expect(items).toHaveCount(5);
      await expect(goalItems.getByRole('button', { name: /^Show \d+ more$/ })).toBeVisible();
      for (const text of await items.allTextContents()) expect(text, 'an item row is a title, a short status and an age').toMatch(/(Not started|Waiting|Building|Testing|In review|Merging|Merged, not live yet|Live|Live and verified|Done) · \d+ ?[a-z]+/);
      await expect(page.locator('.more-details')).not.toHaveAttribute('open', '');
      await check('Factory clarity');
      await clearOfNavigation(page, items, 'Factory clarity');
      const box = (await facts.boundingBox())!;
      expect(box.y, 'the goal facts start above the fold').toBeLessThan(viewport.height);
      await page.screenshot({ path: `${shots}/goal-delivered-${viewport.width}.png`, fullPage: true });
      const remaining = Number((await goalItems.getByRole('button', { name: /^Show \d+ more$/ }).textContent())!.match(/\d+/)![0]);
      expect(remaining).toBeGreaterThan(0);
      await goalItems.getByRole('button', { name: `Show ${remaining} more`, exact: true }).click();
      await expect(items).toHaveCount(5 + remaining);

      // GY-5104: the goal review — its shortfall with the item it filed, and the screenshots from the live install.
      await page.getByRole('button', { name: '← All milestones' }).click();
      await page.getByRole('region', { name: 'Open milestones' }).getByRole('button', { name: 'Show 5 more', exact: true }).click();
      await openGoal(page, 'Readable map');
      const review = page.getByRole('region', { name: 'Milestone review' });
      await expect(review).toContainText('The Map is an unreadable 270 px column at 1280 px.');
      // GY-5618: the finding's row shows its own screenshot as a thumbnail; both screenshots also sit in the closed 'All screenshots'.
      await expect(review.locator('.goal-finding img[alt="Milestone review screenshot goal-review-map-1280.png"]')).toBeVisible();
      await expect(review.locator('img')).toHaveCount(3);
      await expect(review, 'the Milestone review never says Goal').not.toContainText(/\bGoals?\b/);
      await check('Readable map');
      // GY-5168: the review panel above the items puts the first item card near the bottom of the screen, where the tab bar and version label sit.
      await clearOfNavigation(page, page.getByRole('region', { name: 'Milestone items' }).locator('.goal-row'), 'Readable map');
      await page.screenshot({ path: `${shots}/goal-review-${viewport.width}.png`, fullPage: true });
      await review.locator('[data-item="GY-502"]').click();
      await expect(main).toContainText('Goal review: The Map is an unreadable 270 px column at 1280 px.');

      // The failed state: the item checking the target failed, so the outcome check says so beside 0 verified live.
      await goalsNav(page).click();
      if (await page.getByRole('button', { name: '← All milestones' }).isVisible()) await page.getByRole('button', { name: '← All milestones' }).click();
      await page.getByRole('region', { name: 'Open milestones' }).getByRole('button', { name: 'Show 5 more', exact: true }).click();
      await openGoal(page, 'Faster trials');
      await expect(facts).toContainText(trialsTarget);
      await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Failing');
      await expect(facts.locator('[data-fact="verified"]')).toHaveText('0 of 14 changes');
      await check('Faster trials');
      await clearOfNavigation(page, page.getByRole('region', { name: 'Milestone items' }).locator('.goal-row'), 'Faster trials');
      await page.screenshot({ path: `${shots}/goal-failing-${viewport.width}.png`, fullPage: true });

      // GY-5177: a goal whose target is attempts per merge reads its 6 h and 24 h values from the flow numbers against the target.
      await page.getByRole('button', { name: '← All milestones' }).click();
      await page.getByRole('region', { name: 'Open milestones' }).getByRole('button', { name: 'Show 5 more', exact: true }).click();
      await openGoal(page, flowGoal);
      await expect(facts).toContainText(flowTarget);
      // GY-5538: the same verdict and figures, now naming the measure and the target.
      await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Failing Attempts per merge 2.4 over 6 h · 2.1 over 24 h · target under 1.5');
      // GY-5252: a goal whose target is small fix to live reads the median over fixes alone, not the features beside them.
      await page.getByRole('button', { name: '← All milestones' }).click();
      await page.getByRole('region', { name: 'Open milestones' }).getByRole('button', { name: 'Show 5 more', exact: true }).click();
      await openGoal(page, 'Extra goal 2');
      await expect(facts).toContainText(smallFixTarget);
      await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Met Small fix to live 50 min over 6 h · 50 min over 24 h · target under 60 min');
      // Under the target in both windows, it is met.
      await page.route('**/api/flow', route => route.fulfill({ json: { '6h': flowWindow(14, 10, 6), '24h': flowWindow(26, 20, 24), '7d': flowWindow(60, 50, 168), asOf: at(0), ageSeconds: 30 } }));
      await page.getByRole('button', { name: '← All milestones' }).click();
      await page.getByRole('region', { name: 'Open milestones' }).getByRole('button', { name: 'Show 5 more', exact: true }).click();
      await openGoal(page, flowGoal);
      await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Met Attempts per merge 1.4 over 6 h · 1.3 over 24 h · target under 1.5');
      await check(flowGoal);
      await page.screenshot({ path: `${shots}/goal-flow-${viewport.width}.png`, fullPage: true });
    } finally {
      await page.close();
      await close();
    }
  });
}

// ── GY-5423: the dashboard opens on its snapshot while /api/status is still answering ──
// On a loaded host /api/status answered in 7-14 s while the snapshot answered at once, and the sign-in page
// stayed on "Verifying connection…" until both had. The seam holds every status read back: Goals must open on
// the snapshot alone, and a status that answers or fails once the page stands may only fill the header in.
for (const late of ['answers', 'fails'] as const) {
  test(`e2e:ui-goals — GY-5423: opening Goals clears Verifying connection… and lists its goals while /api/status is held; a status that ${late} late leaves the page standing`, async ({ page, context }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const { open, delivered } = crowdedProject();
    const counts = dashboardCounts([...open, ...delivered] as never[], NOW, new Date(NOW).setHours(0, 0, 0, 0));
    const { url, close } = await openLivePlane(context, `ui_goals_status_held_${late}_${Date.now()}`, { principals: principals as never });
    await serveXterm(context);
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname.replace(/^\/api\//, '');
      // The done items answer after the open ones, as on a large install.
      if (path === 'work-snapshot') return route.fulfill({ json: { work: new URL(route.request().url()).searchParams.get('view') === 'closed' ? delivered : open, counts, now: at(0), jobs: [] } });
      if (path === 'board') return route.fulfill({ json: boardFromStatus(open as never[], NOW, null) });
      return route.fallback();
    });
    const faults: string[] = [];
    page.on('pageerror', error => faults.push(error.message));
    const status = await holdStatus(page);
    try {
      await signInWithLink(page, url, 'goals');
      const rows = page.getByRole('region', { name: 'Open milestones' }).locator('.goal-row');
      const standing = async () => {
        await expect(page.locator('main.main h1')).toHaveText('Milestones');
        await expect(rows).toHaveCount(5);
        await expect(page.locator('.login')).toHaveCount(0);
        expect(faults, 'the page raised no fault').toEqual([]);
      };
      // The status has not answered, and the sign-in page is gone: Goals lists its goals on the snapshot alone,
      // under a top bar that does not yet know the repository.
      await expect(rows).toHaveCount(5, { timeout: 15_000 });
      await expect(page.locator('main.main .page-fact').first()).toHaveText('10 open · 1 delivered');
      await expect(page.getByText('Verifying connection…')).toHaveCount(0);
      await expect(header(page)).toBeVisible();
      await expect(page.locator('.repo-pill')).toHaveCount(0);
      // The top bar does not know the Caretaker's verdict or the checks running yet, and says so: no ✓, no 0 checks.
      await expect(page.locator('.caretaker-pill')).toContainText('Caretaker: checking…');
      await expect(page.locator('.caretaker-pill')).not.toContainText('✓');
      await expect(page.locator('.caretaker-pill')).not.toContainText(/\d+ checks?\b/);
      expect(status.held, 'the status read is still held').toBeGreaterThan(0);
      if (late === 'fails') {
        // The sign-in page's read and the live poll's are both at the gate; each fails once released.
        await expect.poll(() => status.held).toBeGreaterThanOrEqual(2);
        status.reply = route => route.fulfill({ status: 503, json: { error: 'The control plane is restarting' } });
        status.release();
        await expect(page.locator('.caretaker-pill')).toContainText('Reconnecting…', { timeout: 15_000 });
        await expect(page.locator('.repo-pill')).toHaveCount(0);
        await standing();
        // The next good read fills the header in, and the pill stops reconnecting.
        status.reply = route => route.fallback();
        await expect(page.locator('.repo-pill')).toContainText('fixture/shop', { timeout: 15_000 });
        await expect(page.locator('.caretaker-pill')).not.toContainText('Reconnecting…');
      } else {
        status.release();
        await expect(page.locator('.repo-pill')).toContainText('fixture/shop', { timeout: 15_000 });
      }
      // Once the status has answered, the pill reports it: no longer checking, and the checks running are counted.
      await expect(page.locator('.caretaker-pill')).not.toContainText('checking…');
      await expect(page.locator('.caretaker-pill')).toContainText(/\d+ checks?\b/);
      await standing();
    } finally {
      await page.close();
      await close();
    }
  });
}

// ── GY-5243: the side menu starts at the top of every page ──
/** A real PNG of one flat colour, `width` by `height`: a kept review screenshot has a screenshot's shape, so its thumbnail does too. */
function screenshot(width: number, height: number, [r, g, b]: [number, number, number]) {
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = (buffer: Buffer) => { let c = 0xffffffff; for (const byte of buffer) c = table[(c ^ byte) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3).map((_, i) => [r, g, b][i % 3]!)]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

const diskGoal = 'The host stays above the disk floor', diskShot = 'goal-review-goals-1280.png';
/** A goal reviewed on the live install with two screenshots and a shortfall filed, behind thirty goals that sort before it. */
function reviewedProject() {
  const anchor = item(700, diskGoal, { goal: diskGoal, stage: 'done', why: 'The host never fills its disk', delivery: { mergedAt: at(-2 * hour), mergeSha: sha('5'), authorizationRevision: 1 },
    goalReview: { goal: diskGoal, state: 'shortfalls', at: at(-hour), items: ['GY-700', 'GY-701'], screenshots: [diskShot, 'goal-review-goals-390.png'], shortfalls: [{ text: 'The side menu starts halfway down the goal page.', screenshot: diskShot, key: 'GY-702' }] } });
  const merged = item(701, 'Keep the disk above the floor', { goal: diskGoal, stage: 'done', delivery: { mergedAt: at(-90 * minute), mergeSha: sha('6'), authorizationRevision: 1 } });
  const filed = item(702, 'Goal review: The side menu starts halfway down the goal page.', { goal: diskGoal, stage: 'ready' });
  // Once the list is expanded, the goal's row sits below the first screen, as a goal far down a long list does.
  const earlier = Array.from({ length: 30 }, (_, n) => item(710 + n, `A goal ${n + 1}`, { goal: `A goal ${n + 1}`, stage: 'ready', stageEnteredAt: at(-(n + 1) * hour) }));
  return { open: [filed, ...earlier], delivered: [anchor, merged] };
}

test('e2e:ui-goals — GY-5243: at 1280 px the side menu starts at the top of a goal page with review screenshots and of every page opened from the side menu, and stays there as the page scrolls', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const { open, delivered } = reviewedProject();
  const counts = dashboardCounts([...open, ...delivered] as never[], NOW, new Date(NOW).setHours(0, 0, 0, 0));
  const kept = { [diskShot]: screenshot(320, 400, [74, 111, 165]), 'goal-review-goals-390.png': screenshot(98, 450, [165, 74, 111]) };
  const { url, close } = await openLivePlane(context, `ui_goals_menu_${Date.now()}`, { principals: principals as never });
  await serveXterm(context);
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await page.route('**/api/**', async route => {
    const request = new URL(route.request().url()), path = request.pathname.replace(/^\/api\//, '');
    if (path === 'work-snapshot') {
      const closed = request.searchParams.get('view') === 'closed';
      // GY-5593: BROWSER_BURST_LATE_LOAD_MS holds an opened goal's done-items read past 5 s, as a loaded trial host does.
      const held = closed && request.searchParams.has('goal') ? heldMs : 0;
      if (held) console.log(`ui-goals: late goal read ${held} ms`);
      if (closed) await new Promise(resolve => setTimeout(resolve, held || 1500));
      return route.fulfill({ json: { work: closed ? delivered : open, counts, now: at(0), jobs: [] } });
    }
    if (path === 'board') return route.fulfill({ json: boardFromStatus(open as never[], NOW, null) });
    if (path === 'work/GY-700') return route.fulfill({ json: delivered[0] });
    if (path.includes('/product-review/screenshots/')) return route.fulfill({ contentType: 'image/png', body: kept[path.split('/').pop() as keyof typeof kept] });
    return route.fallback();
  });
  try {
    await signInWithLink(page, url, 'goals');
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    const main = page.locator('main.main');
    // As the goal review opens it: every list expanded, then the goal's row.
    const list = page.getByRole('region', { name: 'Open milestones' });
    await expect(list.locator('.goal-row')).toHaveCount(5, { timeout: 15_000 });
    await list.getByRole('button', { name: 'Show 26 more', exact: true }).click();
    await expect(list.locator('.goal-row')).toHaveCount(31);
    const row = list.locator(`.goal-row[data-goal="${diskGoal}"]`);
    expect((await row.boundingBox())!.y, 'the goal sorts below the first screen').toBeGreaterThan(800);
    await openGoal(page, diskGoal);
    await expect(main.locator('h1')).toHaveText(diskGoal);
    await expect(page.getByRole('region', { name: 'Milestone review' }).locator('img')).toHaveCount(3);
    // On the base tip the click leaves the window scrolled to the row, so the page opens halfway down and the menu with it.
    await expect.poll(() => standing(page), { message: 'the side menu starts at the top of the goal page' }).toMatchObject(atTop);
    expect(firstScreen(await standing(page)), 'every destination and the goal\'s title are on the first screen').toBe(true);

    // GY-5618: the review's screenshots are thumbnails; shown full size, they make the page taller than two screens.
    const review = page.getByRole('region', { name: 'Milestone review' });
    await review.getByText('All screenshots', { exact: true }).click();
    for (const thumb of await review.locator('.screenshot-thumb').all()) await thumb.click();
    await expect(review.locator('.thumb.full')).toHaveCount(3);
    await page.evaluate(() => window.scrollTo(0, 0));

    // Scrolled, the menu stays at the top of the screen with every destination on it.
    await page.evaluate(() => window.scrollTo(0, 600));
    const scrolled = await standing(page);
    expect(scrolled, 'the side menu stays at the top as the page scrolls').toMatchObject({ scroll: 600, barBottom: -552, menuTop: 0 });
    expect(scrolled.overviewTop >= 0 && scrolled.settingsBottom <= 800, 'every destination is still on the screen').toBe(true);

    // Every page: one opened from the side menu while this page is scrolled starts at its top too.
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Work', exact: true }).click();
    await expect(main.locator('h1')).toHaveText('Work');
    await expect.poll(() => standing(page), { message: 'the side menu starts at the top of Work, opened while the goal page was scrolled' }).toMatchObject(atTop);
    expect(firstScreen(await standing(page)), 'every destination and Work\'s title are on the first screen').toBe(true);
  } finally {
    await page.close();
    await close();
  }
});

test('e2e:ui-goals — GY-5174: a merged item whose merge commit is an ancestor of the serving release shows Live and counts in Verified live', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const repo = await gitRepo({ label: 'ui-goals-live', files: { 'README.md': 'base\n' } });
  const commit = (message: string) => { repo.git('commit', '-q', '--allow-empty', '-m', message); return repo.git('rev-parse', 'HEAD'); };
  const merge1 = commit('Merge GY-1: SRE log and off switch');
  const servingSha = commit('Merge later release containing GY-1');
  const merge2 = commit('Merge GY-2: Follow-up not yet deployed');
  const writeDeploy = (tip: string) => {
    const file = deployRecordPath(repo.root);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ tip, failed: null, reason: null, at: new Date().toISOString(), repository: 'fixture/shop' }));
  };
  writeDeploy(servingSha);
  const restore = pointRepositoryRoot(repo.root);
  const { url, store, close } = await openLivePlane(context, `ui_goals_live_${Date.now()}`, {
    repository: 'fixture/shop',
    principals: principals as never,
    gitRunner: gitRunnerFor(repo.root),
  });
  await serveXterm(context);
  const call = (token: string, path: string, body?: unknown) => fetch(`${url}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `ui-goals-live-${path}-${Math.random()}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const goal = 'SRE role in every install';
  const createMerged = async (title: string, mergeSha: string, mergedAt: string) => {
    const response = await call('test-human-operator', 'work', {
      title, goal, why: 'The SRE log and off switch run on every install', simplest: 'Log SRE actions behind an off switch',
      criteria: [], dependencies: [], policy: { review: true, checks: ['test'] },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const created = await response.json() as { id: string; key: string };
    const { rows } = await store.pool.query('SELECT document FROM work_items WHERE id = $1', [created.id]);
    const merged = { ...rows[0].document, stage: 'done', stageEnteredAt: mergedAt, updatedAt: mergedAt, delivery: { mergeSha, mergedAt, authorizationRevision: 1 } };
    await store.pool.query('UPDATE work_items SET document = $2 WHERE id = $1', [created.id, JSON.stringify(merged)]);
    return created;
  };
  try {
    const t1 = new Date(Date.now() - 2 * hour).toISOString();
    const t2 = new Date(Date.now() - 30 * minute).toISOString();
    const item1 = await createMerged('Record each SRE action behind an off switch', merge1, t1);
    const item2 = await createMerged('Follow-up SRE check not yet deployed', merge2, t2);

    await signInWithLink(page, url, 'goals');
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await openGoal(page, goal);
    const facts = page.getByRole('region', { name: 'Milestone', exact: true });
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('1 of 2 changes', { timeout: 15_000 });
    const items = page.getByRole('region', { name: 'Milestone items' });
    await expect(items.locator(`[data-item="${item1.key}"]`)).toContainText(/Live · \d/);
    await expect(items.locator(`[data-item="${item2.key}"]`)).toContainText(/Merged, not live yet · \d/);

    // Once the serving release advances to include the second merge, both items show Live and count in Verified live.
    writeDeploy(merge2);
    await page.reload();
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await goalsNav(page).click();
    await openGoal(page, goal);
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('2 of 2 changes', { timeout: 15_000 });
    await expect(items.locator(`[data-item="${item1.key}"]`)).toContainText(/Live · \d/);
    await expect(items.locator(`[data-item="${item2.key}"]`)).toContainText(/Live · \d/);
  } finally {
    await page.close();
    await close();
    restore();
  }
});

// ── GY-5428: Verified live and the Outcome check count from the commit Delivery counts 'awaiting release' from ──
test('e2e:ui-goals — GY-5428: with app.healthUrl declared and the deploy record ahead of what users have, Verified live and the Outcome check count the merges past the served commit as waiting, as Delivery does, and keep counting so once the endpoint stops answering', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const world = await servedReleaseWorld('ui-goals-served-commit');
  const restore = pointRepositoryRoot(world.repo.root);
  const { url, engine, close } = await openLivePlane(context, `ui_goals_served_${Date.now()}`, { repository: 'owner/project', gitRunner: gitRunnerFor(world.repo.root), principals: principals as never });
  await serveXterm(context);
  const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' }, worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
  const goal = 'Statuses tell the truth';
  // Three changes of the goal, each delivered by its merge the way the merge writer delivers one.
  const items: Work[] = [];
  for (const [n, mergeSha] of [world.first, world.second, world.third].entries())
    items.push(await filedAndDelivered(engine, operator, worker, { type: 'chore', title: `Change ${n + 1} of the goal`, goal, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:works', 'e2e:fixture'] }] }, mergeSha));
  const go = (route: string) => page.evaluate(hash => { location.hash = hash; }, route);
  const goalReads = async (when: string) => {
    await expect(page.locator(`.goal-row[data-goal="${goal}"]`)).toBeVisible({ timeout: 15_000 });
    await openGoal(page, goal);
    const facts = page.getByRole('region', { name: 'Milestone', exact: true });
    await expect(facts.locator('[data-fact="verified"]'), `${when}: Verified live counts the one merge users have`).toHaveText('1 of 3 changes', { timeout: 15_000 });
    await expect(facts.locator('[data-fact="outcome"]'), `${when}: the Outcome check is not Met while two merges wait`).toHaveText('1 of 3 live', { timeout: 15_000 });
    await expect(page.getByRole('region', { name: 'Milestone items' }).locator(`[data-item="${items[1]!.key}"]`), `${when}: the second change is merged, not live`).toContainText(/Merged, not live yet · \d/, { timeout: 15_000 });
    await expect(page.getByRole('region', { name: 'Milestone items' }).locator(`[data-item="${items[0]!.key}"]`), `${when}: the first change is live`).toContainText(/Live · \d/, { timeout: 15_000 });
  };
  const deliveryReads = async (when: string) => {
    await go('releases');
    await expect(page.getByRole('heading', { name: 'Delivery', exact: true, level: 1 }), `${when}: Delivery opens`).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel('Merged on main', { exact: true }), `${when}: Delivery names the same two changes as waiting`).toContainText(`${world.third.slice(0, 8)} 2 awaiting release`, { timeout: 15_000 });
    await expect(page.getByLabel('Observed serving', { exact: true }), `${when}: users have the release serving the first merge`).toContainText(world.served.slice(0, 8), { timeout: 15_000 });
  };
  try {
    await signInWithLink(page, url, 'goals');
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    // The deploy record names main; users have the release serving the first merge only.
    await goalReads('while the endpoint answers');
    await deliveryReads('while the endpoint answers');
    // The endpoint stops answering: Delivery keeps its last observation, stale, and the goal page keeps counting from it.
    world.stopAnswering();
    await observedServing(world.repo.root, Date.now() + 61_000);
    await expect.poll(async () => (await apiOk(url, 'test-human-operator', 'status')).deliveryStatus.observed?.stale, { timeout: 15_000 }).toBe(true);
    await deliveryReads('after the endpoint stops answering');
    await expect(page.getByLabel('Observed serving', { exact: true })).toContainText('Stale', { timeout: 15_000 });
    await expect(page.getByLabel('Verified live', { exact: true })).toContainText('Not verified', { timeout: 15_000 });
    await go('goals');
    await expect(page.locator(`.goal-row[data-goal="${goal}"]`)).toBeVisible({ timeout: 15_000 });
    await goalReads('after the endpoint stops answering');
    await noSideScroll(page, 'the goal page after the endpoint stops answering');
  } finally {
    await page.close();
    await close();
    restore();
    await world.close();
  }
});

// ── GY-5455: the goal review line reads what the served commit holds and the review's own state ──
// As on 12-08 at 2c994fb4: every change of the goal is served, the review is running on the served commit, and the page
// said it waited for the deploy. The loop records its review naming the items its own read holds — the day's deliveries —
// over the real route as the coordinator; the page reads every item from the real control plane.
test('e2e:ui-goals — GY-5455: a goal whose every change the served commit holds says "Goal review running" from the moment its review starts and its verdict after, "waits for the deploy" only while a change is not served, and "starts within the hour" until one starts', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const world = await servedReleaseWorld('ui-goals-review-line');
  const restore = pointRepositoryRoot(world.repo.root);
  const { url, engine, close } = await openLivePlane(context, `ui_goals_review_line_${Date.now()}`, { repository: 'owner/project', gitRunner: gitRunnerFor(world.repo.root), principals: principals as never });
  await serveXterm(context);
  const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' }, worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
  const call = (token: string, path: string, body?: unknown) => fetch(`${url}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `ui-goals-review-line-${path}-${Math.random()}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const goal = 'Stable releases';
  // A change of the goal, delivered by its merge the way the merge writer delivers one.
  const change = (title: string, mergeSha: string) => filedAndDelivered(engine, operator, worker, { type: 'chore', title, goal, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:works', 'e2e:fixture'] }] }, mergeSha);
  // Two changes, both in the release users have; the loop's review names only the item its own read holds, as the live loop's does.
  const [first, second] = [await change('Keep a release serving', world.first), await change('Keep its checks green', world.first)];
  const review = (state: string, items: string[]) => call('test-loop', `work/${first.id}/goal-review`, { goal, state, items, ...(state === 'delivered' ? { evidence: { reading: '1 release serving, its checks green', at: new Date().toISOString() } } : {}) });
  const goals = async () => { await goalsNav(page).click(); await expect(header(page)).toBeVisible(); };
  const open = async () => { await openGoal(page, goal); await expect(page.locator('main.main h1')).toHaveText(goal); };
  const row = () => page.locator(`.goal-row[data-goal="${goal}"]`), line = () => page.getByRole('region', { name: 'Milestone review' }).locator('[data-fact="goal-review"]');
  try {
    await signInWithLink(page, url, 'goals');
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    // Every change is served and no review has started: one starts within the hour, in the row and on the goal's page.
    await expect(row()).toContainText('Milestone review starts within the hour ›', { timeout: 15_000 });
    await open();
    await expect(line()).toHaveText('Milestone review starts within the hour');
    await expect(page.getByRole('region', { name: 'Milestone', exact: true }).locator('[data-fact="verified"]')).toHaveText('2 of 2 changes');
    // The review starts on the served commit: the page already open says so from that moment, without being reopened.
    expect((await review('running', [second.key])).status).toBe(200);
    await expect(line()).toHaveText('Milestone review running', { timeout: 15_000 });
    // Seeded so — the review running, every change served — the page opened afresh says the review is running.
    await page.reload();
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await goals(); await open();
    await expect(line()).toHaveText('Milestone review running');
    await noSideScroll(page, 'a goal under review');
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: `${shots}/goal-review-line-1280.png`, fullPage: true });
    // Then its verdict.
    expect((await review('delivered', [second.key])).status).toBe(200);
    await expect(line()).toHaveText('Delivered', { timeout: 15_000 });
    // A change merged past the served commit: the goal waits for the deploy, whatever the review said before.
    const late = await change('Keep the release notes short', world.second);
    await page.getByRole('button', { name: '← All milestones' }).click();
    await expect(row()).toContainText('Milestone review waits for the deploy ›', { timeout: 15_000 });
    // The release serves it: nothing waits for the deploy any more; a review of the goal as it stands now starts within the hour.
    world.answer(world.third);
    await observedServing(world.repo.root, Date.now() + 61_000);
    await expect(row()).toContainText('Milestone review starts within the hour ›', { timeout: 15_000 });
    expect((await review('running', [late.key])).status).toBe(200);
    await expect(row()).toContainText('Milestone review running ›', { timeout: 15_000 });
    await open();
    await expect(line()).toHaveText('Milestone review running');
    await expect(page.getByRole('region', { name: 'Milestone', exact: true }).locator('[data-fact="verified"]')).toHaveText('3 of 3 changes');
    // On a phone the line reads whole, on the page and in the row, with nothing scrolling sideways.
    await page.setViewportSize({ width: 390, height: 844 });
    await noSideScroll(page, 'a goal under review at 390 px');
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: `${shots}/goal-review-line-390.png`, fullPage: true });
    await page.getByRole('button', { name: '← All milestones' }).click();
    await expect(row()).toContainText('Milestone review running ›');
    await noSideScroll(page, 'the Milestones list at 390 px');
    await page.screenshot({ path: `${shots}/goals-review-line-390.png`, fullPage: true });
  } finally {
    await page.close();
    await close();
    restore();
    await world.close();
  }
});

// ── GY-5220: a goal whose target names no flow number is read by its items' delivery ──
const upstream = 'Faults reach upstream', clean = 'Backlog stays clean';
const upstreamTarget = 'Host faults of a managed project reach upstream Mainworks';
const cleanTarget = "A managed project's backlog holds no Mainworks fault";

test('e2e:ui-goals — GY-5220: a goal whose target names no flow number reads Met once every item is live and its post-deploy checks passed, else how many are live and which checks are failing or pending', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const repo = await gitRepo({ label: 'ui-goals-delivery', files: { 'README.md': 'base\n' } });
  const commit = (message: string) => { repo.git('commit', '-q', '--allow-empty', '-m', message); return repo.git('rev-parse', 'HEAD'); };
  const first = commit('Merge GY-1: the fault is filed upstream');
  const serving = commit('Merge the release serving GY-1 and GY-2');
  const later = commit('Merge GY-3: not deployed yet');
  const { url, store, close } = await openLivePlane(context, `ui_goals_delivery_${Date.now()}`, {
    repository: 'fixture/shop', gitRunner: gitRunnerFor(repo.root),
    principals: [...principals, { id: 'checker', displayName: 'Remy', role: 'producer', sessionKind: 'ai', token: 'test-checker', proofs: ['manual:post-deploy/*'] }] as never,
  });
  await serveXterm(context);
  const call = (token: string, path: string, body?: unknown) => fetch(`${url}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `ui-goals-delivery-${path}-${Math.random()}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const read = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id = $1', [id])).rows[0].document as Work;
  // Each item files through the work route as the operator; a post-deploy check is a criterion declared with its manual:post-deploy/ proof.
  // An item that states the goal's target as a criterion (the Lead's own wording, GY-4956) carries it as AC-1.
  const file = async (title: string, goal: string, why: string, checks: string[] = [], states?: string) => {
    const response = await call('test-human-operator', 'work', { title, goal, why, simplest: 'Show it on the goal page', dependencies: [], policy: { review: true, checks: ['test'] },
      criteria: [{ id: 'AC-1', text: states ?? 'A browser test covers it', proofs: ['e2e:ui-goals'] }, ...checks.map((check, n) => ({ id: `AC-${n + 2}`, text: `After deploy, the live install shows ${check}`, proofs: [`manual:post-deploy/${check}`] }))] });
    expect(response.status, await response.clone().text()).toBe(200);
    return await response.json() as { id: string; key: string };
  };
  // The producer granted post-deploy proofs records a check; a pass is trusted beside the run that failed with the behaviour removed.
  const record = async (item: { id: string }, check: string, result: 'pass' | 'fail') => {
    const response = await call('test-checker', `work/${item.id}/evidence`, { proof: `manual:post-deploy/${check}`, sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyRevision: (await read(item.id)).policyRevision, result, executed: 1, skipped: 0,
      ...(result === 'pass' ? { exercise: { result: 'fail' as const, executed: 1, behaviour: 'the fault filed upstream' } } : {}) });
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await read(item.id)).evidence.at(-1)).toMatchObject({ proof: `manual:post-deploy/${check}`, result, trusted: true });
  };
  // The operator withdraws a check's record, as they can a pass taken on the wrong release.
  const revoke = async (item: { id: string }, check: string) => {
    const document = await read(item.id), last = document.evidence.findLast(entry => entry.proof === `manual:post-deploy/${check}`)!;
    const response = await call('test-human-operator', `work/${item.id}/revoke`, { proof: last.proof, sha: last.sha, baseSha: last.baseSha, policyRevision: document.policyRevision, reason: 'The check ran against the wrong release' });
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await read(item.id)).evidence.findLast(entry => entry.proof === last.proof)?.revocation).toBeTruthy();
  };
  const deliver = async (item: { id: string }, mergeSha: string, mergedAt: string) => {
    const merged = { ...await read(item.id), stage: 'done', stageEnteredAt: mergedAt, updatedAt: mergedAt, delivery: { mergeSha, mergedAt, authorizationRevision: 1 } };
    await store.pool.query('UPDATE work_items SET document = $2 WHERE id = $1', [item.id, JSON.stringify(merged)]);
  };
  const writeDeploy = (tip: string) => {
    const target = deployRecordPath(repo.root);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify({ tip, failed: null, reason: null, at: new Date().toISOString(), repository: 'fixture/shop' }));
  };
  const hour = 3_600_000, ago = new Date(Date.now() - hour).toISOString(), earlier = new Date(Date.now() - 2 * hour).toISOString();
  // Fully delivered once served: its first item states the target as a criterion and declares a post-deploy check that passed.
  const fault = await file(upstream, upstream, upstreamTarget, ['upstream-holds-fault'], upstreamTarget);
  const peer = await file('Show the upstream peer on Lead', upstream, upstreamTarget);
  // Partly delivered: one item's check was withdrawn (so it is pending) and the other, which states the target, fails its check and is not live.
  const backlog = await file(clean, clean, cleanTarget, ['backlog-clean']);
  const row = await file('Clear the fault row', clean, cleanTarget, ['fault-row-clears'], cleanTarget);
  await record(fault, 'upstream-holds-fault', 'pass');
  await record(backlog, 'backlog-clean', 'pass');
  await revoke(backlog, 'backlog-clean');
  await record(row, 'fault-row-clears', 'fail');
  await deliver(fault, first, earlier);
  await deliver(peer, serving, ago);
  await deliver(backlog, serving, ago);
  await deliver(row, later, ago);
  // GY-5427: a goal's Outcome check reads Met only from a passing goal review taken after its outcome last changed.
  const reviewed = await call('test-loop', `work/${fault.id}/goal-review`, {
    goal: upstream, state: 'delivered', items: [fault.key, peer.key], shortfalls: [], screenshots: [],
    evidence: { reading: '1 fault filed upstream; 0 left in the backlog', at: new Date().toISOString(), served: serving },
  });
  expect(reviewed.status, await reviewed.clone().text()).toBe(200);

  writeDeploy(serving);
  const restore = pointRepositoryRoot(repo.root);
  try {
    await signInWithLink(page, url, 'goals');
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    const facts = page.getByRole('region', { name: 'Milestone', exact: true });
    const open = async (goal: string) => { await openGoal(page, goal); await expect(page.locator('main.main h1')).toHaveText(goal); };
    const reload = async () => { await page.reload(); await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS }); await goalsNav(page).click(); };
    // Fully delivered: every item live and its post-deploy check passed.
    await open(upstream);
    await expect(facts).toContainText(upstreamTarget);
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('2 of 2 changes', { timeout: 15_000 });
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Met');
    // Partly delivered: the count live, the failing check and the pending one, by name.
    await page.getByRole('button', { name: '← All milestones' }).click();
    await open(clean);
    await expect(facts).toContainText(cleanTarget);
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('1 of 2 changes');
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('1 of 2 live · Failing: fault-row-clears · Pending: backlog-clean');
    // The long line wraps on a phone; nothing scrolls sideways.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('1 of 2 live · Failing: fault-row-clears · Pending: backlog-clean');
    await noSideScroll(page, 'partly delivered goal at 390px');
    await page.setViewportSize({ width: 1280, height: 800 });
    // The release before the second merge leaves that item not live, and the serving release back makes the goal Met again.
    writeDeploy(first);
    await reload();
    await open(upstream);
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('1 of 2 changes', { timeout: 15_000 });
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('1 of 2 live');
    writeDeploy(serving);
    await reload();
    await open(upstream);
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Met', { timeout: 15_000 });
    // The later release makes the failing item live; its failed check keeps the goal from Met.
    writeDeploy(later);
    await reload();
    await open(clean);
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('2 of 2 changes', { timeout: 15_000 });
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('2 of 2 live · Failing: fault-row-clears · Pending: backlog-clean', { timeout: 15_000 });
  } finally {
    await page.close();
    await close();
    restore();
  }
});

// ── GY-5348: Goals on a populated ledger reads no done item until a goal opens, and then only that goal's ──
test('e2e:ui-goals — GY-5348: on a ledger of 540 delivered and 30 open items with full histories, Goals lists from the slim open snapshot and an opened goal reads only its own done items', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const { url, engine, close } = await openLivePlane(context, `ui_goals_ledger_${Date.now()}`, { principals: principals as never });
  await serveXterm(context);
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  try {
    // The template is a real filed item; the ledger's documents carry the live ledger's histories (tests/helpers/locked-read-bench.ts).
    const template = await engine.execute({ id: 'operator', role: 'admin', sessionKind: 'human' } as never, 'create', null, { type: 'chore', title: 'Ledger template', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] }, randomUUID());
    const recent = new Date().toISOString();
    const done = Array.from({ length: 540 }, (_, n) => ({ ...ledgerDelivered(template, n), goal: n < 500 ? 'Archive goal' : 'Fast dashboard' }) as Work);
    for (const w of done.slice(500)) { w.delivery = { ...w.delivery!, mergedAt: recent }; w.stageEnteredAt = recent; }
    const live = Array.from({ length: 30 }, (_, n) => ({ ...ledgerOpen(template, 1000 + n), goal: 'Fast dashboard' }) as Work);
    await insertInto(engine.store, [...done, ...live]);
    // Every snapshot the page reads, with its size and how many done items it carried.
    const reads: { query: string; bytes: number; items: number; done: number; actionHistory: number }[] = [];
    page.on('response', async response => {
      const at = new URL(response.url());
      if (at.pathname !== '/api/work-snapshot') return;
      const text = await response.text().catch(() => ''), body = JSON.parse(text || '{}') as { work?: Work[] };
      reads.push({ query: at.search, bytes: Buffer.byteLength(text), items: body.work?.length ?? 0, done: body.work?.filter(w => w.stage === 'done').length ?? 0,
        actionHistory: body.work?.reduce((sum, w) => sum + (w.actionQueue?.history?.length ?? 0), 0) ?? 0 });
    });
    await signInWithLink(page, url, 'goals');
    const main = page.locator('main.main');
    await expect(main.locator('.page-fact').first()).toHaveText('1 open · 0 delivered', { timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('.goal-row[data-goal="Fast dashboard"]')).toContainText('0/70 verified live');
    await expect(page.locator('.goal-row[data-goal="Archive goal"]')).toHaveCount(0);
    await page.waitForTimeout(1_000);
    expect(reads.length, 'Goals read the open snapshot').toBeGreaterThan(0);
    for (const read of reads) {
      expect(read.done, `Goals list read ${read.query || 'the snapshot'} carried no done item`).toBe(0);
      expect(read.actionHistory, `${read.query || 'the snapshot'} carried no action history`).toBe(0);
      expect(read.bytes, `${read.query || 'the snapshot'} is slim`).toBeLessThan(500_000);
    }
    // Opening the goal reads its own 40 done items, never the 540.
    reads.length = 0;
    await openGoal(page, 'Fast dashboard');
    const facts = page.getByRole('region', { name: 'Milestone', exact: true });
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('0 of 70 changes');
    await expect(page.getByRole('region', { name: 'Milestone items' }).getByRole('button', { name: 'Show 15 more' })).toBeVisible();
    const goalRead = reads.find(read => new URLSearchParams(read.query).get('view') === 'closed');
    expect(goalRead?.query).toContain('goal=Fast');
    expect(goalRead?.done).toBe(40);
    expect(reads.every(read => read.done <= 40), 'no read carried the archive').toBe(true);
    await noSideScroll(page, 'Fast dashboard');
  } finally {
    await page.close();
    await close();
  }
});

// ── GY-5427: Target shows the goal's own outcome; Outcome check reads Met only from a review taken after that outcome last changed ──
test('e2e:ui-goals — GY-5427: goal page Target shows its own recorded outcome and Outcome check reads Met only from a passing goal review newer than that outcome', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const repo = await gitRepo({ label: 'ui-goals-outcome-review', files: { 'README.md': 'base\n' } });
  const commit = (message: string) => { repo.git('commit', '-q', '--allow-empty', '-m', message); return repo.git('rev-parse', 'HEAD'); };
  const merge1 = commit('Merge GY-1: Queued to Test merge trial status');
  const serving = commit('Merge GY-2: Statuses tell the truth');
  const writeDeploy = (tip: string) => {
    const file = deployRecordPath(repo.root);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ tip, failed: null, reason: null, at: new Date().toISOString(), repository: 'fixture/shop' }));
  };
  writeDeploy(serving);
  const restore = pointRepositoryRoot(repo.root);
  const { url, store, close } = await openLivePlane(context, `ui_goals_outcome_${Date.now()}`, {
    repository: 'fixture/shop',
    principals: principals as never,
    gitRunner: gitRunnerFor(repo.root),
  });
  await serveXterm(context);
  const call = (token: string, path: string, body?: unknown) => fetch(`${url}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `ui-goals-outcome-${path}-${Math.random()}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const goal = 'Statuses tell the truth';
  const olderWhy = 'Queued → Test merge shows per-item trial status';
  const firstOutcome = 'Statuses on every page match live state';
  const updatedOutcome = 'Goal velocity and statuses on every page tell the truth';
  const file = async (title: string, why: string) => {
    const response = await call('test-human-operator', 'work', {
      title, goal, why, simplest: 'Show the goal outcome truthfully',
      criteria: [],
      dependencies: [], policy: { review: true, checks: ['test'] },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return await response.json() as { id: string; key: string };
  };
  const deliver = async (item: { id: string }, mergeSha: string, mergedAt: string) => {
    const { rows } = await store.pool.query('SELECT document FROM work_items WHERE id = $1', [item.id]);
    const merged = { ...rows[0].document, stage: 'done', stageEnteredAt: mergedAt, updatedAt: mergedAt, delivery: { mergeSha, mergedAt, authorizationRevision: 1 } };
    await store.pool.query('UPDATE work_items SET document = $2 WHERE id = $1', [item.id, JSON.stringify(merged)]);
  };
  // A passing verdict through the loop's own route: no outcome of its own, only its time and the reading it judged on (GY-5430).
  const recordReview = async (anchor: { id: string }, items: string[]) => {
    const response = await call('test-loop', `work/${anchor.id}/goal-review`, { goal, state: 'delivered', items, shortfalls: [], screenshots: [], evidence: { reading: 'Every status matches live state', at: new Date().toISOString(), served: serving } });
    expect(response.status, await response.clone().text()).toBe(200);
  };
  try {
    const earlier = new Date(Date.now() - 2 * hour).toISOString();
    const ago = new Date(Date.now() - hour).toISOString();
    // An older item under the same goal has a different why; the goal's own anchor item carries the recorded outcome.
    const older = await file('Show Queued → Test merge per-item trials', olderWhy);
    const anchor = await file(goal, firstOutcome);
    await deliver(older, merge1, earlier);
    // A goal review is recorded, then the anchor's outcome is revised through the requirements route (a delivered item
    // is immutable, so it is revised before its merge), then the anchor merges: the review predates the outcome.
    await recordReview(anchor, [older.key, anchor.key]);
    const document = await (await call('test-human-operator', `work/${anchor.key}`)).json() as { policyRevision: number };
    const revised = await call('test-human-operator', `work/${anchor.id}/requirements`, { why: updatedOutcome, criteria: [{ id: 'AC-1', text: 'Every page reads the goal velocity it states', proofs: ['e2e:ui-goals'] }], expectedPolicyRevision: document.policyRevision, dependencies: [], exclusiveResources: [], reason: 'The goal is about velocity' });
    expect(revised.status, await revised.clone().text()).toBe(200);
    await deliver(anchor, serving, ago);

    const reopen = async () => {
      await page.reload();
      await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await goalsNav(page).click();
      await openGoal(page, goal);
      await expect(page.locator('main.main h1')).toHaveText(goal, { timeout: 15_000 });
    };
    const facts = page.getByRole('region', { name: 'Milestone', exact: true });
    // The Goals list gives the same answer as the goal page.
    const listedUnder = async (section: 'Open milestones' | 'Delivered milestones') => {
      await page.reload();
      await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await goalsNav(page).click();
      await expect(page.getByRole('region', { name: section, exact: true }).locator(`.goal-row[data-goal="${goal}"]`)).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('region', { name: section === 'Open milestones' ? 'Delivered milestones' : 'Open milestones', exact: true }).locator(`.goal-row[data-goal="${goal}"]`)).toHaveCount(0);
    };

    // The outcome changed after its review: Target is the goal's own new outcome (not the older item's why, nor the
    // outcome the review judged), and Outcome check reads Not yet reviewed.
    await signInWithLink(page, url, 'goals');
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await openGoal(page, goal);
    await expect(page.locator('main.main h1')).toHaveText(goal, { timeout: 15_000 });
    await expect(facts).toContainText(updatedOutcome);
    await expect(facts).not.toContainText(olderWhy);
    await expect(facts).not.toContainText(firstOutcome);
    await expect(facts.locator('[data-fact="verified"]')).toHaveText('2 of 2 changes', { timeout: 15_000 });
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Not yet reviewed');
    await expect(page.locator('[data-fact="goal-review"]')).toHaveText('Its last review judged an earlier outcome');
    await expect(page.getByText('Not yet reviewed', { exact: true })).toHaveCount(1);
    await listedUnder('Open milestones');

    // The next goal review, taken after the outcome changed: Outcome check reads Met, and the goal is delivered.
    await recordReview(anchor, [older.key, anchor.key]);
    await reopen();
    await expect(facts).toContainText(updatedOutcome);
    await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Met');
    await listedUnder('Delivered milestones');
  } finally {
    await page.close();
    await close();
    restore();
  }
});

// ── GY-5430: the goal review records the reading it judged on, and the goal page shows it under the Outcome check ──
test('e2e:ui-goals — GY-5430: a goal review names the reading it judged on or does not deliver, and the Outcome check says Met only on a reading taken after the last item went live', async ({ page, context }) => {
  test.setTimeout(180_000);
  const repo = await gitRepo({ label: 'ui-goals-evidence', files: { 'README.md': 'base\n' } });
  repo.git('commit', '-q', '--allow-empty', '-m', 'Merge GY-1: hold signed-out accounts');
  const serving = repo.git('rev-parse', 'HEAD');
  const deploy = deployRecordPath(repo.root);
  mkdirSync(dirname(deploy), { recursive: true });
  writeFileSync(deploy, JSON.stringify({ tip: serving, failed: null, reason: null, at: new Date().toISOString(), repository: 'fixture/shop' }));
  const restore = pointRepositoryRoot(repo.root);
  const { url, store, close } = await openLivePlane(context, `ui_goals_evidence_${Date.now()}`, { repository: 'fixture/shop', principals: principals as never, gitRunner: gitRunnerFor(repo.root) });
  await serveXterm(context);
  const call = (token: string, path: string, body?: unknown, key = `ui-goals-evidence-${path}-${Math.random()}`) => fetch(`${url}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const read = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id = $1', [id])).rows[0].document as Work;
  const ago = new Date(Date.now() - hour).toISOString();
  // Each goal is one item, filed through the work route and merged in the served commit an hour ago.
  const goalOf = async (goal: string, why: string) => {
    const response = await call('test-human-operator', 'work', { title: goal, goal, why, simplest: 'Show it on the goal page', criteria: [], dependencies: [], policy: { review: true, checks: ['test'] } });
    expect(response.status, await response.clone().text()).toBe(200);
    const { id } = await response.json() as { id: string };
    await store.pool.query('UPDATE work_items SET document = $2 WHERE id = $1', [id, JSON.stringify({ ...await read(id), stage: 'done', stageEnteredAt: ago, updatedAt: ago, delivery: { mergeSha: serving, mergedAt: ago, authorizationRevision: 1 } })]);
    return await read(id);
  };
  const held = 'Signed-out accounts are held', silent = 'Quiet hosts', unread = 'Calm alerts', stale = 'Short queues';
  const reading = '0 Not logged in exits since 13:40Z; held: claude-d, opencode-a and pi-a, each kept off the line until its owner signs it in again, and no item handed to one while it was out';
  // The loop's review run itself, over the real route: pages captured as real PNGs, a judge answering as the model would.
  const out = await temporaryDirectory('ui-goals-evidence');
  const review = (anchor: Work, answer: string) => runGoalReview({ goal: anchor.goal!, anchor, items: [anchor], open: [] }, {
    url,
    capture: async ({ pages }) => pages.flatMap(name => goalReviewViewports.map(({ width, height }) => {
      const path = join(out, goalShotName(name, width));
      writeFileSync(path, screenshot(Math.round(width / 4), Math.round(height / 4), [74, 111, 165]));
      return { name: goalShotName(name, width), path };
    })),
    judge: async () => answer,
    served: () => serving,
    record: async (item, body, requestId) => { const response = await call('test-loop', `work/${item.id}/goal-review`, body, requestId); expect(response.status, await response.clone().text()).toBe(200); },
    createWork: async () => { throw new Error('no shortfall is filed'); },
    note: async () => { throw new Error('no finding repeats an item'); },
  });
  try {
    // AC-2: a review that names its reading delivers the goal and records the reading, when and on which build.
    const heldAnchor = await goalOf(held, 'A Builder account that signs out is held, not handed work');
    const delivered = await review(heldAnchor, `Looked at every page.\n{"reading": ${JSON.stringify(reading)}, "shortfalls": []}`);
    expect(delivered).toMatchObject({ state: 'delivered', evidence: { reading, served: serving } });
    expect((await read(heldAnchor.id)).goalReview).toMatchObject({ state: 'delivered', evidence: { reading, served: serving } });
    // A review that names no reading does not deliver its goal: it could not run, and says why.
    const silentAnchor = await goalOf(silent, 'No host runs over its cores');
    const refused = await review(silentAnchor, '{"reading": "", "shortfalls": []}');
    expect(refused).toMatchObject({ state: 'could-not-run', reason: 'the milestone reviewer named no reading of the outcome on the live pages' });
    expect((await read(silentAnchor.id)).goalReview).toMatchObject({ state: 'could-not-run' });
    expect((await read(silentAnchor.id)).goalReview?.evidence).toBeUndefined();
    // A delivered verdict stored with no reading, and one whose reading predates its item going live.
    const unreadAnchor = await goalOf(unread, 'An alert reaches the owner once');
    const bare = await call('test-loop', `work/${unreadAnchor.id}/goal-review`, { goal: unread, state: 'delivered', items: [unreadAnchor.key], shortfalls: [], screenshots: [] });
    expect(bare.status, await bare.clone().text()).toBe(200);
    const staleAnchor = await goalOf(stale, 'No item waits an hour in the queue');
    const early = await call('test-loop', `work/${staleAnchor.id}/goal-review`, { goal: stale, state: 'delivered', items: [staleAnchor.key], shortfalls: [], screenshots: [], evidence: { reading: '3 items queued over an hour', at: new Date(Date.now() - 2 * hour).toISOString(), served: serving } });
    expect(early.status, await early.clone().text()).toBe(200);

    await page.setViewportSize({ width: 1280, height: 800 });
    await signInWithLink(page, url, 'goals');
    // GY-5593: the link's code leaves the address bar at once, so a reload before its exchange answers lands on the sign-in form.
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await page.reload();
      await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await goalsNav(page).click();
      const facts = page.getByRole('region', { name: 'Milestone', exact: true });
      const open = async (goal: string) => {
        await openGoal(page, goal);
        await expect(page.locator('main.main h1')).toHaveText(goal, { timeout: 15_000 });
        await expect(facts.locator('[data-fact="verified"]')).toHaveText('1 of 1 changes', { timeout: 15_000 });
      };
      // AC-1: the goal reviewed on a reading reads Met, with that reading under it in at most two lines.
      await open(held);
      await expect(facts.locator('[data-fact="outcome"]')).toHaveText('Met');
      const evidence = facts.locator('[data-fact="outcome-evidence"]');
      await expect(evidence).toContainText('0 Not logged in exits since 13:40Z; held: claude-d');
      await expect(evidence).toContainText(/^Read \S+ ago: 0 Not logged in/);
      const line = (await facts.locator('[data-fact="outcome"]').boundingBox())!.height, shown = (await evidence.boundingBox())!.height;
      expect(shown, `the reading takes at most two lines at ${viewport.width} px`).toBeLessThanOrEqual(2 * line + 2);
      expect(shown, `the reading wraps to its second line at ${viewport.width} px`).toBeGreaterThan(line + 2);
      await page.locator('main summary', { hasText: /^Details$/ }).click();
      // The part the two lines cut off is in Details, in full: the whole reading, when and on which build.
      const full = page.locator('main [data-fact="outcome-reading"]');
      await expect(full).toBeVisible();
      await expect(full).toContainText(`on build ${serving.slice(0, 12)}: ${reading}`);
      await noSideScroll(page, `the evidenced goal at ${viewport.width} px`);
      await page.screenshot({ path: `${shots}/goal-evidence-${viewport.width}.png`, fullPage: true });
      // Every other kind reads Not yet reviewed, with no reading shown.
      for (const goal of [silent, unread, stale]) {
        await page.getByRole('button', { name: '← All milestones' }).click();
        await open(goal);
        await expect(facts.locator('[data-fact="outcome"]'), `${goal} at ${viewport.width} px`).toHaveText('Not yet reviewed');
        await expect(facts.locator('[data-fact="outcome-evidence"]')).toHaveCount(0);
        await noSideScroll(page, `${goal} at ${viewport.width} px`);
      }
    }
    // The loop owes each of those a review again, also the goals a deploy made live before readings were kept
    // (its cursor holds none of them): an hour on, its own step launches one at a time until each reads Met on a fresh reading.
    const all = async () => (await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work);
    const state = { cycle: 1, goalReview: { served: serving, pending: [] as string[] } }, launched: string[] = [];
    const cycle = async () => goalReviewStep({
      config: { forPerson: false }, state, snapshot: { work: await all() }, clock: Date.now() + hour + minute, log: () => {},
      effects: {
        persist: async () => {}, mergeWriter: { git: async () => '', serveRecord: async () => ({ commit: serving }) },
        goalReview: async (input: { goal: string; anchor: Work }) => { launched.push(input.goal); await review(input.anchor, `{"reading": "Read again: ${input.goal}", "shortfalls": []}`); },
      },
    } as never);
    for (let round = 0; round < 6; round++) await Promise.all(await cycle());
    expect(launched.sort()).toEqual([unread, stale].sort());
    expect(state.goalReview.pending).toEqual([]);
    await page.reload();
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await goalsNav(page).click();
    for (const goal of [unread, stale]) {
      await openGoal(page, goal);
      await expect(page.getByRole('region', { name: 'Milestone', exact: true }).locator('[data-fact="outcome"]'), `${goal} after its review again`).toHaveText('Met', { timeout: 15_000 });
      await page.getByRole('button', { name: '← All milestones' }).click();
    }
  } finally {
    await page.close();
    await close();
    restore();
  }
});

// ── GY-5438 AC-1: a goal item's title that wraps grows its row; no line of it sits on the row's border ──
test('e2e:ui-goals — GY-5438 AC-1: long item titles sit clear of their rows on the goal page at 1280 and 390 px', async ({ page, context }) => {
  test.setTimeout(180_000);
  const { url, close } = await openLivePlane(context, `ui_goals_titles_${Date.now()}`, { principals: principals as never });
  await serveXterm(context);
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  try {
    // The goal review files its items through the work route, as on a live install: four items with its longest titles.
    for (const title of longGoalTitles) {
      const response = await fetch(`${url}/api/work`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator', 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ title, goal: LONG_GOAL, why: 'The owner reads what the goal changed at a glance', simplest: 'Show each item title in full inside its row', criteria: [], dependencies: [], policy: { review: true, checks: ['test'] } }) });
      expect(response.status, await response.clone().text()).toBe(200);
    }
    await signInWithLink(page, url, 'goals');
    await expect(header(page)).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      // The Goals list, then the goal's items: every list row on each holds its text.
      const back = page.getByRole('button', { name: '← All milestones' });
      if (await back.isVisible()) await back.click();
      await expect(page.locator('.goal-row[data-goal]')).toHaveCount(1, { timeout: 15_000 });
      await expectRowsHoldTheirText(page, `Goals at ${viewport.width} px`);
      await expectGoalTitlesRead(page, viewport.width, 'on load');
    }
  } finally {
    await page.close();
    await close();
  }
});
