import { test, expect, type Page } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { seededPlane } from '../seeded-plane';
import { FIXTURE_TOKEN, answered, installApiFixture, signIn } from '../signed-in';
import { serveXterm } from '../xterm';
import { loadingLine } from './seed';
import { deliverThroughLedger } from '../../tests/helpers/ledger-delivery';
import { itemObservation } from '../../tests/helpers/observation-fixture';
import type { Principal, Work } from '../../src/model';
import type { DashboardCounts } from '../../src/model/dashboard-snapshot';

/**
 * GY-5616 AC-2: every page an owner opens downloads under 2 MB of /api data on its first load and still shows its done
 * work. The plane is the real control plane over the realistic seed at 2,000 done and 15 open items (src/e2e/realistic-seed.ts),
 * with one of the seeded builders taken through submission, an approved review, its proof and the merge writer's ledger
 * to delivery, the one way production delivers, so a done item carries the session its builder ended.
 */
const day = 86_400_000;
interface Read { path: string; bytes: number; body: () => Promise<any> }

test.describe('e2e:pages-seeded-review — GY-5616: every page downloads under 2 MB of /api data on its first load and shows its done work', () => {
  test.describe.configure({ mode: 'serial' });
  let plane: Awaited<ReturnType<typeof seededPlane>>;
  let delivered: Work;

  test.beforeAll(async () => {
    test.setTimeout(900_000);
    plane = await seededPlane({ done: 2_000, open: 15 });
    // The first builder still building submits, an independent reviewer approves, the producer records its proof, and the writer delivers it.
    const open = (await (await fetch(`${plane.url}/api/work-snapshot`, { headers: { authorization: `Bearer ${plane.token}` } })).json()).work as Work[];
    let item = open.find(work => work.stage === 'build' && work.sessions?.some(session => session.state === 'running'))!;
    const builder: Principal = { id: item.lease!.owner, role: 'worker' }, engine = plane.engine;
    const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
    const head = sha('gy-5616-head'), base = sha('seed-base');
    item = await engine.execute(builder, 'submit', item.id, { epoch: item.epoch, pr: 950_616 }, randomUUID());
    const observation = itemObservation(item, head, base, { reviews: [{ reviewer: 'shopfloor-reviewer-gy-5616', sha: head, state: 'APPROVED', submittedAt: new Date().toISOString() }] });
    item = await engine.observe(item.id, item.revision, observation);
    item = await engine.execute({ id: 'gy-5616-producer', role: 'producer', proofs: ['e2e:realistic-seed'] }, 'evidence', item.id, { proof: 'e2e:realistic-seed', sha: head, baseSha: base, policyRevision: item.policyRevision,
      result: 'pass', executed: 12, skipped: 0, exercise: { behaviour: 'the change under test', result: 'fail', executed: 1 } }, randomUUID());
    item = await engine.observe(item.id, item.revision, { ...observation, at: new Date().toISOString() });
    delivered = await deliverThroughLedger(engine, item.id, sha('gy-5616-merge'));
  });
  test.afterAll(async () => { await plane?.close(); });

  /** What the plane answers its owner, as the dashboard asks. */
  const api = async (path: string) => {
    const response = await fetch(`${plane.url}/api/${path}`, { headers: { authorization: `Bearer ${plane.token}`, 'X-Mainworks-View': 'dashboard', 'X-Mainworks-Day-Start': String(new Date().setHours(0, 0, 0, 0)) } });
    expect(response.status, `GET /api/${path}`).toBe(200);
    return response.json();
  };
  /** The done items settled since `after`, as the closed view returns them. */
  const closedSince = async (after: string) => (await api(`work-snapshot?view=closed&after=${encodeURIComponent(after)}`)).work as Work[];

  /** A page's first load, as a person opens it: signed in afresh at its address and read until its first reads have all answered. */
  const firstLoad = async (page: Page, id: string, landmark: () => ReturnType<Page['locator']>) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await serveXterm(page);
    const reads: Read[] = [], recorded = new Set<Promise<void>>();
    const onResponse = (response: any) => {
      const url = new URL(response.url());
      if (!url.pathname.startsWith('/api/')) return;
      let answer!: (body: any) => void;
      const body = new Promise<any>(done => { answer = done; });
      const read = { path: url.pathname + url.search, bytes: 0, body: () => body };
      reads.push(read);
      recorded.add(response.body().then((buffer: Buffer) => { read.bytes = buffer.length; answer(JSON.parse(buffer.toString('utf8'))); }, () => answer(null)));
    };
    page.on('response', onResponse);
    // The signed-in fixture, with every read answered by the real plane under its owner's token.
    await installApiFixture(page, { onRoute: (route, path, url) => plane.serve(route, path, url.search) });
    // GY-5713: Map and Workers read their done items only after their snapshot rendered, which on a loaded host outlasts network idle.
    const history = id === 'map' || id === 'workers' ? answered(page, 'work-snapshot', query => query.get('view') === 'closed') : null;
    await signIn(page, `#${id}`, FIXTURE_TOKEN);
    await expect(landmark(), `${id} shows`).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('main'), `${id} leaves no loading line`).not.toHaveText(loadingLine, { timeout: 30_000 });
    await history;
    await page.waitForLoadState('networkidle', { timeout: 30_000 });
    await Promise.all([...recorded]);
    page.off('response', onResponse);
    return reads;
  };

  test('Overview, Work, Milestones, Map, Workers and Setup each download under 2 MB on first load and show their done work', async ({ page }) => {
    test.setTimeout(240_000);
    const counts = (await api('work-snapshot')).counts as DashboardCounts;
    expect(delivered.stage).toBe('done');
    expect(delivered.sessions!.find(session => session.kind === 'implementation')?.state, 'the delivery ended its builder\'s session').toBe('finished');
    const pages: [string, () => ReturnType<Page['locator']>, (reads: Read[]) => Promise<void>][] = [
      ['home', () => page.getByRole('region', { name: 'Changes by state' }), async () => {
        // Its figures are the snapshot's counts: every delivered item still waits for a release here, and each active milestone shows how much of it merged.
        await expect(page.getByRole('region', { name: 'Changes by state' })).toContainText(`${counts.awaitingRelease} Awaiting release`);
        for (const milestone of await page.locator('[data-goal]').all()) {
          const goal = await milestone.getAttribute('data-goal');
          if (goal && counts.goals[goal] && /merged/.test(await milestone.innerText())) await expect(milestone).toContainText(`${counts.goals[goal].shipped} of ${counts.goals[goal].total} merged`);
        }
      }],
      ['work', () => page.getByRole('heading', { name: 'Work', level: 1 }), async () => {
        // Shipped today is the day's deliveries, read for today.
        await expect(page.getByRole('main')).toContainText(`Shipped today ${(await closedSince(new Date(new Date().setHours(0, 0, 0, 0)).toISOString())).filter(item => !item.closure).length}`);
      }],
      ['milestones', () => page.getByRole('heading', { name: 'Milestones', level: 1 }), async reads => {
        // The list's open and delivered figures are the snapshot's per-milestone states; the page reads no done item.
        const goals = Object.values(counts.goals);
        await expect(page.getByRole('main')).toContainText(`${goals.filter(goal => goal.state === 'open').length} open · ${goals.filter(goal => goal.state === 'delivered').length} delivered`);
        expect(reads.filter(read => read.path.includes('view=closed')), 'Milestones reads no done item on its first load').toHaveLength(0);
      }],
      ['map', () => page.getByRole('heading', { name: 'Map', level: 1 }), async reads => {
        // The week's deliveries, read for the week: what its Gate and Live stations count.
        const week = reads.find(read => read.path.startsWith('/api/work-snapshot?view=closed&after='));
        expect(week, 'Map reads the week\'s deliveries').toBeTruthy();
        const items = (await week!.body()).work as Work[];
        expect(items).toHaveLength((await closedSince(new Date(Date.now() - 7 * day).toISOString())).length);
        expect(items.every(item => item.stage === 'done')).toBe(true);
      }],
      ['workers', () => page.getByRole('heading', { name: 'Workers', level: 1 }), async reads => {
        // The builder whose item delivered is listed as ended, among the day's done items.
        await expect(page.getByRole('main')).toContainText('1 ended');
        const history = reads.filter(read => read.path.includes('view=closed'));
        expect(history, 'Workers reads its done items once, by date').toHaveLength(1);
        expect(history[0]!.path).toContain('sessions=recent');
        expect(((await history[0]!.body()).work as Work[]).some(item => item.id === delivered.id), 'the delivered item is in that read').toBe(true);
        const open = (await reads.find(read => read.path === '/api/work-snapshot')!.body()).work as Work[];
        expect(open.some(item => item.id === delivered.id), 'and it is no longer among the open items').toBe(false);
      }],
      ['setup', () => page.getByText('Checklist', { exact: true }), async () => {
        await expect(page.getByRole('main')).toContainText('Project onboarded');
      }],
    ];
    for (const [id, landmark, check] of pages) {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      if (page.url().startsWith('http')) { await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); }); await page.goto('about:blank'); }
      const reads = await firstLoad(page, id, landmark);
      const total = reads.reduce((sum, read) => sum + read.bytes, 0);
      expect(total, `${id}: ${reads.filter(read => read.bytes > 50_000).map(read => `${read.path} ${read.bytes}`).join('; ')}`).toBeLessThan(2_000_000);
      // Done items come by date or by a named narrowing, never as the whole ledger.
      for (const read of reads.filter(read => read.path.includes('view=closed'))) expect(read.path, `${id} narrows its closed read`).toMatch(/[?&](after=|unreleased=1|goal=)/);
      await check(reads);
    }
  });
});
