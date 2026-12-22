import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import { RefusedResponse } from '../src/model/refusal.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import type { ChildRun } from '../src/child-runner.js';
import type { HeadlessExec } from '../src/headless-session.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { runCycle } from '../src/daemon/cycle.js';
import { daemonStateSchema, type DaemonState } from '../src/daemon/state.js';
import { goalReviewStep } from '../src/daemon/goal-review.js';
import type { GoalReviewInput, GoalReviewPorts } from '../src/goal-review.js';
import { runGoalReview } from '../src/goal-review.js';
import type { selectAccount } from '../src/master/environments.js';
import { goalReviewOnInstall } from '../src/master/goal-review.js';
import { goalAnchor, goalDelivered, goalItems, goalPages, goalReviewLine, goalReviewViewports, goalReviewsOwed, goalsUnread, goalShotName, goalShortfallItem, itemAlreadyFiled, parseGoalReviewAnswer, type GoalReview } from '../src/model/goal-review.js';
import { noRelease } from '../src/model/release.js';
import type { Principal, Work } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5104: when a deploy makes a goal's last open item live, the loop launches one goal review that opens
// the goal's pages on the install's own running dashboard at 1280x800 and 390x844, judges them against
// the goal's stated outcome, keeps the screenshots on the goal and files each shortfall as an item under
// it. The goal is delivered only once a review finds none.
//
// Over a real control plane: the loop's own step launches the review the loop runs, the board is read as
// the loop reads it, the verdict is the coordinator's write and each shortfall item the operator agent's —
// the identities an install gives the loop. Only the browser and the model are stood in for, each at its
// own boundary; the browser's own script runs for real in tests/goal-review-pages-capture.test.ts.

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const operatorToken = `goal-review-operator-agent-${'z'.repeat(32)}`;
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
useTestStore('goal-review-on-live-install', { repository: 'owner/project', credentials }, async ctx => {
  ({ store, url } = ctx);
  // The operator agent the loop files shortfall items as, set up as an install sets one up.
  await apiOk(url, tokenOf(admin), 'operator-agents', { body: { id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: operatorToken, reason: 'File the goal review\'s shortfall items' } });
});

const all = async () => (await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work);
const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
const events = async (id: string) => (await store.pool.query('SELECT actor, kind FROM events WHERE work_id=$1 ORDER BY seq', [id])).rows as { actor: string; kind: string }[];
/** The loop's own read of the board: the coordination view, with the loop's credential. */
const coordination = async () => {
  const response = await fetch(`${url}/api/work-snapshot`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}`, 'X-Mainworks-View': 'coordination' } });
  assert.equal(response.status, 200);
  return await response.json() as { work: Work[]; now: string };
};

const finding = 'The Map is an unreadable 270 px column at 1280 px.';

test(`unit:goal-review-on-live-install — the deploy that makes a goal's last item live launches one goal review on the running dashboard at both viewports; its screenshots are kept on the goal, each shortfall is filed under the goal, and the goal is delivered only once a review finds none`, { timeout: 120_000 }, async () => {
  const { root } = await gitRepo({ label: 'goal-review-repo' });
  const scratch = await temporaryDirectory('goal-review-loop');
  const credentialFile = join(scratch, 'coordinator.token');
  await writeFile(credentialFile, tokenOf(coordinator), { mode: 0o600 });
  const commit = (message: string, committerDate?: string) => {
    if (committerDate) process.env.GIT_COMMITTER_DATE = committerDate;
    try { git(root, 'commit', '--allow-empty', '-q', '-m', message); } finally { delete process.env.GIT_COMMITTER_DATE; }
    return git(root, 'rev-parse', 'HEAD');
  };
  // One merge from before this week; the rest are this week's.
  const settled = commit('settled imports', new Date(Date.now() - 8 * 24 * 3_600_000).toISOString());
  const base = commit('base'), first = commit('GY-1'), last = commit('GY-2');
  const merged = (mergeSha: string) => ({ mergedAt: new Date().toISOString(), mergeSha, authorizationRevision: 1 });
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  const goal = 'Readable map of Mainworks', outcome = 'The owner reads the whole Map of Mainworks at a glance on a laptop and a phone.';
  const item = (key: string, title: string, extra: Partial<Work> = {}) => workFixture({ id: randomUUID(), key, title, goal, why: `${title} helps the owner.`, stage: 'done', ready: true,
    criteria: [{ id: 'AC-1', text: `Item criterion of ${key}`, proofs: ['unit:x'] }], delivery: merged(base), ...extra });
  const other = (key: string, title: string, mergeSha: string) => workFixture({ id: randomUUID(), key, title, goal: title, why: `${title} helps the owner.`, stage: 'done', delivery: merged(mergeSha) });
  const anchor = item('GY-1', goal, { why: outcome, delivery: merged(first) });
  const lastItem = item('GY-2', 'Map columns fit 390 px', { stage: 'acceptance' as Work['stage'], delivery: undefined });
  const quiet = other('GY-9', 'Quiet alerts', base), deploys = other('GY-7', 'Clear deploys', base), imports = other('GY-8', 'Settled imports', settled);
  const insert = async (...work: Work[]) => { for (const entry of work) await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [entry.id, JSON.stringify(entry)]); };
  const deliver = (work: Work, mergeSha: string) => store.pool.query('UPDATE work_items SET document=$2 WHERE id=$1', [work.id, JSON.stringify({ ...work, stage: 'done', delivery: merged(mergeSha) })]);
  await insert(anchor, lastItem, quiet, deploys, imports);

  // The stood-in browser and model, each doing what the real one does at its boundary: the capture writes
  // every page at both viewports and reports what it measured; the judge answers from the prompt it was given.
  const captures: { url: string; pages: string[]; viewports: string[] }[] = [], prompts: string[] = [], lines: string[] = [];
  const held = new Set(['Quiet alerts']);
  let hold: Promise<void> | null = null, release: (() => void) | undefined, captured = () => {}, dashboardDown = false, judgeDown = false, gitDown = false, refusals = 0, refuseVerdict = false, skew = 0;
  let answer = (prompt: string) => /"(?:Quiet alerts|Clear deploys)"/.test(prompt) ? JSON.stringify({ reading: 'Every page shows the goal live', shortfalls: [] })
    : `Reviewed.\n${JSON.stringify({ shortfalls: [{ finding, screenshot: goalShotName('map', 1280) }] })}`;
  const run: ChildRun = async (command, args) => {
    assert.equal(command, process.execPath, 'the capture is the loop\'s own child process');
    assert.ok(args![0]!.endsWith('scripts/goal-review-pages.mjs'), `the capture runs the goal review's script: ${args![0]}`);
    const arg = (name: string) => args![args!.indexOf(name) + 1]!;
    assert.equal((await readFile(arg('--token-file'), 'utf8')).trim(), tokenOf(coordinator), 'signed in with the loop\'s own credential');
    const pages = arg('--pages').split(','), out = arg('--out');
    captures.push({ url: arg('--url'), pages, viewports: arg('--viewports').split(',') });
    if (held.has(arg('--goal'))) { captured(); await hold; }
    if (dashboardDown) throw new Error('node scripts/goal-review-pages.mjs exited with code 1: Target page, context or browser has been closed');
    const shots: string[] = [], notes: Record<string, string> = {};
    for (const page of pages) for (const { width } of goalReviewViewports) {
      const name = goalShotName(page, width);
      await writeFile(join(out, name), png);
      shots.push(name);
      if (page === 'map' && width === 390) notes[name] = 'the page scrolls 40 px sideways at 390 px';
    }
    return JSON.stringify({ shots, notes });
  };
  const headless: HeadlessExec = async (_command, args, options) => {
    const prompt = options.stdin ?? args.find(arg => arg.includes('You are the milestone reviewer')) ?? args.at(-1) ?? '';
    prompts.push(prompt);
    if (judgeDown) throw new Error('the runtime exited');
    return answer(prompt);
  };
  const select: typeof selectAccount = async () => ({ account: { name: 'goal-review', kind: 'claude', environment: {} } as never, health: null, skipped: [], release: async () => true });
  const mutate = async (path: string, body: unknown, requestId?: string) => {
    if (refusals > 0) { refusals--; throw new Error(`Mainworks refused ${path} (503)`); }
    if (refuseVerdict && (body as { state?: string }).state === 'shortfalls') { refuseVerdict = false; throw new Error(`Mainworks refused ${path} (503)`); }
    return apiOk(url, tokenOf(coordinator), path, { body, key: requestId });
  };
  // As the loop's own operator-agent call answers: the item, or the plane's refusal itself (src/daemon/effects-production.ts asOperatorAgent).
  const createWork = async (body: unknown, requestId: string): Promise<{ key: string }> => {
    const refused = await api(url, operatorToken, 'work', { body, key: requestId });
    if (refused.status !== 200) throw new RefusedResponse(`Mainworks refused work (${refused.status}): ${refused.body?.error ?? ''}`, refused.status, refused.body);
    return refused.body;
  };
  const reads = () => mergeWriterReadsFixture({ serveRecord: async () => null, git: async args => { if (gitDown) throw new Error(`fatal: bad object ${args.at(-1)}`); return git(root, ...args); }, gate: { root, repository: config.repository } });
  const ports = { run, headless, select, mutate, createWork, served: () => null };

  const config = loopConfig({ url, credentialFile, cliPath: '/bin/mainworks' });
  const state = loopState(config);
  const launched: string[] = [];
  const cycle = async (served: string, wait = true) => {
    const snapshot = await coordination();
    const effects = loopEffects({
      persist: async () => {},
      servingCommit: () => served,
      goalReview: (input: GoalReviewInput) => { launched.push(input.goal); return goalReviewOnInstall(root, config, input, ports); },
      mergeWriter: reads(),
    } as unknown as Partial<import('../src/daemon/effects.js').DaemonEffects>);
    const runs = await goalReviewStep({ config, state, effects, snapshot: { work: snapshot.work, now: snapshot.now }, clock: Date.parse(snapshot.now) + skew, log: (line: string) => lines.push(line) } as unknown as Cycle);
    return wait ? Promise.all(runs) : runs;
  };

  // The checkout has not fetched what is served yet: the deploy is read again next cycle, not crossed off.
  gitDown = true;
  await cycle(base);
  assert.deepEqual([launched, state.goalReview.served], [[], null], 'a deploy the checkout cannot list yet launches nothing and stays to be read again');
  gitDown = false;

  // The loop's first read of what is served owes one review to each goal it already serves live, merged
  // this week — one at a time — and none to one merged before this week.
  hold = new Promise<void>(resolve => { release = resolve; });
  const capturing = new Promise<void>(resolve => { captured = resolve; });
  const [quietRun] = await cycle(base, false);
  await capturing;
  assert.deepEqual(launched, ['Quiet alerts'], 'a goal the install already serves live is owed one review, found by its merge this week');
  assert.ok(lines.some(line => line.includes('goal review of "Quiet alerts" launched')), 'the launch is logged');
  assert.deepEqual(daemonStateSchema.parse(JSON.parse(JSON.stringify(state))).goalReview.pending, ['Quiet alerts', 'Clear deploys'], 'the goals a deploy made live are kept on the loop\'s cursor as it is persisted');
  assert.deepEqual((await coordination()).work.find(work => work.key === 'GY-9')!.goalReview?.state, 'running', 'the board shows the review running');

  // While it runs, a deploy that leaves the map goal's last item open launches nothing, and the other live goal waits.
  await cycle(first);
  assert.deepEqual(launched, ['Quiet alerts']);
  release!(); hold = null;
  await quietRun;
  assert.equal((await stored(quiet.id)).goalReview?.state, 'delivered');
  await cycle(first);
  assert.deepEqual(launched, ['Quiet alerts', 'Clear deploys'], 'the next owed goal is reviewed once the first settles');
  assert.equal((await stored(deploys.id)).goalReview?.state, 'delivered');
  await cycle(first);
  assert.deepEqual(launched, ['Quiet alerts', 'Clear deploys'], 'and never again for the same items');
  assert.deepEqual(state.goalReview.pending, [], 'each settled review leaves the cursor');
  assert.equal((await stored(imports.id)).goalReview, undefined, 'a goal merged before this week rests unreviewed');

  // The last item merges and the deploy serving it makes the goal live: one review.
  await deliver(lastItem, last);
  assert.equal(goalReviewLine((await coordination()).work, goal), 'Milestone review waits for the deploy');
  await cycle(last);
  assert.deepEqual(launched, ['Quiet alerts', 'Clear deploys', goal], 'one goal review launch');
  assert.deepEqual(captures.at(-1), { url, pages: ['goals', 'map'], viewports: ['1280x800', '390x844'] }, 'the goal on the Goals page and the page its outcome names, on the install\'s running dashboard, at both viewports');
  const prompt = prompts.at(-1)!, escapedUrl = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(prompt, new RegExp(`The milestone's stated outcome: ${outcome}`), 'judged against the goal\'s stated outcome');
  assert.match(prompt, new RegExp(`running dashboard at ${escapedUrl}`), 'on the install\'s running dashboard, with its own repository and data');
  assert.doesNotMatch(prompt, /Item criterion of/, 'not against any item\'s criteria');
  const names = ['goals', 'map'].flatMap(page => [1280, 390].map(width => goalShotName(page, width)));
  for (const name of names) assert.ok(prompt.includes(`- ${name}: `), `${name} is read by the judge`);
  assert.match(prompt, /goal-review-map-390\.png: \S+ \(the page scrolls 40 px sideways at 390 px\)/, 'with what the capture measured of each page');
  assert.deepEqual(await readdir(join(root, '.mainworks-goal-review')), [], 'the screenshots leave the checkout once they are kept on the goal');

  // The review and its screenshots are kept on the goal; the shortfall is an item under the goal with its screenshot.
  const reviewed = (await stored(anchor.id)).goalReview!;
  assert.deepEqual([reviewed.state, reviewed.goal, [...reviewed.screenshots].sort(), [...reviewed.items].sort()] as unknown[], ['shortfalls', goal, [...names].sort(), ['GY-1', 'GY-2']]);
  // Through the real route: only an admin or the loop's coordinator records a verdict, and only on an item that exists.
  const verdict = { goal, state: 'delivered', items: ['GY-1', 'GY-2'] };
  const refusedReview = await api(url, operatorToken, `work/${anchor.id}/goal-review`, { body: verdict });
  assert.deepEqual([refusedReview.status, refusedReview.body.error], [403, 'Route is not available to operator agents'], 'the operator agent that files shortfall items cannot deliver a goal');
  assert.deepEqual([(await api(url, tokenOf(coordinator), 'work/no-such-item/goal-review', { body: verdict })).status, (await stored(anchor.id)).goalReview?.state], [404, 'shortfalls'], 'an item that does not exist is refused and the standing verdict is kept');
  for (const name of names) {
    const shot = await fetch(`${url}/api/work/${anchor.id}/product-review/screenshots/${name}`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}` } });
    assert.equal(shot.status, 200, `${name} is served on the goal`);
    assert.deepEqual(Buffer.from(await shot.arrayBuffer()), png);
  }
  assert.equal(reviewed.shortfalls.length, 1);
  const filed = (await all()).find(work => work.key === reviewed.shortfalls[0]!.key)!;
  assert.ok(filed, 'the shortfall names the item it filed');
  assert.equal(filed.goal, goal, 'filed under the goal');
  assert.equal(filed.title, `Milestone review: ${finding}`);
  assert.match(filed.description, new RegExp(`Screenshot: ${goalShotName('map', 1280)}`), 'with its screenshot');
  assert.deepEqual([filed.stage, filed.ready, filed.criteria], ['backlog', false, []], 'a draft the Lead writes criteria for');
  assert.deepEqual((await events(filed.id)).map(event => [event.actor, event.kind]), [['master-operator-agent', 'create']], 'filed as the master\'s operator-agent identity, which states its reason');
  assert.deepEqual((await events(anchor.id)).slice(-2).map(event => [event.actor, event.kind]), [['mainworks-master', 'goal-review.recorded'], ['mainworks-master', 'goal-review.recorded']], 'the review is history on the goal, recorded as the coordinator');
  // The plane files that title once while the item is open, and its refusal names the item: what a finding worded alike links.
  const twice = await api(url, operatorToken, 'work', { body: goalShortfallItem(goal, anchor, { text: finding, screenshot: goalShotName('map', 1280) }) });
  assert.deepEqual([twice.status, twice.body.code, twice.body.key, itemAlreadyFiled(new RefusedResponse('refused', twice.status, twice.body))], [409, 'duplicate-title', filed.key, { key: filed.key }]);

  // Not delivered while a shortfall stands; another deploy launches nothing more for the goal while its item is open.
  assert.equal(goalDelivered(await all(), goal), false);
  assert.equal(goalReviewLine(await all(), goal), null, 'the filed item keeps the goal open');
  await cycle(commit('unrelated'));
  assert.equal(launched.length, 3, 'still one launch for the goal');

  // The fix goes live: the first review cannot open the dashboard and says so, so the goal is not delivered.
  const fix = commit(filed.key);
  await deliver(filed, fix);
  dashboardDown = true;
  await cycle(fix);
  assert.deepEqual(launched.slice(3), [goal], 'one review for the deploy that made the fix live');
  const notRun = [goalReviewLine(await all(), goal), (await stored(anchor.id)).goalReview?.reason] as string[];
  assert.deepEqual(notRun, ['Milestone review could not run', 'node scripts/goal-review-pages.mjs exited with code 1: Target page, context or browser has been closed'], 'a review that could not open the dashboard says so, and why');
  assert.equal(goalDelivered(await all(), goal), false);
  assert.ok((state.goalReview.pending as string[]).includes(goal), 'the goal stays owed on the cursor');
  await cycle(fix);
  assert.equal(launched.length, 4, 'and is not run again at once');

  // An hour later it is tried again without a new deploy, and with nothing short the goal is delivered.
  dashboardDown = false;
  answer = () => JSON.stringify({ reading: 'Every page shows the goal live', shortfalls: [] });
  skew = 3_600_000;
  await cycle(fix);
  assert.deepEqual(launched.slice(3), [goal, goal]);
  const items = goalItems(await all(), goal);
  assert.deepEqual([goalAnchor(items)?.goalReview?.state, goalDelivered(await all(), goal), goalReviewLine(await all(), goal)], ['delivered', true, 'Delivered']);
  await cycle(fix);
  assert.equal(launched.length, 5, 'and never again for the same items');

  // A launch whose first write the plane refuses is not lost with the deploy that owed it: the next cycle tries again.
  const fast = other('GY-20', 'Fast search', commit('GY-20'));
  await insert(fast);
  const fastSha = fast.delivery!.mergeSha;
  refusals = 1;
  await cycle(fastSha);
  assert.deepEqual(launched.slice(5), ['Fast search']);
  assert.ok(lines.some(line => line.includes(`goal review of "Fast search" failed: Mainworks refused work/${fast.id}/goal-review (503)`)), 'the refused launch is logged with why');
  assert.equal((await stored(fast.id)).goalReview, undefined, 'nothing recorded while refused');
  assert.deepEqual(state.goalReview.pending, ['Fast search'], 'the goal stays owed on the cursor');
  await cycle(fastSha);
  assert.deepEqual(launched.slice(5), ['Fast search', 'Fast search'], 'tried again without a new deploy');
  assert.equal((await stored(fast.id)).goalReview?.state, 'delivered');
  await cycle(fastSha);
  assert.deepEqual(launched.slice(5), ['Fast search', 'Fast search'], 'and never again for the same items');
  assert.deepEqual(state.goalReview.pending, [], 'settled once its review stands');

  // A review whose verdict the plane refuses files nothing and says so; run again an hour later with the same
  // finding, it files its one item, keeps its screenshots and settles.
  const againFinding = 'The Releases page lists a failed release as live.';
  const again = other('GY-30', 'Quiet releases', commit('GY-30'));
  await insert(again);
  skew = 0;
  answer = (prompt: string) => /"Quiet releases"/.test(prompt) ? `Reviewed.\n${JSON.stringify({ shortfalls: [{ finding: againFinding, screenshot: goalShotName('releases', 390) }] })}` : JSON.stringify({ reading: 'Every page shows the goal live', shortfalls: [] });
  const titled = async () => (await all()).filter(work => work.title === `Milestone review: ${againFinding}`);
  refuseVerdict = true;
  await cycle(again.delivery!.mergeSha);
  assert.deepEqual(launched.slice(7), ['Quiet releases'], 'one launch for the deploy that made it live');
  const cut = (await stored(again.id)).goalReview!;
  assert.deepEqual([cut.state, cut.reason, cut.screenshots, (await titled()).length], ['could-not-run', `Mainworks refused work/${again.id}/goal-review (503)`, [], 0], 'it filed nothing, and says why its verdict is not recorded');
  assert.deepEqual(state.goalReview.pending, ['Quiet releases'], 'the goal stays owed on the cursor');
  await cycle(again.delivery!.mergeSha);
  assert.equal(launched.length, 8, 'and is not run again within the hour');
  assert.deepEqual(state.goalReview.pending, ['Quiet releases'], 'and stays owed meanwhile');
  skew = 3_600_000;
  await cycle(again.delivery!.mergeSha);
  assert.deepEqual(launched.slice(7), ['Quiet releases', 'Quiet releases'], 'run again an hour later without a new deploy');
  const rerun = (await stored(again.id)).goalReview!, open = await titled();
  assert.deepEqual([rerun.state, rerun.reason, rerun.shortfalls.map(entry => [entry.text, entry.key, entry.screenshot]), open.length, open[0]!.stage, rerun.screenshots],
    ['shortfalls', undefined, [[againFinding, open[0]!.key, goalShotName('releases', 390)]], 1, 'backlog', ['goals', 'releases'].flatMap(page => [1280, 390].map(width => goalShotName(page, width)))],
    'the shortfall names the one item filed for it, with its screenshot; the screenshots are kept on the goal');
  const kept = await fetch(`${url}/api/work/${again.id}/product-review/screenshots/${goalShotName('releases', 390)}`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}` } });
  assert.deepEqual([kept.status, Buffer.from(await kept.arrayBuffer())], [200, png], 'the review\'s screenshots are served on the goal');
  await cycle(again.delivery!.mergeSha);
  assert.deepEqual([launched.length, state.goalReview.pending], [9, []], 'settled once its review stands, and never run again for the same items');
  assert.equal(goalReviewLine(await all(), 'Quiet releases'), null, 'the open item keeps the goal open');

  // The loop's own cycle: the step runs in its persist step, launches the review beside the cycle and keeps
  // the cursor; a loop serving one person's checkout launches none.
  const late = other('GY-40', 'Late pages', commit('GY-40'));
  await insert(late);
  const lateSha = late.delivery!.mergeSha;
  answer = () => JSON.stringify({ reading: 'Every page shows the goal live', shortfalls: [] });
  const loopLines: string[] = [], persisted: { served: string | null; pending: string[] }[] = [];
  let inFlight: Promise<unknown> | undefined, serving = lateSha;
  const loop = () => loopEffects({
    // The board as the loop reads it, at the clock the loop keeps (`skew` moves it past a review's hourly retry).
    snapshot: async () => { const read = await coordination(); return skew ? { ...read, now: new Date(Date.parse(read.now) + skew).toISOString() } : read; },
    servingCommit: () => serving,
    persist: async (next: DaemonState) => { persisted.push(structuredClone(next.goalReview)); },
    goalReview: (input: GoalReviewInput) => { launched.push(input.goal); return inFlight = goalReviewOnInstall(root, config, input, ports); },
    mergeWriter: reads(),
  } as unknown as Partial<import('../src/daemon/effects.js').DaemonEffects>);
  const personal = loopState(loopConfig({ url, credentialFile, cliPath: '/bin/mainworks', forPerson: 'Alex' }));
  await runCycle(loopConfig({ url, credentialFile, cliPath: '/bin/mainworks', forPerson: 'Alex' }), personal, loop(), () => Date.now(), undefined, line => loopLines.push(line));
  assert.deepEqual([launched.slice(9), personal.goalReview], [[], { served: null, pending: [] }], "a loop for one person's checkout launches no goal review");

  held.clear(); held.add('Late pages');
  hold = new Promise<void>(resolve => { release = resolve; });
  const capturingLate = new Promise<void>(resolve => { captured = resolve; });
  const install = loopState(config);
  await runCycle(config, install, loop(), () => Date.now(), undefined, line => loopLines.push(line));
  await capturingLate;
  assert.deepEqual([launched.slice(9), install.goalReview.served], [['Late pages'], lateSha], "the cycle launches the goal's review beside itself and returns before the review settles");
  assert.ok(loopLines.some(line => line.includes('goal review of "Late pages" launched')), 'and logs the launch');
  assert.ok(persisted.some(cursor => cursor.served === lateSha), 'the cursor the cycle keeps names the deploy');
  release!(); hold = null;
  await inFlight;
  assert.equal((await stored(late.id)).goalReview?.state, 'delivered');
  await runCycle(config, install, loop(), () => Date.now(), undefined, line => loopLines.push(line));
  assert.deepEqual([launched.length, install.goalReview], [10, { served: lateSha, pending: [] }], 'and never again for the same items');

  // The judge's own run fails on the next deploy: the cycle's review says so, files nothing and keeps nothing, is not
  // run again within the hour, and is run again an hour later without a new deploy.
  const broken = other('GY-50', 'Broken judge', commit('GY-50'));
  await insert(broken);
  held.clear(); hold = null; judgeDown = true; skew = 0; inFlight = undefined; serving = broken.delivery!.mergeSha;
  await runCycle(config, install, loop(), () => Date.now(), undefined, line => loopLines.push(line));
  assert.deepEqual(launched.slice(10), ['Broken judge'], "the cycle launches the goal's review for the deploy that made it live");
  await inFlight;
  const notJudged = (await stored(broken.id)).goalReview!;
  assert.deepEqual([notJudged.state, notJudged.shortfalls, notJudged.screenshots, notJudged.reason], ['could-not-run', [], [], 'the milestone reviewer\'s run failed: the runtime exited'], 'a judge whose run fails is said with why, and nothing is filed or kept');
  assert.deepEqual(install.goalReview.pending, ['Broken judge'], 'the goal stays owed on the cursor');
  await runCycle(config, install, loop(), () => Date.now(), undefined, line => loopLines.push(line));
  assert.equal(launched.length, 11, 'and it is not run again within the hour');
  judgeDown = false; skew = 3_600_000;
  await runCycle(config, install, loop(), () => Date.now(), undefined, line => loopLines.push(line));
  assert.deepEqual(launched.slice(10), ['Broken judge', 'Broken judge'], 'run again an hour later without a new deploy');
  await inFlight;
  assert.deepEqual([(await stored(broken.id)).goalReview?.state], ['delivered'], 'and delivered once its review stands');
  await runCycle(config, install, loop(), () => Date.now(), undefined, line => loopLines.push(line));
  assert.deepEqual([launched.length, install.goalReview.pending], [12, []], 'settled once its review stands, and never run again for the same items');
});

// GY-5455: the live loop's own read is open-only (store.ts coordinationSnapshot: a cycle's open items, the deliveries
// of the last day and what an open item names), so a goal's item merged before that day is not in it. Over that read
// the loop's step recorded a review that named only the items it held, which never covered the goal's older item, and
// the page — reading every item — said the goal waited for the deploy while the review ran. Over a real control plane,
// launched by the loop's own step from the read `master run` polls; only the browser and the model are stood in.
test(`unit:goal-review-on-live-install — GY-5455: over the loop's own open-only read, a goal with an item merged days ago is reviewed with a record naming every item, so the page says the review running while it runs and its verdict after`, { timeout: 120_000 }, async () => {
  const { root } = await gitRepo({ label: 'goal-review-open-only' });
  const scratch = await temporaryDirectory('goal-review-open-only');
  const credentialFile = join(scratch, 'coordinator.token');
  await writeFile(credentialFile, tokenOf(coordinator), { mode: 0o600 });
  git(root, 'commit', '--allow-empty', '-q', '-m', 'GY-90');
  const earlier = git(root, 'rev-parse', 'HEAD');
  git(root, 'commit', '--allow-empty', '-q', '-m', 'GY-91');
  const latest = git(root, 'rev-parse', 'HEAD');
  const goal = 'Patient releases', day = 24 * 3_600_000, now = Date.now();
  const merged = (mergeSha: string, mergedAt: number) => ({ mergedAt: new Date(mergedAt).toISOString(), mergeSha, authorizationRevision: 1 });
  const older = workFixture({ id: randomUUID(), key: 'GY-90', title: goal, goal, why: 'Releases never wake the owner.', stage: 'done', createdAt: new Date(now - 4 * day).toISOString(), delivery: merged(earlier, now - 3 * day) });
  const newer = workFixture({ id: randomUUID(), key: 'GY-91', title: 'Keep releases quiet', goal, stage: 'done', createdAt: new Date(now - 2 * day).toISOString(), delivery: merged(latest, now) });
  for (const work of [older, newer]) await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  /** The live loop's own read of the board: its presence named, as `master run` polls (src/cli/master/loop.ts). */
  const loopRead = async () => {
    const response = await fetch(`${url}/api/work-snapshot`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}`, 'X-Mainworks-View': 'coordination', 'X-Mainworks-Loop-Interval': '15' } });
    assert.equal(response.status, 200);
    return await response.json() as { work: Work[]; now: string };
  };
  // The stood-in browser and model, each at its boundary; the capture is held, so the board is read while the review runs.
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  let captured = () => {}, release: (() => void) | undefined, hold = new Promise<void>(resolve => { release = resolve; });
  const run: ChildRun = async (_command, args) => {
    const arg = (name: string) => args![args!.indexOf(name) + 1]!;
    const shots = arg('--pages').split(',').flatMap(page => goalReviewViewports.map(({ width }) => goalShotName(page, width)));
    for (const name of shots) await writeFile(join(arg('--out'), name), png);
    captured();
    await hold;
    return JSON.stringify({ shots });
  };
  const headless: HeadlessExec = async () => JSON.stringify({ reading: 'Every page shows the goal live', shortfalls: [] });
  const select: typeof selectAccount = async () => ({ account: { name: 'goal-review', kind: 'claude', environment: {} } as never, health: null, skipped: [], release: async () => true });
  const config = loopConfig({ url, credentialFile, cliPath: '/bin/mainworks' }), state = loopState(config);
  const snapshot = await loopRead();
  assert.deepEqual(snapshot.work.filter(work => work.goal === goal).map(work => work.key), ['GY-91'], "the loop's own read holds the day's delivery, not the item merged three days ago");
  const effects = loopEffects({
    persist: async () => {}, servingCommit: () => latest,
    goalReview: (input: GoalReviewInput) => goalReviewOnInstall(root, config, input, { run, headless, select, served: () => latest, mutate: (path: string, body: unknown, requestId?: string) => apiOk(url, tokenOf(coordinator), path, { body, key: requestId }),
      createWork: async () => { throw new Error('the judge finds nothing short, so nothing is filed'); } }),
    mergeWriter: mergeWriterReadsFixture({ serveRecord: async () => null, git: async args => git(root, ...args), gate: { root, repository: config.repository } }),
  } as unknown as Partial<import('../src/daemon/effects.js').DaemonEffects>);
  const launched = await goalReviewStep({ config, state, effects, snapshot, clock: Date.parse(snapshot.now), log: () => {} } as unknown as Cycle);
  await new Promise<void>(resolve => { captured = resolve; });

  // While it runs: the record names every item of the goal, so a page reading every item says the review is running.
  assert.deepEqual([goalReviewLine(await all(), goal), (await stored(newer.id)).goalReview?.items?.sort()], ['Milestone review running', ['GY-90', 'GY-91']], 'the review running on the served commit reads as running, and walked the item the loop\'s own read lacks');
  // An item of the goal merged while the judge runs is one the review never walked: its verdict covers what it started with.
  const late = workFixture({ id: randomUUID(), key: 'GY-92', title: 'Quiet retries', goal, stage: 'done', createdAt: new Date(now).toISOString(), delivery: merged(latest, now) });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [late.id, JSON.stringify(late)]);
  release!(); hold = Promise.resolve();
  await Promise.all(launched);
  assert.deepEqual([(await stored(newer.id)).goalReview?.state, (await stored(newer.id)).goalReview?.items?.sort()], ['delivered', ['GY-90', 'GY-91']], 'the verdict names the items the review started with, not one merged while it ran');
  assert.deepEqual([goalReviewLine(await all(), goal), goalDelivered(await all(), goal)], ['Milestone review waits for the deploy', false], 'so the goal is not delivered on a review that never walked its latest item');
  await store.pool.query('DELETE FROM work_items WHERE id=$1', [late.id]);
  assert.deepEqual([goalReviewLine(await all(), goal), goalDelivered(await all(), goal)], ['Delivered', true], 'and its verdict stands for the items it walked');
  await goalReviewStep({ config, state, effects, snapshot: await loopRead(), clock: Date.parse(snapshot.now), log: () => {} } as unknown as Cycle);
  assert.deepEqual(state.goalReview.pending, [], 'settled once its review stands');
});

test('unit:goal-review-on-live-install — a judge that answers no JSON fails its review, one that names a screenshot never taken gets the first, and a goal naming no page is reviewed on the Goals page alone', () => {
  assert.throws(() => parseGoalReviewAnswer('The Map looks cramped at 1280 px.', ['goal-review-goals-1280.png']), /the milestone reviewer's answer has no shortfalls list/);
  assert.throws(() => parseGoalReviewAnswer('{"verdict": "approve"}', ['goal-review-goals-1280.png']), /the milestone reviewer's answer has no shortfalls list/);
  assert.throws(() => parseGoalReviewAnswer('{"shortfalls": [{"finding": "Cramped.", ', ['goal-review-goals-1280.png']), /the milestone reviewer answered no \{"shortfalls": \[\.\.\.\]\} JSON object/);
  assert.deepEqual(parseGoalReviewAnswer('I read all four.\n{"shortfalls": [{"finding": " Cramped. ", "screenshot": "goal-review-map-390.png"}, {"finding": "Unreadable.", "screenshot": "never-taken.png"}]}\nDone.', ['goal-review-goals-1280.png', 'goal-review-map-390.png']),
    [{ text: 'Cramped.', screenshot: 'goal-review-map-390.png' }, { text: 'Unreadable.', screenshot: 'goal-review-goals-1280.png' }], 'the last answer counts, a blank finding is dropped, and a screenshot never taken falls back to the first');
  assert.deepEqual(goalPages('Quiet deploys', 'Ship without noise', [{ title: 'Ship it' }]), ['goals']);
  assert.deepEqual(goalPages('Map and settings', null, [{ title: 'Read the map' }]), ['goals', 'map', 'settings']);
});

test('unit:goal-review-on-live-install — a review stands while it walked every item the goal still has: an item closed afterwards takes nothing from a delivered goal, an item added since owes the goal again', () => {
  const at = (minute: number) => new Date(Date.UTC(2030, 3, 1, 0, minute)).toISOString();
  const merged = { mergedAt: at(0), mergeSha: 'a'.repeat(40), authorizationRevision: 1 };
  const under = (key: string, extra: Partial<Work> = {}) => workFixture({ key, title: key, goal: 'Readable map', stage: 'done', delivery: merged, createdAt: at(Number(key.slice(3)) * 2), ...extra });
  const closed = { kind: 'obsolete' as const, reason: 'The owner set it aside', ref: null, by: 'human-operator', at: at(30), from: 'backlog' as const };
  const review = (state: 'delivered' | 'shortfalls', items: string[], shortfalls: GoalReview['shortfalls'] = []): GoalReview => ({ goal: 'Readable map', state, at: at(20), items, screenshots: [], shortfalls, evidence: { reading: 'The Map reads whole at 1280 px', at: at(20) } });
  /** What the Goals page and the loop read of a board: the goal's items, closed ones left out. */
  const read = (work: Work[], pending = ['Readable map']) => [goalDelivered(work, 'Readable map'), goalReviewLine(work, 'Readable map'), goalReviewsOwed(work, pending, Date.parse(at(60)))] as const;
  const first = under('GY-1', { goalReview: review('delivered', ['GY-1', 'GY-2']) }), second = under('GY-2'), third = under('GY-3');
  assert.deepEqual(read([first, second]), [true, 'Delivered', { due: [], settled: ['Readable map'] }], 'a review that walked every item delivers the goal');
  // GY-5430: a passing review with no reading, or one read before an item went live, is owed again once the hour a review is retried after has passed.
  const bare = under('GY-1', { goalReview: { ...review('delivered', ['GY-1', 'GY-2']), evidence: undefined } });
  const early = under('GY-1', { goalReview: { ...review('delivered', ['GY-1', 'GY-2']), evidence: { reading: 'Read too early', at: at(0) } } }), later = under('GY-2', { delivery: { ...merged, mergedAt: at(10) } });
  for (const [board, why] of [[[bare, second], 'with no reading'], [[early, later], 'read before an item went live']] as const) {
    assert.deepEqual(read([...board]).slice(0, 2), [false, 'Not yet reviewed'], `a passing review ${why} does not deliver the goal`);
    assert.deepEqual(goalReviewsOwed(board, ['Readable map'], Date.parse(at(81))), { due: [{ goal: 'Readable map', anchor: board[0], items: [...board] }], settled: [] }, `a passing review ${why} is owed again`);
    assert.deepEqual(goalsUnread(board), ['Readable map'], `the loop finds a goal passed ${why} on the board, not only on the deploy that made it live`);
  }
  assert.deepEqual(goalsUnread([first, second]), [], 'a goal passed on a standing reading owes nothing');
  // The owner closes the second item afterwards: the delivered goal stays delivered.
  assert.deepEqual(read([first, { ...second, closure: closed }]), [true, 'Delivered', { due: [], settled: ['Readable map'] }], 'a closed item takes nothing from a delivered goal');
  // The item that keeps the review, closed since it ran: the goal stays delivered all the same.
  assert.deepEqual(read([{ ...first, closure: closed }, second]), [true, 'Delivered', { due: [], settled: ['Readable map'] }], 'a closed item takes nothing from a delivered goal, not even the one keeping its review');
  // An item a review filed, closed by the owner: the finding still stands and the goal is not delivered; nothing is owed again.
  const found = under('GY-1', { goalReview: review('shortfalls', ['GY-1', 'GY-2', 'GY-3'], [{ text: 'Cramped.', screenshot: 'goal-review-map-1280.png', key: 'GY-3' }]) });
  assert.deepEqual(read([found, second, { ...third, closure: closed }]), [false, '1 shortfall found', { due: [], settled: ['Readable map'] }], 'a shortfall still standing keeps the goal from delivery');
  // An item added since the review is not one it walked: the goal owes a review again once that item is live.
  const before = under('GY-1', { goalReview: review('delivered', ['GY-1']) });
  assert.deepEqual(read([before, second]), [false, 'Milestone review waits for the deploy', { due: [{ goal: 'Readable map', anchor: before, items: [before, second] }], settled: [] }], 'a goal with an item the review never walked is owed again');
  // GY-5455: with no review of the items as they stand, the line reads what is served: a change the served commit lacks
  // (here none is known to be served) is what it waits for; once every change is served, a review starts within the hour.
  const served = { ...noRelease, live: { commit: 'c'.repeat(40), waiting: new Set<string>() } };
  assert.equal(goalReviewLine([before, second], 'Readable map', served), 'Milestone review starts within the hour', 'a served goal with a change no review walked is owed a review, not a deploy');
  const running = under('GY-1', { goalReview: { ...review('delivered', ['GY-1', 'GY-2']), state: 'running' } });
  assert.deepEqual([goalReviewLine([running, second], 'Readable map', served), goalReviewLine([running, second], 'Readable map', { ...served, live: { commit: 'c'.repeat(40), waiting: new Set(['GY-2']) } })],
    ['Milestone review running', 'Milestone review running'], 'a review that walked every item reads as running from the moment it starts, whatever is served since');
  assert.equal(goalReviewLine([running, { ...second, closure: closed }], 'Readable map', served), 'Milestone review running', 'and an item closed since it ran takes nothing from it');
});

test('unit:goal-review-on-live-install — the verdict is recorded with its screenshots before anything is filed; two findings worded alike file one item between them, and a filing the plane refuses leaves the verdict standing', async () => {
  const scratch = await temporaryDirectory('goal-review-run');
  const shot = join(scratch, 'goal-review-goals-1280.png'), png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  await writeFile(shot, png);
  const anchor = workFixture({ key: 'GY-1', title: 'Readable map', stage: 'done' }), goal = 'Readable map';
  const alike = ['Cramped.', 'Cramped.', 'Unreadable.'];
  const records: { state: string; screenshots: unknown[]; shortfalls: { key?: string }[] }[] = [];
  /** One review run over one captured page and three findings, the first two worded alike; `createWork` stands in for the loop's operator-agent call. */
  const review = (createWork: GoalReviewPorts['createWork']) => runGoalReview({ goal, anchor, items: [anchor], open: [] }, {
    url: 'http://127.0.0.1:4000', capture: async () => [{ name: 'goal-review-goals-1280.png', path: shot }],
    judge: async () => JSON.stringify({ shortfalls: alike.map(finding => ({ finding, screenshot: 'goal-review-goals-1280.png' })) }),
    createWork, served: () => null, record: async (_anchor, body) => { records.push(structuredClone(body) as never); }, note: async () => {},
  });
  const filed: string[] = []; let calls = 0;
  const outcome = await review(async (_body, requestId) => {
    // The plane files a title once while that item is open (src/engine/commands/create.ts); a finding worded as the one before it meets that item.
    calls++;
    if (calls === 2) throw new RefusedResponse('Mainworks refused work (409): An open item already has this title: GY-51', 409, { code: 'duplicate-title', key: 'GY-51', error: 'An open item already has this title: GY-51' });
    filed.push(requestId); return { key: `GY-${50 + filed.length}` };
  });
  assert.deepEqual([outcome.state, outcome.shortfalls.map(entry => entry.key), outcome.screenshots], ['shortfalls', ['GY-51', 'GY-51', 'GY-52'], ['goal-review-goals-1280.png']], 'the verdict names the item of each shortfall; two worded alike share one');
  assert.deepEqual([records.map(entry => entry.state), records[1]!.shortfalls.map(entry => entry.key), records[1]!.screenshots, records[2]!.screenshots, records[2]!.shortfalls.map(entry => entry.key)], [['running', 'shortfalls', 'shortfalls'], [undefined, undefined, undefined], [{ name: 'goal-review-goals-1280.png', mediaType: 'image/png', bytes: png.toString('base64') }], undefined, ['GY-51', 'GY-51', 'GY-52']],
    'the verdict is recorded with its screenshots before the items are filed, then once more with their keys and no screenshot again');

  // The plane refuses the second filing outright: the run fails so the loop logs it, and the verdict stands with the first item linked.
  records.length = 0; filed.length = 0; calls = 0;
  await assert.rejects(review(async (_body, requestId) => {
    if (++calls === 2) throw new RefusedResponse('Mainworks refused work (503)', 503, { error: 'Startup validation has not completed' });
    filed.push(requestId); return { key: `GY-${60 + filed.length}` };
  }), /Mainworks refused work \(503\)/);
  assert.deepEqual(records.map(entry => [entry.state, (entry.shortfalls ?? []).map(shortfall => shortfall.key)]), [['running', []], ['shortfalls', [undefined, undefined, undefined]], ['shortfalls', ['GY-61', undefined, undefined]]], 'no could-not-run is recorded over the verdict, and the item filed before the refusal stays linked');
});
