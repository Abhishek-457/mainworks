import { test, expect, type Page } from '@playwright/test';
import { fleetView } from '../../src/model/registry';
import { NOW, boardWork, realDeliveredWork } from '../ui-board';
import { dashboardWork } from '../../src/store/dashboard-snapshot';
import { dashboardCounts } from '../../src/model/dashboard-snapshot';
import { goalName } from '../../src/model/project-memory';
import { answered, installApiFixture, signIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { registry, costs, delivery } from './seed';

// GY-5348: every work snapshot the owner's pages read stays within a per-item budget, and the first
// load of Overview and Goals carries no done item. The seed's board plus 600 deliveries under a goal
// with open items, served as the control plane serves them: the default read is the open items in
// their board fields (dashboardWork) with counts over every item; view=closed is the done items,
// narrowed by after= and goal= as the server narrows them.
const perItemBytes = 8_192, envelopeBytes = 16_384;
test('e2e:pages-seeded-review — GY-5348: Overview, Goals, Work, Lead and Map read work snapshots within a per-item budget, and Overview and Goals read no done item', async ({ page }) => {
  test.setTimeout(180_000);
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await serveXterm(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const template = realDeliveredWork()[0];
  const board = boardWork().map((w, n) => w.stage === 'done' ? w : { ...w, goal: n % 2 ? 'Ship checkout' : 'Calm orders' });
  const crowd = Array.from({ length: 600 }, (_, n) => ({ ...template, id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`, key: `GY-${2000 + n}`, title: `Delivered change ${n}`, goal: n % 2 ? 'Ship checkout' : 'Calm orders' }));
  const all = [...board, ...crowd];
  const counts = dashboardCounts(all, NOW, new Date(NOW).setHours(0, 0, 0, 0));
  let current = 'work';
  const reads: { page: string; query: string; bytes: number; items: number; done: number }[] = [];
  // GY-5480: a read is filed under the page open when its response arrived, and each recording is held to its end before the next
  // page opens: reading the body back (response.text, a round trip to the browser) can land after the page went idle, the condition
  // the loop waits on, which filed the read under the next page or after the last page's check.
  const recordings = new Set<Promise<void>>();
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.pathname !== '/api/work-snapshot') return;
    const at = current;
    const recorded = (async () => {
      // Proof seam (GY-5480): under PAGES_SEEDED_REVIEW_BODY_AFTER_IDLE the body is read back only once the page went idle.
      if (process.env.PAGES_SEEDED_REVIEW_BODY_AFTER_IDLE) { await page.waitForLoadState('networkidle'); console.log("pages-seeded-review: a snapshot's body was read back after its page went idle"); }
      const text = await response.text().catch(() => ''), body = JSON.parse(text || '{}') as { work?: { stage: string }[] };
      reads.push({ page: at, query: url.search, bytes: Buffer.byteLength(text), items: body.work?.length ?? 0, done: body.work?.filter(w => w.stage === 'done').length ?? 0 });
    })();
    recordings.add(recorded);
  });
  await installApiFixture(page, { board: true, status: { project: { delivery } }, routes: { 'agent-registry': fleetView(registry, NOW), costs }, onRoute: (route, path, url, fallback) => {
    if (path !== 'work-snapshot') return fallback();
    const view = url.searchParams.get('view'), after = url.searchParams.get('after'), goal = url.searchParams.get('goal');
    const work = view === 'closed'
      ? all.filter(w => w.stage === 'done' && (!after || Date.parse(w.delivery?.mergedAt ?? w.updatedAt) >= Date.parse(after)) && (!goal || (!!w.goal && goalName(w.goal) === goal)))
      : all.filter(w => w.stage !== 'done').map(w => dashboardWork(w));
    return route.fulfill({ json: { work, counts, now: new Date(NOW).toISOString(), cursor: new Date(NOW).toISOString(), jobs: [], view: view ?? 'dashboard' } });
  } });
  const landmarks: Record<string, () => ReturnType<Page['locator']>> = {
    home: () => page.getByRole('region', { name: 'Changes by state' }),
    goals: () => page.locator('.goal-row[data-goal="Ship checkout"]'),
    work: () => page.getByRole('heading', { name: 'Work', level: 1 }),
    lead: () => page.locator('#lead-message'),
    // This fixture serves no map, so the Map's fact line is empty once its reply lands: the heading is what stays.
    map: () => page.getByRole('heading', { name: 'Map', level: 1 }),
  };
  // Each page's first load: the dashboard opened at its address, signed in afresh.
  for (const [id, landmark] of Object.entries(landmarks)) {
    if (page.url().startsWith('http')) { await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); }); await page.goto('about:blank'); }
    current = id;
    // Proof seam (GY-5713): under PAGES_SEEDED_REVIEW_CPU_STARVED the browser runs the Lead page at a sixtieth of its speed, as on a loaded host.
    if (process.env.PAGES_SEEDED_REVIEW_CPU_STARVED && id === 'lead') {
      await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 60 });
      console.log('pages-seeded-review: the Lead page ran at a sixtieth of its speed');
    }
    // GY-5713: Lead reads its history only after its snapshot rendered; on a loaded host that gap outlasts network idle, so the spec waits for the read itself.
    const history = id === 'lead' ? answered(page, 'work-snapshot', query => query.get('view') === 'closed') : null;
    await signIn(page, `#${id}`);
    await expect(landmark(), `${id} shows`).toBeVisible({ timeout: 15_000 });
    // The page's own reads, answered and each recorded, before the next page opens.
    await history;
    await page.waitForLoadState('networkidle');
    await Promise.all([...recordings]);
  }
  expect(new Set(reads.map(read => read.page)), 'every page read the snapshot on its first load').toEqual(new Set(Object.keys(landmarks)));
  for (const read of reads) {
    const budget = envelopeBytes + perItemBytes * read.items;
    expect(read.bytes, `${read.page} ${read.query || 'snapshot'}: ${read.bytes} bytes for ${read.items} items, over ${perItemBytes} bytes an item`).toBeLessThanOrEqual(budget);
    if (read.page === 'home' || read.page === 'goals') expect(read.done, `${read.page} ${read.query || 'snapshot'} carried done items on its first load`).toBe(0);
  }
  expect(reads.filter(read => read.page === 'lead' && read.done > 0).length, 'Lead still reads its history').toBeGreaterThan(0);
});
