import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchReview } from '../src/reviewer.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { ServeTurnTakenError } from '../src/review-serve.js';
import { acquireVerificationSlot, heavyJobLimit, liveSlots, reclaimIdleHostSlots, slotHolders, writeMachines, type HeldSlot } from '../src/master/verification-slots.js';
import { stateDirectory } from '../src/install/layout.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-5517: a product review's serve takes a heavy-job slot from the shared budget, like a merge trial.
// AC-1: it holds one slot from its serve's start until the serve stops, lead status's heavyJobs lists it, and with
// every slot taken a new product review waits instead of serving. AC-2: with this machine's slots full and a ready
// build machine holding a free slot, a review allowed to run remotely starts there.

const proof = 'unit:product-review-holds-heavy-job-slot';
const fx = useProductReviewFixture('product-review-holds-heavy-job-slot', {
  proof,
  files: { 'README.md': 'project\n' },
  async setup({ root, commit }) {
    await writeFile(join(root, 'mainworks.json'), JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: 'http://127.0.0.1:4519/', readySeconds: 30 } } }));
    await writeFile(join(root, 'serve-it.mjs'), `import { createServer } from 'node:http';
createServer((request, response) => { response.writeHead(200); response.end('candidate-marker'); }).listen(Number(process.env.PORT), '127.0.0.1');
`);
    return { head: commit('the head') };
  },
});

const holders = async (directory: string) => slotHolders(directory, await liveSlots(directory));
const serves = () => { const directory = join(stateDirectory(fx.root), 'review-serves'); return existsSync(directory) ? readdirSync(directory) : []; };
/** A reviewer that records its argv and answers once `go` resolves. */
function gatedReviewer() {
  let go!: () => void;
  const opened = new Promise<void>(resolve => { go = resolve; });
  const calls: string[][] = [];
  const exec: HeadlessExec = async (command, args) => {
    calls.push([command, ...args]);
    await opened;
    return '{"verdict": "APPROVE", "body": "Product reviewed.", "findings": []}';
  };
  return { exec, calls, go };
}

test(`${proof} — a product review holds one heavy-job slot from its serve's start until it stops; with every slot taken a new one waits without serving`, { timeout: 120_000 }, async () => {
  const directory = await temporaryDirectory('review-slot-lead');
  await writeFile(join(directory, 'limit'), '1');
  const restore = patchEnv({ MAINWORKS_VERIFICATION_SLOTS_DIR: directory, MAINWORKS_HEAVY_JOB_PROJECT: 'mainworks' });
  try {
    const first = gatedReviewer();
    const one = await fx.insert('GY-9711', fx.commits.head);
    const launched = await launchReview(fx.root, one, 'product-claude', [], now(), { run: runGitOrNode, headless: first.exec, product: true });
    await until(async () => first.calls.length === 1, 'the first reviewer to start', 30_000, 25);
    assert.deepEqual((await holders(directory)).map(holder => [holder.label, holder.project, holder.host]), [['product review GY-9711', 'mainworks', 'this machine']],
      'lead status heavyJobs lists the serving review as the one holder');
    assert.equal(serves().length, 1, 'the first review serves its head');

    const second = gatedReviewer();
    const two = await fx.insert('GY-9712', fx.commits.head);
    await assert.rejects(launchReview(fx.root, two, 'product-claude', [], now(), { run: runGitOrNode, headless: second.exec, product: true }),
      (error: unknown) => error instanceof ServeTurnTakenError && /every heavy-job slot is taken; it serves its head when one frees/.test(error.message), 'with every slot taken the new review waits');
    assert.equal(second.calls.length, 0, 'the waiting review started no reviewer');
    assert.equal(serves().length, 1, 'the waiting review started no serve');

    first.go();
    await fx.settled(launched.review, 30_000);
    await until(async () => (await holders(directory)).length === 0 && serves().length === 0, 'the serve to stop and its slot to free', 30_000, 25);

    const third = gatedReviewer();
    third.go();
    const retried = await launchReview(fx.root, two, 'product-claude', [], now(), { run: runGitOrNode, headless: third.exec, product: true });
    await fx.settled(retried.review, 30_000);
    assert.equal(third.calls.length, 1, 'once the slot is free the waiting review starts');
    await until(async () => (await holders(directory)).length === 0, 'its slot to free', 30_000, 25);
  } finally { restore(); }
});

test(`${proof} — with this machine's slots full, a review allowed to run remotely takes a ready build machine's free slot and starts there`, { timeout: 120_000 }, async () => {
  const directory = await temporaryDirectory('review-slot-host');
  const target = 'gy-compute@buildhost';
  writeMachines(directory, [
    { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: null },
    { name: target, away: false, cores: 12, busy: 0, celsius: null },
  ]);
  const restore = patchEnv({ MAINWORKS_VERIFICATION_SLOTS_DIR: directory, MAINWORKS_HEAVY_JOB_PROJECT: 'mainworks' });
  const full: HeldSlot[] = [];
  try {
    for (let slot = 0; slot < heavyJobLimit(directory); slot++) full.push(await acquireVerificationSlot({ directory, label: `test merge GY-${slot}` }));
    const reviewer = gatedReviewer();
    const item = await fx.insert('GY-9713', fx.commits.head);
    const launched = await launchReview(fx.root, item, 'product-claude', [], now(), { run: runGitOrNode, headless: reviewer.exec, product: true,
      sessionHost: async () => null, loginHomeCheck: async () => {} });
    await until(async () => reviewer.calls.length === 1, 'the reviewer to start', 30_000, 25);
    assert.ok(reviewer.calls[0]!.includes(target), `the review runs on the build machine: ${reviewer.calls[0]!.join(' ').slice(0, 300)}`);
    await reclaimIdleHostSlots(directory, Date.now() + 60 * 60_000);
    assert.deepEqual((await holders(directory)).filter(holder => holder.label === 'product review GY-9713').map(holder => holder.host), ['buildhost'],
      'its slot is the build machine\'s, still counted while the review runs');
    assert.equal(serves().length, 0, 'nothing serves on this machine');
    reviewer.go();
    await fx.settled(launched.review, 30_000);
    await until(async () => !(await holders(directory)).some(holder => holder.label === 'product review GY-9713'), 'its slot to free', 30_000, 25);
  } finally { for (const held of full) held.release(); restore(); }
});
