import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate';
import { serveCaretakerRequests } from '../src/master/caretaker';
import { caretakerRequestsFile, type CaretakerRequest } from '../src/master/caretaker-prompt';
import type { MasterConfig } from '../src/master/profiles';
import { loopConfig } from '../tests/helpers/loop-fixture';
import { openLivePlane, startPlane, openPlace } from './signed-in';
import { openSetting } from './settings-row';
import { checkBuilderList } from './builder-ui-preflight';
import { pillFits, rowReadsWhole } from './status-pill';
import type { Engine } from '../src/engine';
import type { Principal } from '../src/model';
import { lifecycle } from '../tests/helpers/work-lifecycle';
import { itemObservation } from '../tests/helpers/observation-fixture';
import { deliverThroughLedger } from '../tests/helpers/ledger-delivery';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy';
import { forgetFlow } from '../src/server/flow';

// e2e:dashboard-header-plain — GY-3483: the header shows only what is happening now. Over a real
// control plane managing a repository with no deploy and a batch gate running on main, the strip
// reads agents working, checks running (the gate counts) and merged today; no release line, no
// zero week line; the sidebar foot reads Live and the signed-in name and role, never an id or an
// update time; and Delivery is a Settings tab — at 1280 and 390 px. GY-5437: at 390 px, with 12 and then 128
// real dashboard faults reported, the pill reads 'Caretaker: N faults · 0 min ago' whole on one line.
// GY-5436: the Caretaker count opens its list in two labelled parts. 'Filed to Mainworks · 24 h' lists the faults the Caretaker
// filed in the last 24 h — each the fault, the Mainworks item it was filed as and that it is not in this project's backlog, or
// why it was not filed — and says 'None filed to Mainworks in 24 h' with none. Before the first status is read, the list says
// 'Faults not read yet' and no empty-state line.
// GY-5426: the pill leads with goal velocity and the reactive share, read from the real /api/flow, with agents, checks and
// today's merges in its fold. A real goal merge mid-view updates it without a reload; when the flow read then fails, the
// pill keeps the last value with its age.
// GY-5518: this spec asserts relative text ("0 min ago"), so it reads no clock of its own: the wall-clock audit in
// tests/browser-burst-cause-pinned.test.ts flags a spec that does. The batch gate starts by the plane's own database clock.

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
const principalId = 'owner-principal-7';
const shots = 'test-results/screenshots/dashboard-header-plain';
/** A bearer a credential file may hold: the loop reads none under 32 characters. */
const bearer = (name: string) => `${name}-${'t'.repeat(32)}`;

/** A managed repository with no deploy; its plane starts the batch gate running on main's commit. */
async function repository(files: Record<string, string> = {}) {
  const root = await temporaryDirectory('header-plain');
  git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'README.md'), 'shop\n');
  for (const [path, content] of Object.entries(files)) await writeFile(join(root, path), content);
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'start');
  return root;
}

async function plane(context: BrowserContext, root: string, extra: { id: string; role: 'coordinator'; sessionKind: 'ai'; token: string }[] = []) {
  const restoreRoot = pointRepositoryRoot(root);
  const { url, engine, store, close } = await openLivePlane(context, 'header_plain', {
    gitRunner: gitRunnerFor(root),
    principals: [{ id: principalId, displayName: 'Avery', role: 'admin', sessionKind: 'human', token: 'test-human-owner' }, ...extra],
  });
  // The batch gate on main started now by the plane's own database clock, the clock the status route judges it by.
  const commit = git(root, 'rev-parse', 'HEAD'), startedAt = ((await store.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date).toISOString();
  await writeGateRecord(gateRecordPath(root), { ...bootstrapGate('fixture/shop', commit), inFlight: { tip: commit, startedAt, step: 'trial' } });
  return { url, engine, close: async () => { await close(); restoreRoot(); } };
}

const operator: Principal = { id: principalId, role: 'admin', sessionKind: 'human' };
const builder: Principal = { id: 'builder', role: 'worker' };
let merges = 0;
/** A real merge through the work lifecycle and the ledger, merged now: `input` sets its goal or fault. */
async function mergeNow(engine: Engine, input: Record<string, unknown>) {
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const n = ++merges, head = 'a'.repeat(40), base = 'b'.repeat(40);
  let item = await lifecycle(engine, operator, { type: 'feature', title: `Change ${n}`, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }], ...input },
    { claim: builder, workspace: { path: await temporaryDirectory(`header-plain-delivery-${n}`) }, submit: { pr: n } });
  item = await engine.observe(item.id, item.revision, itemObservation(item, head, base, { files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED' }] }));
  await deliverThroughLedger(engine, item.id, String(n).repeat(40).slice(0, 40));
  forgetFlow(engine.store); // the server reads flow at most once a minute; the page reads again on the merge
}

/** Opens a sidebar entry, through the menu on a phone. */
async function go(page: Page, label: string) {
  await openPlace(page, label);
}

/** The header's whole text. */
const chrome = (page: Page) => page.evaluate(() => ['header.main-top-bar', '.top-bar'].map(selector => document.querySelector(selector)?.textContent ?? '').join(' '));

/** Opens the dashboard signed in as the owner, on Work. */
async function openWork(page: Page, url: string) {
  const signIn = await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-owner' } });
  expect(signIn.status).toBe(200);
  await page.goto(`/#sign-in=${(await signIn.json() as { code: string }).code}&work`);
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
}

for (const width of [1280, 390]) {
  test(`e2e:dashboard-header-plain — the header shows agents, checks running and merged today, no idle release or week line, a plain sidebar foot, and Delivery under Settings at ${width}px`, async ({ page, context }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width, height: 900 });
    const root = await repository();
    const { url, engine, close } = await plane(context, root);
    // The page's flow reads go to the real plane, or answer 500 while `flowDown`; the first waits at a gate (GY-5426), as it does over a cold real ledger.
    let flowDown = false, firstRead = true;
    let releaseFlow!: () => void;
    const flowGate = new Promise<void>(resolve => { releaseFlow = resolve; });
    await page.route('**/api/flow', async route => {
      if (firstRead) { firstRead = false; await flowGate; }
      if (flowDown) return route.fulfill({ status: 500, json: { error: 'down' } });
      await route.fallback();
    });
    try {
      await openWork(page, url);

      // The strip: no agent session is live, the batch gate on main is one check running, nothing merged today.
      const strip = page.locator('.top-bar .activity-strip'), pace = page.locator('header.main-top-bar .goal-pace-line');
      await expect(strip).toHaveAttribute('data-in-trial', '1', { timeout: 15_000 });
      await expect(strip).toHaveAttribute('data-on-shift', '0');
      await expect(strip).toHaveAttribute('data-shipped-tonight', '0');
      // GY-3987: on Work the Shipped today chip carries today's merges, so the strip leaves them out there.
      await expect(strip).toHaveText(/0 agents · 1 check$/);
      await expect(page.locator('[data-filter="shipped-today"]')).toHaveText('Shipped today 0');
      // GY-5426: the first flow read is still on its way, as over a cold real ledger. Once the status has answered, the pill keeps
      // the snapshot's figures in the headline's place and shows no Reading line.
      await expect(page.locator('header.main-top-bar .caretaker-count')).toContainText('min ago', { timeout: 15_000 });
      await expect(page.locator('header.main-top-bar .caretaker-pill')).not.toHaveText(/Reading|Loading/);
      await expect(pace, `${width}px: no goal-velocity text before the flow answers`).toHaveCount(0);
      await expect(strip, `${width}px: the snapshot's figures stand in the headline's place`).toBeVisible();
      releaseFlow();
      // The read answers: goal velocity takes the headline's place and the figures move into the fold, with no reload.
      await expect(pace, `${width}px: goal velocity takes the headline once the flow answers`).toHaveText('No milestone merges yet', { timeout: 15_000 });
      await expect(page.locator('.top-bar .goal-pace-panel')).toBeHidden();
      // No deploy: no release line. No reverts or gates removed: no week line.
      await expect(page.locator('.top-bar .release-line')).toHaveCount(0);
      await expect(page.locator('.top-bar .week-line')).toHaveCount(0);
      // The signed-in name and role sit in the top bar.
      await expect(page.locator('.top-bar .signed-in')).toHaveText('Avery · Owner');

      for (const [label, heading] of [['Work', 'Work'], ['Lead', 'Lead'], ['Settings', 'Settings']] as const) {
        await go(page, label);
        await expect(page.getByRole('heading', { name: heading, exact: true, level: 1 })).toBeVisible();
        const text = await chrome(page);
        for (const absent of ['No deploy configured', 'Reverts this week', 'Gates removed this week', 'local-viewer', 'updated', principalId])
          expect(text, `${label} at ${width}px shows ${absent}`).not.toContain(absent);
        await expect(page.locator('.top-bar .activity-strip')).toContainText('1 check');
        if (label !== 'Work') await expect(page.locator('.top-bar .activity-strip')).toContainText('0 merged');
        // GY-5426: the pill leads with goal velocity from the real flow, never the raw merge count; that count sits in the closed fold.
        await expect(pace, `${label} at ${width}px: the pill leads with goal velocity`).toHaveText('No milestone merges yet', { timeout: 15_000 });
        await expect(page.locator('.top-bar .goal-pace-panel')).toBeHidden();
      }

      // GY-5426 AC-1: the fold opens to agents, checks and today's merges.
      await go(page, 'Lead');
      await pace.click();
      await expect(page.locator('.top-bar .goal-pace-panel')).toBeVisible();
      await expect(page.locator('.top-bar .goal-pace-panel')).toHaveText(/0 agents · 1 check · 0 merged/);
      // The open fold stays on screen at both widths, and the page never scrolls sideways for it.
      const fold = (await page.locator('.top-bar .goal-pace-panel').boundingBox())!;
      expect(fold.x, `${width}px: the open fold starts on screen`).toBeGreaterThanOrEqual(0);
      expect(fold.x + fold.width, `${width}px: the open fold ends on screen`).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px: no sideways scroll with the fold open`).toBe(true);
      await pace.click();
      await expect(page.locator('.top-bar .goal-pace-panel')).toBeHidden();
      // GY-5426 AC-2: a real goal merge mid-view reaches the pill without a reload: one goal merge a day, none of the day's merges reactive.
      await mergeNow(engine, { goal: 'Faster trials' });
      await expect(pace, `${width}px: the pill updates on a merge mid-view`).toHaveText('Milestones 1/day · 0% fixes', { timeout: 20_000 });
      await expect(page.locator('.top-bar .activity-strip')).toHaveAttribute('data-shipped-tonight', '1');
      // The pill stays one line at 1280 px; at 390 px the fault-count section below checks it, both figures whole.
      if (width === 1280) await pillFits(page, 'lead after a goal merge', 1280);
      // Then the flow read fails; a reactive fix merges, and the pill keeps the last value with its age — never NaN, never empty.
      flowDown = true;
      await mergeNow(engine, { goal: 'Faster trials', faultKey: 'trial-host-fault' });
      await expect(page.locator('.top-bar .activity-strip')).toHaveAttribute('data-shipped-tonight', '2', { timeout: 20_000 });
      await expect(pace, `${width}px: a failed flow read keeps the last value with its age`).toHaveText(/^Milestones 1\/day · 0% fixes · (just now|\d+ ?m(in)? ago)$/, { timeout: 20_000 });
      await expect(pace).not.toContainText('NaN');
      // The dashboard reports the failed read to the Caretaker (GY-5269): one fault.
      await expect(page.locator('header.main-top-bar .caretaker-pill')).toHaveAttribute('data-caretaker-faults', '1', { timeout: 20_000 });
      // The read recovers on the next merge: the reactive fix now counts.
      flowDown = false;
      await mergeNow(engine, { goal: 'Faster trials' });
      await expect(pace, `${width}px: the pill recovers once the flow reads again`).toHaveText('Milestones 2/day · 33% fixes', { timeout: 20_000 });

      // GY-5437: the dashboard reports real faults to the control plane — 12, then 128, one per page — and a phone's pill
      // still reads 'Caretaker: N faults · 0 min ago' whole on one line.
      if (width === 390) {
        let reported = 1; // the failed flow read above
        for (const total of [12, 128]) {
          for (; reported < total; reported++) {
            const fault = await fetch(`${url}/api/caretaker/faults`, { method: 'POST', headers: { Authorization: 'Bearer test-human-owner', 'Content-Type': 'application/json' },
              body: JSON.stringify({ route: `page-${reported + 1}`, kind: 'error', detail: 'A script error escaped the page.', version: null }) });
            expect(fault.status).toBe(200);
          }
          await page.reload();
          await go(page, 'Work');
          const count = page.locator('header.main-top-bar .caretaker-count');
          await expect(count).toHaveText(`Caretaker: ${total} faults · 0 min ago`, { timeout: 15_000 });
          await pillFits(page, `work with ${total} faults`, 390); // GY-5426: goal velocity and the share of fixes read whole beside the faults
        }
      }

      // Environments is a Settings tab, and says there is no deploy.
      await openSetting(page, 'environments');
      await expect(page.getByRole('heading', { name: 'Environments', exact: true, level: 1 })).toBeVisible();
      await expect(page.locator('[data-deploy="none"]')).toContainText('No deploy configured');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally { await page.close(); await close(); }
  });
}

// GY-5436 — the Caretaker count opens the faults the Caretaker filed in the last 24 h. Over this project's real control
// plane and a second real one standing for Mainworks's install, the loop serves the caretaker's fault requests as it does
// when a run ends (serveCaretakerRequests): each is filed to Mainworks for real, as the project's reporter identity, and
// the control plane keeps where it went. The list names each fault, the Mainworks item it was filed as (a link to it) and
// that it is not in this project's backlog, its key opening that item on Mainworks; over five rows it keeps five and an
// expanding count; a filing Mainworks refused, or could not be reached for, says why in one line with no key; a filing that
// lands while the list is open appears without a reload; with none, the list says so; before the first status is read, with
// every status read failing, the list says the faults were not read yet. On Mainworks's own install the item is this project's:
// its row opens it here and the list folds away.
/** One Mainworks fault as the caretaker's `caretaker fault` command leaves it. */
type Fault = Extract<CaretakerRequest, { command: 'fault' }>;
const fault = (n: number): Fault => ({ command: 'fault', title: `Claude launcher loops on the folder trust prompt ${n}`, description: `Every Builder run ${n} stops at the folder trust prompt.` });

/** The project's loop, its coordinator credential (and the upstream's, when one is named) real 0600 files, as the loop reads them. */
async function loop(url: string, upstream?: { url: string; token: string }) {
  const directory = await temporaryDirectory('header-plain-loop'), credentialFile = join(directory, 'coordinator.token');
  await writeFile(credentialFile, `${bearer('loop')}\n`, { mode: 0o600 });
  if (!upstream) return loopConfig({ url, credentialFile, repository: 'fixture/shop', hostId: 'header-host' });
  const upstreamCredential = join(directory, 'upstream.token');
  await writeFile(upstreamCredential, `${upstream.token}\n`, { mode: 0o600 });
  return loopConfig({ url, credentialFile, repository: 'fixture/shop', hostId: 'header-host', upstream: { url: upstream.url, credentialFile: upstreamCredential } });
}

/** The requests the caretaker's `caretaker fault` command leaves beside its token, served once by the loop. */
async function serve(root: string, config: MasterConfig, ...requests: CaretakerRequest[]) {
  const file = caretakerRequestsFile(join(await temporaryDirectory('header-plain-caretaker'), 'caretaker.token'));
  await writeFile(file, JSON.stringify(requests), { mode: 0o600 });
  return serveCaretakerRequests(root, config, file);
}

for (const width of [1280, 390]) {
  test(`e2e:dashboard-header-plain — GY-5436: the Caretaker count opens the faults the Caretaker filed to Mainworks in the last 24 h under their heading, filed or refused, without a reload, and says none was filed with none at ${width}px`, async ({ page, context }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 900 });
    // The checkout's declaration says how a head is served for an e2e proof, as a real one does: a fault filed carries one.
    const root = await repository({ 'mainworks.json': JSON.stringify({ e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } }) });
    // Mainworks's own install: this project's reporter identity there (what `master peer issue` mints), and a viewer whose
    // token Mainworks refuses when a filing comes with it.
    const mainworks = await startPlane('header_plain_mainworks', { repository: 'cryptob1/mainworks', principals: [
      { id: 'mainworks-loop', role: 'coordinator', sessionKind: 'ai', token: bearer('mainworks-loop') },
      { id: 'fixture-shop', role: 'reporter', token: bearer('reporter') },
      { id: 'viewer', role: 'reader', sessionKind: 'human', token: bearer('viewer') },
    ] });
    const { url, close } = await plane(context, root, [{ id: 'loop', role: 'coordinator', sessionKind: 'ai', token: bearer('loop') }]);
    type Filed = { key: string; reportedBy?: string; title: string };
    const items = (plane: string, token: string) => fetch(`${plane}/api/work`, { headers: { Authorization: `Bearer ${token}` } }).then(response => response.json() as Promise<Filed[]>);
    try {
      await openWork(page, url);
      const pill = page.locator('header.main-top-bar .caretaker-pill'), count = pill.locator('summary.caretaker-count');
      const panel = pill.locator('.caretaker-faults-panel');
      const filedPart = 'Filed to Mainworks · 24 h';
      const list = page.getByRole('list', { name: filedPart, exact: true }), rows = list.getByRole('listitem');
      await expect(count, 'with no fault the count is the quiet pill, and still opens its list').toHaveText(/Caretaker ✓ \d+ min ago/);

      // No fault was filed in 24 h and none is open here: the list opens, and the filed part says so under its heading.
      await count.click();
      await expect(panel).toBeVisible();
      await expect(panel.locator('.caretaker-panel-line')).toHaveText('None filed to Mainworks in 24 h');
      await expect(rows).toHaveCount(0);
      await expect(panel.getByRole('heading'), 'with nothing open here the filed part stands alone').toHaveText([filedPart]);
      await count.click();
      await expect(panel).toBeHidden();

      // The caretaker reports six Mainworks faults; the loop files each to Mainworks's install, once, as the project's reporter.
      const six = Array.from({ length: 6 }, (_, n) => fault(n + 1));
      const served = await serve(root, await loop(url, { url: mainworks.url, token: bearer('reporter') }), ...six);
      expect(served.match(/Filed GY-\d+ to the upstream install\. /g) ?? [], `the loop's result line names each filing: ${served}`).toHaveLength(6);
      const filed = (await items(mainworks.url, bearer('mainworks-loop'))).filter(item => item.reportedBy === 'fixture-shop');
      expect(filed.map(item => item.title).sort(), 'each fault is an item on Mainworks').toEqual(six.map(request => request.title).sort());
      expect(await items(url, bearer('loop')), 'none of them is an item in this project').toEqual([]);

      // Open again: the list arrived by the live poll with five rows and the expanding count, over the six filings made.
      await count.click();
      await expect(rows, 'over five filings the list keeps five rows').toHaveCount(5, { timeout: 15_000 });
      await expect(panel).not.toContainText('None filed to Mainworks in 24 h');
      await expect(panel.getByRole('heading', { name: filedPart, exact: true }), 'the filings sit under their own plain heading').toBeVisible();
      await expect(rows.filter({ hasText: fault(1).title }), 'the oldest filing waits behind the count').toHaveCount(0);
      await expect(rows.first(), 'the newest filing leads').toContainText(fault(6).title);
      await checkBuilderList(panel, 'li', 6);
      // Expanded, newest filing first, each row names the fault, the Mainworks item it was filed as (a link to it) and that
      // it is not in this project's backlog.
      await panel.getByRole('button', { name: 'Show 1 more', exact: true }).click();
      await expect(rows).toHaveCount(6);
      for (const [index, request] of [...six].reverse().entries()) {
        const row = rows.nth(index), item = filed.find(entry => entry.title === request.title)!;
        await expect(row).toContainText(request.title);
        await expect(row).toContainText(`· filed to Mainworks as ${item.key} · not in this project's backlog`);
        await expect(row.getByRole('link'), 'the key opens the item on Mainworks').toHaveAttribute('href', `${mainworks.url}/#${item.key}`);
        await rowReadsWhole(row, width);
      }
      // The key opens that item on Mainworks's install, in a tab of its own; this page and its list stay.
      const [abroad] = await Promise.all([context.waitForEvent('page'), rows.filter({ hasText: fault(6).title }).getByRole('link').click()]);
      await expect(abroad, 'the link opens the item on Mainworks').toHaveURL(`${mainworks.url}/#${filed.find(item => item.title === fault(6).title)!.key}`);
      await abroad.close();
      await expect(panel, 'the list stays open on this page').toBeVisible();
      await expect(rows).toHaveCount(6);

      // A seventh fault is reported while the list is open, this time with the credential Mainworks refuses: the loop keeps
      // why it was not filed, and its row appears without a reload.
      await page.evaluate(() => { (window as unknown as { kept: boolean }).kept = true; });
      const refused = await serve(root, await loop(url, { url: mainworks.url, token: bearer('viewer') }), fault(7));
      expect(refused).toMatch(/^Mainworks fault not filed: 403 Operator permission required\. /);
      await expect(rows, 'the new filing appears while the list is open').toHaveCount(7, { timeout: 15_000 });
      let newest = rows.first();
      await expect(newest, 'the newest filing leads the list').toContainText(fault(7).title);
      await expect(newest).toContainText('· not filed: 403 Operator permission required');
      await expect(newest.getByRole('link'), 'a refused filing shows no key at all').toHaveCount(0);
      await expect(newest).not.toContainText(/GY-\d+/);
      await rowReadsWhole(newest, width);
      expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept), 'the page was not reloaded').toBe(true);

      // An eighth fault, with no way to reach Mainworks at all: the loop keeps that too, in one line, with no key.
      const unreachable = await serve(root, await loop(url, { url: 'http://127.0.0.1:9', token: bearer('reporter') }), fault(8));
      expect(unreachable).toMatch(/^Mainworks fault not filed: the Mainworks install could not be reached \(.+\)\. $/);
      await expect(rows).toHaveCount(8, { timeout: 15_000 });
      newest = rows.first();
      await expect(newest).toContainText(fault(8).title);
      await expect(newest).toContainText('· not filed: the Mainworks install could not be reached (');
      await expect(newest.getByRole('link')).toHaveCount(0);
      await rowReadsWhole(newest, width);
      expect((await items(mainworks.url, bearer('mainworks-loop'))).filter(item => item.reportedBy === 'fixture-shop'), 'Mainworks holds the six filed faults and neither failed one').toHaveLength(6);

      // On Mainworks's own install the item is this project's: the loop records it with the item's address here, its row
      // claims no backlog line, and clicking it opens the item on this page, the list folding away.
      const post = (path: string, token: string, body: unknown) => fetch(`${url}/api/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `gy-5436-${path}` }, body: JSON.stringify(body) });
      const own = await (await post('work', 'test-human-owner', { title: 'A fault in this project', type: 'bug', why: 'It proves the local row.', simplest: 'One filed fault.', criteria: [{ id: 'AC-1', text: 'Filed', proofs: ['e2e:fixture'] }] })).json() as { key: string };
      expect(own.key).toMatch(/^GY-\d+$/);
      expect((await post('caretaker/filings', bearer('loop'), { faultKey: 'caretaker-fault:own', title: 'A fault in this project', key: own.key, href: `#${own.key}`, reason: null })).status).toBe(200);
      await expect(rows).toHaveCount(9, { timeout: 15_000 });
      newest = rows.first();
      await expect(newest).toContainText(`· filed as ${own.key}`);
      await expect(newest).not.toContainText('backlog');
      await expect(newest.getByRole('link')).toHaveAttribute('href', `#${own.key}`);
      await rowReadsWhole(newest, width);
      // The open list stays on screen, above the page, and the page does not scroll sideways.
      const open = (await panel.boundingBox())!;
      expect(open.x).toBeGreaterThanOrEqual(0);
      expect(open.x + open.width).toBeLessThanOrEqual(width);
      expect(open.y + open.height).toBeLessThanOrEqual(900);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width} px`).toBe(true);
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: `${shots}/filed-faults-${width}.png` });
      await newest.getByRole('link').click();
      await expect(page).toHaveURL(new RegExp(`#${own.key}$`));
      await expect(page.locator('article.item-page'), 'the local item opens on this page').toBeVisible();
      await expect(panel, 'and the list folds away').toBeHidden();

      // Back on Work from another page the count opens the list afresh: nine filings keep five rows and an expanding count
      // over the rest.
      await go(page, 'Lead');
      await go(page, 'Work');
      await count.click();
      await checkBuilderList(panel, 'li', 9);
      await count.click();
      await expect(panel).toBeHidden();
    } finally { await page.close(); await close(); await mainworks.close(); }
  });
}

// GY-5436 AC-2: before the first status is read — offline, every status read failing — nothing is known about the faults. The pill
// reads 'Reconnecting…' with no count and no all-clear, and the list it opens says the faults were not read yet: no heading, no
// empty-state line. Once the status answers, the list still open, it fills in where it stands, with no click and no reload. The
// page reports its own failed read (GY-5269), so what it then lists under 'Open here' is that one fault, the count the header
// shows, under a filed part that says none was filed.
for (const width of [1280, 390]) {
  test(`e2e:dashboard-header-plain — GY-5436: offline before the first status is read, the Caretaker count opens a list that says the faults were not read yet, and it fills in once the status answers at ${width}px`, async ({ page, context }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 900 });
    const root = await repository();
    const { url, close } = await plane(context, root);
    try {
      let offline = true;
      await page.route('**/api/status', route => offline ? route.abort('connectionrefused') : route.fallback());
      await openWork(page, url);
      const pill = page.locator('header.main-top-bar .caretaker-pill'), count = pill.locator('summary.caretaker-count');
      const panel = pill.locator('.caretaker-faults-panel');
      await expect(count, 'offline before the first status, the pill reads no count and no all-clear').toHaveText('Reconnecting…', { timeout: 15_000 });
      await count.click();
      await expect(panel).toHaveText('Faults not read yet');
      await expect(panel.getByRole('heading')).toHaveCount(0);
      await expect(panel.getByRole('list')).toHaveCount(0);
      await rowReadsWhole(panel.locator('.caretaker-panel-line'), width);
      const box = (await panel.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width} px`).toBe(true);

      // The status answers on a later poll, the list still open: it fills in where it stands.
      await page.evaluate(() => { (window as unknown as { kept: boolean }).kept = true; });
      offline = false;
      await expect(count, 'once the first status is read the pill counts the fault the page reported').toHaveText('Caretaker: 1 fault · 0 min ago', { timeout: 15_000 });
      await expect(panel.getByRole('heading')).toHaveText(['Filed to Mainworks · 24 h', 'Open here']);
      await expect(panel.locator('.caretaker-panel-line')).toHaveText('None filed to Mainworks in 24 h');
      const here = page.getByRole('list', { name: 'Caretaker faults', exact: true }).getByRole('listitem');
      await expect(here).toHaveCount(1);
      await expect(here).toContainText('Dashboard read failed: GET /api/status did not answer');
      await rowReadsWhole(here, width);
      await expect(panel).not.toContainText(/No faults|Faults not read/);
      expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept), 'the page was not reloaded').toBe(true);
    } finally { await page.close(); await close(); }
  });
}
