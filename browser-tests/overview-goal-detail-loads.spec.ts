import { randomUUID } from 'node:crypto';
import { test, expect, type Route } from '@playwright/test';
import { openLivePlane, signIn } from './signed-in';
import { lifecycle } from '../tests/helpers/work-lifecycle';
import { itemObservation } from '../tests/helpers/observation-fixture';
import { deliverThroughLedger } from '../tests/helpers/ledger-delivery';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { insertInto, sha, stamp } from '../tests/helpers/locked-read-bench';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy';
import type { Principal, Work } from '../src/model';

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'builder', role: 'worker' };
const goal = 'Architecture world';

test('e2e:overview-goal-detail-loads — opening a goal lists open items within 2 s with no closed-work fetch, and Awaiting release settles within 15 s under 5,000 closed items and live merges', async ({ page, context }) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(15_000);
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

  const plane = await openLivePlane(context, 'overview-goal-detail-loads', {
    principals: [{ ...operator, token: 'test-human-operator' }],
  });
  const root = await temporaryDirectory('overview-goal-detail-loads');
  let mergeTimer: ReturnType<typeof setInterval> | null = null;
  let pendingRoutes: Route[] = [];

  try {
    // Create one real delivered item through the real lifecycle, then scale to 5,000 closed items in Postgres.
    const head = sha(1, 'a'), base = sha(1, 'b');
    const template = await lifecycle(plane.engine, operator, {
      type: 'chore', title: 'Delivered architecture change 0', goal,
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }],
    }, { claim: worker, workspace: { path: await temporaryDirectory('seed-0', root) }, submit: { pr: 1 } });
    const observed = await plane.engine.observe(template.id, template.revision, itemObservation(template, head, base, {
      files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED' }],
    }));
    const deliveredTemplate = await deliverThroughLedger(plane.engine, observed.id, sha(1, 'c'));

    const batch: Work[] = [];
    for (let n = 1; n < 5000; n++) {
      const at = stamp(n);
      const mergeSha = sha(n + 1, 'c');
      batch.push({
        ...deliveredTemplate,
        id: randomUUID(),
        key: `DONE-${n}`,
        title: `Delivered architecture change ${n}`,
        stageEnteredAt: at,
        updatedAt: at,
        delivery: { ...deliveredTemplate.delivery!, mergedAt: at, mergeSha },
      });
    }
    await insertInto(plane.store, batch);
    await plane.store.pool.query("SELECT setval(pg_get_serial_sequence('work_items','number'), 5100, false)");

    // Open items under the goal that Overview › Details must list immediately without fetching closed work.
    const openTitles = ['Map overview open task 1', 'Map overview open task 2', 'Map overview open task 3'];
    for (const title of openTitles) {
      await lifecycle(plane.engine, operator, {
        type: 'chore', title, goal,
        criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }],
      });
    }

    // Prepare real approved items ready to merge every few seconds while the browser is open.
    const mergeQueue: Work[] = [];
    for (let i = 0; i < 12; i++) {
      const mHead = sha(6000 + i, 'a'), mBase = sha(6000 + i, 'b');
      let item = await lifecycle(plane.engine, operator, {
        type: 'chore', title: `Live merge ${i + 1}`, goal: 'Release velocity',
        criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }],
      }, { claim: worker, workspace: { path: await temporaryDirectory(`merge-${i}`, root) }, submit: { pr: 6000 + i } });
      item = await plane.engine.observe(item.id, item.revision, itemObservation(item, mHead, mBase, {
        files: [], reviews: [{ reviewer: 'independent', sha: mHead, state: 'APPROVED' }],
      }));
      mergeQueue.push(item);
    }

    let nextMerge = 0;
    const mergeOne = async () => {
      if (nextMerge >= mergeQueue.length) return;
      const item = mergeQueue[nextMerge++]!;
      await deliverThroughLedger(plane.engine, item.id, sha(7000 + nextMerge, 'm'));
    };

    // Track full closed-work requests (view=closed without after=).
    let closedFetchMode: 'normal' | 'slow' | 'hang' = 'normal';
    let fullClosedRequests = 0;
    let lastDeliveredCount = 0;
    let releaseSlow: (() => void) | null = null;
    await page.route('**/api/work-snapshot*', async route => {
      const url = new URL(route.request().url());
      const isFullClosed = url.searchParams.get('view') === 'closed' && !url.searchParams.has('after');
      if (isFullClosed) {
        fullClosedRequests++;
        if (closedFetchMode === 'hang') {
          pendingRoutes.push(route);
          return;
        }
        if (closedFetchMode === 'slow') {
          // Hold until a real poll observes a higher delivered count (proving a merge arrived mid-flight), capped at 6 s.
          await new Promise<void>(resolve => {
            const cap = setTimeout(resolve, 6_000);
            releaseSlow = () => { clearTimeout(cap); resolve(); };
          });
          releaseSlow = null;
        }
      }
      const response = await route.fetch({ url: plane.url + url.pathname + url.search }).catch(() => null);
      if (!response) return route.abort('connectionrefused').catch(() => {});
      if (!url.searchParams.has('view')) {
        const body = await response.json().catch(() => null);
        const delivered = body?.counts?.delivered;
        if (typeof delivered === 'number') {
          if (delivered > lastDeliveredCount && releaseSlow) releaseSlow();
          lastDeliveredCount = Math.max(lastDeliveredCount, delivered);
        }
        if (body) return route.fulfill({ response, json: body }).catch(() => {});
      }
      await route.fulfill({ response }).catch(() => {});
    });

    await signIn(page, '#overview', 'test-human-operator');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
    await expect(page.locator(`[data-goal="${goal}"]`)).toBeVisible();

    // Start real merges arriving every 2.5 seconds (faster than the 5 s poll, so every poll sees delivered count grow).
    mergeTimer = setInterval(() => { void mergeOne().catch(() => {}); }, 2_500);

    // 1. Opening a goal under Overview › Details lists its open items within 2 seconds with no closed-work request.
    fullClosedRequests = 0;
    const goalStart = Date.now();
    await page.locator(`[data-goal="${goal}"]`).click();
    const details = page.getByRole('region', { name: 'Details', exact: true });
    for (const title of openTitles) {
      await expect(details).toContainText(title, { timeout: 2_000 });
    }
    expect(Date.now() - goalStart, 'goal detail lists open items within 2 seconds').toBeLessThan(2_000);
    await expect(details.locator('.overview-items > li')).toHaveCount(openTitles.length);
    await expect(page.getByRole('status').filter({ hasText: /Loading/ })).toHaveCount(0);
    expect(fullClosedRequests, 'opening a goal makes no closed-work request').toBe(0);

    // 2. Awaiting release with a 6.5 s closed-work read while merges arrive every 2.5 s:
    // must NOT restart on merge and must list its items within 15 seconds.
    closedFetchMode = 'slow';
    fullClosedRequests = 0;
    const slowStart = Date.now();
    await page.getByRole('button', { name: /^\d+ Awaiting release$/ }).click();
    await expect(details).toContainText('Delivered architecture change', { timeout: 15_000 });
    expect(Date.now() - slowStart, 'Awaiting release lists items within 15 seconds despite incoming merges').toBeLessThan(15_000);
    expect(fullClosedRequests, 'Awaiting release does not restart its fetch on incoming merges').toBe(1);
    await expect(page.getByRole('status').filter({ hasText: /Loading/ })).toHaveCount(0);

    // 3. Awaiting release when the closed-work read hangs: shows failure text within 15 seconds,
    // and no 'Loading…' status lasts longer than 15 seconds.
    await page.getByRole('region', { name: 'Details', exact: true }).getByRole('button', { name: 'Close', exact: true }).click(); // GY-5362: Close shuts the open list.
    closedFetchMode = 'hang';
    const hangStart = Date.now();
    await page.getByRole('button', { name: /^\d+ Awaiting release$/ }).click();
    // Its earlier rows stand; a read that never answers shows no loading line while it waits.
    await page.waitForTimeout(2_000);
    await expect(details).toContainText('Delivered architecture change');
    await expect(details).not.toHaveText(/(?:Verifying|Reading|Loading|Reconnecting)[^\n]*…/);
    await expect(details).toContainText('Could not load work.', { timeout: 15_000 });
    expect(Date.now() - hangStart, 'Awaiting release shows failure text within 15 seconds').toBeLessThan(15_000);
    await expect(page.getByRole('status').filter({ hasText: /Loading/ })).toHaveCount(0);

    // 4. Recovery: unhang and reopen Awaiting release against the real 5,000-item DB -> lists items within 15 seconds.
    for (const route of pendingRoutes.splice(0)) await route.abort('failed').catch(() => {});
    closedFetchMode = 'normal';
    await page.getByRole('region', { name: 'Details', exact: true }).getByRole('button', { name: 'Close', exact: true }).click(); // GY-5362: Close shuts the open list.
    const realStart = Date.now();
    await page.getByRole('button', { name: /^\d+ Awaiting release$/ }).click();
    await expect(details).toContainText('Delivered architecture change', { timeout: 15_000 });
    expect(Date.now() - realStart, 'real 5,000-item Awaiting release loads within 15 seconds').toBeLessThan(15_000);
    await expect(page.getByRole('status').filter({ hasText: /Loading/ })).toHaveCount(0);
  } finally {
    if (mergeTimer) clearInterval(mergeTimer);
    for (const route of pendingRoutes.splice(0)) await route.abort('failed').catch(() => {});
    await plane.close();
  }
});
