import { test, expect, type Browser, type Locator, type Page, type Route } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { readFile, rm, symlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { delimiter, join, resolve } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { signInDatabase } from '../tests/helpers/sign-in-database';
import { openLivePlane, signIn, signInWithLink } from './signed-in';
import { boardFromStatus } from '../src/model/board';
import { dashboardCounts } from '../src/model/dashboard-snapshot';
import { serveXterm } from './xterm';
import { checkBuilderList } from './builder-ui-preflight';
import { saveMasterState } from './master-state';
import { encodeLoopCheckoutTrust, encodeLoopLastReview, encodeLoopPanes, loopFetchRefusalHeader, loopLastReviewHeader, loopPanesHeader, loopPresenceHeader, loopStallAlarmHeader, loopStepFailureHeader, loopSupervisionHeader, loopWorkerGrowthHeader, loopCheckoutTrustHeader } from '../src/model/loop-presence';
import { coordinationViewHeader } from '../src/server/work-view';
import { lifecycle } from '../tests/helpers/work-lifecycle';
import { itemObservation } from '../tests/helpers/observation-fixture';
import { deliverThroughLedger } from '../tests/helpers/ledger-delivery';
import { mergeIntent } from '../tests/helpers/merge-ledger';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { gitRepo } from '../tests/helpers/git-repo';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';

// e2e:ui-lead — GY-4958 (Factory UI 6/7): the Lead page is four tabs — Conversation, Live session,
// History and Product — with decisions, the latest update and the composer first, and held and
// not-moving work one collapsed line each (docs/design/factory-ui/index.html, parity-lead.png).
// GY-5305: this spec asserts relative text ("0 min ago"), so it reads no clock of its own: the
// wall-clock audit in tests/browser-burst-cause-pinned.test.ts flags a spec that does. A relative
// instant comes from the plane's own database clock, as the Overview test at the end of this file does.

const settled = { timeout: 15_000 };
const shots = 'test-results/screenshots/ui-lead';
const spendAsk = 'Approve 2 more agent seats so more builders can work — same plan, 2 more seats.';
const watchNote = 'You are watching: people who can steer the Lead may message and act.';

async function aboveFold(locator: Locator, height: number, label: string) {
  await expect(locator, label).toBeVisible(settled);
  const box = (await locator.boundingBox())!;
  expect(box.y, `${label} starts on screen`).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height, `${label} above the fold`).toBeLessThanOrEqual(height);
}
/** GY-5240: every card showing in the feed is whole — its text and its buttons — with nothing above clipping it. */
async function wholeCards(page: Page, label: string) {
  const feed = page.locator('.lead-feed');
  await page.waitForTimeout(500);
  const [header, list] = await Promise.all([page.locator('header.main-top-bar'), feed].map(async box => (await box.boundingBox())!));
  expect(list.y, `${label}: the feed starts below the header`).toBeGreaterThanOrEqual(header.y + header.height);
  let showing = 0;
  for (const card of await feed.locator('.lead-card').all()) {
    const box = (await card.boundingBox())!;
    if (box.y + box.height <= list.y || box.y >= list.y + list.height) continue;
    showing++;
    // 1 px for the feed's whole-pixel scroll offset; the cut this catches is a card's height.
    expect(box.y, `${label}: a showing card is not cut off at the top`).toBeGreaterThanOrEqual(list.y - 1);
    expect(box.y + box.height, `${label}: a showing card is not cut off at the bottom`).toBeLessThanOrEqual(list.y + list.height + 1);
  }
  expect(showing, `${label}: a card shows`).toBeGreaterThan(0);
}
/** AC-1 (GY-5175): at 390 px every card showing in the feed shows its whole text, and the line under the
 *  composer sits whole above the bottom navigation (GY-5362: the version label sits in the account menu). */
async function phoneBoxes(page: Page, footer: Locator, label: string) {
  await expect(footer, `${label}: footer`).toBeVisible(settled);
  await expect(page.locator('.version-label:visible'), `${label}: no version label stands over the page`).toHaveCount(0);
  await wholeCards(page, label);
  const [nav, note] = await Promise.all([page.locator('.shell-body>.main-nav'), footer].map(async box => (await box.boundingBox())!));
  expect(await footer.evaluate(element => element.scrollHeight - element.clientHeight), `${label}: footer clipped`).toBeLessThanOrEqual(0);
  const clip = await footer.evaluate(element => element.closest('.lead-conversation')!.getBoundingClientRect().bottom);
  expect(note.y + note.height, `${label}: footer cut off by the conversation`).toBeLessThanOrEqual(clip);
  expect(note.y + note.height, `${label}: footer over the bottom navigation`).toBeLessThanOrEqual(nav.y);
}
/** GY-5170: painted whole where it stands — near every corner it is this element, not clipped by a scroll box or under the navigation. */
async function painted(locator: Locator, label: string) {
  await expect(locator, label).toBeVisible(settled);
  const whole = await locator.evaluate(node => {
    const box = node.getBoundingClientRect();
    if (box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > innerWidth) return false;
    const inset = Math.min(8, box.width / 3, box.height / 3); // past a rounded corner, still at the box's edges
    return [[box.left + inset, box.top + inset], [box.right - inset, box.top + inset], [box.left + inset, box.bottom - inset], [box.right - inset, box.bottom - inset]]
      .every(([x, y]) => { const hit = document.elementFromPoint(x, y); return hit !== null && (hit === node || node.contains(hit)); });
  });
  expect(whole, `${label} is painted whole on screen`).toBe(true);
}
/** GY-5170: every box of `text` inside `row` lies within the row and the screen, so it is read, not cut off. */
const textInside = (row: Locator, text: string) => row.evaluate((node, wanted) => {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const at = current.textContent!.indexOf(wanted);
    if (at < 0) continue;
    const range = document.createRange(); range.setStart(current, at); range.setEnd(current, at + wanted.length);
    const outer = node.getBoundingClientRect();
    return [...range.getClientRects()].every(rect => rect.left >= outer.left - 0.5 && rect.right <= outer.right + 0.5 && rect.top >= outer.top - 0.5 && rect.bottom <= outer.bottom + 0.5 && rect.right <= innerWidth && rect.bottom <= innerHeight);
  }
  return false;
}, text);
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** A page signed in as one fixed token, as a saved session reads. */
async function openAs(browser: Browser, url: string, token: string, hash: string, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  await serveXterm(context);
  const page = await context.newPage();
  await page.addInitScript(value => sessionStorage.setItem('mainworks-token', value), token);
  await page.goto(`${url}/${hash}`);
  return page;
}

// AC-2/AC-3: every route and control the old Lead and Product pages served, as operator and as viewer,
// on the real control plane with the stub herdr Lead pane (tests/helpers/lead-conversation-server.ts).
test('e2e:ui-lead — AC-2/3: steering, live session, history, product brief, goal order and every old control, as operator and viewer', async ({ browser }) => {
  test.setTimeout(420_000);
  const database = await signInDatabase();
  const site = await temporaryDirectory('ui-lead');
  await symlink(process.env.MAINWORKS_BROWSER_DIST!, join(site, 'dist'));
  const child = fork(resolve('tests/helpers/lead-conversation-server.ts'), [database.url, site], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, PATH: `${resolve('fixtures/herdr-terminal-stub')}${delimiter}${process.env.PATH}`, HERDR_STUB_LOG: join(site, 'herdr.log'), HERDR_STUB_STATE: join(site, 'master.daemon.json'), MAINWORKS_HERDR_CONFIG_HOME: '', MAINWORKS_HERDR_SESSION: '' } });
  const [{ url, items }] = await once(child, 'message') as [{ url: string; items: { watch: string; fix: string; fixKey: string } }];
  const post = (bearer: string, path: string, body: unknown) => fetch(`${url}/api/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify(body) });
  const read = async (path: string) => (await fetch(`${url}/api/${path}`, { headers: { Authorization: 'Bearer test-human-operator' } })).json() as Promise<any>;
  const pages: Page[] = [];
  try {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      // Old routes: #master, #lead/live, #master/history and #product open their tab on the Lead.
      for (const [hash, tab] of [['#master', 'Conversation'], ['#lead/live', 'Live session'], ['#master/history', 'History'], ['#product', 'Product'], ['#lead/product', 'Product']] as const) {
        const page = await openAs(browser, url, 'test-human-operator', hash, viewport); pages.push(page);
        await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible(settled);
        await expect(page.getByRole('tablist', { name: 'Lead views' }).getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true', settled);
        await expect(page.locator('[data-nav="lead"]')).toHaveAttribute('aria-current', 'page');
        await page.context().close();
      }
    }

    // ── Operator ──
    const page = await openAs(browser, url, 'test-human-operator', '#lead', { width: 1280, height: 800 }); pages.push(page);
    const tablist = page.getByRole('tablist', { name: 'Lead views' });
    const conversation = page.getByRole('region', { name: 'Conversation with the Lead' });
    await expect(conversation).toBeVisible(settled);
    await expect(tablist.getByRole('tab')).toHaveText(['Conversation', 'Live session', 'History', 'Product', 'Messages'], settled);
    await expect(page.locator('.lead-status')).toContainText('Lead is working', settled);
    // GY-5170: the SRE action log sits in the default Conversation view, with its count and an empty state.
    let sre = conversation.getByRole('region', { name: 'SRE actions' });
    await expect(sre.getByRole('heading', { name: 'SRE actions' })).toHaveText('SRE actions 0', settled);
    await expect(sre).toContainText('No SRE actions yet; each setting the SRE changes shows here.');
    const recorded = await (await post('test-coordinator', 'sre-actions', { setting: 'Builder concurrency', from: '2', to: '3', reason: 'Builders queue for 40 minutes', metric: 'Merges an hour', before: 8.5 })).json() as { actions: { id: number }[] };
    expect((await post('test-coordinator', 'sre-actions/after', { action: recorded.actions[0].id, after: 9.5 })).ok).toBe(true);
    expect((await post('test-coordinator', 'sre-actions', { setting: 'Reviewer concurrency', from: '1', to: '2', reason: 'Reviews wait an hour', metric: 'Approval to live (minutes)', before: 42 })).ok).toBe(true);
    await page.reload();
    sre = conversation.getByRole('region', { name: 'SRE actions' });
    await expect(sre.getByRole('heading', { name: 'SRE actions' })).toHaveText('SRE actions 2', settled);
    // Each line: the setting, the number it expects to move, before and after; the reason stays in History.
    await expect(sre.locator('li')).toHaveText([
      /^Reviewer concurrency 1 → 2 · Approval to live \(minutes\) 42 → … · \d+[smhd]$/,
      /^Builder concurrency 2 → 3 · Merges an hour 8\.5 → 9\.5 \(\+1\) · \d+[smhd]$/,
    ]);
    await expect(sre).not.toContainText('No SRE actions yet');
    // Twenty recorded actions, the newest measured: before any click, at 1280x800, 1366x768 and 390x844, the five
    // newest rows and the count that expands are painted whole, the newest row's numbers inside it, and the composer on screen.
    for (let n = 3; n <= 19; n++) expect((await post('test-coordinator', 'sre-actions', { setting: 'Trial slots', from: String(n), to: String(n + 1), reason: 'Trials wait 20 minutes for a slot', metric: 'Merges an hour', before: n })).ok).toBe(true);
    const newest = await (await post('test-coordinator', 'sre-actions', { setting: 'Builder concurrency', from: '3', to: '4', reason: 'Builders still queue', metric: 'Merges an hour', before: 9.5 })).json() as { actions: { id: number }[] };
    expect((await post('test-coordinator', 'sre-actions/after', { action: newest.actions[0].id, after: 11 })).ok).toBe(true);
    const firstView = async (total: number, more: string, off: boolean) => {
      for (const viewport of [{ width: 1280, height: 800 }, { width: 1366, height: 768 }, { width: 390, height: 844 }]) {
        const view = await openAs(browser, url, 'test-human-operator', '#lead', viewport); pages.push(view);
        const list = view.getByRole('region', { name: 'Conversation with the Lead' }).getByRole('region', { name: 'SRE actions' });
        await expect(list.getByRole('heading', { name: 'SRE actions' })).toHaveText(`SRE actions ${total}`, settled);
        await expect(list.locator('li')).toHaveCount(5);
        const at = `at ${viewport.width}x${viewport.height}${off ? ' with SRE actions off' : ''}`;
        for (const [index, row] of (await list.locator('li').all()).entries()) await painted(row, `SRE row ${index + 1} ${at}`);
        await painted(list.getByRole('button', { name: more, exact: true }), `${more} ${at}`);
        if (off) await painted(list.locator('[data-sre-off]'), `the off line ${at}`);
        await painted(view.locator('#lead-message'), `the composer ${at}`);
        await painted(view.getByRole('button', { name: 'Send', exact: true }), `Send ${at}`);
        const measured = list.locator('li').filter({ hasText: 'Builder concurrency 3 → 4' });
        await expect(measured).toContainText('Builder concurrency 3 → 4 · Merges an hour 9.5 → 11 (+1.5)');
        expect(await textInside(measured, 'Merges an hour 9.5 → 11 (+1.5)'), `the newest row's numbers show whole ${at}`).toBe(true);
        expect(await sideways(view), `SRE actions scroll sideways ${at}`).toBeLessThanOrEqual(0);
        mkdirSync(shots, { recursive: true });
        await view.screenshot({ path: `${shots}/sre-actions-${viewport.width}x${viewport.height}${off ? '-off' : ''}.png` });
        await view.context().close();
      }
    };
    await firstView(20, 'Show 15 more', false);
    // Show 15 more reveals all twenty and Show fewer restores five.
    await page.reload();
    sre = conversation.getByRole('region', { name: 'SRE actions' });
    await checkBuilderList(sre, 'li', 20, settled.timeout);
    // Expanded on a phone, the rows scroll inside the section: the oldest reaches the screen, nothing is clipped and the composer stays.
    const phone = await openAs(browser, url, 'test-human-operator', '#lead', { width: 390, height: 844 }); pages.push(phone);
    const phoneSre = phone.getByRole('region', { name: 'Conversation with the Lead' }).getByRole('region', { name: 'SRE actions' });
    await phoneSre.getByRole('button', { name: 'Show 15 more', exact: true }).click();
    await expect(phoneSre.locator('li')).toHaveCount(20, settled);
    expect(await sideways(phone), 'SRE actions open at 390 px scroll sideways').toBeLessThanOrEqual(0);
    expect(await phone.getByRole('region', { name: 'Conversation with the Lead' }).evaluate(node => node.scrollHeight - node.clientHeight), 'the conversation clips its content').toBeLessThanOrEqual(0);
    await phoneSre.locator('li').last().scrollIntoViewIfNeeded();
    await painted(phoneSre.locator('li').last(), 'the oldest SRE action');
    await painted(phoneSre.getByRole('button', { name: 'Show fewer', exact: true }), 'Show fewer while scrolled');
    await painted(phone.locator('#lead-message'), 'the composer with SRE actions open');
    await phone.context().close();
    // The owner turns SRE actions off: the Conversation says so, the flip is the newest row, and the count still fits.
    expect((await post('test-human-operator', 'sre-actions/switch', { enabled: false })).ok).toBe(true);
    await firstView(21, 'Show 16 more', true);
    expect((await post('test-human-operator', 'sre-actions/switch', { enabled: true })).ok).toBe(true);
    await page.reload();
    await expect(conversation).toBeVisible(settled);
    // Decisions: one collapsed line with its count; open, the request's own choices answer in place.
    const decisions = conversation.locator('[data-decisions]');
    await expect(decisions.locator('summary')).toHaveText('Decisions (1)', settled);
    await decisions.locator('summary').click();
    await expect(decisions).toContainText(spendAsk);
    await expect(decisions.getByRole('button', { name: 'Approve 2 more seats' })).toBeEnabled();
    // Latest update: the Lead's newest reply, above the composer.
    await expect(conversation.getByRole('heading', { name: 'Latest update' })).toBeVisible();
    await expect(conversation.locator('.lead-feed .lead-card.decision').filter({ hasText: 'Messaged the builder of' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Attach an image' })).toBeEnabled();

    // ── Viewer, before the operator acts ──
    const viewer = await openAs(browser, url, 'test-watch', '#lead', { width: 1280, height: 800 }); pages.push(viewer);
    const viewerConversation = viewer.getByRole('region', { name: 'Conversation with the Lead' });
    await expect(viewerConversation).toBeVisible(settled);
    await expect(viewer.locator('#lead-message')).toHaveCount(0);
    await expect(viewerConversation).toContainText(watchNote);
    await viewerConversation.locator('[data-decisions] summary').click();
    await expect(viewerConversation.locator('[data-decisions]').getByRole('button', { name: 'Approve 2 more seats' })).toBeDisabled();
    const viewerPriority = viewerConversation.locator('.lead-card.decision').filter({ hasText: 'moved to P0' });
    for (const name of ['Ask why', 'Do it differently', 'Undo']) await expect(viewerPriority.getByRole('button', { name })).toBeDisabled();
    await expect(viewerConversation.locator('.lead-card.incident').getByRole('button', { name: 'Open the Task' })).toBeEnabled();
    for (const name of ['Live session', 'History', 'Messages', 'Product']) {
      await viewer.getByRole('tablist', { name: 'Lead views' }).getByRole('tab', { name }).click();
      await expect(viewer.getByRole('tabpanel')).toBeVisible();
    }
    await expect(viewer.locator('[data-goal-order]')).toContainText('Fix the flaky release check', settled);
    // The API refuses the viewer's operator actions as before.
    expect((await post('test-watch', `work/${items.fix}/priority`, { priority: 2, reason: 'viewer undo' })).status).toBe(403);
    const before = await read(`work/${items.watch}`);
    expect((await post('test-watch', `work/${items.watch}/answer`, { request: before.humanRequest.id, outcome: 'provided', answer: 'Approve 2 more seats' })).status).toBe(403);
    await viewer.context().close();

    // Operator: the choice answers in place, a decision's Undo reverses it, Ask why prefills the composer.
    await decisions.getByRole('button', { name: 'Approve 2 more seats' }).click();
    await expect(conversation.locator('[data-decisions]')).toHaveCount(0, settled);
    expect((await read(`work/${items.watch}`)).humanRequests.at(-1).answer.choice.id).toBe('approve-2');
    const priority = conversation.locator('.lead-card.decision').filter({ hasText: 'moved to P0' });
    await priority.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(async () => (await read(`work/${items.fix}`)).priority, { timeout: 20_000 }).toBe(2);
    await conversation.locator('.lead-card.decision').filter({ hasText: 'The worker role paused' }).getByRole('button', { name: 'Undo' }).click();
    await expect.poll(async () => (await read('agent-registry/history?limit=5') as { kind: string; change?: { role?: { concurrency: number } } }[]).find(row => row.kind === 'role.set')?.change?.role?.concurrency, { timeout: 20_000 }).toBe(2);
    const message = conversation.locator('.lead-card.decision').filter({ hasText: 'Messaged the builder of' });
    await message.getByRole('button', { name: 'Do it differently' }).click();
    await expect(page.locator('#lead-message')).toHaveValue(/^Do it differently: Messaged/);
    await message.getByRole('button', { name: 'Ask why' }).click();
    await expect(page.locator('#lead-message')).toHaveValue(/^Why: Messaged/);
    // Steering: Send types into the Lead pane and the line is recorded.
    const line = 'Ship the release fix before new pages.';
    await page.locator('#lead-message').fill(line);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(async () => (await read('typed-input')).typed.some((entry: { who: string; text: string }) => entry.who === 'operator' && entry.text === line), { timeout: 20_000 }).toBe(true);
    // A pasted screenshot is attached to the Lead.
    await page.locator('#lead-message').evaluate(input => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'shot.png', { type: 'image/png' }));
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(page.locator('.lead-box-note')).toHaveText('Image sent to the Lead.', settled);
    const paneInput = async () => (await readFile(join(site, 'herdr.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(entry => JSON.parse(entry)).filter(entry => entry.command?.type === 'terminal.input').map(entry => entry.command.text as string).join('');
    await expect.poll(paneInput, settled).toContain(line);
    // A filed task and an incident open their Task.
    await conversation.locator('.lead-card.task').filter({ hasText: 'Fix the flaky release check' }).locator('.lead-what').getByRole('button').click();
    await expect(page.getByRole('heading', { name: /Fix the flaky release check/ })).toBeVisible(settled);
    await page.getByRole('button', { name: '← Back' }).click();
    await expect(conversation).toBeVisible(settled);

    // Live session: the terminal, typing allowed for the operator.
    await tablist.getByRole('tab', { name: 'Live session' }).click();
    await expect(page.locator('.xterm-rows')).toContainText('screen of w1:master', settled);
    // History: recovery events, one short line each with an age; what was typed behind a disclosure.
    await tablist.getByRole('tab', { name: 'History' }).click();
    const history = page.getByRole('region', { name: 'History' });
    await expect(history.getByRole('heading', { name: /Recovery events/ })).toBeVisible(settled);
    const rows = history.locator('.lead-rows li');
    expect(await rows.count()).toBeGreaterThan(3);
    for (const text of await rows.allInnerTexts()) expect(text, 'a history row ends in an age').toMatch(/(\d+[smhd]|just now)( ago)?$/);
    await history.getByText(/^Typed into the Lead \(\d+\)$/).click();
    await expect(history.locator('.typed-input')).toContainText(line, settled);
    // Product: goal order and the product brief.
    await tablist.getByRole('tab', { name: 'Product' }).click();
    await expect(page.locator('[data-goal-order]')).toContainText('Watch a worker', settled);
    await expect(page.getByRole('region', { name: 'Product' })).toContainText(/product brief/i, settled);
    await page.locator('[data-goal-order]').getByRole('button', { name: 'Watch a worker' }).click();
    await expect(page.getByRole('heading', { name: /Watch a worker/ })).toBeVisible(settled);
    await page.getByRole('button', { name: '← Back' }).click();
    // Messages with other installs stay a tab.
    await tablist.getByRole('tab', { name: 'Messages' }).click();
    await expect(page.getByRole('article', { name: 'Thread with install-a' })).toContainText('Cross-install note', settled);
  } finally {
    for (const open of pages) await open.context().close().catch(() => {});
    const ended = once(child, 'exit'); child.send('stop'); await ended;
    await database.close(); await rm(site, { recursive: true, force: true });
  }
});

// GY-5172: with the Lead running, the page shows it within 10 s at both widths, before its terminal answers.
// The status line read the Lead only from the terminal socket, which on the live install answers late
// (xterm.js from a CDN, then herdr reads on a loaded host), so the page said 'Lead is connecting…'. The loop
// names the Lead's pane on its own read; the page shows the Lead running from that, then the terminal's state.
test('e2e:ui-lead — GY-5172: a running Lead shows as running within 10 s at 1280 and 390 px while its terminal has not answered, then as working', async ({ browser }) => {
  test.setTimeout(120_000);
  const database = await signInDatabase();
  const site = await temporaryDirectory('ui-lead-running');
  await symlink(process.env.MAINWORKS_BROWSER_DIST!, join(site, 'dist'));
  const stateFile = join(site, 'master.daemon.json');
  await saveMasterState(stateFile, { master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'working' });
  const child = fork(resolve('tests/helpers/terminal-server.ts'), [database.url, site], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, PATH: `${resolve('fixtures/herdr-terminal-stub')}${delimiter}${process.env.PATH}`, HOME: site, HERDR_STUB_LOG: join(site, 'herdr.log'), HERDR_STUB_STATE: stateFile, MAINWORKS_TEST_BRIDGE_STATE: stateFile, MAINWORKS_HERDR_CONFIG_HOME: '', MAINWORKS_HERDR_SESSION: '' } });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  const terminals = async (type: 'hold-terminals' | 'release-terminals') => { const answered = once(child, 'message'); child.send({ type }); await answered; };
  try {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      // The loop's own read names the Lead's pane, as it does every cycle.
      const read = await fetch(`${url}/api/status`, { headers: { Authorization: 'Bearer test-coordinator', [loopPresenceHeader]: '30',
        [loopPanesHeader]: encodeLoopPanes({ configHome: null, session: null, host: 'host-1', running: true, master: 'w1:master' }) } });
      expect(read.status).toBe(200);
      // The page's terminal has not answered yet, as on a loaded host.
      await terminals('hold-terminals');
      const page = await openAs(browser, url, 'test-human-operator', '#master', viewport);
      const status = page.locator('.lead-status');
      await expect(status, `at ${viewport.width} px the Lead shows as running`).toHaveAttribute('data-lead-state', 'running', { timeout: 10_000 });
      await expect(status).toHaveText('Lead is running');
      expect(await sideways(page), `no sideways scroll at ${viewport.width} px`).toBeLessThanOrEqual(0);
      await page.screenshot({ path: `${shots}/running-${viewport.width}.png`, fullPage: true });
      // The terminal answers: its reading replaces the loop's.
      await terminals('release-terminals');
      await expect(status, `at ${viewport.width} px the Lead shows as working`).toHaveAttribute('data-lead-state', 'working', { timeout: 10_000 });
      await expect(status).toContainText('Lead is working');
      await page.context().close();
    }
  } finally {
    const ended = once(child, 'exit'); child.send('stop'); await ended;
    await database.close(); await rm(site, { recursive: true, force: true });
  }
});

// ── AC-1/4/5: a crowded project with failed and stale states, and a Lead that is not attached ──
const minute = 60_000, hour = 60 * minute;
const NOW = Date.parse('2026-12-05T10:00:00Z');
const at = (offset: number) => new Date(NOW + offset).toISOString();
const item = (n: number, title: string, fields: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, key: `GY-${n}`, title, description: title, type: 'feature', priority: 2, dependencies: [],
  criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }], policy: { checks: ['test'], review: true }, policyRevision: 1, revision: 1, ready: true, epoch: 1,
  lease: null, gates: [], violations: [], workspaces: [], evidence: [], scenarioRequirements: [], sessions: [], candidate: null, submission: null, observation: null,
  blocker: null, reworkRequested: false, createdAt: at(-30 * hour), updatedAt: at(-5 * minute), stage: 'build', stageEnteredAt: at(-20 * minute), ...fields,
});
function crowdedProject() {
  const stuck = Array.from({ length: 25 }, (_, n) => item(100 + n, `Not moving ${n + 1} with a long title that would wrap on a phone`, { stage: n % 3 ? 'test' : 'build', stageEnteredAt: at(-(n + 2) * hour), blocker: 'Trial host unreachable', blockedAt: at(-(n + 2) * hour) }));
  const held = Array.from({ length: 5 }, (_, n) => item(200 + n, `Held ${n + 1}`, { stage: 'ready', stageEnteredAt: at(-3 * hour), hold: true, holdReason: 'Waiting for goal order' }));
  const failed = item(300, 'Shorten the browser check', { stage: 'test', stageEnteredAt: at(-18 * hour), gates: [{ name: 'test', passed: false, reasons: ['Merge trial failed: local browser check'] }] });
  const stale = item(301, 'Clarify queued and running states', { stage: 'build', stageEnteredAt: at(-26 * hour), lease: { owner: 'worker-b', epoch: 1, expiresAt: at(-24 * hour) }, sessions: [{ id: 's-301', owner: 'worker-b', state: 'running', lastActivityAt: at(-25 * hour) }] });
  const delivered = Array.from({ length: 4000 }, (_, n) => item(1000 + n, `Shipped ${n + 1}`, { stage: 'done', stageEnteredAt: at(-n * minute), delivery: { mergedAt: at(-n * minute), mergeSha: String(n % 10).repeat(40), authorizationRevision: 1 } }));
  return { open: [...stuck, ...held, failed, stale], delivered };
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:ui-lead — AC-1/4/5: latest update and composer above the fold over 25 not-moving, 5 held and 4,000 delivered at ${viewport.width}x${viewport.height}`, async ({ page, context }) => {
    test.setTimeout(180_000);
    const { open, delivered } = crowdedProject();
    const counts = dashboardCounts([...open, ...delivered] as never[], NOW, new Date(NOW).setHours(0, 0, 0, 0));
    expect(counts.delivered).toBeGreaterThanOrEqual(4000);
    await page.setViewportSize(viewport);
    const { url, engine, close } = await openLivePlane(context, `ui_lead_${viewport.width}`, { principals: [
      { id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
      { id: 'watcher', role: 'reader', sessionKind: 'human', token: 'test-watch' },
    ] });
    // The Lead's latest update is a real decision on the real ledger: a priority change on a real item.
    const operator = { id: 'operator', role: 'admin', sessionKind: 'human' } as const;
    let goal = await engine.execute(operator, 'create', null, { type: 'chore', title: 'Release check repair', priority: 2, criteria: [{ id: 'AC-1', text: 'Proven', proofs: ['e2e:fixture'] }] }, randomUUID());
    // Earlier decisions fill the feed above it, as on a live Lead, so the feed scrolls.
    for (const title of ['Docs refresh', 'Settings copy', 'Agent seat review']) {
      const earlier = await engine.execute(operator, 'create', null, { type: 'chore', title, priority: 2, criteria: [{ id: 'AC-1', text: 'Proven', proofs: ['e2e:fixture'] }] }, randomUUID());
      await engine.execute(operator, 'priority', earlier!.id, { priority: 1, reason: `${title} waits on the release check.` }, randomUUID());
    }
    goal = await engine.execute(operator, 'priority', goal!.id, { priority: 0, reason: 'The release check blocks every merge.' }, randomUUID());
    await serveXterm(context);
    // No Lead session answers: the page must say the Lead is not attached.
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    const notMoving = open.slice(0, 25).map(row => ({ key: row.key, title: row.title, stage: row.stage, ageMs: NOW - Date.parse(row.stageEnteredAt as string), owner: 'nobody', blocker: row.blocker }));
    const held = open.slice(25, 30).map(row => ({ key: row.key, title: row.title, stage: 'ready', ageMs: 3 * hour, reason: 'Waiting for goal order' }));
    const mock = async (route: Route) => {
      const request = new URL(route.request().url()), path = request.pathname.replace(/^\/api\//, '');
      if (path === 'work-snapshot') {
        const real = await (await route.fetch({ url: `${url}/api/work-snapshot` })).json();
        const closed = request.searchParams.get('view') === 'closed';
        return route.fulfill({ json: { work: closed ? delivered.slice(0, 200) : [...open, ...real.work], counts, now: at(0), jobs: [] } });
      }
      if (path === 'board') return route.fulfill({ json: boardFromStatus(open as never[], NOW, null) });
      if (path === 'not-moving') return route.fulfill({ json: { notMoving, held } });
      if (path === 'status' && route.request().method() === 'GET') {
        const real = await (await route.fetch({ url: `${url}/api/status` })).json();
        return route.fulfill({ json: { ...real, now: at(0), build: { ...real.build, commit: 'c6ddb5d'.padEnd(40, '0') }, production: { observedAt: at(-6 * hour), serving: 'c'.repeat(40), error: 'Production watch has not answered for 6 h', incidents: [] } } });
      }
      return route.fallback();
    };
    await page.route('**/api/**', mock);
    try {
      await signInWithLink(page, url, 'lead');
      const conversation = page.getByRole('region', { name: 'Conversation with the Lead' });
      await expect(conversation).toBeVisible(settled);
      const update = conversation.locator('.lead-feed .lead-card.decision').filter({ hasText: '“Release check repair” moved to P0' });
      await aboveFold(conversation.getByRole('heading', { name: 'Latest update' }), viewport.height, 'Latest update heading');
      await aboveFold(update, viewport.height, 'the latest update');
      await aboveFold(page.locator('#lead-message'), viewport.height, 'the composer');
      await aboveFold(page.getByRole('button', { name: 'Send', exact: true }), viewport.height, 'Send');
      // GY-5240: at 1280 px too, the top card under 'Latest update' shows its whole text and its buttons.
      if (viewport.width === 1280) {
        await wholeCards(page, '1280');
        await painted(update.getByRole('button', { name: 'Ask why' }), 'Ask why');
        await painted(update.getByRole('button', { name: 'Do it differently' }), 'Do it differently');
      }
      if (viewport.width === 390) {
        await expect(conversation).toContainText('Messages you send are queued in this browser', { timeout: 30_000 });
        await phoneBoxes(page, conversation.locator('.lead-box-note').last(), 'operator');
        const watcher = await context.newPage();
        await watcher.setViewportSize(viewport);
        // The viewer sees the real project: nothing held or not moving, so the watch note is the page's last line.
        await watcher.route('**/api/status', mock);
        await watcher.addInitScript(() => sessionStorage.setItem('mainworks-token', 'test-watch'));
        await watcher.goto('/#lead');
        await phoneBoxes(watcher, watcher.getByText(watchNote), 'viewer');
        await watcher.close();
      }
      // Not moving and held: one collapsed line each with its count; open, each row a short status and an age.
      for (const [selector, label, count] of [['[data-not-moving]', 'Not moving', 25], ['[data-held]', 'Held', 5]] as const) {
        const section = conversation.locator(selector), summary = section.locator('summary');
        await expect(summary).toHaveText(`${label} (${count})`, settled);
        await aboveFold(summary, viewport.height, `${label} line`);
        expect((await summary.boundingBox())!.height, `${label} is one line`).toBeLessThan(40);
        await expect(section.locator('li').first()).toBeHidden();
        await summary.click();
        await expect(section.locator('li')).toHaveCount(count);
        for (const row of (await section.locator('li').all()).slice(0, 3)) {
          const status = await row.locator('.muted').innerText();
          expect(status, `${label} row status`).toMatch(/^[a-z]+(, [a-z ]+)? · \d+[mhd]/);
          expect((await row.boundingBox())!.height, `${label} row is one line`).toBeLessThan(40);
        }
        expect(await sideways(page), `${label} open scrolls sideways`).toBeLessThanOrEqual(0);
        await summary.click();
      }
      // Diagnostics stay behind a disclosure and the item keys stay out of the primary view.
      await expect(conversation).not.toContainText('GY-100');
      // The Lead is not attached: the page says so, and messages wait for it.
      await expect(page.locator('.lead-status')).toContainText('Lead is not attached here', { timeout: 30_000 });
      await expect(conversation).toContainText('Messages you send are queued in this browser and go to the Lead when it attaches.');
      expect(await page.locator('[role="alert"]:visible').count(), 'one alert at most').toBeLessThanOrEqual(1);
      expect(await sideways(page)).toBeLessThanOrEqual(0);
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: `${shots}/conversation-${viewport.width}.png`, fullPage: true });
      // No demo or sample control ships.
      await expect(page.getByText(/demo|sample/i)).toHaveCount(0);
      for (const [name, slug] of [['Live session', 'live'], ['History', 'history'], ['Product', 'product']] as const) {
        await page.getByRole('tablist', { name: 'Lead views' }).getByRole('tab', { name }).click();
        await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
        expect(await page.locator('[role="alert"]:visible').count(), `${name}: one alert at most`).toBeLessThanOrEqual(1);
        expect(await sideways(page), `${name} scrolls sideways`).toBeLessThanOrEqual(0);
        await page.screenshot({ path: `${shots}/${slug}-${viewport.width}.png`, fullPage: true });
      }
      await expect(page.locator('[data-goal-order]')).toContainText('Release check repair');
    } finally {
      await page.close();
      await close();
    }
  });
}

// ── GY-5223 AC-1: at 390 px the header's one status pill reads on one line, and its Caretaker count opens the faults it counts ──
const pillHead = 'a'.repeat(40), pillBase = 'b'.repeat(40);
/** The lines the pill's readable text takes, and whether any of it runs past the pill: clipped words kept for readers are skipped. */
const pillText = (pill: Locator) => pill.evaluate(node => {
  const outer = node.getBoundingClientRect(), lines = new Set<number>(); let cut = node.scrollWidth > node.clientWidth;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    let element: HTMLElement | null = text.parentElement, clipped = false;
    for (; element && element !== node && !clipped; element = element.parentElement) {
      const style = getComputedStyle(element);
      clipped = element.classList.contains('caretaker-faults-panel') || element.classList.contains('goal-pace-panel') || style.display === 'none' || style.visibility === 'hidden' || style.clip !== 'auto';
    }
    if (clipped || !text.textContent!.trim()) continue;
    const range = document.createRange(); range.selectNodeContents(text);
    for (const rect of range.getClientRects()) {
      if (!rect.width) continue;
      lines.add(Math.round((rect.top + rect.bottom) / 2));
      cut ||= rect.left < outer.left || rect.right > outer.right;
    }
  }
  return { lines: lines.size, cut, height: outer.height, box: outer.toJSON() };
});

/** GY-5263: each top-bar control paints its text inside its own box (after the clipping it applies), and no two controls overlap. */
const topBarApart = (bar: Locator) => bar.evaluate(header => {
  const problems: string[] = [], name = (node: Element) => `${node.tagName.toLowerCase()}.${[...node.classList].join('.')}`;
  const controls = [...header.children].filter(node => { const box = node.getBoundingClientRect(); return box.width > 0 && box.height > 0; });
  for (const control of controls) {
    const box = control.getBoundingClientRect(), walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (!text.textContent!.trim() || !text.parentElement!.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true })) continue;
      const range = document.createRange(); range.selectNodeContents(text);
      for (const rect of range.getClientRects()) {
        let { left, right, top, bottom } = rect;
        for (let element = text.parentElement; element && element !== header; element = element.parentElement) {
          if (getComputedStyle(element).overflowX === 'visible') continue;
          const clip = element.getBoundingClientRect();
          left = Math.max(left, clip.left); right = Math.min(right, clip.right); top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom);
        }
        if (right - left < 0.5 || bottom - top < 0.5) continue;
        if (left < box.left - 0.5 || right > box.right + 0.5 || top < box.top - 0.5 || bottom > box.bottom + 0.5) problems.push(`'${text.textContent!.trim()}' paints outside ${name(control)}`);
      }
    }
  }
  for (const [index, one] of controls.entries()) for (const other of controls.slice(index + 1)) {
    const a = one.getBoundingClientRect(), b = other.getBoundingClientRect();
    if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) problems.push(`${name(one)} overlaps ${name(other)}`);
  }
  return problems;
});

test('e2e:ui-lead — GY-5223: at 390 px the status pill is one line and its Caretaker count opens the five faults it counts', async ({ page, context }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const policy = repositoryPolicy();
  setRepositoryPolicy({ ...policy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  // GY-5263: the owner's bar is as crowded as theirs: a full-length repository name, and an app main declares, so Open app shows.
  const { root } = await gitRepo({ label: 'ui-lead-pill-checkout', files: { 'mainworks.json': JSON.stringify({ app: { url: 'https://shop.example.com' }, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } }) } });
  const restoreRoot = pointRepositoryRoot(root);
  const { url, engine, close } = await openLivePlane(context, 'ui_lead_pill', { repository: 'cryptob1/mainworks-install-proof', gitRunner: gitRunnerFor(root), principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
  ] });
  const scratch = await temporaryDirectory('ui-lead-pill');
  const operator = { id: 'operator', role: 'admin', sessionKind: 'human' } as const;
  const builder = (n: number) => ({ id: `builder-${n}`, role: 'worker' as const });
  const input = (title: string) => ({ type: 'chore', title, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] });
  const approved = (change: { id: string; revision: number }) => engine.observe(change.id, change.revision, itemObservation(change as never, pillHead, pillBase, { files: [], reviews: [{ reviewer: 'independent', sha: pillHead, state: 'APPROVED' }] }));
  try {
    // Real-sized figures, each written through the plane's own commands: 113 merges today, …
    for (let n = 1; n <= 113; n++) {
      const merged = await approved(await lifecycle(engine, operator, input(`Merged change ${n}`), { claim: builder(n), workspace: { path: await temporaryDirectory(`merged-${n}`, scratch) }, submit: { pr: n } }));
      expect((await deliverThroughLedger(engine, merged.id, n.toString(16).padStart(2, '0').repeat(20))).stage).toBe('done');
    }
    // … twelve changes whose trial passed and that wait on the merge writer (the checks running), …
    for (const n of [14, 15, ...Array.from({ length: 10 }, (_, i) => 200 + i)]) {
      expect((await mergeIntent(engine, await approved(await lifecycle(engine, operator, input(`Waiting change ${n}`), { claim: builder(n), workspace: { path: await temporaryDirectory(`waiting-${n}`, scratch) }, submit: { pr: 1000 + n } })))).stage).toBe('merge');
    }
    // … and 113 Builders, each with a live session: long figures, as the owner's bar carries (GY-5263).
    for (const n of [...Array.from({ length: 13 }, (_, i) => i + 1), ...Array.from({ length: 100 }, (_, i) => 300 + i)]) {
      const claimed = await lifecycle(engine, operator, input(`Running change ${n}`), { claim: builder(n) });
      await engine.execute(builder(n), 'session', claimed.id, { id: `builder-${n}:${claimed.epoch}`, kind: 'implementation', epoch: claimed.epoch, runtime: 'claude', host: 'build-host', transcript: `run:${randomUUID()}`, subject: claimed.key, state: 'running' }, randomUUID());
    }
    // The live loop's own coordination read names the Lead's pane (the fourteenth agent) and five standing faults, in the order the pill counts them.
    const faults = [
      { view: 'lead', summary: 'Stalled: 1 ready item, 1 free worker slot, no launch since 2026-12-07T10:58:00.000Z. Cause: launches waiting: merge trial slots full.' },
      { view: 'setup', summary: 'The checkout carries Claude configuration that no registered Claude account trusts.' },
      { view: 'setup', summary: 'Cycle step dispatch failed the same way ten cycles running: Compiler service unavailable.' },
      { view: 'setup', summary: 'The remote refused the fetch of main: Repository not found.' },
      { view: 'needs-you', summary: 'The worker pool cannot grow: every account is held.' },
    ];
    const read = await fetch(`${url}/api/work-snapshot`, { headers: { Authorization: 'Bearer test-loop', [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '900', [loopSupervisionHeader]: 'autonomous',
      [loopStallAlarmHeader]: encodeLoopCheckoutTrust(faults[0].summary), [loopCheckoutTrustHeader]: encodeLoopCheckoutTrust(faults[1].summary), [loopStepFailureHeader]: encodeLoopCheckoutTrust(faults[2].summary),
      [loopFetchRefusalHeader]: encodeLoopCheckoutTrust(faults[3].summary), [loopWorkerGrowthHeader]: encodeLoopCheckoutTrust(faults[4].summary),
      [loopPanesHeader]: encodeLoopPanes({ configHome: null, session: null, host: 'host-1', running: true, master: 'w1:master' }) } });
    expect(read.status).toBe(200);

    await serveXterm(context);
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await signInWithLink(page, url, 'lead');
    const bar = page.locator('header.main-top-bar'), pill = bar.locator('.caretaker-pill');
    await expect(pill).toHaveAttribute('data-caretaker-faults', '5', settled);
    await expect(bar.locator('[data-open-app]')).toHaveAttribute('href', 'https://shop.example.com');
    await expect(pill.locator('.activity-strip')).toHaveAttribute('data-on-shift', '114', settled);
    await expect(pill.locator('.activity-strip')).toHaveAttribute('data-in-trial', '12');
    await expect(pill.locator('.activity-strip')).toHaveAttribute('data-shipped-tonight', '113');
    /** One line, whole, on screen, and over no other header control. */
    const oneLine = async (label: string) => {
      const { lines, cut, height, box } = await pillText(pill);
      expect(lines, `${label}: the pill reads on one line`).toBe(1);
      expect(cut, `${label}: nothing in the pill is cut off`).toBe(false);
      expect(height, `${label}: the pill is one line tall`).toBeLessThan(40);
      expect(box.x, `${label}: the pill starts on screen`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${label}: the pill ends on screen`).toBeLessThanOrEqual(page.viewportSize()!.width);
      for (const control of await bar.locator(':scope > *:not(.caretaker-pill)').all()) {
        if (!await control.isVisible()) continue;
        const other = (await control.boundingBox())!;
        const apart = other.x >= box.right || other.x + other.width <= box.x || other.y >= box.bottom || other.y + other.height <= box.y;
        expect(apart, `${label}: the pill overlaps ${await control.evaluate(node => node.className)}`).toBe(true);
      }
      expect(await sideways(page), `${label}: the page does not scroll sideways`).toBeLessThanOrEqual(0);
    };
    await oneLine('at 390 px');
    for (const figure of ['114', '12', '113', '5']) await expect(pill).toContainText(figure);
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: `${shots}/status-pill-390.png` });

    // The Caretaker count opens the list of the five faults it counts, each a link to the page that shows it.
    const count = pill.locator('.caretaker-count');
    await expect(pill.locator('summary.caretaker-count')).toHaveAccessibleName('Caretaker: 5 faults · 0 min ago');
    await count.click();
    const list = page.getByRole('list', { name: 'Caretaker faults' }), links = list.getByRole('link');
    await expect(links).toHaveCount(5);
    for (const [index, fault] of faults.entries()) {
      await expect(links.nth(index)).toContainText(fault.summary);
      await expect(links.nth(index)).toHaveAttribute('href', `#${fault.view}`);
    }
    const panel = (await list.boundingBox())!;
    expect(panel.x, 'the list starts on screen').toBeGreaterThanOrEqual(0);
    expect(panel.x + panel.width, 'the list ends on screen').toBeLessThanOrEqual(390);
    await page.screenshot({ path: `${shots}/status-pill-faults-390.png` });
    // The count closes its list, and opens it again.
    await count.click();
    await expect(list).toBeHidden();
    await count.click();
    await expect(list).toBeVisible();
    // A fault opens the page that shows it, and the list closes.
    await links.nth(4).click();
    await expect(list).toBeHidden();
    await expect(page).toHaveURL(/#needs-you$/);
    await expect(page.locator('[data-worker-growth]')).toContainText(faults[4].summary);
    // From another page the same count opens the same list, and leaving the page folds it away.
    await count.click();
    await expect(links).toHaveCount(5);
    await page.screenshot({ path: `${shots}/status-pill-faults-needs-you-390.png` });
    await page.locator('[data-nav="work"]').click();
    await expect(list).toBeHidden();
    await count.click();
    await links.nth(0).click();
    await expect(page).toHaveURL(/#lead$/);
    await page.getByText('Status details', { exact: true }).click();
    await expect(page.getByText(faults[0].summary, { exact: true })).toBeVisible();
    await oneLine('at 390 px on the way back');

    // The wide header keeps the long wording, on one line, with the same list.
    await page.setViewportSize({ width: 1280, height: 800 });
    await oneLine('at 1280 px');
    await expect(count).toHaveText('Caretaker: 5 faults · 0 min ago');
    await count.click();
    await expect(links).toHaveCount(5);
    const wide = (await list.boundingBox())!;
    expect(wide.x).toBeGreaterThanOrEqual(0);
    expect(wide.x + wide.width).toBeLessThanOrEqual(1280);
    await page.screenshot({ path: `${shots}/status-pill-faults-1280.png` });
    await count.click();
    // Between the two, a narrower bar gives way in its activity figures, and the count stays whole on its one line.
    await page.setViewportSize({ width: 1024, height: 800 });
    await oneLine('at 1024 px');
    await expect(count).toHaveText('Caretaker: 5 faults · 0 min ago');
    await expect(count).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: `${shots}/status-pill-1024.png` });
    // GY-5263: at every width, with five faults and long activity figures, no top-bar text paints outside its own control and no two controls overlap.
    // The owner's 1140 px laptop screen at its 125% scale lays the page out 912 CSS px wide.
    for (const [width, label] of [[390, '390 px'], [1024, '1024 px'], [1140, '1140 px'], [912, 'a 1140 px screen at 125% (912 CSS px)'], [1280, '1280 px']] as const) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      await expect(pill).toHaveAttribute('data-caretaker-faults', '5');
      expect(await topBarApart(bar), `at ${label}`).toEqual([]);
      expect(await sideways(page), `at ${label}: the page does not scroll sideways`).toBeLessThanOrEqual(0);
      await page.screenshot({ path: `${shots}/top-bar-${width}.png` });
      // The trimmed count still opens the whole list of five, on screen.
      await count.click();
      await expect(links).toHaveCount(5);
      const opened = (await pill.locator('.caretaker-faults-panel').boundingBox())!;
      expect(opened.x, `at ${label}: the list starts on screen`).toBeGreaterThanOrEqual(0);
      expect(opened.x + opened.width, `at ${label}: the list ends on screen`).toBeLessThanOrEqual(width);
      expect(opened.width, `at ${label}: the list is wide enough to read`).toBeGreaterThanOrEqual(Math.min(320, width - 40));
      await page.screenshot({ path: `${shots}/top-bar-faults-${width}.png` });
      await count.click();
      await expect(list).toBeHidden();
    }

    // Back on the phone, three Builders stand blocked for the Lead to clear: the count reads 8, still on one line, and its list starts with five rows.
    await page.setViewportSize({ width: 390, height: 844 });
    const blocked: { key: string; id: string; epoch: number }[] = [];
    for (const n of [16, 17, 18]) {
      const claimed = await lifecycle(engine, operator, input(`Blocked change ${n}`), { claim: builder(n) });
      await engine.execute(builder(n), 'blocked', claimed.id, { epoch: claimed.epoch, reason: 'Merge trial host refused the launch' }, randomUUID());
      blocked.push(claimed);
    }
    await expect(pill).toHaveAttribute('data-caretaker-faults', '8', settled);
    await expect(count).toHaveAccessibleName('Caretaker: 8 faults · 0 min ago');
    await oneLine('at 390 px with eight faults');
    await count.click();
    const panelBox = page.locator('.caretaker-faults-panel');
    await checkBuilderList(panelBox, 'li', 8);
    await expect(panelBox).not.toContainText('Merge trial host refused the launch');
    await panelBox.getByRole('button', { name: 'Show 3 more', exact: true }).click();
    await expect(panelBox.locator('li')).toHaveCount(8);
    await expect(panelBox.locator('li').filter({ hasText: 'Merge trial host refused the launch · Lead' })).toHaveCount(3);
    for (const { key } of blocked) await expect(panelBox).toContainText(`${key}: Merge trial host refused the launch`);
    const open = (await panelBox.boundingBox())!;
    expect(open.x).toBeGreaterThanOrEqual(0);
    expect(open.x + open.width).toBeLessThanOrEqual(390);
    expect(open.y + open.height, 'the open list ends above the bottom navigation').toBeLessThanOrEqual((await page.locator('.shell-body>.main-nav').boundingBox())!.y);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `${shots}/status-pill-faults-eight-390.png` });
    await panelBox.getByRole('link', { name: new RegExp(`${blocked[0].key}:`) }).click();
    await expect(page.getByRole('list', { name: 'Caretaker faults' })).toBeHidden();
    await expect(page).toHaveURL(/#lead$/);
  } finally {
    setRepositoryPolicy(policy);
    await page.close();
    await close();
    restoreRoot();
  }
});

// GY-5250: a release check whose in-flight wait for test slots is most of its run shows on the Overview
// as waiting for test slots with the minutes waited and what holds them; a failing check on main still says to fix it.
test('e2e:ui-lead — a release check waiting most of its run for test slots says so on the Overview, while a held check names its hold', async ({ page, context }, testInfo) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(15_000);
  const scratch = await temporaryDirectory('overview-slot-wait'), a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40), repository = 'fixture/shop';
  const { root } = await gitRepo({ root: await temporaryDirectory('checkout', scratch) });
  const restore = pointRepositoryRoot(root);
  const plane = await openLivePlane(context, 'overview-slot-wait', {
    repository,
    gitRunner: gitRunnerFor(root),
    principals: [
      { id: 'owner', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
      { id: 'viewer', role: 'reader', token: 'test-viewer' },
    ],
  });
  // GY-5305: the check started 47 min before the plane's own database clock, the clock the status route judges it by.
  const minute = 60_000, serverNow = (await plane.store.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
  const startedAt = new Date(serverNow.getTime() - 47 * minute).toISOString();
  const baseGate = { ...bootstrapGate(repository, a), verified: b, verifiedAt: startedAt };
  await writeGateRecord(gateRecordPath(root), { ...baseGate, inFlight: { tip: c, startedAt, waitedMs: 43 * minute } });
  const openRecovery = async (token: string) => {
    if (await page.getByLabel('Account menu').isVisible()) {
      await page.getByLabel('Account menu').click();
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    }
    await signIn(page, '#overview', token);
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    const alert = page.locator('[data-overview-alert]');
    await expect(alert).toContainText('Release delayed', settled);
    await alert.click();
    const next = page.locator('[data-bottleneck-next]');
    await expect(next).toBeVisible(settled);
    return next;
  };
  const details = page.getByRole('region', { name: 'Details', exact: true });
  try {
    // Waiting check (43 of 47 min waited for test slots): names the wait, minutes waited and what holds them.
    for (const token of ['test-human-operator', 'test-viewer']) {
      await expect(await openRecovery(token)).toHaveText(/^Release check waits for test slots: 43 min of 4[78]; builder checks hold them$/);
      await expect(details).not.toContainText('Fix the release check');
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
        expect(await sideways(page)).toBeLessThanOrEqual(0);
        await page.screenshot({ path: testInfo.outputPath(`overview-slot-wait-${token}-${width}.png`), fullPage: true });
      }
    }

    // Held on main: names the hold's reason (GY-5388).
    await writeGateRecord(gateRecordPath(root), { ...baseGate, inFlight: null, held: { tip: c, reason: 'the batch failed its test check', at: startedAt } });
    await expect(await openRecovery('test-human-operator')).toHaveText('the batch failed its test check');
  } finally {
    restore();
    await plane.close();
  }
});

// GY-5320 AC-1: when master.lastReview is recorded (completed goal, stalled goal, or reactive-fix spike),
// the Lead page Conversation tab displays a compact Plan review summary with when it ran, a short summary,
// and click-to-expand details for the full cause, fitting 1280px and 390px with no horizontal scroll or overlap.
test('e2e:ui-lead — GY-5320: Lead Conversation shows compact Plan review summary with expandable cause at 1280 and 390 px', async ({ page, context }, testInfo) => {
  test.setTimeout(180_000);
  const { url, store, close } = await openLivePlane(context, 'ui_lead_plan_review', {
    principals: [
      { id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
      { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
    ],
  });
  const pollLoop = async (review: { at: string; cause: string } | null) => {
    const response = await fetch(`${url}/api/work-snapshot`, {
      headers: {
        Authorization: 'Bearer test-loop',
        [coordinationViewHeader]: 'coordination',
        [loopPresenceHeader]: '900',
        [loopSupervisionHeader]: 'autonomous',
        [loopLastReviewHeader]: review ? encodeLoopLastReview(review) : 'off',
      },
    });
    expect(response.status).toBe(200);
  };
  try {
    await serveXterm(context);
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize({ width: 1280, height: 800 });
    await signIn(page, '#lead', 'test-human-operator');
    const conversation = page.getByRole('region', { name: 'Conversation with the Lead' });
    await expect(conversation).toBeVisible(settled);

    // Without a recorded plan review, no Plan review line renders.
    await expect(conversation.locator('[data-plan-review]')).toHaveCount(0);

    const serverNow = (await store.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
    const cases = [
      {
        label: 'completed goal',
        at: new Date(serverNow.getTime() - 25 * minute).toISOString(),
        age: /2[56]m ago/,
        short: 'Milestone "Readable map" finished',
        cause: 'Milestone "Readable map" is done: its last item GY-42 merged. Review the plan: check what shipped against the milestone\'s outcome, close stale items, and file what the milestone still needs or set the next milestone.',
        detailText: 'check what shipped against the milestone\'s outcome',
      },
      {
        label: 'stalled goal',
        at: new Date(serverNow.getTime() - 2 * hour).toISOString(),
        age: /2h( 1m)? ago/,
        short: 'Milestone "Quiet alerts" stalled (2 open)',
        cause: `Milestone "Quiet alerts" has 2 open item(s) and none could move since ${new Date(serverNow.getTime() - 3 * hour).toISOString()}: each is held, blocked or waits on an unfinished item. Review the plan: unblock, split, reorder or drop items so the milestone moves.`,
        detailText: 'unblock, split, reorder or drop items so the milestone moves',
      },
      {
        label: 'reactive-fix spike',
        at: new Date(serverNow.getTime() - 10 * minute).toISOString(),
        age: /1[01]m ago/,
        short: 'Reactive fixes 60% (3 of 5)',
        cause: 'Reactive fixes are 3 of 5 merges in the last 24 hours (60%, over 30%). Review the plan: find what keeps breaking and file its root fix ahead of new features.',
        detailText: 'find what keeps breaking and file its root fix ahead of new features',
      },
    ];

    for (const entry of cases) {
      await pollLoop({ at: entry.at, cause: entry.cause });
      await page.reload();
      await expect(conversation).toBeVisible(settled);
      for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        const review = conversation.locator('[data-plan-review]');
        const summary = review.locator('summary');
        const detail = review.locator('.lead-plan-review-cause');
        await expect(summary, `${entry.label} summary visible at ${viewport.width} px`).toBeVisible(settled);
        await expect(summary).toContainText('Plan review');
        await expect(summary).toContainText(entry.age);
        await expect(summary).toContainText(entry.short);
        await expect(detail, `${entry.label} cause collapsed by default at ${viewport.width} px`).toBeHidden();

        const box = (await summary.boundingBox())!;
        expect(box.height, `${entry.label} summary is one compact line at ${viewport.width} px`).toBeLessThan(40);
        expect(box.x, `${entry.label} starts on screen at ${viewport.width} px`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, `${entry.label} ends on screen at ${viewport.width} px`).toBeLessThanOrEqual(viewport.width);
        const composer = (await page.locator('#lead-message').boundingBox())!;
        // GY-5421: with no newer Lead decision the plan review is the latest update, above the composer; either way it never overlaps it.
        expect(box.y + box.height <= composer.y + 1 || box.y >= composer.y + composer.height - 1, `${entry.label} does not overlap composer at ${viewport.width} px`).toBe(true);
        expect(await sideways(page), `${entry.label} collapsed no sideways scroll at ${viewport.width} px`).toBeLessThanOrEqual(0);

        await summary.click();
        await expect(detail, `${entry.label} expands on click at ${viewport.width} px`).toBeVisible();
        await expect(detail).toContainText(entry.detailText);
        expect(await sideways(page), `${entry.label} expanded no sideways scroll at ${viewport.width} px`).toBeLessThanOrEqual(0);
        if (entry.label === 'stalled goal') {
          await page.screenshot({ path: testInfo.outputPath(`plan-review-${viewport.width}.png`), fullPage: true });
        }
        await summary.click();
        await expect(detail).toBeHidden();
      }
    }

    // Clearing lastReview via 'off' hides the Plan review line again.
    await pollLoop(null);
    await page.reload();
    await expect(conversation).toBeVisible(settled);
    await expect(conversation.locator('[data-plan-review]')).toHaveCount(0);
  } finally {
    await page.close();
    await close();
  }
});
