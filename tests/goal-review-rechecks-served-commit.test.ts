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
import { goalReviewViewports, goalShotName } from '../src/model/goal-review.js';
import type { Principal, Work } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5420: a goal review whose served commit advanced after it captured the pages re-captures the pages
// its findings name on the commit now served and re-judges them before filing: a finding the fresh
// screenshot no longer shows is dropped, one it still shows is filed. Over a real control plane, launched
// by the loop's own step; only the browser, the model and the serve record are stood in.

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const operatorToken = `goal-review-operator-agent-${'z'.repeat(32)}`;
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
useTestStore('goal-review-rechecks-served-commit', { repository: 'owner/project', credentials }, async ctx => {
  ({ store, url } = ctx);
  await apiOk(url, tokenOf(admin), 'operator-agents', { body: { id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: operatorToken, reason: 'File the goal review\'s shortfall items' } });
});

const all = async () => (await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work);
const stale = 'The Map scrolls sideways at 390 px', lasting = 'The Releases page shows no reason main is red';

/** One goal review launched by the loop's step; `advance` moves the served commit once the first capture is taken. The fresh judge still sees only `persists`. */
async function review(label: string, advance: boolean, persists: string[]) {
  // Each run's findings name its own goal, so no run's filing repeats another's title.
  const named = (finding: string) => `${finding} (${label}).`;
  const { root } = await gitRepo({ label });
  const scratch = await temporaryDirectory(label);
  const credentialFile = join(scratch, 'coordinator.token');
  await writeFile(credentialFile, tokenOf(coordinator), { mode: 0o600 });
  git(root, 'commit', '--allow-empty', '-q', '-m', 'GY-1');
  const built = git(root, 'rev-parse', 'HEAD');
  git(root, 'commit', '--allow-empty', '-q', '-m', 'GY-2 fix the map');
  const fixed = git(root, 'rev-parse', 'HEAD');

  const goal = `Readable releases and map ${label}`;
  const anchor = workFixture({ id: randomUUID(), key: `GY-${label.length}${Date.now() % 100000}`, title: goal, goal, why: 'The owner reads the Map and Releases on a phone.', stage: 'done', ready: true, delivery: { mergedAt: new Date().toISOString(), mergeSha: built, authorizationRevision: 1 } });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [anchor.id, JSON.stringify(anchor)]);

  let served = built;
  const captures: string[][] = [];
  const run: ChildRun = async (_command, args) => {
    const arg = (name: string) => args![args!.indexOf(name) + 1]!;
    const pages = arg('--pages').split(',');
    captures.push(pages);
    const shots = pages.flatMap(page => goalReviewViewports.map(({ width }) => goalShotName(page, width)));
    for (const name of shots) await writeFile(join(arg('--out'), name), Buffer.from('89504e470d0a1a0a', 'hex'));
    if (advance) served = fixed;
    return JSON.stringify({ shots });
  };
  let judged = 0;
  const headless: HeadlessExec = async () => {
    judged++;
    const findings = judged === 1 ? [stale, lasting] : persists;
    return JSON.stringify({ reading: 'Releases lists every deploy', shortfalls: findings.map(finding => ({ finding: named(finding), screenshot: goalShotName(finding === stale ? 'map' : 'releases', finding === stale ? 390 : 1280) })) });
  };
  const select: typeof selectAccount = async () => ({ account: { name: 'goal-review', kind: 'claude', environment: {} } as never, health: null, skipped: [], release: async () => true });
  const created: string[] = [];
  const ports = {
    run, headless, select, served: () => served,
    mutate: (path: string, body: unknown, requestId?: string) => apiOk(url, tokenOf(coordinator), path, { body, key: requestId }),
    createWork: async (body: unknown, requestId: string): Promise<{ key: string }> => {
      const answer = await api(url, operatorToken, 'work', { body, key: requestId });
      if (answer.status !== 200) throw new RefusedResponse(`Mainworks refused work (${answer.status})`, answer.status, answer.body);
      created.push(answer.body.title);
      return answer.body;
    },
  };
  const config = loopConfig({ url, credentialFile, cliPath: '/bin/mainworks' });
  const state = loopState(config);
  const snapshot = await (await fetch(`${url}/api/work-snapshot`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}`, 'X-Mainworks-View': 'coordination' } })).json() as { work: Work[]; now: string };
  const effects = loopEffects({
    persist: async () => {},
    servingCommit: () => built,
    goalReview: (input: GoalReviewInput) => goalReviewOnInstall(root, config, input, ports),
    mergeWriter: mergeWriterReadsFixture({ serveRecord: async () => null, git: async args => git(root, ...args), gate: { root, repository: config.repository } }),
  } as unknown as Partial<import('../src/daemon/effects.js').DaemonEffects>);
  await Promise.all(await goalReviewStep({ config, state, effects, snapshot, clock: Date.parse(snapshot.now), log: () => {} } as unknown as Cycle));
  const recorded = (await all()).find(work => work.id === anchor.id)!.goalReview!;
  return { captures, judged, created, recorded, named };
}

test('unit:goal-review-rechecks-served-commit — a served commit that advanced after the capture re-shoots the pages the findings name and drops a finding the fresh screenshot no longer shows', { timeout: 120_000 }, async () => {
  const { captures, judged, created, recorded, named } = await review('recheck-drops', true, [lasting]);
  assert.deepEqual(captures, [['goals', 'map', 'releases'], ['map', 'releases']], 'the pages the findings name are captured again on the commit now served');
  assert.equal(judged, 2, 'the fresh screenshots are judged again');
  assert.deepEqual(created, [`Milestone review: ${named(lasting)}`], 'only the finding that persists is filed');
  assert.deepEqual(recorded.shortfalls.map(shortfall => shortfall.text), [named(lasting)], 'the recorded verdict holds only what the fresh screenshot shows');
});

test('unit:goal-review-rechecks-served-commit — every finding the fresh screenshot still shows is filed; a fixed page leaves the goal delivered', { timeout: 120_000 }, async () => {
  const persists = await review('recheck-keeps', true, [stale, lasting]);
  assert.deepEqual(persists.created, [stale, lasting].map(finding => `Milestone review: ${persists.named(finding)}`));
  const fixed = await review('recheck-clears', true, []);
  assert.deepEqual(fixed.created, [], 'nothing is filed when the fresh check passes');
  assert.equal(fixed.recorded.state, 'delivered');
});

test('unit:goal-review-rechecks-served-commit — an unchanged served commit files the findings without a second capture', { timeout: 120_000 }, async () => {
  const { captures, judged, created, named } = await review('recheck-same', false, []);
  assert.equal(captures.length, 1);
  assert.equal(judged, 1);
  assert.deepEqual(created, [stale, lasting].map(finding => `Milestone review: ${named(finding)}`));
});
