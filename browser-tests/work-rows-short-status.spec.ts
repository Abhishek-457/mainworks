import { test, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { answered, firstDashboardLoad, openSignedIn } from './signed-in';
import { boardFromStatus } from '../src/model/board';
import { deriveNotMoving } from '../src/daemon/stall-alarm';
import { trialRefusal } from '../src/model/gates';
import { serveXterm } from './xterm';

// e2e:work-rows-short-status — GY-4949: Work rows show a fixed short status (at most 3 words) and
// status age only in Now, on one line at 1280x800 with 25 not moving, 5 held and 4,000 delivered
// items. Longer wait explanations appear once on the item's own task page and nowhere on Work,
// Home or Lead lists. Full-page screenshots at 1280x800 and 390x844 are attached for product review.

const ALLOWED_STATUSES = new Set([
  'Building', 'In review', 'Testing', 'Queued for testing', 'Waiting for review', 'Waiting', 'Blocked',
  'Needs you', 'Up next', 'Backlog', 'Starting', 'Merging', 'Shipped', 'Merged', 'Held',
]);
const AGE_ONLY = /^(\d+d( \d+h)?|\d+h( \d+m)?|\d+m|—)$/;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-05T04:30:00.000Z');
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, 'a');
const BASE = 'b'.repeat(40);
const GOAL = 'Fast, readable assembly line';

const BLOCKER_EXPLANATION = 'Staging credentials expired on the remote runner; rotate the token before retrying.';
const HOLD_EXPLANATION = 'Waits for the database migration window tonight before resuming work.';

function buildFixture() {
  const base = {
    description: 'Fixture task for short status rows.',
    type: 'feature',
    priority: 2,
    goal: GOAL,
    dependencies: [],
    criteria: [{ id: 'AC-1', text: 'It works', proofs: ['unit:it-works'] }],
    policy: { checks: ['test'], review: true },
    policyRevision: 1,
    revision: 3,
    ready: true,
    epoch: 1,
    lease: null,
    gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: false, reasons: ['Worker has not submitted implementation for this attempt'] }],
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
    nextAction: null,
    createdAt: at(-8 * HOUR),
    updatedAt: at(-58 * MINUTE),
  };
  const make = (n: number, title: string, fields: Record<string, unknown>) => ({
    ...base,
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    key: `GY-${n}`,
    title,
    ...fields,
  });

  const open: any[] = [];

  // 25 not moving items:
  // - 1 declined-by-owner blocked item (GY-501)
  open.push(make(501, 'Add two build machines to the pool', {
    stage: 'build',
    stageEnteredAt: at(-58 * MINUTE),
    blockedAt: at(-58 * MINUTE),
    blocker: 'A human declined spending money or opening third-party accounts for this item: not this month',
    gates: [{ name: 'ready', passed: false, reasons: ['A human declined spending money or opening third-party accounts for this item: not this month'] }],
  }));
  // - 1 fault-blocked item with a distinct explanation checked on Work/Home/Lead/Task (GY-502)
  open.push(make(502, 'Rotate staging runner token automatically', {
    stage: 'build',
    stageEnteredAt: at(-95 * MINUTE),
    blockedAt: at(-95 * MINUTE),
    blocker: BLOCKER_EXPLANATION,
    gates: [{ name: 'ready', passed: false, reasons: [BLOCKER_EXPLANATION] }],
  }));
  // - 1 attempt-cap item -> Needs Lead (GY-503)
  open.push(make(503, 'Split oversized migration into two steps', {
    stage: 'build',
    stageEnteredAt: at(-70 * MINUTE),
    reworkRequested: true,
    reworkHistory: [
      { attempt: 1, reason: 'trial failed: schema test failed', binding: 'a:merge-writer-trial-failed', at: at(-180 * MINUTE) },
      { attempt: 2, reason: 'trial failed: lock timeout', binding: 'b:merge-writer-trial-failed', at: at(-120 * MINUTE) },
      { attempt: 3, reason: 'requested changes on head', binding: 'c:verdict:1', at: at(-70 * MINUTE) },
    ],
  }));
  // - 10 items queued for the merge trial -> Queued for test (GY-504..GY-513)
  for (let i = 0; i < 10; i++) {
    const n = 504 + i;
    open.push(make(n, `Queued merge trial item ${i + 1} with a descriptive title`, {
      stage: 'test',
      stageEnteredAt: at(-(58 + i * 3) * MINUTE),
      candidate: { sha: sha(n), baseSha: BASE, createdAt: at(-(58 + i * 3) * MINUTE) },
      submission: { epoch: 1, sha: sha(n), at: at(-(58 + i * 3) * MINUTE) },
      observation: { source: 'control-plane', candidate: { sha: sha(n) } },
      lastAssignment: { owner: 'worker-a', epoch: 1, displayName: 'Juniper', runtime: 'Claude' },
      gates: [
        { name: 'ready', passed: true, reasons: [] },
        { name: 'build', passed: true, reasons: [] },
        { name: 'review', passed: true, reasons: [] },
        { name: 'test', passed: false, reasons: [trialRefusal(sha(n), BASE)] },
      ],
    }));
  }
  // - 12 more stalled / blocked items so total not-moving is 25 (GY-514..GY-525)
  for (let i = 0; i < 12; i++) {
    const n = 514 + i;
    open.push(make(n, `Stalled task ${i + 1} waiting on recovery`, {
      stage: 'build',
      stageEnteredAt: at(-(45 + i * 5) * MINUTE),
      blockedAt: at(-(45 + i * 5) * MINUTE),
      blocker: `Fault ${i + 1} on runner host; investigate logs before unblocking.`,
      gates: [{ name: 'ready', passed: false, reasons: [`Fault ${i + 1} on runner host; investigate logs before unblocking.`] }],
    }));
  }

  // 5 held items (GY-526..GY-530) -> Held
  for (let i = 0; i < 5; i++) {
    const n = 526 + i;
    open.push(make(n, `Held task ${i + 1} parked by the Lead`, {
      stage: 'build',
      stageEnteredAt: at(-(30 + i * 10) * MINUTE),
      hold: true,
      heldBy: 'mainworks-master-mainworks-operator',
      heldAt: at(-(30 + i * 10) * MINUTE),
      holdReason: i === 0 ? HOLD_EXPLANATION : `Parked by the Lead until batch ${i + 1} settles.`,
    }));
  }

  // 3 actively moving items (Building, In review, Testing) so all core statuses appear on Work
  open.push(make(531, 'Stream build logs into the task panel', {
    stage: 'build',
    stageEnteredAt: at(-18 * MINUTE),
    lease: { owner: 'worker-b', epoch: 1, expiresAt: at(HOUR) },
    lastAssignment: { owner: 'worker-b', epoch: 1, displayName: 'Cedar', runtime: 'Codex' },
  }));
  open.push(make(532, 'Tighten cache key for affected tests', {
    stage: 'review',
    stageEnteredAt: at(-12 * MINUTE),
    nextAction: undefined,
    candidate: { sha: sha(532), baseSha: BASE, pr: 412, createdAt: at(-15 * MINUTE) },
    submission: { epoch: 1, sha: sha(532), pr: 412, at: at(-15 * MINUTE) },
    lastAssignment: { owner: 'worker-c', epoch: 1, displayName: 'Maple', runtime: 'Claude' },
    gates: [
      { name: 'ready', passed: true, reasons: [] },
      { name: 'build', passed: true, reasons: [] },
      { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] },
    ],
  }));
  open.push(make(533, 'Run active merge trial on latest main', {
    stage: 'test',
    stageEnteredAt: at(-9 * MINUTE),
    candidate: { sha: sha(533), baseSha: BASE, createdAt: at(-12 * MINUTE) },
    submission: { epoch: 1, sha: sha(533), at: at(-12 * MINUTE) },
    observation: { source: 'control-plane', candidate: { sha: sha(533) } },
    lastAssignment: { owner: 'worker-a', epoch: 1, displayName: 'Juniper', runtime: 'Claude' },
    mergeLedger: {
      key: 'GY-533', state: 'intent', head: sha(533), baseTip: BASE, mergeSha: 'c'.repeat(40),
      risk: 'normal', intentAt: at(-9 * MINUTE), pushedAt: null, observedTip: null, refusal: null,
      trialStep: { step: 'tests', at: at(-2 * MINUTE) }, events: 1,
    },
    gates: [
      { name: 'ready', passed: true, reasons: [] },
      { name: 'build', passed: true, reasons: [] },
      { name: 'review', passed: true, reasons: [] },
      { name: 'test', passed: false, reasons: [trialRefusal(sha(533), BASE)] },
    ],
  }));

  // 4,000 delivered items: 4 shipped today in closed snapshot + counts.delivered = 4000
  const shippedToday = Array.from({ length: 4 }, (_, i) => make(9001 + i, `Delivered improvement ${i + 1}`, {
    stage: 'done',
    stageEnteredAt: at(-(20 + i * 15) * MINUTE),
    delivery: { mergedAt: at(-(20 + i * 15) * MINUTE), mergeSha: sha(9001 + i) },
    observation: { source: 'control-plane', merged: true, mergedAt: at(-(20 + i * 15) * MINUTE), mergeSha: sha(9001 + i) },
    gates: [
      { name: 'ready', passed: true, reasons: [] },
      { name: 'build', passed: true, reasons: [] },
      { name: 'review', passed: true, reasons: [] },
      { name: 'test', passed: true, reasons: [] },
      { name: 'acceptance', passed: true, reasons: [] },
      { name: 'merge', passed: true, reasons: [] },
    ],
  }));

  const counts = {
    open: open.length,
    delivered: 4000,
    closed: 0,
    mergedWeek: 42,
    mergedToday: shippedToday.length,
    merged6h: 24,
    reviewToLive: 14 * MINUTE,
    goals: { [GOAL]: { shipped: 4000, total: 4000 + open.length } },
  };
  const notMoving = deriveNotMoving(open as never, NOW);
  const held = open.filter(item => item.hold).map(item => ({
    key: item.key,
    title: item.title,
    stage: item.stage,
    ageMs: Math.max(0, NOW - Date.parse(item.heldAt ?? item.stageEnteredAt)),
    reason: item.holdReason,
  }));

  return { open, shippedToday, counts, notMoving, held };
}

test('e2e:work-rows-short-status — Work rows show fixed short status and age on one line at 1280x800 and 390x844, explanations only on task pages', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const { open, shippedToday, counts, notMoving, held } = buildFixture();
  const allWork = [...open, ...shippedToday];
  const board = boardFromStatus(open, NOW, null);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.clock.setFixedTime(new Date(NOW));
  await serveXterm(page);
  await page.routeWebSocket(/\/api\/terminal/, ws => {
    ws.send(JSON.stringify({ type: 'hello', mode: 'control', session: { account: 'lead-claude', runtime: 'claude', pane: '1', state: 'working', since: at(-5 * MINUTE) } }));
  });

  // GY-5020: BROWSER_BURST_LATE_LOAD_MS holds the Work list's first snapshot past the 15 s heading wait, as a loaded trial host does.
  let lateWorkLoad = Number(process.env.BROWSER_BURST_LATE_LOAD_MS ?? 0);
  // Wait for the Work list's open snapshot, board, and shipped-today read before the heading/row assertions so those timeouts cover only rendering (GY-5020).
  const loaded = Promise.all([firstDashboardLoad(page), answered(page, 'work-snapshot', query => query.get('view') === 'closed')]);
  await openSignedIn(page, {
    now: NOW,
    work: open,
    status: {
      actor: { id: 'operator', role: 'admin', sessionKind: 'human' },
      live: { commit: 'f'.repeat(40), waiting: [] },
      counts,
    },
    onRoute: async (route, path, url, fallback) => {
      if (path === 'work-snapshot') {
        const view = url.searchParams.get('view');
        if (lateWorkLoad && !view) {
          const delay = lateWorkLoad;
          lateWorkLoad = 0;
          console.log(`work-rows-short-status: late load ${delay} ms`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
        if (view === 'closed') return route.fulfill({ json: { work: shippedToday, counts, now: new Date(NOW).toISOString(), jobs: [] } });
        return route.fulfill({ json: { work: open, counts, now: new Date(NOW).toISOString(), jobs: [] } });
      }
      if (path === 'board') return route.fulfill({ json: board });
      if (path === 'master/not-moving') return route.fulfill({ json: { items: notMoving } });
      if (path === 'master/held') return route.fulfill({ json: { items: held } });
      if (path === 'home-visit') return route.fulfill({ json: { since: at(-2 * HOUR) } });
      if (path === 'flow') return route.fulfill({ json: {} });
      if (/^work\/[^/]+$/.test(path)) {
        const key = path.slice(5);
        return route.fulfill({ json: allWork.find(w => w.id === key || w.key === key) ?? {} });
      }
      return fallback();
    },
  });

  await loaded;
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-row="GY-501"]')).toBeVisible();
  await expect(page.locator('[data-goal-filter] .count')).toContainText('4000/');

  // AC-1: every row has State from the fixed short list (<= 3 words), Now as age only, no sentences/semicolons/"the master picks the next step", and no row wraps to a second line at 1280x800.
  const rowAudit = await page.locator('[data-row]').evaluateAll(rows => rows.map(row => {
    const key = row.getAttribute('data-row') ?? '';
    const state = (row.querySelector('[data-col="state"]')?.textContent ?? '').trim();
    const nowText = (row.querySelector('[data-col="now"]')?.textContent ?? '').trim();
    const cells = [...row.querySelectorAll('td')].map(td => ({
      col: td.getAttribute('data-col') ?? '',
      text: (td.textContent ?? '').trim(),
      height: Math.round(td.getBoundingClientRect().height),
    }));
    const rowHeight = Math.round(row.getBoundingClientRect().height);
    return { key, state, nowText, cells, rowHeight };
  }));

  expect(rowAudit.length).toBeGreaterThanOrEqual(30);
  for (const row of rowAudit) {
    expect(ALLOWED_STATUSES.has(row.state), `${row.key} State "${row.state}" is in fixed short list`).toBe(true);
    expect(row.state.split(/\s+/).length, `${row.key} State "${row.state}" is at most 3 words`).toBeLessThanOrEqual(3);
    expect(row.nowText, `${row.key} Now "${row.nowText}" is status age only`).toMatch(AGE_ONLY);
    for (const cell of row.cells) {
      expect(cell.text, `${row.key} ${cell.col} has no semicolon`).not.toContain(';');
      expect(cell.text.toLowerCase(), `${row.key} ${cell.col} has no master-picks prose`).not.toContain('the master picks the next step');
    }
    // GY-4955 (docs/design/factory-ui): a row is one short card — key and goal, title, Builder and revision — so its status and its age each stay on one line and the card never grows into a paragraph.
    for (const col of ['state', 'now']) { const cell = row.cells.find(entry => entry.col === col)!; expect(cell.height, `${row.key} ${col} stays on one line`).toBeLessThanOrEqual(22); }
    expect(row.rowHeight, `${row.key} row height (${row.rowHeight}px) stays one short card`).toBeLessThanOrEqual(80);
  }

  // AC-3 spot checks in browser: a Lead's hold reads Held, the rework cap Blocked; the trial wait is Queued for testing, never Stuck or Blocked.
  await expect(page.locator('[data-row="GY-526"] [data-col="state"]')).toHaveText('Held');
  await expect(page.locator('[data-row="GY-503"] [data-col="state"]')).toHaveText('Blocked');
  await expect(page.locator('[data-row="GY-504"] [data-col="state"]')).toHaveText('Queued for testing');
  await expect(page.locator('[data-row="GY-501"] [data-col="state"]')).toHaveText('Blocked');
  await expect(page.locator('[data-row="GY-531"] [data-col="state"]')).toHaveText('Building');
  await expect(page.locator('[data-row="GY-532"] [data-col="state"]')).toHaveText('Waiting for review');
  await expect(page.locator('[data-row="GY-533"] [data-col="state"]')).toHaveText('Testing');

  // AC-2 on Work: longer explanations appear nowhere on Work.
  const workText = await page.locator('main').innerText();
  expect(workText).not.toContain(BLOCKER_EXPLANATION);
  expect(workText).not.toContain(HOLD_EXPLANATION);
  expect(workText).not.toContain('the master picks the next step');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal scroll at 1280x800').toBe(0);

  // AC-4: capture full-page screenshot at 1280x800.
  await mkdir(testInfo.outputDir, { recursive: true });
  const shot1280 = join(testInfo.outputDir, 'work-rows-short-status-1280x800.png');
  await page.screenshot({ path: shot1280, fullPage: true });
  await testInfo.attach('work-rows-short-status-1280x800', { path: shot1280, contentType: 'image/png' });

  // AC-4: capture full-page screenshot at 390x844 with no horizontal scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal scroll at 390x844').toBe(0);
  // Product review: every card shows a readable title, and the age appears once (no Time column).
  const narrowTitles = await page.locator('[data-row] [data-col="task"] a').evaluateAll(links => links.filter(a => a.getBoundingClientRect().width < 120).map(a => a.closest('[data-row]')?.getAttribute('data-row')));
  expect(narrowTitles, 'task titles keep at least 120px at 390x844').toEqual([]);
  await expect(page.locator('[data-row] [data-col="time"]')).toHaveCount(0);
  const shot390 = join(testInfo.outputDir, 'work-rows-short-status-390x844.png');
  await page.screenshot({ path: shot390, fullPage: true });
  await testInfo.attach('work-rows-short-status-390x844', { path: shot390, contentType: 'image/png' });

  // Restore desktop viewport to check AC-2 on Home, Lead, and the item's own task page.
  await page.setViewportSize({ width: 1280, height: 800 });

  // AC-2 on Home: longer wait explanations appear nowhere on Home.
  const homeLoaded = firstDashboardLoad(page);
  await page.goto('/#home');
  await homeLoaded;
  await expect(page.getByRole('heading', { name: 'Overview', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  const homeText = await page.locator('main').innerText();
  expect(homeText).not.toContain(BLOCKER_EXPLANATION);
  expect(homeText).not.toContain(HOLD_EXPLANATION);
  expect(homeText).not.toContain('the master picks the next step');

  // AC-2 on Lead lists: longer wait explanations appear nowhere on Lead lists.
  await page.goto('/#lead');
  await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-not-moving]')).toBeVisible();
  await expect(page.locator('[data-held]')).toBeVisible();
  const leadListText = `${await page.locator('[data-not-moving]').innerText()}\n${await page.locator('[data-held]').innerText()}`;
  expect(leadListText).not.toContain(BLOCKER_EXPLANATION);
  expect(leadListText).not.toContain(HOLD_EXPLANATION);
  expect(leadListText).not.toContain('the master picks the next step');

  // AC-2 on the item's own task page: the longer explanation appears ONCE.
  await page.goto('/#GY-501');
  const article = page.locator('article.item-page');
  await expect(article.getByRole('heading', { level: 1 })).toHaveText('Add two build machines to the pool');
  const declinedText = await article.innerText();
  expect(declinedText.split('You declined; the master picks the next step.').length - 1, 'declined explanation appears once on GY-501 task page').toBe(1);

  await page.goto('/#GY-526');
  await expect(article.getByRole('heading', { level: 1 })).toHaveText('Held task 1 parked by the Lead');
  const heldTaskText = await article.innerText();
  expect(heldTaskText.split(HOLD_EXPLANATION).length - 1, 'hold explanation appears once on GY-526 task page').toBe(1);

  await page.goto('/#GY-504');
  await expect(article.getByRole('heading', { level: 1 })).toHaveText('Queued merge trial item 1 with a descriptive title');
  const queuedTaskText = await article.innerText();
  expect(queuedTaskText.split(/In the merge queue: \d+ of \d+, behind GY-533/i).length - 1, 'merge-queue wait explanation appears once on GY-504 task page').toBe(1);

  // Close before test ends so the run's last-page capture does not replace our Work screenshots.
  await page.close();
});
