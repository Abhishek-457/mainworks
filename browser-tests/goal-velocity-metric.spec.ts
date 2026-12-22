import { test, expect, type Route } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type { Engine } from '../src/engine';
import type { Principal } from '../src/model';
import { lifecycle } from '../tests/helpers/work-lifecycle';
import { itemObservation } from '../tests/helpers/observation-fixture';
import { deliverThroughLedger } from '../tests/helpers/ledger-delivery';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { gitRepo } from '../tests/helpers/git-repo';
import { loopConfigWithToken } from '../tests/helpers/loop-fixture';
import { apiOk } from '../tests/helpers/api';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy';
import { masterStatusReport } from '../src/cli/master-status';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr';
import { forgetFlow } from '../src/server/flow';
import { measuredFlow } from '../tests/helpers/api';
import { openLivePlane, signInWithLink } from './signed-in';
import { expectStripFits } from './overview-strip';

// e2e:goal-velocity-metric — GY-5236: lead status flow and the Overview page lead with goal velocity,
// read from real merges on a real control plane and temporary Postgres. Three goal-linked merges in
// the last day, one a chain on another filed 5 h ago; a fault repair with a goal and a merge with no
// goal do not count. Goal merges a day is 3 and the median goal-chain lead time 3 h.
// GY-5303: Overview opens on that figure as its headline block, the largest type on the page, with
// its change against the 7-day average and the goal-chain lead time; before any goal merge it says so.
// GY-5355: live speed, merges an hour over the last 6 hours from the same flow read, sits beside it
// as the page's other largest figure: 0.3 with two merges in 6 hours, 0.8 with five.
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'builder', role: 'worker' };
const hour = 3_600_000;
const head = 'a'.repeat(40), base = 'b'.repeat(40);

async function seeder(engine: Engine, now: number) {
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const root = await temporaryDirectory('goal-velocity');
  let n = 0;
  async function merge(input: Record<string, unknown>, mergedAgo: number, filedAgo?: number) {
    n += 1;
    let item = await lifecycle(engine, operator, { type: 'feature', title: `Change ${n}`, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }], ...input },
      { claim: worker, workspace: { path: await temporaryDirectory(`delivery-${n}`, root) }, submit: { pr: n } });
    // The chain's first item was filed hours before it merged.
    if (filedAgo !== undefined) await engine.store.pool.query('UPDATE work_items SET document = document || $2::jsonb WHERE id = $1', [item.id, JSON.stringify({ createdAt: new Date(now - filedAgo).toISOString() })]);
    item = await engine.observe(item.id, item.revision, itemObservation(item, head, base, { files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED' }] }));
    return deliverThroughLedger(engine, item.id, String(n).repeat(40).slice(0, 40), new Date(now - mergedAgo).toISOString());
  }
  const goal = 'Faster trials';
  return {
    async notCounted() {
      await merge({ goal, faultKey: 'trial-host-fault' }, 30 * 60_000); // firefighting: not counted
      await merge({}, 20 * 60_000); // no goal: not counted
    },
    async goalMerges() {
      const first = await merge({ goal }, 2 * hour, 5 * hour); // chain filed 5 h ago, merged 2 h ago: 3 h
      await merge({ goal, dependencies: [first.key] }, hour); // on the same chain, merged 1 h ago: 4 h
      await merge({ goal }, 0); // filed and merged now: 0 h
    },
    /** `count` goal merges about two days ago: inside the 7-day window, outside the last day. */
    async week(count: number) { for (let i = 0; i < count; i++) await merge({ goal }, 50 * hour + i * 60_000); },
  };
}

/** Whether `selector` is the first thing in the main area under the page's heading (GY-5362: Overview opens on its heading): nothing else laid out in the page flow starts above it. */
const firstInMain = (selector: string) => {
  const block = document.querySelector(selector);
  if (!block) return false;
  const top = block.getBoundingClientRect().top;
  const fixed = (node: Element | null): boolean => !!node && (getComputedStyle(node).position === 'fixed' || fixed(node.parentElement));
  return [...document.querySelectorAll('main.main *')].every(element => {
    const box = element.getBoundingClientRect();
    return element.contains(block) || block.contains(element) || !box.height || fixed(element) || box.top >= top - 0.5 || !!element.closest('.page-heading') || !!element.querySelector('.page-heading');
  });
};
/** The smallest font size of the figures `selector` matches, and the largest of any other visible text on the page. */
const fontSizes = (selector: string) => {
  const figures = [...document.querySelectorAll(selector)];
  const others = [...document.querySelectorAll('body *')].filter(element => !figures.some(figure => figure.contains(element)) && element.getBoundingClientRect().height > 0
    && [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent!.trim())).map(element => parseFloat(getComputedStyle(element).fontSize));
  return { own: Math.min(...figures.map(figure => parseFloat(getComputedStyle(figure).fontSize))), others: Math.max(...others) };
};

for (const width of [390, 1140, 1280, 1440]) {
  test(`e2e:goal-velocity-metric — lead status flow and Overview's strip with 0.8 merges an hour and 3 goal merges a day, a 3 h goal-chain lead time, at ${width}px`, async ({ page, context }) => {
    test.setTimeout(240_000);
    const coordinatorToken = 'test-loop';
    const { engine, url, close } = await openLivePlane(context, `goal_velocity_${randomUUID().slice(0, 8)}`);
    // The page's flow read comes from the live plane: held back until `release`, answered 500 while `flowRead` is 'fail'.
    let flowRead: 'hold' | 'pass' | 'fail' = 'hold', release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    await page.route('**/flow', async (route: Route) => {
      try {
        if (flowRead === 'fail') return await route.fulfill({ status: 500, body: '{"error":"down"}', contentType: 'application/json' });
        const response = await route.fetch({ url: `${url}/api/flow` });
        if (flowRead === 'hold') await gate;
        await route.fulfill({ response });
      } catch { /* the plane has closed: the test is over */ }
    });
    try {
      const seed = await seeder(engine, Date.now());
      await seed.notCounted();
      await page.setViewportSize({ width, height: 900 });
      await signInWithLink(page, url, 'overview');
      const block = page.locator('[data-velocity]'), speed = page.locator('[data-velocity-speed]'), planned = page.locator('[data-velocity-planned]'),
        trend = page.locator('[data-velocity-trend]');
      // GY-5426: the day's milestone merges a day show once, in the header pill; the strip keeps their trend and chain lead time.
      // GY-5661: on the Overview the pill leaves out the fixes share, which the outcome line shows beside its limit.
      const figure = page.locator('header.main-top-bar .goal-pace-line');
      const noSideScroll = () => expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);

      // While the flow loads the block says so, first under the heading, instead of showing nothing.
      await expect(block).toHaveText('Reading milestone merges…', { timeout: 20_000 });
      expect(await page.evaluate(firstInMain, '[data-velocity]')).toBe(true);
      release(); flowRead = 'pass';
      // Before any goal merge, live speed already reads (the two merges of the last 6 hours) and planned progress says so instead of disappearing.
      await expect(speed).toContainText('0.3 merges/hr', { timeout: 20_000 });
      await expect(speed).toContainText('last 6 hours');
      await expect(figure).toHaveText('No milestone merges yet');
      await expect(planned).toHaveCount(0);
      expect(await page.evaluate(firstInMain, '[data-velocity]')).toBe(true);
      await expectStripFits(page, width);
      await noSideScroll();
      // A quiet day after a busy week: one line with the week's average, no arrow and no number twice.
      await seed.week(7); forgetFlow(engine.store);
      await page.evaluate(() => { location.hash = 'overview'; });
      await page.reload();
      await expect(figure).toHaveText('No milestone merges yet', { timeout: 20_000 });
      await expect(planned).toHaveCount(0);
      await expect(trend).toHaveCount(0);
      await expectStripFits(page, width);
      await noSideScroll();

      await seed.goalMerges();
      forgetFlow(engine.store); // the server reads flow at most once a minute; this test reads again at once
      await measuredFlow(url, coordinatorToken); // GY-5456: the first read after it starts the computation; this one has its report

      // lead status: the flow's every window starts with goal velocity, before merges an hour.
      const { config } = await loopConfigWithToken(`goal-velocity-${width}`, { url, repository: 'fixture/shop', cliPath: '/bin/mainworks', hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } }, coordinatorToken);
      const { root } = await gitRepo({ label: `goal-velocity-root-${width}` });
      const status = await masterStatusReport(root, config, path => apiOk(url, coordinatorToken, path, { signal: AbortSignal.timeout(30_000) }),
        async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
      expect(status.flowError).toBeNull();
      const day = status.flow!['24h'];
      expect(Object.keys(day).slice(0, 2)).toEqual(['goalMergesPerDay', 'goalChainLeadMinutes']);
      expect(day.goalMergesPerDay).toBe(3);
      expect(day.goalChainLeadMinutes).toBe(180);
      expect(day.merges).toBe(5);
      expect(Object.keys(day).indexOf('mergesPerHour')).toBeGreaterThan(1);
      expect(status.flow!['6h'].goalMergesPerDay).toBe(12);
      expect(status.flow!['6h'].mergesPerHour).toBe(5 / 6); // live speed: every merge of the last 6 hours, goal or not

      // Overview opens with the strip: live speed beside planned progress, the first thing in the main area, the page's largest figures.
      // Sign-in clears the hash and the Map is home, so the reloads below keep Overview in the address.
      await page.evaluate(() => { location.hash = 'overview'; });
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible({ timeout: 20_000 });
      await expect(figure).toHaveText('Milestones 3/day', { timeout: 20_000 });
      await expect(block, 'the day\'s figure is the pill\'s alone').not.toContainText('planned/day');
      await expect(speed).toContainText('0.8 merges/hr');
      await expect(speed).toContainText('last 6 hours');
      // Ten goal merges in 7 days average 1.4 a day; the last day is 1.6 above that.
      await expect(trend).toHaveText('Milestone merges ↑ 1.6 a day above the 7-day average of 1.4');
      await expect(page.locator('[data-velocity-lead]')).toHaveText('Milestone chains take 3 h');
      expect(await page.evaluate(firstInMain, '[data-velocity]')).toBe(true);
      const sizes = await page.evaluate(fontSizes, '[data-velocity] strong');
      expect(sizes.own).toBeGreaterThan(sizes.others);
      const blockBox = (await block.boundingBox())!;
      const stationsBox = (await page.getByRole('region', { name: 'Changes by state' }).boundingBox())!;
      expect(blockBox.y).toBeLessThan(stationsBox.y);
      await noSideScroll();
      await expectStripFits(page, width);
      // Merges an hour sits further down, under Details.
      await page.getByRole('button', { name: 'Incidents and health' }).click();
      const throughput = page.locator('[data-kpi="throughput"]');
      await expect(throughput).toContainText('merges an hour');
      expect((await throughput.boundingBox())!.y).toBeGreaterThan(blockBox.y);
      await noSideScroll();

      // The arrow follows the week: eleven more goal merges make 3.0 a day over 7 days, level with today; three more, 3.4.
      await seed.week(11); forgetFlow(engine.store);
      await page.reload();
      await expect(trend).toHaveText('Milestone merges → level with the 7-day average of 3.0', { timeout: 20_000 });
      await seed.week(3); forgetFlow(engine.store);
      await page.reload();
      await expect(trend).toHaveText('Milestone merges ↓ 0.4 a day below the 7-day average of 3.4', { timeout: 20_000 });
      await expect(figure).toHaveText('Milestones 3/day');
      await expectStripFits(page, width);
      await noSideScroll();

      // A failed flow read with no report ever read says goal merges are not measured yet (GY-5456), never the bare error.
      flowRead = 'fail';
      await page.reload();
      await expect(block).toHaveText('Milestone merges not measured yet', { timeout: 20_000 });
      await expect(block).not.toContainText('Could not read milestone merges');
      flowRead = 'pass';

      // The strip opens Goals.
      await page.reload();
      await expect(figure).toHaveText('Milestones 3/day', { timeout: 20_000 });
      await block.click();
      await expect(page.getByRole('heading', { name: 'Milestones', level: 1 })).toBeVisible();
    } finally { await close(); }
  });
}
