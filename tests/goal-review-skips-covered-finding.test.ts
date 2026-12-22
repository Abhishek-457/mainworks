import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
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
import { goalReviewStep } from '../src/daemon/goal-review.js';
import { runGoalReview, type GoalReviewInput } from '../src/goal-review.js';
import type { selectAccount } from '../src/master/environments.js';
import { goalReviewOnInstall } from '../src/master/goal-review.js';
import { goalReviewPrompt, goalReviewViewports, goalShotName } from '../src/model/goal-review.js';
import type { Principal, Work } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5461: a goal review of one goal does not file a finding that an open goal-review item of another goal already
// covers. The reviewer is given the open goal-review findings by key and title; a finding it judges the same as one
// is noted on that item with this goal and the screenshot, and no item is filed. A finding no open item covers is
// filed as before, and one whose item is done is filed again.
// Over a real control plane, launched by the loop's own step; only the browser and the model are stood in.

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const operatorToken = `goal-review-operator-agent-${'z'.repeat(32)}`;
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
useTestStore('goal-review-skips-covered-finding', { repository: 'owner/project', credentials }, async ctx => {
  ({ store, url } = ctx);
  await apiOk(url, tokenOf(admin), 'operator-agents', { body: { id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: operatorToken, reason: 'File the goal review\'s shortfall items' } });
});

const all = async () => (await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work);
const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;

// The page-wide fault of 2026-12-08 — the goal page says its review waits for a deploy that is already live — as each
// goal's review words it for its own page, as the reviews of that day did; and a finding only one goal has.
const deploys = 'Quiet deploys', releases = 'Quiet releases', map = 'Quiet map';
const waits: Record<string, string> = {
  [deploys]: "The goal page still says 'Goal review waits for the deploy' even though Delivery shows 2c994fb4 merged, serving and verified live with 0 awaiting release.",
  [releases]: "The goal page says 'Goal review waits for the deploy' even though it also shows 'Verified live 6 of 6 changes' and every item Live, so the page contradicts itself.",
  [map]: "The goal page says 'Goal review waits for the deploy' while every item is Live.",
};
const fresh = 'The Releases page shows no reason main is red.';
const goalShot = goalShotName('goals', 1280);

test('unit:goal-review-skips-covered-finding — a finding an open goal-review item of another goal covers is noted on that item with the goal and the screenshot and files no second item; a finding nothing covers is filed, and one whose item is done is filed again', { timeout: 120_000 }, async () => {
  const { root } = await gitRepo({ label: 'goal-review-covered-finding-repo' });
  const scratch = await temporaryDirectory('goal-review-covered-finding');
  const credentialFile = join(scratch, 'coordinator.token');
  await writeFile(credentialFile, tokenOf(coordinator), { mode: 0o600 });
  git(root, 'commit', '--allow-empty', '-q', '-m', 'GY-1');
  const served = git(root, 'rev-parse', 'HEAD');

  // Three goals one deploy made live. Their reviews run one at a time, in the board's order.
  const live = (key: string, goal: string) => workFixture({ id: randomUUID(), key, title: goal, goal, why: `${goal} helps the owner.`, stage: 'done', ready: true, delivery: { mergedAt: new Date().toISOString(), mergeSha: served, authorizationRevision: 1 } });
  const goals = [live('GY-9011', deploys), live('GY-9012', releases), live('GY-9013', map)];
  for (const goal of goals) await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [goal.id, JSON.stringify(goal)]);

  const prompts: string[] = [];
  const run: ChildRun = async (_command, args) => {
    const arg = (name: string) => args![args!.indexOf(name) + 1]!;
    const shots = arg('--pages').split(',').flatMap(page => goalReviewViewports.map(({ width }) => goalShotName(page, width)));
    for (const name of shots) await writeFile(join(arg('--out'), name), Buffer.from('89504e470d0a1a0a', 'hex'));
    return JSON.stringify({ shots });
  };
  /** The judge's rule for the same finding: both quote the same line of the page. It reads the findings the prompt lists. */
  const quoted = (finding: string) => /'([^']+)'/.exec(finding)?.[1];
  const headless: HeadlessExec = async (_command, args, options) => {
    const prompt = options.stdin ?? args.find(arg => arg.includes('You are the milestone reviewer')) ?? '';
    prompts.push(prompt);
    // The launcher wraps the reviewer's request in its own preamble; the request names the goal it judges.
    const goal = /You are the milestone reviewer for the milestone "([^"]+)"/.exec(prompt)?.[1];
    assert.ok(goal && goal in waits, `the review names its goal: ${goal}`);
    const seen = [
      { finding: waits[goal!], screenshot: goalShot },
      ...(goal === releases ? [{ finding: fresh, screenshot: goalShotName('releases', 390) }] : []),
    ];
    const listed = [...prompt.matchAll(/^- (GY-\d+) ((?:Milestone|Goal) review: .+)$/gm)];
    return JSON.stringify({ shortfalls: seen.map(entry => ({ ...entry, repeats: quoted(entry.finding) ? listed.find(([, , title]) => quoted(title) === quoted(entry.finding))?.[1] : undefined })) });
  };
  const select: typeof selectAccount = async () => ({ account: { name: 'goal-review', kind: 'claude', environment: {} } as never, health: null, skipped: [], release: async () => true });
  const filed: string[] = [];
  const ports = {
    run, headless, select, served: () => served,
    mutate: (path: string, body: unknown, requestId?: string) => apiOk(url, tokenOf(coordinator), path, { body, key: requestId }),
    createWork: async (body: unknown, requestId: string): Promise<{ key: string }> => {
      const answer = await api(url, operatorToken, 'work', { body, key: requestId });
      if (answer.status !== 200) throw new RefusedResponse(`Mainworks refused work (${answer.status})`, answer.status, answer.body);
      filed.push(answer.body.key);
      return answer.body;
    },
  };

  const config = loopConfig({ url, credentialFile, cliPath: '/bin/mainworks' });
  const state = loopState(config);
  const lines: string[] = [];
  /** One loop cycle: the board as the loop reads it, the review it owes launched as the loop launches it. */
  const cycle = async () => {
    const snapshot = await (await fetch(`${url}/api/work-snapshot`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}`, 'X-Mainworks-View': 'coordination' } })).json() as { work: Work[]; now: string };
    const effects = loopEffects({
      persist: async () => {},
      servingCommit: () => served,
      goalReview: (input: GoalReviewInput) => goalReviewOnInstall(root, config, input, ports),
      mergeWriter: mergeWriterReadsFixture({ serveRecord: async () => null, git: async args => git(root, ...args), gate: { root, repository: config.repository } }),
    } as unknown as Partial<import('../src/daemon/effects.js').DaemonEffects>);
    await Promise.all(await goalReviewStep({ config, state, effects, snapshot, clock: Date.parse(snapshot.now), log: (line: string) => lines.push(line) } as unknown as Cycle));
  };
  const titled = async (title: string) => (await all()).filter(work => work.title === title);
  const notes = async (item: Work) => ((await stored(item.id)).agentRequests ?? []).filter(request => request.type === 'note');
  const shortfalls = async (goal: Work) => (await stored(goal.id)).goalReview!.shortfalls.map(shortfall => [shortfall.text, shortfall.key]);

  // Nothing is open yet: the first review files its finding.
  await cycle();
  assert.equal(prompts.length, 1, 'one goal review ran');
  assert.doesNotMatch(prompts[0]!, /^- GY-\d+ Milestone review: /m, 'no goal-review finding is open yet');
  const [first] = await titled(`Milestone review: ${waits[deploys]}`);
  assert.deepEqual([first.goal, first.stage], [deploys, 'backlog'], 'a finding nothing covers is filed as a draft under its goal');
  assert.deepEqual(await shortfalls(goals[0]!), [[waits[deploys], first.key]], 'the review names the item it filed');

  // The same fault on another goal's page, worded for that page: noted on the open item, filed nowhere; the goal's own finding is filed.
  await cycle();
  assert.equal(prompts.length, 2, 'the next owed goal is reviewed once the first settles');
  assert.deepEqual(await titled(`Milestone review: ${waits[releases]}`), [], 'the same finding on another goal\'s page files no second item');
  assert.ok(prompts[1]!.includes(`\n- ${first.key} Milestone review: ${waits[deploys]}\n`), 'the reviewer is given the open goal-review finding by key and title');
  const [second] = await titled(`Milestone review: ${fresh}`);
  assert.deepEqual([second.goal, second.stage], [releases, 'backlog'], 'a finding no open item covers is still filed');
  assert.deepEqual(await shortfalls(goals[1]!), [[waits[releases], first.key], [fresh, second.key]], 'the review names the open item the finding repeats and the item filed for the new one');
  assert.deepEqual((await notes(first)).map(note => [note.requestedBy, note.state, note.reason]), [[coordinator.id, 'open', `The milestone review of "${releases}" saw this again on its goal page: ${waits[releases]} (screenshot ${goalShot})`]],
    'one line is added to the open item, naming the goal and the screenshot');

  // The item is done, here closed by the Lead: nothing open covers the finding, so the next review files it again.
  await apiOk(url, tokenOf(coordinator), `work/${first.id}/close`, { body: { kind: 'obsolete', reason: 'The owner set this finding aside' } });
  await cycle();
  assert.equal(prompts.length, 3, 'the third goal is reviewed');
  assert.doesNotMatch(prompts[2]!, new RegExp(`^- ${first.key} `, 'm'), 'a done item is not given to the reviewer');
  const [again] = await titled(`Milestone review: ${waits[map]}`);
  assert.deepEqual([again.goal, again.stage, await shortfalls(goals[2]!)], [map, 'backlog', [[waits[map], again.key]]], 'a finding whose item is done is filed again');
  assert.deepEqual(filed, [first.key, second.key, again.key], 'three reviews filed three items: one per finding no open item covered');
  assert.equal((await notes(first)).length, 1, 'the done item is not noted again');
  assert.deepEqual(lines, [deploys, releases, map].map(goal => `[mainworks-master] cycle 0: goal review of "${goal}" launched`), 'each review ran once, as the loop launched it');
});

test('unit:goal-review-skips-covered-finding — a note the plane refuses fails the run, and the verdict stands with the item it filed and the one the finding repeats', async () => {
  const scratch = await temporaryDirectory('goal-review-refused-note');
  const shot = join(scratch, 'goal-review-goals-1280.png');
  await writeFile(shot, Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'));
  const goal = 'Readable map', anchor = workFixture({ key: 'GY-1', title: goal, stage: 'done' });
  const open = [{ id: 'id-173', key: 'GY-173', title: 'Goal review: Cramped.' }];
  const records: { state: string; shortfalls: { key?: string }[] }[] = [], calls: [string, string, string][] = [];
  /** One review run whose repeated finding's note the plane refuses; `createWork`, `record` and `note` stand in for the loop's own calls. */
  const review = () => runGoalReview({ goal, anchor, items: [anchor], open }, {
    url: 'http://127.0.0.1:4000', capture: async () => [{ name: 'goal-review-goals-1280.png', path: shot }],
    judge: async () => JSON.stringify({ shortfalls: [{ finding: 'Cramped.', screenshot: 'goal-review-goals-1280.png', repeats: 'GY-173' }, { finding: 'Unreadable.', screenshot: 'goal-review-goals-1280.png' }] }),
    createWork: async (_body, requestId) => { calls.push(['filed', 'GY-51', requestId]); return { key: 'GY-51' }; },
    served: () => null, record: async (_anchor, body) => { records.push(structuredClone(body) as never); },
    note: async (item, text, requestId) => { calls.push([item.key, text, requestId]); throw new RefusedResponse(`Mainworks refused work/${item.id}/request (503)`, 503, { error: 'Startup validation has not completed' }); },
  });
  await assert.rejects(review(), /Mainworks refused work\/id-173\/request \(503\)/, 'the run fails, so the loop logs the refused note');
  assert.deepEqual(calls.map(([item, text]) => [item, text]), [['filed', 'GY-51'], ['GY-173', `The milestone review of "${goal}" saw this again on its goal page: Cramped. (screenshot goal-review-goals-1280.png)`]],
    'the new finding is filed before the note is tried, and the note is the open item\'s line');
  assert.deepEqual([calls[0]![2].endsWith(':1'), calls[1]![2].endsWith(':note:0')], [true, true], 'each call is keyed to the review run and the shortfall it is for: the second filed, the first noted');
  assert.deepEqual(records.map(entry => [entry.state, (entry.shortfalls ?? []).map(shortfall => shortfall.key)]), [['running', []], ['shortfalls', ['GY-173', undefined]], ['shortfalls', ['GY-173', 'GY-51']]],
    'no could-not-run is recorded over the verdict; it names the open item the finding repeats and the item filed for the new one');
});

test('unit:goal-review-skips-covered-finding — the prompt lists the open goal-review findings by key and title, one a line, and the other open items after them', () => {
  const open = [
    { id: 'id-173', key: 'GY-173', title: 'Releases page hangs on sign-in' },
    { id: 'id-5427', key: 'GY-5427', title: "Goal review: The goal page for 'Statuses tell the truth' shows a Target about trials instead of the stated outcome." },
  ];
  const prompt = goalReviewPrompt({ goal: 'Quiet releases', outcome: null, items: [], open, url: 'http://127.0.0.1:1', shots: [] });
  assert.match(prompt, /\n- GY-5427 Goal review: The goal page for 'Statuses tell the truth' shows a Target about trials instead of the stated outcome\.\n/, 'each open goal-review finding is its own line, by key and title');
  assert.match(prompt, /\nOpen items already filed \(any goal\): GY-173 Releases page hangs on sign-in\.\n/, 'every other open item follows, by key and title');
  assert.equal(prompt.split('GY-5427').length - 1, 1, 'a finding is listed once');
  assert.match(prompt, /"repeats": "the key of the open item above this finding repeats; omit it when none does"/, 'the answer may name the item a finding repeats');
});
