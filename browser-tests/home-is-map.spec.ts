import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { apiOk } from '../tests/helpers/api';
import { servedClone } from '../tests/helpers/served-clone';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { loopConfig, loopEffects, loopState } from '../tests/helpers/loop-fixture';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { until } from '../tests/helpers/until';
import { runCycle } from '../src/daemon/cycle';
import type { ArchitectureEffects, GraphPost } from '../src/daemon/architecture-step';
import type { Work } from '../src/model';
import { humanAsk } from '../src/model/human-ask';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signIn, signInWithLink } from './signed-in';
import { serveXterm } from './xterm';
import { expectBaseClearOfBrief, noSideScroll } from './map-scene';
import { encodeLoopCheckoutTrust, loopPresenceHeader, loopStallAlarmHeader } from '../src/model/loop-presence';
import { coordinationViewHeader } from '../src/server/work-view';
import { gitRunnerFor } from '../src/merge-writer/local-observation';

// e2e:home-is-map — GY-5120 / GY-5389. A real control plane maps this repository's own checkout (the loop's
// architecture pass, then the real serve pass). A worker blocks one item (the bottleneck) and parks
// four on decisions only the owner can make (none at first). Signing in by a link that names no page, reopening the
// address, or signing out and back in with a token lands on the Map, with no floating OverviewBrief card over the
// scene, while Overview shows the bottleneck, its next action, state counts, decisions and goals. No sideways scroll
// at 1280x800 or 390x844; screenshots kept for review. A bottleneck with no item (a stall the loop reports) shows on
// Overview, opens the Lead, and leaves once the loop clears the stall.

const repository = 'mainworks/home-is-map';
const adminToken = 'test-human-operator';
const coordinatorToken = `home-is-map-coordinator-${'x'.repeat(32)}`;
const workerToken = `home-is-map-worker-${'x'.repeat(32)}`;
const shots = 'test-results/screenshots/home-is-map';

const brief = (page: Page) => page.locator('[data-map-brief]');

test('e2e:home-is-map — signing in lands on the Map with the bottleneck and the owner\'s decisions over it, and the Overview one click away', async ({ page, context }) => {
  test.setTimeout(480_000);
  mkdirSync(shots, { recursive: true });
  const scratch = await temporaryDirectory('home-is-map');
  const { clone, served } = await servedClone(process.cwd(), scratch);

  // GY-5705: the plane reads git through the runner servingCheckout() builds on its first status read and keeps for
  // the whole plane: 'default' pinned that to this process's working directory, the full checkout with its
  // node_modules and months of refs, for every status read the sign-in page verifies with — 30-36 s of servingReport
  // on the trial host, past the page's 30 s verify deadline. Root it at the clone this spec prepared instead, the one
  // the loop maps and the serve pass serves below.
  const plane = await openLivePlane(context, `home_is_map_${Date.now()}`, { repository, gitRunner: gitRunnerFor(clone), principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
    { id: 'builder-1', role: 'worker', token: workerToken },
  ] });
  await serveXterm(context); // the Lead page's xterm.js, served locally (GY-5527): after openLivePlane, so ahead of its catch-all route
  const call = <T>(token: string, path: string, body?: unknown) => apiOk(plane.url, token, path, { method: body === undefined ? 'GET' : 'POST', body }) as Promise<T>;
  // GY-5705: the sign-in page verifies a link with its own /api/status read and gives that read the same 30 s it
  // gives reaching the server (web/pages/login.tsx, VERIFY_TIMEOUT_MS). The plane answers a status read from its last
  // computation unless that is over 10 s old (src/server/status-refresh.ts), so on a loaded host — the first compute
  // after this checkout is mapped and served took 30-36 s in the trial host's report — the link's own read can run
  // past that deadline and land nowhere. Read status here until one answer comes at once; the browser's verify then
  // reads the plane's computed answer instead of racing the computation, and lands on the Map as the spec asserts.
  const warmStatus = async () => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const at = Date.now();
      await call(adminToken, 'status');
      if (Date.now() - at < 1_000) return;
    }
    throw new Error('the plane never answered a status read at once');
  };
  let restoreRoot = () => {};
  try {
    // Before anything is mapped or needs the owner: sign-in lands on the Map, with no floating OverviewBrief.
    await page.setViewportSize({ width: 1280, height: 800 });
    await warmStatus();
    await signInWithLink(page, plane.url, '');
    await expect(page.getByRole('heading', { name: 'Map', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(page.getByText('No map yet')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(brief(page)).toHaveCount(0);
    await noSideScroll(page, 'the empty Map');

    // A worker blocks one item and parks four on the owner's decisions, through the API, under this checkout's own policy.
    const criteria = [{ id: 'AC-1', text: 'Works', proofs: ['e2e:home-is-map'] }];
    const claimed = async (title: string) => {
      const filed = await call<Work>(adminToken, 'work', { type: 'chore', title, why: 'The export fails', simplest: 'Fix the export', criteria, policy: { checks: ['test'], review: true } });
      const ready = await call<Work>(adminToken, `work/${filed.id}/ready`, { expectedRevision: filed.revision, reason: 'Ready to build' });
      return call<Work>(workerToken, `work/${ready.id}/claim`, {});
    };
    const stuck = await claimed('Export the monthly report');
    await call(workerToken, `work/${stuck.id}/blocked`, { epoch: stuck.epoch, reason: 'The export helper throws on empty months' });
    const decisions: string[] = [];
    for (const n of [1, 2, 3, 4]) {
      const asking = await claimed(`Live-install proofs ${n}`);
      const parked = await call<Work>(workerToken, `work/${asking.id}/park`, { epoch: asking.epoch, kind: 'money-or-accounts', needed: `Provider account ${n} for the live-install proofs`, reason: 'The proof needs a paid account', recommendation: 'Approve', why: 'Nothing else unblocks the item.' });
      decisions.push(humanAsk(parked.humanRequest!));
    }

    restoreRoot = pointRepositoryRoot(clone);
    // The loop maps this checkout's HEAD and the serve pass serves it.
    const posts: GraphPost[] = [];
    const effects: ArchitectureEffects = {
      repo: clone, ref: served, repository, cacheDir: join(scratch, 'architecture'),
      postGraph: async body => { posts.push(body); await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body }); },
      postOverlays: async () => {},
    };
    const config = loopConfig();
    await runCycle(config, loopState(config), loopEffects({ snapshot: async () => ({ work: [], now: new Date().toISOString() }), architecture: effects }), Date.now);
    await until(() => posts.some(post => 'document' in post), 'the loop pass posts the knowledge base', 240_000);
    await servingFixture(clone)(served);

    const status = await call<{ bottleneck: { title: string; next: string } }>(adminToken, 'status');
    expect(status.bottleneck.title).toBe('Work blocked');

    for (const [width, height] of [[1280, 800], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      // A sign-in link that names no page, opened afresh, lands on the Map with no floating OverviewBrief.
      await page.goto('about:blank');
      await warmStatus();
      await signInWithLink(page, plane.url, '');
      await expect(page.getByRole('heading', { name: 'Map', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await expect(page.locator('[data-map-canvas]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await expect(brief(page)).toHaveCount(0);
      if (width >= 900) {
        await expect(page.locator('[data-map-canvas] [data-tag="yard"]')).toHaveText(/^Waiting · \d+$/, { timeout: VERIFY_TIMEOUT_MS });
        await expect(page.locator('[data-map-canvas][data-camera]')).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+$/, { timeout: VERIFY_TIMEOUT_MS });
        await expect(async () => { await expectBaseClearOfBrief(page, `the Map at ${width}`); }).toPass({ timeout: 10_000 });
      }
      await noSideScroll(page, `the Map at ${width}`);
      await page.screenshot({ path: `${shots}/map-${width}.png`, fullPage: true });

      // The Overview, with every fact it shows, is one click away in Main navigation.
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Overview', exact: true, level: 1 })).toBeVisible();
      await expect(page.locator('[data-overview-alert]')).toContainText('Work blocked');
      await page.locator('[data-overview-alert]').click();
      await expect(page.locator('[data-bottleneck-next]')).toContainText(status.bottleneck.next);
      await expect(page.getByRole('region', { name: 'Changes by state' })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Human decisions' })).toContainText(decisions[0]!);
      await expect(page.getByRole('region', { name: 'Active milestones' })).toBeVisible();
      await noSideScroll(page, `the Overview at ${width}`);
      await page.screenshot({ path: `${shots}/overview-${width}.png`, fullPage: true });
    }

    // Reopening the dashboard's address lands on the Map; signing out there and back in with a token lands on it again.
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Map', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await page.getByLabel('Account menu').click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await warmStatus();
    await signIn(page, null, adminToken);
    await expect(page.getByRole('heading', { name: 'Map', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(brief(page)).toHaveCount(0);

    // A bottleneck with no item: the owner holds the blocked item and the loop reports a stall. The Map stays
    // uncluttered; Overview shows the stall at full strength and opens the Lead, who recovers it.
    const current = await call<Work>(adminToken, `work/${stuck.id}`);
    await call(adminToken, `work/${stuck.id}/hold`, { reason: 'Waits for the export rewrite', expectedRevision: current.revision });
    // The loop's own coordination read, as `master run` polls it: the stall it raised, or none.
    const loopRead = async (alarm: string | null) => {
      const read = await fetch(`${plane.url}/api/work-snapshot`, { headers: { Authorization: `Bearer ${coordinatorToken}`, [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '900', [loopStallAlarmHeader]: alarm ? encodeLoopCheckoutTrust(alarm) : 'off' } });
      expect(read.status).toBe(200);
      return (await call<{ bottleneck: { title: string; item: unknown } | null }>(adminToken, 'status')).bottleneck;
    };
    const stall = 'No merge in 2 hours with 5 items ready';
    expect(await loopRead(stall)).toMatchObject({ title: 'Work stalled', item: null });
    for (const [width, height] of [[1280, 800], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto('/');
      await expect(page.locator('[data-map-canvas]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
      await expect(brief(page)).toHaveCount(0);
      await noSideScroll(page, `the Map with a stall at ${width}`);
      await page.screenshot({ path: `${shots}/map-stalled-${width}.png`, fullPage: true });
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
      const line = page.locator('[data-overview-alert]');
      await expect(line).toContainText('Work stalled', { timeout: VERIFY_TIMEOUT_MS });
      await line.click();
      await expect(page.locator('[data-bottleneck-next]')).toContainText(stall);
      await page.getByRole('button', { name: 'Open Lead', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    }

    // The loop's next read clears the stall, and the alert leaves Overview while human decisions remain.
    expect(await loopRead(null)).toBeNull();
    await page.goto('/#home');
    await expect(page.getByRole('heading', { name: 'Overview', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('[data-overview-alert]')).toHaveCount(0, { timeout: VERIFY_TIMEOUT_MS });
    await expect(page.getByRole('region', { name: 'Human decisions' })).toContainText(decisions[0]!);
  } finally {
    await plane.close();
    restoreRoot();
  }
});
