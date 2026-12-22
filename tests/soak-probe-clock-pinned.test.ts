import { installedMaster } from './helpers/installed-master.js';
import { launchReview } from './helpers/pending-review.js';
import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { readFile, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Work } from '../src/model.js';
import { dispatchAttemptCeiling, emptyDispatchCursor, writeDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { unknownParent } from '../src/dispatch/post-merge.js';
import { launchBoundMs } from '../src/master/launch-bound.js';
import { allocateSessionCheckout } from '../src/install/worktree-root.js';
import { dispatchEffectsFixture } from './helpers/dispatch-fixture.js';
import { postMergeRequestId, postMergeRefusalProbeMs } from '../src/model/post-merge-review.js';
import { readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import { loadMasterConfig } from '../src/master/config.js';
import { startedAtOnce } from './helpers/launch-shell.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4641: when runDispatchTick is driven by a simulated clock (`now !== Date.now`), real wall-clock
// timers (`boundedLaunch` and `boundedRead`) must not fire while simulated time stands still. Under
// heavy host load (42.7 on 4 cores), a slow launch tripped `boundedLaunch`'s real-time `setTimeout`
// before `registerLaunch`, stamping `cursor.failures[id]` without recording a registration and
// stranding the probe behind the other keys at the clamp.

const H = 'a'.repeat(40), B = 'b'.repeat(40), M = 'c'.repeat(40);
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const minute = 60_000, hour = postMergeRefusalProbeMs;
const keys = ['GY-9101', 'GY-9102', 'GY-9103'];
const requestIdOf = (key: string) => postMergeRequestId(key, M);

function deliveredPrLess(key: string, iso: string): Work {
  const candidate = { sha: H, baseSha: B, branch: `mainworks/${key.toLowerCase()}-1`, author: 'mainworks-opencode-1' };
  return workFixture({
    id: randomUUID(), key, title: `Item ${key}`, priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }],
    stage: 'done', revision: 9, createdAt: iso, updatedAt: iso, stageEnteredAt: iso, epoch: 1, candidate: candidate as never, submission: { epoch: 1 } as never,
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: candidate.author }],
    gates: [], implementers: [candidate.author], postMergeReview: 'owed',
    delivery: { mergedAt: iso, mergeSha: M, authorizationRevision: 8 },
    mergeLedger: { key, state: 'reconciled', head: H, baseTip: B, mergeSha: M, risk: 'normal', intentAt: iso, pushedAt: iso, observedTip: M, refusal: null, events: 3 },
    observation: {
      source: 'control-plane', at: iso, candidate, checks: [], reviews: [], merged: true, mergeSha: M, mergedAt: iso, mergeable: true, protected: false,
      files: ['src/feature.ts'], scopeFiles: [{ path: 'src/feature.ts', status: 'modified', sha: sha('f'), additions: 2, deletions: 1, binary: false }], baseTip: B, baseTipContained: true,
    } as never,
  });
}

const durable = async (path: string) => ({ probed: path, volatile: null, freeBytes: 200e9 });

test('unit:soak-probe-clock-pinned — a stalled real clock during a simulated hour still delivers every clamped hourly probe and never fires early when real time jumps ahead', async t => {
  const baseMs = Date.now();
  let instantMs = baseMs;
  const at = (offsetMs = 0) => new Date(instantMs + offsetMs).toISOString();

  const worktrees = await temporaryDirectory('soak-clock-pin-worktrees');
  const coordinatorStatus = async () => new Response(JSON.stringify({ actor: { id: 'mainworks-master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }));
  const { root } = await installedMaster('soak-clock-pin-master', { input: { token: 'x'.repeat(32), herdrWorkspace: 'workspace-mainworks' }, fetcher: coordinatorStatus as typeof fetch });
  await saveReviewerProfile(root, { name: 'reviewer-claude', agentName: 'review-claude-1', kind: 'claude', concurrency: 4 });
  const file = join(root, '.mainworks/master.json');
  const storedConfig = JSON.parse(await readFile(file, 'utf8')) as Record<string, any>;
  storedConfig.run = { ...(storedConfig.run ?? {}), worktreeRoot: worktrees };
  await writeFile(file, JSON.stringify(storedConfig, null, 2));
  const config = await loadMasterConfig(root);
  const cursor = emptyDispatchCursor(config);
  const items = keys.map(key => deliveredPrLess(key, at()));

  // Seed every key at the attempt clamp, one simulated hour ago, so the next tick's hourly probe is due.
  const previousAt = at(-hour);
  for (const key of keys) {
    cursor.failures[requestIdOf(key)] = {
      kind: 'review', work: key, sha: M, attempts: dispatchAttemptCeiling,
      reason: `The control plane refused the reviewer launch of ${key} (400): Invalid input`,
      at: previousAt, nextAt: at(-hour + 600_000),
    };
  }

  const registrations: { key: string; at: number }[] = [];
  const herdr = (_command: string, args: string[]) => startedAtOnce(args) ?? JSON.stringify({
    result: args[0] === 'tab' ? { type: 'tab_created', root_pane: { pane_id: 'pane-review', tab_id: 'tab-review' }, tab: { tab_id: 'tab-review' } }
      : args[0] === 'pane' && args[1] === 'list' ? { panes: [] } : {},
  });
  const mergeBaseTip = (work: Work) => { const tip = work.mergeLedger?.baseTip; return tip && tip !== unknownParent ? { baseTip: tip } : {}; };

  let stallOnLaunch = true;
  const realStallMs = launchBoundMs(config) + 5_000;
  const realLaunch = async (work: Work, id: string) => {
    if (stallOnLaunch && work.key === 'GY-9102') {
      // Yield so boundedLaunch registers its timer before the real clock stalls past launchBound.
      await Promise.resolve();
      t.mock.timers.tick(realStallMs);
      await Promise.resolve();
    }
    return launchReview(root, work, 'reviewer-claude', [], at(), {
      run: herdr, requestId: id, filesystem: durable, probe: registryFixture(hostname(), ['claude'], ['reviewer'], 4, null, () => instantMs).probe,
      now: () => new Date(instantMs),
      postMerge: { mergeSha: work.delivery!.mergeSha, ...mergeBaseTip(work) },
      registerLaunch: async item => {
        registrations.push({ key: item.key, at: instantMs });
        throw new Error(`The control plane refused the reviewer launch of ${item.key} (400): Invalid input`);
      },
    });
  };

  let stallOnSnapshot = true;
  const effects = dispatchEffectsFixture({
    snapshot: async () => {
      if (stallOnSnapshot) {
        stallOnSnapshot = false;
        // Yield so boundedRead registers its timer before the real clock stalls past dispatchReadTimeoutMs.
        await Promise.resolve();
        t.mock.timers.tick(15_000);
        await Promise.resolve();
      }
      return { work: items, now: at() };
    },
    launchReview: async () => {}, launchProducer: async () => {},
    launchPostMergeReview: (work, request) => realLaunch(work, request.id),
    persist: async persisted => { await writeDispatchCursor(config, persisted); },
  });

  // Enable mocked wall-clock timers around the simulated ticks only, after Postgres setup completes.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: baseMs });
  try {
    const first = await runDispatchTick(config, cursor, effects, () => instantMs);
    for (const key of keys) {
      const seen = registrations.filter(entry => entry.key === key);
      assert.equal(seen.length, 1, `${key} must be probed during the simulated hour even when the real clock stalls past launchBound (${first.refused.map(r => `${r.work}: ${r.reason}`).join('; ')})`);
      assert.equal(cursor.failures[requestIdOf(key)]!.attempts, dispatchAttemptCeiling);
      assert.equal(cursor.failures[requestIdOf(key)]!.at, at(), `${key}'s refusal instant must come from the simulated clock, not the stalled real clock`);
      assert.doesNotMatch(cursor.failures[requestIdOf(key)]!.reason, /launch bound/i);
    }
    assert.deepEqual((await readReviewLedger(root)).reviews, [], 'no ledger reservation left behind after the stalled probe');

    // Inverse: real wall clock jumps ahead by 2 hours while simulated time advances only 59 minutes -> no early probe.
    stallOnLaunch = false;
    instantMs += hour - minute;
    t.mock.timers.tick(2 * hour);
    await runDispatchTick(config, cursor, effects, () => instantMs);
    for (const key of keys) {
      assert.equal(registrations.filter(entry => entry.key === key).length, 1, `${key} must not probe early when only the real clock advanced`);
    }

    // One simulated minute later (now a full simulated hour): every key probes again.
    instantMs += minute;
    await runDispatchTick(config, cursor, effects, () => instantMs);
    for (const key of keys) {
      assert.equal(registrations.filter(entry => entry.key === key).length, 2, `${key} probes on the next simulated hour`);
    }
  } finally {
    t.mock.timers.reset();
  }

  // Concurrent empty-root removal (removeSessionCheckout's rmdir(base)) must not ENOENT a sibling
  // allocateSessionCheckout running side by side on the same worktree root.
  const raceBase = await temporaryDirectory('soak-alloc-rmdir-race');
  await rmdir(raceBase);
  const allocations = Array.from({ length: 40 }, (_, index) => (async () => {
    const allocated = await allocateSessionCheckout(raceBase, 'review', `GY-910${(index % 3) + 1}`, M, randomUUID());
    await rmdir(allocated.directory);
    await rmdir(raceBase).catch(() => {});
  })());
  await Promise.all(allocations);
});
