import { test, expect, type Page } from '@playwright/test';
import { flowAttention, flowNumbers, flowWindows, type FlowItem } from '../src/flow-numbers';
import { openSignedIn } from './signed-in';

// GY-3624: the Work page's header shows merges an hour; the flow line under it shows attempts an hour and first-pass yield, and its
// fold opens each station's median and slowest-tenth wait and the rework causes; a station whose
// slowest tenth passes an hour is one warning line naming it and its oldest item.
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const attempt = (claimed: number, ended: number) => ({ claimedAt: at(claimed), endedAt: at(ended), end: 'submitted' });
const seeded: FlowItem[] = [
  ...[30, 60, 90].map((merged, index) => ({ key: `GY-${index + 1}`, title: `Change ${index + 1}`, stage: 'done', stageEnteredAt: at(merged), mergedAt: at(merged),
    attempts: [attempt(merged + 60, merged + 30)], events: [{ kind: 'submit', at: at(merged + 30), stage: 'review' }, { kind: 'submit', at: at(merged + 20), stage: 'merge' }] })),
  { key: 'GY-4', title: 'Sent back', stage: 'ready', stageEnteredAt: at(100), mergedAt: null, attempts: [attempt(200, 150)],
    events: [{ kind: 'rework', at: at(100), reason: "GY-4: the merge writer's trial of candidate b failed: trial failed", binding: 'b:merge-writer-trial-failed' }] },
  { key: 'GY-5', title: 'Waiting in review', stage: 'review', stageEnteredAt: at(120), mergedAt: null, attempts: [attempt(180, 120)], events: [] },
];
const now = Date.now();
// GY-5574: the dispatcher's Lead load readings: four in the last 6 hours, one 20 hours ago, on 16 cores.
const leadLoad = [[20 * 60, 30], [300, 4], [180, 9], [120, 6], [60, 18]].map(([minutes, load]) => ({ at: at(minutes), load, cores: 16 }));
const windows = Object.fromEntries(Object.entries(flowWindows).map(([name, hours]) => [name, flowNumbers(seeded, hours, now, [], leadLoad)]));
const flow = { ...windows, attention: flowAttention(windows['24h'] as ReturnType<typeof flowNumbers>), asOf: new Date(now - 12_000).toISOString(), ageSeconds: 12 };
const work = seeded.map(item => ({ dependencies: [], scenarioRequirements: [], id: `fixture-${item.key}`, key: item.key, title: item.title, description: item.key, type: 'feature', priority: 2,
  stage: item.stage, stageEnteredAt: item.stageEnteredAt, ready: true, policy: { review: true, checks: ['test'] }, policyRevision: 1, revision: 1, violations: [], workspaces: [], criteria: [], evidence: [], gates: [], sessions: [],
  ...(item.mergedAt ? { delivery: { mergedAt: item.mergedAt, mergeSha: 'a'.repeat(40), authorizationRevision: 1 } } : {}) }));

async function serve(page: Page, hash = '#work', flowRoute: () => unknown = () => flow) {
  await openSignedIn(page, { hash,
    work, now: () => new Date().toISOString(), routes: { flow: flowRoute },
    status: { actor: { id: 'operator', role: 'admin', sessionKind: 'human' }, live: { commit: 'c'.repeat(40), waiting: [] }, checksRunning: 0,
      pipelineTime: { merged24h: 0, median: null, p90: null, samples: 0, lastMergeAt: null, oldest: null } },
  });
  await expect(page.getByRole('heading', { name: hash === '#lead' ? 'Lead' : 'Work', exact: true, level: 1 })).toBeVisible();
}
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const width of [390, 1280]) {
  test(`e2e:flow-numbers-shown — at ${width}px the header shows merges and attempts an hour and 75% first pass, the review wait and the slow-station line`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await serve(page);
    await expect(page.locator('[data-work-header]')).toContainText('0.5 merges/hour (6h)');
    await expect(page.locator('[data-flow-attempts]')).toHaveText('0.2 changes started an hour');
    await expect(page.locator('[data-flow-yield]')).toHaveText('75% passed first try');
    await expect(page.locator('[data-flow-age]')).toHaveText('as of 12 s ago');
    await expect(page.locator('[data-flow-attention]')).toHaveText('Review is slow: the slowest tenth waited 2 h over the last 24 hours. Oldest: GY-5 Waiting in review, 2 h.');
    await page.getByText('Flow details', { exact: true }).click();
    const review = page.locator('[data-station="review"]');
    await expect(review).toBeVisible();
    await expect(review.locator('td').nth(1)).toHaveText('2 h');
    await expect(review.locator('td').nth(2)).toHaveText('GY-5 · 2 h');
    // Every wait keeps its label at either width: the table's header at 1280 px, each value's own at 390 px.
    const label = await review.locator('td').nth(1).evaluate(cell => getComputedStyle(cell, '::before').content);
    if (width < 650) expect(label).toBe('"Slowest tenth"');
    else await expect(page.getByRole('columnheader', { name: 'Slowest tenth' })).toBeVisible();
    await expect(page.locator('[data-cause="merge trial"] td')).toHaveText('1');
    expect(await noSideScroll(page)).toBe(true);
  });
}

for (const width of [390, 1280]) {
  test(`e2e:flow-numbers-shown — at ${width}px the Lead page shows the Lead machine's median and peak load against its cores over 6 and 24 hours`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await serve(page, '#lead');
    await expect(page.locator('[data-lead-load]')).toHaveText('Lead machine load: median 6, peak 18 on 16 cores over 6 hours; median 9, peak 30 on 16 cores over 24 hours.');
    expect(await noSideScroll(page)).toBe(true);
  });
}

// GY-5596: the fixture's merges are no fixes, so the Lead page shows no split; two fixes merged while it is open
// (a diagnostic failure on main and a hotfix) show on its next read, split by source for 6 and 24 hours.
const fixed: FlowItem[] = [...seeded,
  { key: 'GY-6', title: 'Diagnostic failure on main: test:tests/x.test.ts', stage: 'done', stageEnteredAt: at(10), mergedAt: at(10), reactive: true, source: 'diagnostic failure', attempts: [], events: [] },
  { key: 'GY-7', title: 'Hotfix: checkout answers 500', stage: 'done', stageEnteredAt: at(8 * 60), mergedAt: at(8 * 60), reactive: true, source: 'main red or hotfix', attempts: [], events: [] }];
const afterFixes = { ...flow, ...Object.fromEntries(Object.entries(flowWindows).map(([name, hours]) => [name, flowNumbers(fixed, hours, now, [], leadLoad)])) };
for (const width of [390, 1280]) {
  test(`e2e:flow-numbers-shown — at ${width}px the Lead page shows no split until fixes merge, then the fixes merged by source on its next read`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    let current: unknown = flow;
    await serve(page, '#lead', () => current);
    await expect(page.locator('[data-lead-load]')).toBeVisible();
    await expect(page.locator('[data-reactive-split]')).toHaveCount(0);
    current = afterFixes;
    await expect(page.locator('[data-reactive-split]')).toHaveText('Fixes merged: 1 in 6 hours (diagnostic failure 1); 2 in 24 hours (diagnostic failure 1, main red or hotfix 1).', { timeout: 30_000 });
    expect(await noSideScroll(page)).toBe(true);
  });
}
