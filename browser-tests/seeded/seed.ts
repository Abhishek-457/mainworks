// GY-5471: the seed and helpers the seeded page specs share, over the seed fixture (browser-tests/ui-board.ts: work
// in every stage, a human-only request, agent sessions) plus a connected agent account, a week of usage and a declared
// application. e2e:pages-seeded-review runs every spec file in this directory, so an item adds its own GY-N.spec.ts
// beside this one and edits nothing shared: keep what only your spec needs in your spec file, and move a piece here
// only once a second spec needs it.
import { expect, type Locator, type Page } from '@playwright/test';
import { applyRegistryMutation } from '../../src/model-boundary/registry.js';
import { emptyRegistry, foldObservation, proposedRuntimes } from '../../src/model/registry';
import { costSummary } from '../../src/model/token-costs';
import { flowAttention, flowNumbers, flowWindows, type FlowItem } from '../../src/flow-numbers';
import { outcomeLimits, outcomeReadings } from '../../src/outcome-limits';
import { NOW, boardWork } from '../ui-board';
import { knowledgeAt } from '../../src/architecture/knowledge';
import { knowledgeOf, tangledRepository } from '../map-world';

// GY-5366: a line still verifying, reading, loading or reconnecting, as the live dashboard's QA walk
// (scripts/goal-review-pages.mjs) finds one; a page still showing it after 15 s is stuck.
export const loadingLine = /(?:Verifying|Reading|Loading|Reconnecting)[^\n]*…/;
export const iso = (offset: number) => new Date(NOW + offset).toISOString();

// GY-5355: the flow Overview's strip reads, from real item histories: five merges in the last 6 hours
// (0.8 an hour), nine in the last day, three of them for the goal "Ship checkout" (3.0 planned/day),
// against 17 goal merges over 7 days (2.4 a day), with goal chains taking 2, 3 and 4 hours.
// GY-5425: two of the day's merges are repairs (reactive), the share the Lead page shows beside goal velocity.
export const minute = 60_000;
export const merged = (n: number, minutesAgo: number, goal: string | null = null, filedMinutesAgo = minutesAgo + 90, reactive = false): FlowItem =>
  ({ key: `GY-${n}`, title: `Merged change ${n}`, stage: 'done', stageEnteredAt: iso(-minutesAgo * minute), mergedAt: iso(-minutesAgo * minute), createdAt: iso(-filedMinutesAgo * minute),
    goal, chainStartedAt: iso(-filedMinutesAgo * minute), ...(reactive ? { reactive: true } : {}), attempts: [], events: [] });
export const mergedItems: FlowItem[] = [
  // The last 6 hours: five merges, two for the goal, one a repair.
  merged(1, 30, 'Ship checkout', 30 + 180), merged(2, 100), merged(3, 150, 'Ship checkout', 150 + 120), merged(4, 200, null, 290, true), merged(5, 300),
  // The rest of the last day: four more, one for the goal, one a repair.
  merged(6, 8 * 60, 'Ship checkout', 8 * 60 + 240), merged(7, 10 * 60), merged(8, 15 * 60), merged(9, 20 * 60, null, 1290, true),
  // Earlier in the week: fourteen more goal merges.
  ...Array.from({ length: 14 }, (_, i) => merged(10 + i, (30 + i * 8) * 60, 'Ship checkout')),
];
export const windows = Object.fromEntries(Object.entries(flowWindows).map(([name, hours]) => [name, flowNumbers(mergedItems, hours, NOW)]));
// GY-5661: the four outcome numbers beside the default limits, as the server adds them.
export const flow = { ...windows, attention: flowAttention(windows['24h']), limits: outcomeLimits(), outcomes: outcomeReadings(windows['24h'], outcomeLimits()), asOf: iso(-30_000), ageSeconds: 30 };

export const registry = (() => {
  const document = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
    models: [{ name: 'opus', id: 'claude-opus-5' }],
    accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: 'build-1', home: '/home/agent/.coding_agents/claude-a' } }],
    roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 2 }, { name: 'reviewer', accounts: ['claude-a'], concurrency: 1 }],
    reason: 'pages seeded review',
  }, { actor: 'coordinator', at: iso(-3_600_000) }).registry;
  foldObservation(document.accounts[0], { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null }, { actor: 'coordinator', at: iso(-60_000) });
  return document;
})();

export const costs = costSummary([{ id: 'w', work: 'GY-18', role: 'worker', account: 'claude-a', runtime: 'claude', model: 'claude-fable-5-2', reported: true, input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0, at: iso(-3_600_000) }],
  registry, new Set(['GY-18']), NOW);
export const delivery = { mode: 'rapid', previews: 'local', candidateMaxChanges: 5, productionVerification: true, applications: [{ id: 'web', kind: 'static', directory: 'dist' }], cases: { 'checkout-pays': 'web' } };

// GY-5421: the Lead's own history — an older decision under the plan review — and the operator's newest
// line, long enough to wrap past a phone's feed, so the latest update is never a slice of the chat.
export const operatorLine = 'Before the checkout milestone moves again, check the payment provider webhook signing keys, re-run the release check, and tell me which stalled items need code changes and which need configurations';
export const leadTyped = { typed: [{ who: 'operator', at: iso(-2 * 60_000), text: operatorLine }] };
export const itemId = (title: string) => (boardWork() as { id: string; title: string }[]).find(item => item.title === title)!.id;

export const seededPlanReview = {
  at: iso(-45 * 60_000),
  cause: `Milestone "Ship checkout" has 2 open item(s) and none could move since ${iso(-90 * 60_000)}: each is held, blocked or waits on an unfinished item. Review the plan: unblock, split, reorder or drop items so the milestone moves.`,
};

// GY-5422: where the plan review's summary lays out: its box and scroll size, the line boxes of its whole text, and those of its last
// words from `tail` on. A summary kept to one line with an ellipsis lays its text out past its box, so its line boxes name the cut.
const summaryLayout = (summary: Locator, tail: string) => summary.evaluate((node, tail) => {
  const lines = (range: Range) => [...range.getClientRects()].map(({ left, right, top, bottom }) => ({ left, right, top, bottom }));
  const whole = document.createRange();
  whole.selectNodeContents(node);
  let last: Range | undefined;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const value = text.textContent ?? '', at = value.indexOf(tail);
    if (at < 0) continue;
    last = document.createRange(); last.setStart(text, at); last.setEnd(text, value.length);
  }
  const box = node.getBoundingClientRect();
  return { scroll: node.scrollWidth, client: node.clientWidth, box: { left: box.left, right: box.right }, text: lines(whole), tail: lines(last!) };
}, tail);

/**
 * GY-5422: the plan review's summary reads whole at this viewport: every line of its text inside its box, its box on screen, and its
 * last words (`tail`: the stalled count) in view. Returns the number of lines it takes.
 */
export async function expectSummaryWhole(review: Locator, viewport: { width: number; height: number }, tail: string, when: string) {
  const summary = review.locator('summary');
  await expect(summary, `${when}: the summary shows "${tail}"`).toContainText(tail);
  const layout = await summaryLayout(summary, tail);
  expect(layout.scroll, `${when}: the summary's text lays out within its box`).toBeLessThanOrEqual(layout.client);
  for (const line of layout.text) {
    expect(line.left, `${when}: the summary's text starts inside its box`).toBeGreaterThanOrEqual(layout.box.left - 0.5);
    expect(line.right, `${when}: the summary's text ends inside its box, never cut off`).toBeLessThanOrEqual(layout.box.right + 0.5);
  }
  expect(layout.box.left, `${when}: the summary starts on screen`).toBeGreaterThanOrEqual(0);
  expect(layout.box.right, `${when}: the summary ends on screen`).toBeLessThanOrEqual(viewport.width);
  for (const line of layout.tail) {
    expect(line.top, `${when}: "${tail}" is on screen`).toBeGreaterThanOrEqual(0);
    expect(line.bottom, `${when}: "${tail}" is on screen`).toBeLessThanOrEqual(viewport.height);
  }
  return new Set(layout.text.map(line => Math.round(line.top))).size;
}

/**
 * Proof seam (GY-5623): under PAGES_SEEDED_REVIEW_POLLS_HELD the page's clock stops, so none of its polls fires on its own
 * while the spec waits for a live change: only a poll the spec fires on the page clock reads it, as on a host so loaded
 * that the page's next real 15 s poll comes after the spec's wait.
 */
export async function leadPollsHeld(page: Page) {
  if (!process.env.PAGES_SEEDED_REVIEW_POLLS_HELD) return;
  await page.clock.pauseAt(new Date(NOW));
  console.log("pages-seeded-review: the page's own polls never fired while the spec waited");
}

// What each page shows from the seed; Setup and Help hold no list, so only their empty state is checked.
export const pages: [string, RegExp | null][] = [
  ['home', /Approve a spending cap/], ['work', /Cut the documentation to a short set/], ['item', /Cut the documentation to a short set/], ['lead', /Move sessions to Postgres/],
  ['goals', /Orders arrive calm/],
  ['agents', /claude-a/], ['workers', /Export monthly reports as CSV/], ['costs', /\$\d/], ['setup', null], ['access', /Require browser token/], ['environments', /web · static site in dist/], ['guide', null],
];

export async function open(page: Page, id: string) {
  if (id === 'item') {
    await page.evaluate(() => { location.hash = 'work'; });
    await page.getByRole('link', { name: /Cut the documentation to a short set/ }).first().click();
  } else await page.evaluate(hash => { location.hash = hash; }, id);
  const fact = id === 'home' ? page.getByRole('region', { name: 'Changes by state' }) : page.locator('main .page-fact').first();
  await expect(fact, `${id} shows its primary fact`).toBeVisible({ timeout: 15_000 });
  await expect(fact, `${id} finishes reading`).not.toHaveText(/…$/, { timeout: 15_000 });
  await expect(page.getByRole('main'), `${id} leaves no loading line`).not.toHaveText(loadingLine, { timeout: 15_000 });
}

// GY-5330: the seeded Map — a 36-package repository whose links would tangle the base if all were drawn.
export const seededMap = async () => {
  const { repo, document } = await knowledgeOf(tangledRepository(), 'pages-seeded-map');
  const knowledge = knowledgeAt(document, [], []);
  return {
    knowledge,
    architecture: { repository: 'seeded/map', served: repo.head, shown: repo.head, pending: null, rolledBackFrom: null, main: repo.head, knowledge },
    overlays: { revision: repo.head, buildings: [], figures: [], lobby: [], changed: [] },
  };
};
