import { test, expect, type Locator } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { firstDashboardLoad, signIn, openLivePlane, openPlace, signInWithLink } from './signed-in';
import { serveXterm } from './xterm';
import { openSetting } from './settings-row';

test('e2e:lead-conversation-above-fold', async ({ browser }, info) => {
  test.setTimeout(900_000);
  const site = await temporaryDirectory('lead-viewport');
  await symlink(process.env.MAINWORKS_BROWSER_DIST!, join(site, 'dist'));
  const child = fork(resolve('tests/helpers/lead-viewport-server.ts'), [site], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const ready = once(child, 'message');
  const failed = once(child, 'exit').then(([code]) => { throw new Error(`Workload server exited: ${code}`); });
  let context: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  try {
    const [{ url }] = await Promise.race([ready, failed]) as [{ url: string }];
    const doneCount = Math.max(0, Number(process.env.LEAD_VIEWPORT_DONE_COUNT ?? 4000));
    // GY-5616: the workload's settled deliveries are read by naming the view; the snapshot with no view holds the open items alone.
    const snapshot = await fetch(`${url}/api/work-snapshot?view=bounded`, { headers: { Authorization: 'Bearer viewport-owner' } }).then(response => response.json());
    expect(snapshot.work.filter((item: { stage: string }) => item.stage === 'done')).toHaveLength(doneCount);
    expect(snapshot.work).toHaveLength(30 + doneCount);
    // GY-5134: BROWSER_BURST_LATE_LOAD_MS holds sign-in's first snapshot past expect's 5 s, as a loaded trial host does.
    const late = Number(process.env.BROWSER_BURST_LATE_LOAD_MS ?? 0);
    // GY-5290: LEAD_VIEWPORT_TEARDOWN_STALL_MS holds one status read in flight at each width's teardown, as a stalled route fetch on a loaded host does.
    const stall = Number(process.env.LEAD_VIEWPORT_TEARDOWN_STALL_MS ?? 0);
    context = await browser.newContext();
    for (const width of [1280, 390]) {
      const page = await context.newPage();
      let failRead = false, delayed = false, holdStatus: (() => void) | undefined;
      await page.setViewportSize({ width, height: 800 });
      await serveXterm(page);
      await page.routeWebSocket(/\/api\/terminal/, socket => socket.send(JSON.stringify({ type: 'hello', mode: 'control', session: { state: 'working', since: new Date().toISOString(), pane: '1' } })));
      await page.route('**/api/**', async route => {
        const requestUrl = new URL(route.request().url());
        const path = requestUrl.pathname;
        if (late && !delayed && path.endsWith('/work-snapshot') && !requestUrl.searchParams.has('view') && !requestUrl.searchParams.has('since')) {
          delayed = true;
          console.log(`lead-conversation-above-fold: late load ${late} ms (${width}px)`);
          await new Promise(resolve => setTimeout(resolve, late));
        }
        if (path.endsWith('/work-snapshot') && failRead) return route.fulfill({ status: 503, json: { error: 'Read unavailable' } });
        if (path.endsWith('/status')) {
          if (holdStatus) { const held = holdStatus; holdStatus = undefined; held(); await new Promise(resolve => setTimeout(resolve, stall)); }
          const response = await route.fetch();
          return route.fulfill({ response, json: { ...await response.json(), caretaker: { checkedAt: new Date().toISOString(), faults: [{ summary: 'Release check needs repair', view: 'lead' }] } } });
        }
        return route.continue();
      });
      await page.goto(`${url}/?sign-in#lead`);
      // The Lead page renders once sign-in's first snapshot and board are answered; on a loaded host that alone outlasts the 5 s locator window (GY-5134).
      const loaded = firstDashboardLoad(page);
      await signIn(page, null, 'viewport-owner');
      await loaded;
      await expect(page.locator('#lead-message')).toBeVisible();
      failRead = true;
      await expect(page.locator('.caretaker-pill')).toContainText(/Reconnecting|Offline/, { timeout: 15_000 });
      const aboveFold = async (locator: Locator) => {
        await expect(locator).toBeVisible();
        const box = await locator.boundingBox();
        expect(box!.y).toBeGreaterThanOrEqual(0);
        expect(box!.y + box!.height).toBeLessThanOrEqual(800);
      };
      await aboveFold(page.locator('#lead-message'));
      const reply = page.locator('.lead-feed').getByText('Messaged the builder of “Viewport task 1”', { exact: true });
      await aboveFold(reply);
      const feedBox = (await page.locator('.lead-feed').boundingBox())!;
      const replyBox = (await reply.boundingBox())!;
      expect(replyBox.y, 'latest reply is not clipped by the feed').toBeGreaterThanOrEqual(feedBox.y);
      expect(replyBox.y + replyBox.height).toBeLessThanOrEqual(feedBox.y + feedBox.height);
      for (const [selector, label, count] of [['[data-not-moving]', 'Not moving', 25], ['[data-held]', 'Held', 5]] as const) {
        const section = page.locator(selector);
        const summary = section.locator('summary');
        await expect(summary).toHaveText(`${label} (${count})`);
        await aboveFold(summary);
        expect((await section.boundingBox())!.height).toBeLessThan(55);
        await expect(section.locator('li').first()).toBeHidden();
        await summary.click();
        await expect(section.locator('li')).toHaveCount(count);
        await expect(section.locator('li').first()).toBeVisible();
        await summary.click();
        await expect(section.locator('li').first()).toBeHidden();
      }
      await page.screenshot({ path: info.outputPath(`lead-conversation-${width}.png`) });
      for (const place of ['overview', 'work', 'milestones', 'delivery', 'lead', 'settings']) {
        await openPlace(page, place[0]!.toUpperCase() + place.slice(1));
        await expect(page.locator(`[data-nav="${place}"]`)).toHaveAttribute('aria-current', 'page');
        await expect(page.locator('.main-top-bar .caretaker-pill')).toHaveCount(1);
        await aboveFold(page.locator('.main-top-bar .caretaker-pill'));
        expect((await page.locator('.caretaker-pill').boundingBox())!.width).toBeLessThan(width);
        await expect(page.locator('.caretaker-pill')).toContainText('1 fault');
        await expect(page.locator('.connection')).toHaveCount(0);
        const notices = page.locator('.notice:visible, .stall-alarm:visible');
        expect(await notices.count(), `${place} at ${width}px: ${(await notices.allTextContents()).join(' | ')}`).toBeLessThanOrEqual(1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      }
      failRead = false;
      await expect(page.locator('.caretaker-pill')).not.toContainText(/Reconnecting|Offline/, { timeout: 15_000 });

      if (stall) {
        const held = new Promise<void>(resolve => { holdStatus = resolve; });
        await page.evaluate(() => { void fetch('/api/status').catch(() => {}); });
        await held;
        console.log(`lead-conversation-above-fold: stalled status read ${stall} ms (${width}px)`);
      }
      // GY-5290: a waiting unrouteAll has no timeout: one stalled route handler in flight held the old teardown until the 900 s test timeout.
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await page.close();
    }
  } finally {
    for (const page of context?.pages() ?? []) await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context?.close().catch(() => {});
    if (child.exitCode === null) { const ended = once(child, 'exit'); child.send('stop'); await ended; }
    await rm(site, { recursive: true, force: true });
  }
});


test('e2e:lead-conversation-above-fold — failed history read stays in the header across navigation', async ({ page, context }) => {
  const plane = await openLivePlane(context, 'lead-viewport-history');
  let failHistory = false, historyFailed = false, refuseHistory = false;
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await serveXterm(page);
    await page.routeWebSocket(/\/api\/terminal/, socket => socket.send(JSON.stringify({ type: 'hello', mode: 'control', session: { state: 'working', pane: '1' } })));
    await page.route('**/api/work-snapshot**', route => {
      if (refuseHistory && new URL(route.request().url()).searchParams.get('view') === 'closed') return route.fulfill({ status: 403, json: { error: 'History permission denied' } });
      if (failHistory && (historyFailed || new URL(route.request().url()).searchParams.get('view') === 'closed')) {
        historyFailed = true;
        return route.fulfill({ status: 503, json: { error: 'History unavailable' } });
      }
      return route.fallback();
    });
    await signInWithLink(page, plane.url, 'fleet');
    await expect(page.getByText(/No role is configured yet, so/)).toBeVisible();
    failHistory = true;
    const failedHistory = page.waitForResponse(response => response.url().includes('view=closed') && response.status() === 503);
    await page.locator('[data-nav="lead"]').click();
    await failedHistory;
    await expect(page.locator('.caretaker-pill')).toContainText('Reconnecting');
    await page.locator('[data-nav="settings"]').click();
    await openSetting(page, 'fleet');
    await expect(page.getByText(/No role is configured yet, so/)).toBeVisible();
    expect(await page.locator('.notice:visible, .stall-alarm:visible').allTextContents()).toHaveLength(1);
    await page.locator('[data-nav="lead"]').click();
    const recoveredHistory = page.waitForResponse(response => response.url().includes('view=closed') && response.ok());
    failHistory = false;
    await recoveredHistory;
    await expect(page.locator('.caretaker-pill')).not.toContainText('Reconnecting', { timeout: 15_000 });
    await page.locator('[data-nav="settings"]').click();
    refuseHistory = true;
    await page.locator('[data-nav="lead"]').click();
    await expect(page.getByRole('alert')).toHaveText('History permission denied');
    await expect(page.locator('.caretaker-pill')).not.toContainText('Reconnecting');
  } finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await plane.close(); }
});
