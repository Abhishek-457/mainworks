import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Work } from '../src/model.js';
import type { ChildRun } from '../src/child-runner.js';
import { loadMasterConfig } from '../src/master/config.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { launchReview, readReviewLedger, reconcileReviews } from '../src/reviewer.js';
import { headlessInventory, sessionAgents } from '../src/session-inventory.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { requested } from './helpers/review-fleet.js';
import { dispatchEffectsFixture, dispatchMasterConfig } from './helpers/dispatch-fixture.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';
import { until } from './helpers/until.js';

// GY-5512: a product review's launch builds the head and captures its pages before its session
// starts — 12 to 15 minutes on a loaded host. The dispatch tick awaited it, and no next tick starts
// while one runs, so every other review request waited behind it with no reviewer launched.

const proof = 'unit:sre-fault-pinned';

test(`${proof} — a product review launch still preparing its head holds no dispatch tick: the tick returns at its launch bound and launches another item's review`, { timeout: 60_000 }, async () => {
  const config = dispatchMasterConfig({ reviewers: [{ name: 'claude-reviewer', agentName: 'review-claude', kind: 'claude', concurrency: 4 }], run: { reviewerProfile: 'claude-reviewer' } });
  const first = requested(1), second = requested(2);
  const product = { ...first.autoDispatch!.review!, kind: 'product' as const, reason: 'product review is required before this user-facing change merges' };
  const preparing = { ...first, autoDispatch: { ...first.autoDispatch!, review: null, product } } as Work;
  const items = [preparing, second];
  let productLaunches = 0;
  const effects = dispatchEffectsFixture({
    snapshot: async () => ({ work: items, now: new Date().toISOString() }),
    // The head is still being built and captured: the launch has not reached its runtime.
    launchProductReview: () => { productLaunches++; return new Promise<never>(() => {}); } });
  const tick = runDispatchTick(config, emptyDispatchCursor(config), effects, Date.now, Infinity, 2_000);
  const ended = await Promise.race([tick.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 20_000))]);
  assert.ok(ended, 'the tick returned while the product review launch was still preparing its head');
  const done = await tick;
  assert.equal(productLaunches, 1, 'the product review launch was started');
  assert.ok(done.launched.some(launch => launch.work === second.key && launch.kind === 'review'), `the other item's review launched in the same tick: ${JSON.stringify(done.launched)}`);
  assert.ok(done.waiting.some(entry => entry.work === preparing.key && /preparing/.test(entry.reason)), `the product review is shown as preparing: ${JSON.stringify(done.waiting)}`);
});

const fx = useProductReviewFixture('product-launch-holds-no-tick', {
  files: { 'package.json': JSON.stringify({ name: 'fixture-dashboard', private: true, type: 'module', scripts: { build: 'node build.mjs' } }, null, 2), 'build.mjs': 'process.exit(0);\n' },
  proof,
  file: 'web/pages/home.tsx',
  fileStatus: 'added',
  worktreeRoot: 'mainworks',
  async setup({ root, commit }) {
    await mkdir(join(root, 'web/pages'), { recursive: true });
    await writeFile(join(root, 'web/pages/home.tsx'), 'export const home = true;\n');
    return { head: commit('head: the Home page') };
  },
});

test(`${proof} — a product review launch building its head reads as a live session, so the next tick neither loses its ledger record nor relaunches it`, { timeout: 120_000 }, async () => {
  const work = await fx.insert('GY-9512', fx.commits.head);
  let building = false, finishBuild!: (error: Error) => void;
  const buildEnds = new Promise<never>((_, reject) => { finishBuild = reject; });
  // The head's build is slow, as it is on a loaded host; git and node run as themselves.
  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm') { building = true; return buildEnds; }
    if (command === 'git' || command === 'node' || command === process.execPath) return runGitOrNode(command, args, options);
    throw new Error(`no ${command} here`);
  };
  const exec: HeadlessExec = async () => { throw new Error('no session starts while the head is building'); };
  const launching = launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: exec, product: true });
  launching.catch(() => {});
  await until(async () => building, 'the head build to start', 30_000, 25);
  const record = (await readReviewLedger(fx.root)).reviews.find(entry => entry.key === work.key && entry.state === 'pending');
  assert.ok(record?.launching, 'the launch reserved its ledger record');
  assert.ok(headlessInventory().sessions.some(session => session.name === record!.agentName && session.state === 'working'), `the preparing launch is listed as a live session: ${JSON.stringify(headlessInventory().sessions)}`);
  // The next tick, 15 minutes on, still sees the launch as live and keeps its reservation.
  const config = await loadMasterConfig(fx.root);
  const later = new Date(Date.now() + 15 * 60_000);
  const reconciled = await reconcileReviews(fx.root, config, { run, work: [work], agents: sessionAgents(headlessInventory()), now: () => later });
  assert.deepEqual(reconciled.notLive, [], 'the preparing launch is not judged lost');
  assert.equal((await readReviewLedger(fx.root)).reviews.find(entry => entry.id === record!.id)?.state, 'pending');
  finishBuild(new Error('build stopped by the test'));
  await assert.rejects(launching);
  assert.ok(!headlessInventory().sessions.some(session => session.name === record!.agentName), 'a launch that ended is no longer listed');
});
