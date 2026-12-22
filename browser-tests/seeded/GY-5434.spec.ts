import { test, expect } from '@playwright/test';
import { boardFromStatus } from '../../src/model/board';
import { overviewBottleneck } from '../../src/model/overview-bottleneck';
import { NOW, boardStatus, boardWork } from '../ui-board';
import { dashboardCounts } from '../../src/model/dashboard-snapshot';
import { checkBuilderList } from '../builder-ui-preflight';
import { openSignedIn } from '../signed-in';
import { iso, minute } from './seed';

// GY-5434 AC-3: the Overview never shows 'Work blocked' for an item with no blocker and no hold. An unleased item whose head the trial
// refused and which is already returned for rework (as GY-5356 on 12-08, shown 'Work blocked · 2h 35m') waits only for a Builder:
// no banner, a row under Queued reading 'Waiting for a Builder', and above the rows the same account refusals lead status's
// Builders line names, as /api/status serves them from the loop's record. Twenty-five such items prove the list and the line together.
const returnedTitle = 'Rename Goals to Milestones';
const buildersWait = 'claude-a, claude-b: login in use on build-host, not lent to build machines; agy-a (agy runs on Lead only); build-host load 24 on 24 cores';
const returnedWork = (n: number, title: string) => {
  const template = boardWork().find(item => item.key === 'GY-13')!, head = 'c'.repeat(40), base = 'b'.repeat(40);
  return { ...template, id: `00000000-0000-4000-8000-${String(500 + n).padStart(12, '0')}`, key: `GY-${500 + n}`, title, description: `${title}.`, stage: 'build', stageEnteredAt: iso(-(155 + n) * minute), updatedAt: iso(-(155 + n) * minute),
    ready: true, epoch: 2, lease: null, sessions: [], blocker: null, hold: false, reworkRequested: true, candidate: { sha: head, baseSha: base, pr: 500 + n, branch: `mainworks/gy-${500 + n}-1`, author: 'worker', createdAt: iso(-4 * 60 * minute) }, submission: { epoch: 1, pr: 500 + n },
    mergeLedger: { key: `GY-${500 + n}`, state: 'refused', head, baseTip: base, mergeSha: null, risk: 'normal', intentAt: iso(-3 * 60 * minute), pushedAt: null, observedTip: null, refusal: { kind: 'merge', cause: 'trial-failed', reason: 'unit test failed' }, events: 2 },
    gates: ['ready', 'build', 'review', 'test', 'acceptance', 'merge'].map(name => ({ name, passed: name !== 'build', reasons: name === 'build' ? ['Worker has not submitted implementation for this attempt'] : [] })) };
};
const waitingWork = () => [returnedWork(0, returnedTitle), ...Array.from({ length: 24 }, (_, n) => returnedWork(n + 1, `Returned change ${n + 1}`))];

for (const width of [1440, 1280, 390]) {
  test(`e2e:pages-seeded-review — GY-5434: an item returned for rework reads Waiting for a Builder with the Builders line's refusals, never Work blocked, at ${width} px`, async ({ page }) => {
    await page.clock.setFixedTime(new Date(NOW));
    await page.setViewportSize({ width, height: 900 });
    const work = waitingWork(), snapshot = () => ({ work, jobs: [], now: iso(0), counts: dashboardCounts(work, NOW, new Date(NOW).setHours(0, 0, 0, 0)) });
    // The bottleneck is the server's own derivation over the seeded board, as /api/status serves it; the wait is the loop's record.
    const status = () => { const base = { ...boardStatus('admin'), buildersWait }; return { ...base, bottleneck: overviewBottleneck(base as never, work, NOW) }; };
    await openSignedIn(page, { board: true, hash: '#overview', status, routes: { board: boardFromStatus(work, NOW, boardStatus('admin')) },
      onRoute: (route, path, url, fallback) => path === 'work-snapshot' && !url.searchParams.has('view') ? route.fulfill({ json: snapshot() }) : fallback() });
    const stations = page.getByRole('region', { name: 'Changes by state' });
    await expect(stations, `home shows its stations at ${width} px`).toBeVisible({ timeout: 15_000 });
    await expect(stations.getByRole('button', { name: /Queued/ }), 'every returned item lists under Queued').toContainText(/25 Queued/);
    await expect(stations.getByRole('button', { name: /Held/ }), 'nothing is held: the returned items have no blocker and no hold').toContainText(/0 Held/);
    await expect(page.locator('[data-overview-alert]'), `no Work blocked banner for items with no blocker and no hold at ${width} px`).toHaveCount(0);
    await stations.getByRole('button', { name: /Queued/ }).click();
    const details = page.getByRole('region', { name: 'Details', exact: true });
    await expect(details.locator('[data-builders-wait]')).toHaveText(`No new Builder can start: ${buildersWait}`);
    const row = details.locator('.overview-items .overview-row', { hasText: returnedTitle });
    await expect(row.locator('span').last(), 'the row names what it waits for and its age, nothing else').toHaveText('Waiting for a Builder · 2h 35m ›');
    await checkBuilderList(details, '.overview-items > li', 25);
    const text = await page.locator('main').innerText();
    expect(text, `the Overview never says Work blocked at ${width} px`).not.toContain('Work blocked');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `the Overview never scrolls sideways at ${width} px`).toBeLessThanOrEqual(0);
    const waitBox = (await details.locator('[data-builders-wait]').boundingBox())!;
    expect(waitBox.x, 'the Builders wait starts on screen').toBeGreaterThanOrEqual(0);
    expect(waitBox.x + waitBox.width, 'the Builders wait ends on screen').toBeLessThanOrEqual(width + 0.5);
  });
}
