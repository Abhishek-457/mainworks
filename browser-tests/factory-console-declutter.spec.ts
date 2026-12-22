import { test, expect, type Page } from '@playwright/test';
import { openSignedIn } from './signed-in';
import { serveXterm } from './xterm';
import { dashboardCounts } from '../src/model/dashboard-snapshot';
import { statusLine } from '../src/model/incidents';
import { overviewBottleneck } from '../src/model/overview-bottleneck';

// e2e:factory-console-declutter — GY-4763 (AC-1 to AC-5):
// Verifies Home, Work and Lead as an engineer-first factory console at 1440x900 and 390x844, and Home at
// 1280x800 over a crowded project (40 held, 500 shipped) as the owner's 12-04 screenshot saw it.

const minute = 60_000, hour = 60 * minute;
const NOW = Date.parse('2026-12-03T15:00:00Z');
const NOW_ISO = new Date(NOW).toISOString();
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const sha = (seed: string) => seed.repeat(40).slice(0, 40);

function makeItem(n: number, title: string, fields: Record<string, unknown> = {}) {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    key: `GY-${n}`,
    title,
    description: title,
    type: 'feature',
    priority: 2,
    dependencies: [],
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }],
    policy: { checks: ['test'], review: true },
    policyRevision: 1,
    revision: 1,
    ready: true,
    epoch: 1,
    lease: null,
    gates: [],
    violations: [],
    workspaces: [],
    evidence: [],
    scenarioRequirements: [],
    sessions: [],
    candidate: null,
    submission: null,
    observation: null,
    blocker: null,
    reworkRequested: false,
    createdAt: at(-8 * hour),
    updatedAt: at(-5 * minute),
    stage: 'build',
    stageEnteredAt: at(-20 * minute),
    ...fields,
  };
}

const cpCandidate = (n: number, merged = false) => ({
  candidate: { sha: sha(String(n % 10)), baseSha: sha('b'), pr: n, branch: `mainworks/gy-${n}-1`, author: 'worker-a', createdAt: at(-30 * minute) },
  submission: { epoch: 1, pr: n },
  observation: { source: 'control-plane', sha: sha(String(n % 10)), baseSha: sha('b'), merged, mergeSha: merged ? sha(String((n + 3) % 10)) : null, checks: [], reviews: [], at: at(-10 * minute) },
});

const builder = (owner: string, displayName: string, runtime: string) => ({
  lease: { owner, epoch: 1, expiresAt: at(hour) },
  lastAssignment: { owner, epoch: 1, displayName, runtime, claimedAt: at(-15 * minute) },
});

function factoryWorkload({ withOwnerAsk = true } = {}) {
  const sharedBlocker = 'Docker daemon unreachable on runner-2 while building trial image';
  const items = [
    // 1 merged item so Home renders (not first-run).
    makeItem(500, 'Shipped baseline telemetry', {
      goal: 'Bet 1', stage: 'done', stageEnteredAt: at(-45 * minute), ...cpCandidate(500, true),
      delivery: { mergedAt: at(-45 * minute), mergeSha: sha('5'), authorizationRevision: 1 },
    }),
    // 3 blocked items sharing the exact same root cause (different keys/timestamps normalized together).
    makeItem(501, 'Verify shard cache mount on remote host', {
      goal: 'Bet 2', stage: 'build', stageEnteredAt: at(-55 * minute), ...cpCandidate(501),
      blocker: `${sharedBlocker} (GY-501)`, blockedAt: at(-55 * minute),
    }),
    makeItem(502, 'Retry flaky e2e step on second runner', {
      goal: 'Bet 3', stage: 'test', stageEnteredAt: at(-40 * minute), ...cpCandidate(502),
      blocker: `${sharedBlocker} (GY-502)`, blockedAt: at(-40 * minute),
    }),
    makeItem(503, 'Warm trial base image before merge queue', {
      goal: 'Bet 4', stage: 'test', stageEnteredAt: at(-25 * minute), ...cpCandidate(503),
      blocker: `${sharedBlocker} (GY-503)`, blockedAt: at(-25 * minute),
    }),
    // 1 blocked item with a distinct blocker.
    makeItem(504, 'Rotate staging webhook signing secret', {
      goal: 'Bet 5', stage: 'build', stageEnteredAt: at(-35 * minute),
      blocker: 'Missing staging webhook secret in vault', blockedAt: at(-35 * minute),
    }),
    // 4 active / moving items across 1-item Bets to test dense Work table & Home active stations.
    makeItem(505, 'Stream live build logs into task view', {
      goal: 'Bet 6', stage: 'build', stageEnteredAt: at(-12 * minute), ...builder('worker-a', 'Juniper', 'Claude'),
    }),
    makeItem(506, 'Compact merge queue latency breakdown', {
      goal: 'Bet 7', stage: 'review', stageEnteredAt: at(-9 * minute), ...builder('worker-b', 'Milo', 'Codex'), ...cpCandidate(506),
      gates: [{ name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }],
    }),
    makeItem(507, 'Deduplicate trial artifact uploads', {
      goal: 'Bet 8', stage: 'test', stageEnteredAt: at(-6 * minute), ...builder('worker-c', 'Wren', 'Claude'), ...cpCandidate(507),
    }),
    makeItem(508, 'Cache dependency graph across worktrees', {
      stage: 'ready', stageEnteredAt: at(-18 * minute),
    }),
    makeItem(509, 'Trim stale worktree refs after merge', {
      stage: 'ready', stageEnteredAt: at(-14 * minute),
    }),
    // 3 held items for Lead status rail.
    makeItem(510, 'Migrate legacy webhook archive', {
      goal: 'Bet 9', stage: 'ready', stageEnteredAt: at(-2 * hour), hold: true, holdReason: 'Waiting for v2 schema rollout',
    }),
    makeItem(511, 'Switch billing export to parquet', {
      goal: 'Bet 9', stage: 'ready', stageEnteredAt: at(-90 * minute), hold: true, holdReason: 'Paused until quarter close',
    }),
    makeItem(512, 'Enable multi-region failover probe', {
      stage: 'ready', stageEnteredAt: at(-70 * minute), hold: true, holdReason: 'Holding for staging DNS cutover',
    }),
  ];
  if (withOwnerAsk) {
    items.push(makeItem(513, 'Approve two additional Claude builder seats', {
      goal: 'Bet 1', stage: 'build', stageEnteredAt: at(-95 * minute),
      humanRequest: {
        id: '11111111-2222-4333-8444-555555555555',
        kind: 'money-or-accounts',
        needed: 'Approve two additional Claude builder seats',
        reason: 'Queue depth exceeds current builder seats',
        requestedBy: 'worker-a',
        epoch: 1,
        at: at(-95 * minute),
      },
      blocker: 'Waiting on a human-only decision (spending money or opening third-party accounts): Approve two additional Claude builder seats',
    }));
  }
  return items;
}

const account = (name: string, eligible: boolean) => ({
  name, enabled: true, eligible, quota: eligible ? 'available' : 'broken', loggedIn: true, smoke: null, held: [], resetsAt: null, roles: [{ role: 'worker' }],
});

const statusFixture = {
  actor: { id: 'operator', role: 'admin', sessionKind: 'human' },
  repository: 'fixture/repository',
  jobs: [],
  now: NOW_ISO,
  releaseCheck: { since: at(-45 * minute) },
  live: { commit: sha('c'), waiting: ['GY-500'] },
  app: { deployedAt: at(-2 * hour) },
  // Populated LOC vanity data to prove Home does NOT render it.
  codeSize: { source: 48210, tests: 91340, sourceChange: -120, testsChange: 440 },
  fleet: {
    accounts: [account('claude-a', false), account('claude-b', false), account('codex-a', true), account('codex-b', true)],
    roles: [{ role: 'worker', live: 3, limit: 6 }],
  },
  hosts: [{ host: 'runner-1', away: false }, { host: 'runner-2', away: false }],
};

const flowFixture = {
  ageSeconds: 12,
  '24h': {
    goalMergesPerDay: 20,
    goalChainLeadMinutes: 150,
    attemptsPerHour: 11.4,
    firstPassYield: 0.72,
    trials: 25,
    flakyRate: 0.04,
    revertRate: 0,
    stations: {},
    rework: { review: 3, test: 2, acceptance: 1, merge: 0 },
  },
};

/** The same workload as a pull-request installation holds it: GitHub observed every candidate, so no observation names the control plane. */
function asPullRequests(items: ReturnType<typeof factoryWorkload>) {
  return items.map(item => {
    const { observation } = item as { observation?: Record<string, unknown> | null };
    if (!observation) return item;
    const { source: _source, ...rest } = observation;
    return { ...item, observation: rest };
  });
}

/** `openOnly` serves GY-4787's wire shape: the dashboard snapshot holds open items only beside the server's counts over every item, and closed rows load on demand. */
/** The owner's 12-04 project: 40 held items waiting, and 500 shipped since the last look. */
const crowd = () => [
  ...Array.from({ length: 40 }, (_, n) => makeItem(600 + n, `Held follow-up ${n + 1}`, { stage: 'ready', stageEnteredAt: at(-3 * hour), hold: true, holdReason: 'Held until the owner reorders goals' })),
  ...Array.from({ length: 500 }, (_, n) => makeItem(1000 + n, `Shipped change ${n + 1}`, { goal: 'Bet 1', stage: 'done', stageEnteredAt: at(-2 * hour + n * 1000), delivery: { mergedAt: at(-2 * hour + n * 1000), mergeSha: sha(String(n % 10)), authorizationRevision: 1 } })),
];

async function openConsole(page: Page, hash: string, { withOwnerAsk = true, viewport = { width: 1440, height: 900 }, pullRequests = false, openOnly = false, crowded = false } = {}) {
  const work = [...(pullRequests ? asPullRequests(factoryWorkload({ withOwnerAsk })) : factoryWorkload({ withOwnerAsk })), ...(crowded ? crowd() : [])];
  // Three merges today keep the Throughput rate above zero in every timezone, whatever the clock reads locally.
  const every = openOnly ? [...work, ...[514, 515].map(n => makeItem(n, `Shipped baseline ${n}`, { goal: 'Bet 1', stage: 'done', stageEnteredAt: at(-40 * minute), delivery: { mergedAt: at(-40 * minute), mergeSha: sha(String((n + 3) % 10)), authorizationRevision: 1 } }))] : work;
  const counts = openOnly ? dashboardCounts(every as never[], NOW, new Date(NOW).setHours(0, 0, 0, 0)) : undefined;
  await page.setViewportSize(viewport);
  await page.clock.setFixedTime(NOW);
  await serveXterm(page);
  await page.routeWebSocket(/\/api\/terminal/, ws => {
    ws.send(JSON.stringify({ type: 'hello', mode: 'control', session: { account: 'lead-claude', runtime: 'claude', pane: '1', state: 'working', since: at(-6 * minute) } }));
  });
  const notMoving = [
    { key: 'GY-501', title: 'Verify shard cache mount on remote host', stage: 'build', ageMs: 55 * minute, owner: 'nobody', blocker: 'Docker daemon unreachable on runner-2 while building trial image (GY-501)' },
    { key: 'GY-502', title: 'Retry flaky e2e step on second runner', stage: 'test', ageMs: 40 * minute, owner: 'nobody', blocker: 'Docker daemon unreachable on runner-2 while building trial image (GY-502)' },
    { key: 'GY-503', title: 'Warm trial base image before merge queue', stage: 'test', ageMs: 25 * minute, owner: 'nobody', blocker: 'Docker daemon unreachable on runner-2 while building trial image (GY-503)' },
    { key: 'GY-504', title: 'Rotate staging webhook signing secret', stage: 'build', ageMs: 35 * minute, owner: 'nobody', blocker: 'Missing staging webhook secret in vault' },
    { key: 'GY-508', title: 'Cache dependency graph across worktrees', stage: 'ready', ageMs: 75 * minute, owner: 'nobody' },
  ];
  const held = [
    { key: 'GY-510', title: 'Migrate legacy webhook archive', stage: 'ready', ageMs: 2 * hour, reason: 'Waiting for v2 schema rollout' },
    { key: 'GY-511', title: 'Switch billing export to parquet', stage: 'ready', ageMs: 90 * minute, reason: 'Paused until quarter close' },
    { key: 'GY-512', title: 'Enable multi-region failover probe', stage: 'ready', ageMs: 70 * minute, reason: 'Holding for staging DNS cutover' },
  ];
  await openSignedIn(page, {
    work,
    now: NOW_ISO,
    // The week's reverts and gates removed, which the header lists everywhere but Home.
    // GY-5123: the server computes the Overview's bottleneck; the fixture serves what it would.
    status: { ...statusFixture, ...(crowded ? { thisWeek: { reverts: 2, revertedItems: ['GY-501', 'GY-502'], gatesRemoved: 1, gatesRemovedItems: ['GY-504'] } } : {}), bottleneck: overviewBottleneck(statusFixture as never, (openOnly ? every : work) as never[], NOW) },
    hash,
    onRoute: (route, path, url, fallback) => {
      if (path === 'flow') return route.fulfill({ json: flowFixture });
      if (openOnly && path === 'work-snapshot') {
        const closed = url.searchParams.get('view') === 'closed';
        return route.fulfill({ json: { work: closed ? every.filter(item => item.stage === 'done') : every.filter(item => item.stage !== 'done'), counts, now: NOW_ISO, jobs: [] } });
      }
      if (path === 'not-moving') return route.fulfill({ json: { notMoving, held } });
      if (path === 'home-visit') return route.fulfill({ json: { since: at(-3 * hour) } });
      if (path === 'typed-input') return route.fulfill({ json: { typed: [{ who: 'operator', text: 'Prioritize runner-2 recovery', at: at(-10 * minute) }] } });
      if (path === 'master/messages') return route.fulfill({ json: { messages: [] } });
      if (path.startsWith('events')) return route.fulfill({ json: [] });
      if (path.startsWith('agent-registry/history')) return route.fulfill({ json: [] });
      return fallback();
    },
  });
  return { counts, work };
}

test('e2e:factory-console-declutter — AC-4: Home at 1280x800 with 40 held and 500 shipped shows no first-time card, line counts or week reverts; state counts, human decisions and goals fit without scrolling; activity stays in Details', async ({ page }) => {
  test.setTimeout(120_000);
  const { counts } = await openConsole(page, '#home', { withOwnerAsk: true, openOnly: true, crowded: true, viewport: { width: 1280, height: 800 } });
  expect(counts!.delivered, 'the fixture ships 500 changes and more').toBeGreaterThanOrEqual(500);
  await expect(page.getByRole('heading', { name: 'Overview', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  const since = page.getByRole('region', { name: 'Since you last looked', exact: true });

  // No First time here card on a project that has shipped work.
  await expect(page.getByRole('region', { name: 'First time here?', exact: true })).toHaveCount(0);
  // No code or test line counts, and no This week reverts list, anywhere on the page.
  const page_ = await page.locator('body').innerText();
  expect(page_).not.toMatch(/48,210|91,340|\blines?\b/i);
  expect(page_).not.toMatch(/This week:|\breverts?\b/i);
  await expect(page.locator('[data-reverts]')).toHaveCount(0);

  // The bottleneck is one short line, using the existing incident threshold.
  const sentence = page.locator('[data-overview-alert] > span').first();
  await expect(sentence).toBeVisible();
  const words = (await sentence.innerText()).trim().split(/\s+/);
  expect(words.length, `"${words.join(' ')}"`).toBeLessThanOrEqual(12);
  const lines = await sentence.evaluate(element => element.getBoundingClientRect().height / (parseFloat(getComputedStyle(element).lineHeight) || 20));
  expect(lines, 'the status sentence is one line').toBeLessThan(1.5);

  // Needs you and Since you last looked are whole inside the 800 px viewport without scrolling.
  expect(await page.evaluate(() => scrollY)).toBe(0);
  for (const [name, region] of [['Human decisions', page.getByRole('region', { name: 'Human decisions' })], ['Active milestones', page.getByRole('region', { name: 'Active milestones' })]] as const) {
    await expect(region).toBeVisible();
    const box = (await region.boundingBox())!;
    expect(box.y + box.height, `${name} ends above the 800 px fold`).toBeLessThanOrEqual(800);
  }
  await page.getByRole('button', { name: 'Activity since last visit' }).click();
  await expect(since.locator('[data-since-counts]')).toContainText('went live', { timeout: 15_000 });
  // 500 shipped changes read as a count, never one bullet naming each.
  await expect(since).toContainText('and 499 more');
  expect((await since.boundingBox())!.height, 'Since you last looked stays compact').toBeLessThan(220);
  await noSideScroll(page);

  // Help can bring the card back; Got it dismisses it, and it stays dismissed after a reload.
  await page.evaluate(() => { location.hash = '#guide'; });
  await page.getByRole('button', { name: 'Show the first-time checklist', exact: true }).click();
  const card = page.getByRole('region', { name: 'First time here?', exact: true });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole('button', { name: 'Got it' }).click();
  await expect(card).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Overview', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('region', { name: 'Human decisions' })).toBeVisible();
  await expect(card).toHaveCount(0);
});

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

test('e2e:factory-console-declutter — AC-1: Overview keeps human decisions compact and exposes health metrics and affected work through Details', async ({ page }) => {
  test.setTimeout(90_000);
  await openConsole(page, '#home', { withOwnerAsk: true, viewport: { width: 1440, height: 900 } });
  await expect(page.getByRole('heading', { name: 'Overview', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

  // Compact inline Needs You strip is visible when owner asks exist.
  const needsStrip = page.getByRole('region', { name: 'Human decisions' });
  await expect(needsStrip).toBeVisible();
  await expect(needsStrip).toContainText('Approve two additional Claude builder seats');
  expect((await needsStrip.boundingBox())!.height, 'Needs You strip stays compact').toBeLessThan(160);

  // Overview keeps state and recovery above the fold; the health metrics remain in Details.
  await expect(page.getByRole('region', { name: 'Changes by state' }).getByRole('button')).toHaveCount(5);
  await expect(page.locator('[data-overview-alert]')).toHaveCount(1);
  // GY-5123: the banner opens Recovery, naming the server's next action — the one the Lead is woken with.
  await page.locator('[data-overview-alert]').click();
  await expect(page.locator('[data-bottleneck-next]')).toHaveText(/\S/);
  for (const width of [390, 1440]) { await page.setViewportSize({ width, height: 900 }); await expect(page.locator('[data-bottleneck-next]')).toBeVisible(); await noSideScroll(page); }
  await page.getByRole('button', { name: 'Incidents and health' }).click();
  for (const kpi of ['throughput', 'yield', 'release', 'fleet']) await expect(page.locator(`[data-kpi="${kpi}"]`)).toBeVisible();
  await expect(page.locator('[data-kpi="yield"]')).toContainText('72%');
  await page.getByRole('button', { name: /^7 Held$/ }).click();
  const details = page.getByRole('region', { name: 'Details', exact: true });
  await expect(details.locator('.overview-items > li')).toHaveCount(5);
  await details.getByRole('button', { name: 'Show 2 more', exact: true }).click();
  await expect(details.locator('.overview-items > li')).toHaveCount(7);
  await expect(details).toContainText('Verify shard cache mount on remote host');
  await expect(details).toContainText('Rotate staging webhook signing secret');
  await expect(details.locator('.overview-row > span:last-child').first()).toContainText('Blocked');
  await expect(page.locator('[data-building-now]')).toHaveCount(0);
  await expect(details).not.toContainText('Docker daemon unreachable');
  await page.getByRole('button', { name: 'Work lists', exact: true }).click();
  await details.getByRole('button', { name: /^Show \d+ more$/ }).click();
  for (const title of ['Stream live build logs into task view', 'Compact merge queue latency breakdown', 'Deduplicate trial artifact uploads']) {
    await expect(details.getByRole('button', { name: new RegExp(title) })).toBeVisible();
    expect((await details.innerText()).split(title)).toHaveLength(2);
  }
  // No LOC vanity prose anywhere on Home.
  const bodyText = await page.locator('main').innerText();
  expect(bodyText).not.toMatch(/48,210|91,340|\bCode\s+[\d,]+\s+lines\b/i);

  // No full-width lime CTA bars (no filled CTA button wider than 360px at 1440px).
  const widestButton = await page.locator('main button:visible:not(.text-button):not(.overview-row):not(.overview-detail-links button):not(.overview-details button)').evaluateAll(buttons =>
    Math.max(0, ...buttons.map(btn => btn.getBoundingClientRect().width)));
  expect(widestButton, 'no full-width CTA bar on Home').toBeLessThan(360);

  await noSideScroll(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await noSideScroll(page);
});

test('e2e:factory-console-declutter — AC-1 inverse: Overview shows zero human decisions when no owner asks exist', async ({ page }) => {
  test.setTimeout(90_000);
  await openConsole(page, '#home', { withOwnerAsk: false, viewport: { width: 1440, height: 900 } });
  await expect(page.getByRole('heading', { name: 'Overview', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('region', { name: 'Human decisions' })).toContainText('0 open');
  await page.getByRole('button', { name: 'Incidents and health' }).click();
  await expect(page.locator('[data-kpi="throughput"]')).toBeVisible();
  await noSideScroll(page);
});

test('e2e:factory-console-declutter — AC-1 over the open-only snapshot (GY-4787): Home opens past first run and Throughput counts today\'s merges from the server counts, not the rows on screen', async ({ page }) => {
  test.setTimeout(90_000);
  const { counts } = await openConsole(page, '#home', { withOwnerAsk: false, openOnly: true });
  await expect(page.getByRole('heading', { name: 'Overview', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  // The snapshot carries no shipped row, so only the counts can carry today's three merges into the tile.
  expect(counts?.mergedToday).toBe(3);
  await page.getByRole('button', { name: 'Incidents and health' }).click();
  await expect(page.locator('[data-kpi="throughput"] .kpi-value')).toHaveText(statusLine({}, [], [], NOW, counts).mergesPerHour.toFixed(1));
});

test('e2e:factory-console-declutter — AC-2: Work omits PR column in control-plane mode, renders Bets as compact tags/filters, and shows >= 6 rows above the fold at 1440x900', async ({ page }) => {
  test.setTimeout(90_000);
  await openConsole(page, '#work', { withOwnerAsk: false, viewport: { width: 1440, height: 900 } });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

  // No PR column in control-plane mode.
  await expect(page.locator('.work-table thead th', { hasText: /^PR$/ })).toHaveCount(0);
  await expect(page.locator('.work-table [data-col="pr"]')).toHaveCount(0);

  // No 1-item Bet wrapper cards; Bets render as compact filter chips and inline tags.
  await expect(page.locator('section.goal-group')).toHaveCount(0);
  const betFilters = page.locator('[data-goal-filter]');
  expect(await betFilters.count()).toBeGreaterThanOrEqual(4);
  expect(await page.locator('.work-table [data-goal-tag]').count()).toBeGreaterThanOrEqual(4);

  // At least 6 work rows completely above the 900px fold at 1440x900.
  const rowsAboveFold = await page.locator('.work-table [data-row]').evaluateAll(rows =>
    rows.filter(row => {
      const box = row.getBoundingClientRect();
      return box.height > 0 && box.bottom <= 900;
    }).length);
  expect(rowsAboveFold, 'at least 6 work rows visible above the fold at 1440x900').toBeGreaterThanOrEqual(6);

  // Clicking a Bet filter chip narrows to that Bet; clicking again restores all rows.
  const totalBefore = await page.locator('.work-table [data-row]').count();
  await page.locator('[data-goal-filter="Bet 2"]').click();
  await expect(page.locator('.work-table [data-row]')).toHaveCount(1);
  await expect(page.locator('.work-table [data-row="GY-501"]')).toBeVisible();
  await page.locator('[data-goal-filter="Bet 2"]').click();
  await expect(page.locator('.work-table [data-row]')).toHaveCount(totalBefore);

  await noSideScroll(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await noSideScroll(page);
});

test('e2e:factory-console-declutter — AC-2 inverse: Work keeps its PR column for pull-request items, even when the visible rows have opened none yet', async ({ page }) => {
  test.setTimeout(90_000);
  await openConsole(page, '#work', { withOwnerAsk: false, pullRequests: true, viewport: { width: 1440, height: 900 } });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

  // A pull-request installation keeps the column, each row linking its pull request.
  const prHeading = page.locator('.work-table thead th', { hasText: /^PR$/ });
  await expect(prHeading).toHaveCount(1);
  await expect(page.locator('[data-row="GY-506"] [data-col="pr"] a')).toHaveAttribute('href', 'https://github.com/fixture/repository/pull/506');

  // Up next rows have opened no pull request yet: the column stays, a dash in each, rather than vanishing with the filter.
  await page.locator('[data-filter="up-next"]').click();
  const waiting = page.locator('.work-table [data-row]');
  // A Lead's hold is a deliberate wait, so the three held items wait under Up next beside the two unstarted ones.
  await expect(waiting).toHaveCount(5);
  expect(await waiting.evaluateAll(rows => rows.map(row => row.getAttribute('data-row')))).toEqual(expect.arrayContaining(['GY-508', 'GY-509']));
  await expect(waiting.locator('[data-col="pr"]')).toHaveText(Array(5).fill('—'));
  await expect(prHeading).toHaveCount(1);
});

test('e2e:factory-console-declutter — AC-3: Lead displays an unclipped conversation with Not moving and Held collapsed under the composer', async ({ page }) => {
  test.setTimeout(90_000);
  await openConsole(page, '#lead', { withOwnerAsk: true, viewport: { width: 1440, height: 900 } });
  await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

  // GY-4958: Not moving and Held are one collapsed line each under the composer, not squashing the conversation from above.
  const conversation = page.locator('.lead-conversation');
  await expect(conversation.locator('[data-not-moving]')).toBeVisible();
  await expect(conversation.locator('[data-held]')).toBeVisible();

  const layout = await page.evaluate(() => {
    const conv = document.querySelector('.lead-conversation')!.getBoundingClientRect();
    const feed = document.querySelector('.lead-feed')!.getBoundingClientRect();
    const box = document.querySelector('.lead-box')!.getBoundingClientRect();
    const notMoving = document.querySelector('[data-not-moving]')!.getBoundingClientRect();
    return { convTop: conv.top, convHeight: conv.height, feedHeight: feed.height, boxBottom: box.bottom, notMovingTop: notMoving.top, scrollHeight: document.documentElement.scrollHeight, clientHeight: document.documentElement.clientHeight };
  });
  expect(layout.convTop, 'conversation starts near top, not pushed down by Not moving/Held').toBeLessThan(260);
  expect(layout.convHeight, 'conversation gets full usable vertical height').toBeGreaterThanOrEqual(580);
  expect(layout.feedHeight, 'conversation feed is unclipped and tall').toBeGreaterThanOrEqual(450);
  expect(layout.boxBottom, 'message composer stays inside the viewport').toBeLessThanOrEqual(900);
  expect(layout.notMovingTop, 'Not moving sits under the composer').toBeGreaterThanOrEqual(layout.boxBottom);
  expect(layout.scrollHeight, 'Lead page does not scroll document').toBe(layout.clientHeight);

  await noSideScroll(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await noSideScroll(page);
});
