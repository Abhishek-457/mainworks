import { test, expect } from '@playwright/test';
import { fleetView } from '../../src/model/registry';
import { overviewBottleneck } from '../../src/model/overview-bottleneck';
import { NOW, boardApi, boardWork, realDeliveredWork } from '../ui-board';
import { ownerBar, pillWhole } from '../status-pill';
import { openSignedIn } from '../signed-in';
import { expectStripFits } from '../overview-strip';
import { serveXterm } from '../xterm';
import { expectDistrictSignsPlaced, expectHolds, expectLabelsPlaced, mainBuildings, noSideScroll, sceneState, rendererRefusedOnce, gpuProcessCrashes, sceneChunkFailsOnce } from '../map-scene';
import { iso, minute, flow, registry, costs, delivery, operatorLine, leadTyped, itemId, seededPlanReview, open, pages, seededMap, expectSummaryWhole } from './seed';

// GY-3714: the pages an owner reads, opened over the seed fixture (browser-tests/ui-board.ts: work in
// every stage, a human-only request, agent sessions) plus a connected agent account, a week of usage
// and a declared application, at 1440 and 390 px. Each page shows its seeded items rather than its
// empty state, never scrolls sideways, and its visible text names no internal word. innerText leaves
// out the body of a closed Details fold, which is where internals belong.
const internal = /\b(?:trial|epoch|lease)s?\b/i;

const olderDecision = { seq: '41', work_id: itemId('Move sessions to Postgres'), actor: 'lead', kind: 'hold', created_at: iso(-90 * 60_000), details: { reason: 'needs a second Postgres instance' } };
const newerDecision = { seq: '42', work_id: itemId('Cut the documentation to a short set'), actor: 'lead', kind: 'priority', created_at: iso(-60_000), details: { priority: 0, oldPriority: 2, reason: 'the goal waits on it' } };

// GY-5388: a release check bisecting e2e:smoke for 47 minutes, as /api/status serves it; the Overview banner names that, not bare 'Release delayed'.
const releaseCheck = { since: iso(-47 * 60_000), startedAt: iso(-47 * 60_000), waitedMs: 0, step: "bisecting e2e:smoke over the batch's prefixes", failing: ['e2e:smoke'] };
const releaseDelay = { releaseCheck, bottleneck: overviewBottleneck({ releaseCheck }, [], NOW) };

// GY-5455: a goal whose every change is served — each verified in production by an environment release, which stands
// where no served commit is known — and which no review has looked at yet. Its row and its page never say it waits for
// the deploy: a review of it starts within the hour.
const servedGoal = 'Orders arrive calm';
const servedChanges = [310, 311].map(n => {
  const template = realDeliveredWork()[0];
  return { ...template, id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`, key: `GY-${n}`, title: `Served change ${n - 309}`, goal: servedGoal,
    releaseDeliveries: [{ environment: 'production', policyRevision: 1, releaseId: 'r1', releaseRevision: 1, generation: 1, verifiedAt: iso(-30 * minute), interval: { from: iso(-120 * minute), to: iso(0) } }] };
});
/** The seeded board with the goal's served changes, as `GET /api/work-snapshot` answers it. */
const seededSnapshot = () => ({ ...boardApi('work-snapshot'), work: [...boardWork(), ...servedChanges] });

for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 1024, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — seeded pages show their items, fit and read plainly at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await serveXterm(page);
    await page.setViewportSize(viewport);
    // Proof seam (GY-5398): under PAGES_SEEDED_REVIEW_RENDERER_REFUSED the browser refuses the 3D Map's first renderer context.
    if (process.env.PAGES_SEEDED_REVIEW_RENDERER_REFUSED && viewport.width === 1440) {
      await rendererRefusedOnce(page.context());
      console.log("pages-seeded-review: the browser refused the 3D Map's first renderer context");
    }
    // Proof seam (GY-5508): under PAGES_SEEDED_REVIEW_SCENE_CHUNK_FAILS the 3D Map's code fails to load once.
    if (process.env.PAGES_SEEDED_REVIEW_SCENE_CHUNK_FAILS && viewport.width === 1440) {
      await sceneChunkFailsOnce(page.context());
      console.log("pages-seeded-review: the 3D Map's code failed to load once");
    }
    const map = await seededMap();
    const bar = ownerBar(seededSnapshot);
    const ledger: unknown[] = [olderDecision];
    await openSignedIn(page, { board: true, status: () => ({ ...bar.status(), project: { delivery }, setup: { lastReview: seededPlanReview }, ...releaseDelay }),
      // GY-5455: an opened goal's own read (view=closed) answers the seeded goal's changes too.
      onRoute: (route, path, url, fallback) => path === 'events' && url.searchParams.has('kind') ? route.fulfill({ json: ledger })
        : path === 'work-snapshot' && url.searchParams.has('view') ? route.fulfill({ json: seededSnapshot() }) : bar.onRoute(route, path, url, fallback),
      routes: { flow, 'agent-registry': fleetView(registry, NOW), costs, 'browser-access': { requireBrowserToken: false, envLocked: false, invitedTailnetUsers: ['alex@example.com'] }, architecture: map.architecture, 'architecture/overlays': map.overlays, 'typed-input': leadTyped } });
    // GY-5444: the dashboard's own top bar, not a heading named Work, which the sign-in screen's 'Keep the work moving forward.' matched.
    await expect(page.locator('header.main-top-bar')).toBeVisible({ timeout: 15_000 });
    const found: string[] = [];
    const targetPages = viewport.width === 1024 ? pages.filter(([id]) => id === 'home') : pages;
    for (const [id, seeded] of targetPages) {
      await open(page, id);
      if (seeded) await expect(page.getByRole('main'), `${id} shows its seeded items`).toContainText(seeded);
      if (id === 'goals') {
        // GY-5455: the goal whose every change is served never says it waits for the deploy, in its row or on its page: a review starts within the hour.
        const servedRow = page.locator(`.goal-row[data-goal="${servedGoal}"]`);
        await expect(servedRow, `${id}: the served goal's row names the review it is owed`).toContainText('Milestone review starts within the hour ›');
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${id}: the Milestones list never scrolls sideways`).toBeLessThanOrEqual(0);
        await servedRow.click();
        const review = page.getByRole('region', { name: 'Milestone review' });
        await expect(review.locator('[data-fact="goal-review"]'), `${id}: the served goal's page says a review starts within the hour`).toHaveText('Milestone review starts within the hour');
        await expect(page.locator('main'), `${id}: a served goal never waits for the deploy`).not.toContainText('waits for the deploy');
      }
      // GY-5369: at 1280 px and GY-5376: at 390 px the owner's real-sized figures reach the pill mid-view and it reads whole.
      if (viewport.width === 1280 || viewport.width === 390) await pillWhole(page, id, viewport.width);
      await expect(page.locator('main .empty'), `${id} is not in its empty state`).toHaveCount(0);
      if (id === 'home') {
        await expect(page.locator('[data-velocity]'), `home finishes reading milestone merges at ${viewport.width} px`).not.toContainText('Reading milestone merges…', { timeout: 15_000 });
        for (const control of await page.locator('header.main-top-bar > *').all()) {
          if (!await control.isVisible()) continue;
          const box = (await control.boundingBox())!;
          expect(box.x, `top-bar control starts on screen at ${viewport.width} px`).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width, `top-bar control not right-clipped at ${viewport.width} px`).toBeLessThanOrEqual(viewport.width + 0.5);
        }
        const banner = page.locator('[data-overview-alert]');
        await expect(banner, `home names what delays release at ${viewport.width} px`).toContainText('Release delayed: bisecting e2e:smoke · 47m');
        await expect(banner).not.toHaveText(/^Release delayed ·/);
        const cards = await page.locator('.overview-stations button').all();
        expect(cards.length, `home shows all 5 stat cards at ${viewport.width} px`).toBe(5);
        for (const card of cards) {
          const box = (await card.boundingBox())!;
          expect(box.x, `stat card starts on screen at ${viewport.width} px`).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width, `stat card not right-clipped at ${viewport.width} px`).toBeLessThanOrEqual(viewport.width + 0.5);
        }
        // GY-5355: the strip shows live speed beside planned progress's change on the week; neither overlaps, leaves the strip or the screen.
        await expect(page.locator('[data-velocity-speed]')).toContainText('0.8 merges/hr');
        await expect(page.locator('[data-velocity-trend]')).toHaveText('Milestone merges ↑ 0.6 a day above the 7-day average of 2.4');
        await expectStripFits(page, viewport.width);
      }
      if (id === 'access') {
        const panel = page.locator('[data-browser-access]');
        await expect(panel, `access shows tokenless Settings control at ${viewport.width} px`).toBeVisible({ timeout: 15_000 });
        const toggle = panel.locator('.browser-access-toggle');
        const checkbox = panel.getByLabel('Require browser token');
        await expect(checkbox).not.toBeChecked();
        await expect(panel).toContainText('alex@example.com');
        const box = (await panel.boundingBox())!;
        expect(box.x, `browser-access starts on screen at ${viewport.width} px`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, `browser-access ends on screen at ${viewport.width} px`).toBeLessThanOrEqual(viewport.width + 0.5);
        const toggleBox = (await toggle.boundingBox())!;
        const checkboxBox = (await checkbox.boundingBox())!;
        expect(checkboxBox.width, `checkbox is intrinsic width at ${viewport.width} px`).toBeLessThanOrEqual(28);
        const labelRect = await toggle.evaluate(el => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const range = document.createRange();
          let node: Node | null;
          while ((node = walker.nextNode())) {
            if (node.textContent?.trim()) { range.selectNodeContents(node); break; }
          }
          const rect = range.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        });
        expect(labelRect.x - (checkboxBox.x + checkboxBox.width), `label sits right beside checkbox at ${viewport.width} px`).toBeGreaterThanOrEqual(0);
        expect(labelRect.x - (checkboxBox.x + checkboxBox.width), `label is not pushed away from checkbox at ${viewport.width} px`).toBeLessThanOrEqual(20);
        expect(Math.abs((labelRect.y + labelRect.height / 2) - (checkboxBox.y + checkboxBox.height / 2)), `checkbox and label align vertically at ${viewport.width} px`).toBeLessThanOrEqual(8);
        expect(toggleBox.height, `toggle label stays on one line at ${viewport.width} px`).toBeLessThanOrEqual(36);
      }
      if (id === 'lead') {
        // GY-5426: the day's milestone merges show in the header pill alone, never as a line of the Lead's own.
        await expect(page.locator('[data-goal-velocity]'), `lead carries no goal-velocity line of its own at ${viewport.width} px`).toHaveCount(0);
        const review = page.locator('[data-plan-review]');
        const summary = review.locator('summary');
        await expect(summary, `lead shows plan review at ${viewport.width} px`).toBeVisible({ timeout: 15_000 });
        await expect(summary).toContainText('Plan review');
        await expect(summary).toContainText('45m ago');
        await expect(summary).toContainText('Milestone "Ship checkout" stalled (2 open)');
        // GY-5422: the line wraps on a phone rather than ending in an ellipsis, its count whole: at most two lines at 390 px, one line wider.
        const lines = await expectSummaryWhole(review, viewport, 'stalled (2 open)', `lead's plan review at ${viewport.width} px`);
        expect(lines, `plan review summary stays compact at ${viewport.width} px`).toBeLessThanOrEqual(viewport.width === 390 ? 2 : 1);
        // GY-5501: Goals are Milestones on the dashboard; the Lead page's visible text says Goal nowhere but the owner's decision kind 'goals and priorities'
        // (the velocity line is gone, GY-5426). Every collapsed section is opened first, so a leftover in the plan review's body or the decisions
        // is read too; then closed again for the checks below.
        await page.getByRole('main').locator('details').evaluateAll(all => all.forEach(d => { (d as HTMLDetailsElement).open = true; }));
        const leadText = (await page.getByRole('main').innerText()).replace(/goals and priorities/gi, '');
        expect(leadText.match(/.{0,40}\bgoals?\b.{0,40}/gi) ?? [], `the Lead page says Milestone, not Goal, at ${viewport.width} px`).toEqual([]);
        await expect(review.locator('p').first(), `the opened plan review body says Milestone at ${viewport.width} px`).toContainText('Milestone "Ship checkout" has 2 open item(s)');
        await page.getByRole('main').locator('details').evaluateAll(all => all.forEach(d => { (d as HTMLDetailsElement).open = false; }));
        const box = (await summary.boundingBox())!;
        const composer = (await page.locator('#lead-message').boundingBox())!;
        // GY-5421: the plan review is newer than the Lead's last decision, so it is the latest update, above the composer, whole.
        const latest = page.locator('[data-latest-update]');
        await expect(latest, `lead shows one latest update at ${viewport.width} px`).toHaveCount(1);
        await expect(latest).toHaveAttribute('data-plan-review');
        await expect(latest).not.toContainText('configurations');
        expect(box.y + box.height, `plan review does not overlap composer at ${viewport.width} px`).toBeLessThanOrEqual(composer.y + 1);
        // The operator's newest line opens at its first words, never at a mid-word tail like 'ations'.
        const feedBox = (await page.locator('.lead-feed').boundingBox())!;
        const newest = page.locator('.lead-feed > .lead-entry').last();
        await expect(newest).toContainText(operatorLine);
        expect((await newest.boundingBox())!.y, `the newest message starts inside the feed at ${viewport.width} px`).toBeGreaterThanOrEqual(feedBox.y - 1);
        const cause = review.locator('.lead-plan-review-cause');
        await expect(cause, `plan review details start collapsed at ${viewport.width} px`).toBeHidden();
        await summary.click();
        await expect(cause, `plan review details expand on click at ${viewport.width} px`).toBeVisible();
        await expect(cause).toContainText('unblock, split, reorder or drop items');
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `lead expanded plan review never scrolls sideways at ${viewport.width} px`).toBeLessThanOrEqual(0);
        await summary.click();
        await expect(cause).toBeHidden();
        // A newer decision arrives mid-view: the latest update becomes that decision in full, and the plan review steps below the composer.
        if (viewport.width === 390 || viewport.width === 1440) {
          ledger.push(newerDecision);
          // GY-5623: the Lead page's next 15 s poll reads the decision; the spec fires it on the page clock, never waiting on a real 15 s.
          await page.clock.fastForward(15_000);
          await expect(latest, `lead's latest update follows a live decision at ${viewport.width} px`).toContainText('Priority for “Cut the documentation to a short set” moved to P0', { timeout: 20_000 });
          await expect(latest).toHaveCount(1);
          await expect(latest).not.toHaveAttribute('data-plan-review');
          // Shown once: the decision under Latest update leaves the feed, keeping its buttons where it stands.
          await expect(page.getByText('Priority for “Cut the documentation to a short set” moved to P0', { exact: true })).toHaveCount(1);
          await expect(latest.getByRole('button', { name: 'Undo' })).toBeVisible();
          const line = (await latest.boundingBox())!;
          expect(line.x + line.width, `latest decision ends on screen at ${viewport.width} px`).toBeLessThanOrEqual(viewport.width);
          expect(line.y + line.height, `latest decision sits above the composer at ${viewport.width} px`).toBeLessThanOrEqual(composer.y + 1);
          // The composer is read again: it has moved since the plan review left the space above the feed.
          const moved = (await page.locator('#lead-message').boundingBox())!;
          expect((await summary.boundingBox())!.y, `plan review moves below the composer at ${viewport.width} px`).toBeGreaterThanOrEqual(moved.y + moved.height - 1);
          await expectSummaryWhole(review, viewport, 'stalled (2 open)', `lead's plan review below the composer at ${viewport.width} px`);
        }
      }
      const read = await page.evaluate(() => ({ sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth, text: document.body.innerText }));
      expect(read.sideways, `${id} never scrolls sideways at ${viewport.width} px`).toBeLessThanOrEqual(0);
      if (id === 'home') {
        expect(read.text, `home never shows Age unknown at ${viewport.width} px`).not.toContain('Age unknown');
        expect(read.text, `home never shows stuck Reading milestone merges at ${viewport.width} px`).not.toContain('Reading milestone merges…');
      }
      for (const line of read.text.split('\n')) if (internal.test(line)) found.push(`${id}: ${line.trim()}`);
    }
    expect(found, `internal words outside Details at ${viewport.width} px`).toEqual([]);

    // GY-5356 AC-2: the Milestones nav tab and page render cleanly at 1440px and 390px.
    if (viewport.width !== 1024) {
      const milestonesTab = page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Milestones', exact: true });
      await expect(milestonesTab, `Milestones nav tab shows at ${viewport.width} px`).toBeVisible();
      await milestonesTab.click();
      await expect(page.getByRole('heading', { name: 'Milestones', level: 1 }), `Milestones heading shows at ${viewport.width} px`).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('main .page-fact').first()).not.toHaveText(/…$/, { timeout: 15_000 });
      const milestonesRead = await page.evaluate(() => ({ sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth, text: document.body.innerText }));
      expect(milestonesRead.sideways, `milestones never scrolls sideways at ${viewport.width} px`).toBeLessThanOrEqual(0);
      for (const line of milestonesRead.text.split('\n')) if (internal.test(line)) found.push(`milestones: ${line.trim()}`);
      expect(found, `milestones internal words outside Details at ${viewport.width} px`).toEqual([]);
    }

    // GY-5330 AC-2: the seeded Map at 1440 names every district and its largest buildings; GY-5390 checks its roads in GY-5390.spec.ts.
    // GY-5332 AC-2: at 390 every district's sign shows, no two share a pixel of the page and each lies whole inside the viewport.
    if (viewport.width !== 1440 && viewport.width !== 390) return;
    // Proof seam (GY-5405): under PAGES_SEEDED_REVIEW_GPU_CRASHES the browser's GPU process crashes three times before the Map opens.
    if (process.env.PAGES_SEEDED_REVIEW_GPU_CRASHES && viewport.width === 1440) {
      await gpuProcessCrashes(page);
      console.log("pages-seeded-review: the browser's GPU process crashed three times");
    }
    await page.evaluate(() => { location.hash = 'map'; });
    await expect(page.locator('[data-map-canvas][data-camera]')).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+$/, { timeout: 15_000 });
    await expect.poll(async () => (await sceneState(page)).buildings.length, { timeout: 15_000 }).toBe(map.knowledge.components.length);
    const districts = new Set(map.knowledge.components.map(component => component.district));
    if (viewport.width === 390) {
      await expectHolds(async () => {
        expect(new Set((await expectDistrictSignsPlaced(page, 'the seeded Map at 390')).map(tag => tag.id)), 'every district is named at 390').toEqual(districts);
      }, 'the seeded Map at 390 names every district with its sign apart, inside the viewport');
      await noSideScroll(page, 'the seeded Map at 390');
      return;
    }
    const tags = await expectLabelsPlaced(page, 'the seeded Map at 1440');
    expect(new Set(tags.filter(tag => tag.kind === 'district').map(tag => tag.id)), 'every district is named').toEqual(districts);
    const main = await mainBuildings(page), named = tags.filter(tag => tag.kind === 'building').map(tag => tag.id);
    expect(named.length, 'the largest buildings are named on the whole base').toBeGreaterThanOrEqual(districts.size);
    for (const id of named) expect(main).toContain(id);
    await noSideScroll(page, 'the seeded Map at 1440');
  });
}
