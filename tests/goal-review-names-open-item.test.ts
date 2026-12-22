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
import type { GoalReviewInput } from '../src/goal-review.js';
import type { selectAccount } from '../src/master/environments.js';
import { goalReviewOnInstall } from '../src/master/goal-review.js';
import { goalReviewPrompt, goalReviewViewports, goalShotName, parseGoalReviewAnswer } from '../src/model/goal-review.js';
import type { Principal, Work } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5209: a goal review sees the board's open items (any goal). A finding that repeats one names that
// item in the recorded review and files no draft (GY-5461: and is noted on that item with the goal and the
// screenshot); a finding no open item covers is filed as a draft.
// Over a real control plane, launched by the loop's own step; only the browser and the model are stood in.

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const operatorToken = `goal-review-operator-agent-${'z'.repeat(32)}`;
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
useTestStore('goal-review-names-open-item', { repository: 'owner/project', credentials }, async ctx => {
  ({ store, url } = ctx);
  await apiOk(url, tokenOf(admin), 'operator-agents', { body: { id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: operatorToken, reason: 'File the goal review\'s shortfall items' } });
});

const all = async () => (await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work);

test('unit:goal-review-names-open-item — a finding that repeats an open item names it and files no draft; a new finding is filed as a draft', { timeout: 120_000 }, async () => {
  const { root } = await gitRepo({ label: 'goal-review-open-item-repo' });
  const scratch = await temporaryDirectory('goal-review-open-item');
  const credentialFile = join(scratch, 'coordinator.token');
  await writeFile(credentialFile, tokenOf(coordinator), { mode: 0o600 });
  git(root, 'commit', '--allow-empty', '-q', '-m', 'GY-1');
  const served = git(root, 'rev-parse', 'HEAD');

  const goal = 'A red main never blocks a Builder';
  const anchor = workFixture({ id: randomUUID(), key: 'GY-1', title: goal, goal, why: 'Builders keep working while main is red; the owner sees it on Releases.', stage: 'done', ready: true, delivery: { mergedAt: new Date().toISOString(), mergeSha: served, authorizationRevision: 1 } });
  // Open in another goal, still being built: what the review's first finding repeats.
  const hang = workFixture({ id: randomUUID(), key: 'GY-173', title: 'Releases page hangs on sign-in', goal: 'Fixed-rule controls', stage: 'build', ready: true });
  for (const entry of [anchor, hang]) await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [entry.id, JSON.stringify(entry)]);

  const repeated = 'The Releases page hangs on its sign-in screen at 390 px.', fresh = 'The Releases page shows no reason main is red.';
  const prompts: string[] = [];
  const run: ChildRun = async (_command, args) => {
    const arg = (name: string) => args![args!.indexOf(name) + 1]!;
    const shots = arg('--pages').split(',').flatMap(page => goalReviewViewports.map(({ width }) => goalShotName(page, width)));
    for (const name of shots) await writeFile(join(arg('--out'), name), Buffer.from('89504e470d0a1a0a', 'hex'));
    return JSON.stringify({ shots });
  };
  const headless: HeadlessExec = async (_command, args, options) => {
    const prompt = options.stdin ?? args.find(arg => arg.includes('You are the milestone reviewer')) ?? '';
    prompts.push(prompt);
    // The judge names the open item a finding repeats, as the prompt asks, by the key the prompt listed.
    return JSON.stringify({ shortfalls: [
      { finding: repeated, screenshot: goalShotName('releases', 390), repeats: prompt.includes('GY-173 Releases page hangs on sign-in') ? 'GY-173' : undefined },
      { finding: fresh, screenshot: goalShotName('releases', 1280) },
    ] });
  };
  const select: typeof selectAccount = async () => ({ account: { name: 'goal-review', kind: 'claude', environment: {} } as never, health: null, skipped: [], release: async () => true });
  const created: string[] = [];
  const ports = {
    run, headless, select, served: () => served,
    mutate: (path: string, body: unknown, requestId?: string) => apiOk(url, tokenOf(coordinator), path, { body, key: requestId }),
    createWork: async (body: unknown, requestId: string): Promise<{ key: string }> => {
      const answer = await api(url, operatorToken, 'work', { body, key: requestId });
      if (answer.status !== 200) throw new RefusedResponse(`Mainworks refused work (${answer.status})`, answer.status, answer.body);
      created.push(answer.body.key);
      return answer.body;
    },
  };

  const config = loopConfig({ url, credentialFile, cliPath: '/bin/mainworks' });
  const state = loopState(config);
  const snapshot = await (await fetch(`${url}/api/work-snapshot`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}`, 'X-Mainworks-View': 'coordination' } })).json() as { work: Work[]; now: string };
  const effects = loopEffects({
    persist: async () => {},
    servingCommit: () => served,
    goalReview: (input: GoalReviewInput) => goalReviewOnInstall(root, config, input, ports),
    mergeWriter: mergeWriterReadsFixture({ serveRecord: async () => null, git: async args => git(root, ...args), gate: { root, repository: config.repository } }),
  } as unknown as Partial<import('../src/daemon/effects.js').DaemonEffects>);
  await Promise.all(await goalReviewStep({ config, state, effects, snapshot, clock: Date.parse(snapshot.now), log: () => {} } as unknown as Cycle));

  assert.equal(prompts.length, 1, 'one goal review ran');
  assert.match(prompts[0]!, /GY-173 Releases page hangs on sign-in/, 'the reviewer is shown the open items of any goal by key and title');
  const review = (await all()).find(work => work.id === anchor.id)!.goalReview!;
  assert.equal(review.state, 'shortfalls');
  assert.equal(created.length, 1, 'only the new finding is filed');
  assert.deepEqual(review.shortfalls.map(shortfall => [shortfall.text, shortfall.key]), [[repeated, 'GY-173'], [fresh, created[0]]], 'the report names the open item the repeated finding repeats, and the draft filed for the new one');
  const drafts = (await all()).filter(work => work.title.startsWith('Milestone review:'));
  assert.deepEqual(drafts.map(work => [work.title, work.stage, work.goal]), [[`Milestone review: ${fresh}`, 'backlog', goal]], 'no draft repeats the open item');
  // GY-5461: the repeated finding is one line on the open item it repeats.
  assert.deepEqual(((await all()).find(work => work.key === 'GY-173')!.agentRequests ?? []).map(note => [note.type, note.requestedBy, note.reason]),
    [['note', coordinator.id, `The milestone review of "${goal}" saw this again on its goal page: ${repeated} (screenshot ${goalShotName('releases', 390)})`]], 'the open item gains one line naming the goal and the screenshot');
});

test('unit:goal-review-names-open-item — a key the reviewer names that is not an open item files a draft, and a board with no open item leaves the prompt as it was', () => {
  const answer = JSON.stringify({ shortfalls: [{ finding: 'Cramped.', screenshot: 'a.png', repeats: 'GY-999' }, { finding: 'Hangs.', screenshot: 'a.png', repeats: 'GY-173' }] });
  assert.deepEqual(parseGoalReviewAnswer(answer, ['a.png'], ['GY-173']).map(shortfall => shortfall.key), [undefined, 'GY-173']);
  const prompt = goalReviewPrompt({ goal: 'G', outcome: null, items: [], open: [], url: 'http://127.0.0.1:1', shots: [] });
  assert.doesNotMatch(prompt, /Open items|repeats/);
});
