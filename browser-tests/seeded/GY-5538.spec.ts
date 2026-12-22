import { test, expect, type Locator } from '@playwright/test';
import { flowAttention, flowNumbers, flowWindows, type FlowItem } from '../../src/flow-numbers';
import { dashboardCounts } from '../../src/model/dashboard-snapshot';
import { NOW, boardWork, realDeliveredWork } from '../ui-board';
import { noSideScroll } from '../map-scene';
import { openSignedIn } from '../signed-in';
import { iso, minute } from './seed';

// GY-5538 AC-1, AC-2: the flow the goal page reads, from item histories through the server's own flowNumbers. Over the last 6 hours
// 37 attempts ended: 18 merged on their first pass (48.6%), 15 were sent back — 9 by product review, 5 by the base moving, 1 by review —
// and 4 lapsed. Between 6 and 24 hours ago 12 more ended: 1 merged, 11 sent back. So the day reads 19 of 49 (38.8%) against 70%.
const causes = {
  'product review': { reason: 'GY-9800: product review requested changes on 0123abcd', binding: '0123abcd:product-verdict:changes-requested' },
  'base moved': { reason: 'GY-9800: The base moved: merge conflicts in web/pages/goals.tsx', binding: null },
  review: { reason: 'GY-9800: reviewer requested changes on 0123abcd', binding: '0123abcd:verdict:reviewer' },
  lead: { reason: 'GY-9800 merged (0123abcd): the goal page still shows bare figures; name the measure', binding: null },
} as const;
type Cause = keyof typeof causes;
const attempt = (claimedMinutesAgo: number, endedMinutesAgo: number | null, end: string | null) => ({ claimedAt: iso(-claimedMinutesAgo * minute), endedAt: endedMinutesAgo === null ? null : iso(-endedMinutesAgo * minute), end });
/** Merged `at` minutes ago on its only attempt. */
const mergedItem = (n: number, at: number): FlowItem => ({ key: `GY-${9700 + n}`, title: `Merged change ${n}`, stage: 'done', stageEnteredAt: iso(-at * minute), mergedAt: iso(-at * minute), attempts: [attempt(at + 90, null, null)], events: [] });
/** Its attempt ended `at` minutes ago: sent back for `cause`, or its lease lapsed when none is named. */
const endedItem = (n: number, at: number, cause: Cause | null = null): FlowItem => ({ key: `GY-${9800 + n}`, title: `Sent back ${n}`, stage: 'ready', stageEnteredAt: iso(-at * minute), mergedAt: null,
  attempts: [attempt(at + 60, at, cause ? 'released' : 'expired')], events: cause ? [{ kind: 'rework', at: iso(-at * minute), ...causes[cause] }] : [] });
const day: Cause[] = ['product review', 'product review', 'product review', 'product review', 'product review', 'product review', 'product review', 'product review', 'product review',
  'base moved', 'base moved', 'base moved', 'base moved', 'base moved', 'review'];
const earlier: Cause[] = ['product review', 'product review', 'product review', 'product review', 'base moved', 'base moved', 'base moved', 'review', 'review', 'review', 'lead'];
const histories: FlowItem[] = [
  ...Array.from({ length: 18 }, (_, i) => mergedItem(i, 12 * (i + 1))),
  ...day.map((cause, i) => endedItem(i, 12 * (i + 1) + 5, cause)),
  ...Array.from({ length: 4 }, (_, i) => endedItem(20 + i, 12 * i + 8)),
  mergedItem(30, 400), ...earlier.map((cause, i) => endedItem(40 + i, 400 + 12 * (i + 1), cause)),
];
/** The report GET /api/flow answers for these histories, as the server computes it for each window. */
const report = (items: FlowItem[]) => {
  const windows = Object.fromEntries(Object.entries(flowWindows).map(([name, hours]) => [name, flowNumbers(items, hours, NOW)]));
  return { ...windows, attention: flowAttention(windows['24h']), asOf: iso(-30_000), ageSeconds: 30 };
};
const failing = report(histories);
// A quiet day: every attempt merged on its first pass, so both windows clear the target and nothing was sent back.
const met = report(Array.from({ length: 5 }, (_, i) => mergedItem(100 + i, 20 * (i + 1))));

const goal = 'Cut rework at the source';
const target = 'Shows the owner and Lead what drives the remaining merge-trial rework so they can fix root causes and keep first-pass yield above 70%.';

/** The rendered colours of the verdict's dot and of the figures, beside two design tokens resolved on the same node. */
const colours = (outcome: Locator, tokens: string[]) => outcome.evaluate((node, tokens) => {
  const resolved = (name: string) => { const probe = document.createElement('span'); probe.style.color = `var(${name})`; node.append(probe); const colour = getComputedStyle(probe).color; probe.remove(); return colour; };
  return { verdict: getComputedStyle(node.querySelector('[data-status-badge] .badge-dot')!).backgroundColor, figures: getComputedStyle(node.querySelector('[data-figures]')!).color,
    tokens: Object.fromEntries(tokens.map(name => [name, resolved(name)])) };
}, tokens);

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — GY-5538: a goal whose outcome names first-pass yield reads its measure, unit and target with its verdict set apart, and lists what sent work back, at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    // The goal's anchor, as Delegate goal filed it: titled as the goal, carrying the outcome as its why, merged two hours ago.
    const anchor = { ...realDeliveredWork()[0]!, id: '00000000-0000-4000-9600-000000000001', key: 'GY-9601', title: goal, goal, why: target, updatedAt: iso(-2 * 60 * minute) };
    const items = [...boardWork(), anchor, ...boardWork().filter(w => w.stage !== 'done').slice(0, 2).map(w => ({ ...w, goal }))];
    const counts = dashboardCounts(items as never[], NOW, new Date(NOW).setHours(0, 0, 0, 0));
    let answering = failing;
    await openSignedIn(page, { board: true, hash: '#goals', routes: { flow: () => answering }, onRoute: (route, path, url, fallback) => {
      if (path === 'work-snapshot') return route.fulfill({ json: { work: url.searchParams.has('view') ? items : items.filter(w => w.stage !== 'done'), counts, now: iso(0), jobs: [] } });
      if (path === 'work/GY-9601') return route.fulfill({ json: anchor });
      return fallback();
    } });
    const facts = page.getByRole('region', { name: 'Milestone', exact: true });
    const outcome = facts.locator('[data-fact="outcome"]'), verdict = outcome.locator('[data-status-badge]'), figures = outcome.locator('[data-figures]');
    const sentBack = facts.locator('[data-fact="sent-back"]');
    const open = async () => {
      await page.locator(`.goal-row[data-goal="${goal}"]`).click();
      await expect(page.locator('main.main h1')).toHaveText(goal, { timeout: 15_000 });
    };

    // Failing: the measure, its unit and the target are named, and the verdict stands apart in the failing colour.
    await open();
    await expect(figures).toHaveText('First-pass yield 48.6% over 6 h · 38.8% over 24 h · target 70%');
    await expect(verdict).toHaveText('Failing');
    await expect(verdict).toHaveAttribute('data-status-badge', 'blocked');
    const red = await colours(outcome, ['--blocked', '--text']);
    expect(red.verdict, 'the Failing verdict wears the dashboard\'s failing colour token').toBe(red.tokens['--blocked']);
    expect(red.figures, 'the figures read as body text, apart from the verdict').toBe(red.tokens['--text']);
    // Under it, what sent work back in each window, largest first, each with its count.
    await expect(sentBack.locator('[data-window="6h"]')).toHaveText('6 h: Product review 9 · Base moved 5 · Review 1');
    await expect(sentBack.locator('[data-window="24h"]')).toHaveText('24 h: Product review 13 · Base moved 8 · Review 4 · Lead 1');
    await expect(sentBack).not.toContainText('No rework');
    await noSideScroll(page, `the failing goal page at ${viewport.width}`);

    // Met: a day that clears the target in both windows, with nothing sent back.
    answering = met;
    await page.getByRole('button', { name: '← All milestones' }).click();
    await open();
    await expect(figures).toHaveText('First-pass yield 100% over 6 h · 100% over 24 h · target 70%');
    await expect(verdict).toHaveText('Met');
    await expect(verdict).toHaveAttribute('data-status-badge', 'shipped');
    const green = await colours(outcome, ['--shipped', '--text']);
    expect(green.verdict, 'the Met verdict wears the dashboard\'s success colour token').toBe(green.tokens['--shipped']);
    expect(green.figures).toBe(green.tokens['--text']);
    await expect(sentBack).toHaveText('No rework');
    await noSideScroll(page, `the met goal page at ${viewport.width}`);
  });
}
