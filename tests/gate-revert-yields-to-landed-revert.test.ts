import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { runGate, type GateRecord } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { gatePushHold } from '../src/daemon/gate-revert-hold.js';
import { daemonStateSchema } from '../src/daemon/state.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { revertMergeCommit } from '../src/merge-writer/serve-revert.js';
import { TrialCancelledError } from '../src/merge-writer/trial-log.js';
import type { Work } from '../src/model.js';
import { git } from './helpers/git-repo.js';
import { gateWorld, passingTrial as passing } from './helpers/gate-world.js';

// GY-5046: on 2026-12-05 the merge writer held approved items for 36+ min behind the gate's revert
// trial of GY-5030 although main already carried that revert. Before and while the revert trial
// runs, the gate checks main's newest tip; when it already reverts the culprit, it ends the revert,
// records it as reverted, lifts the push hold and verifies that tip instead.

const check = 'build';
const culprit = { id: 'w2', key: 'GY-2', title: 'change', description: 'change', type: 'feature', priority: 2, criteria: [{ id: 'AC-1', text: 'works', proofs: ['unit:works'] }], mergeLedger: null } as unknown as Work;
const repository = 'owner/project';

type MidTrial = (ctx: {
  tip: string;
  state: object;
  signal?: AbortSignal;
  pushOutsideRevert: () => Promise<string>;
}) => Promise<MergeTrialRun>;

/** A main whose verified base is followed by one `Merge GY-2` landing that breaks `check`. */
async function world(label: string, midTrial: MidTrial, options: { revertWatchMs?: number; failNextFetch?: () => boolean } = {}) {
  const yard = await gateWorld(label, { change: land => land.merge('gy-2', 'a.ts', 'broken\n', 'GY-2: change', 'Merge GY-2: change') });
  const { origin, tip, verified, coordinator } = yard;
  const state = daemonStateSchema.parse({ version: 1, url: 'https://mainworks.example', repository });
  const relands: string[] = [];
  const gatePushes: string[] = [];
  let outsideRevert: string | null = null;
  let fetches = 0;
  const pushOutsideRevert = async () => {
    // Same revert-commit shape the gate/merge-writer make, pushed onto main from outside the trial.
    const before = git(coordinator, 'rev-parse', `${tip}^1`);
    const subject = git(coordinator, 'log', '-1', '--format=%s', tip);
    const made = await revertMergeCommit(async (args, env) => {
      const { execFileSync } = await import('node:child_process');
      return execFileSync('git', ['-C', coordinator, ...args], {
        encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', ...env },
      }).trim();
    }, { mergeSha: tip, before, baseTip: tip, subject });
    assert.ok(!('conflict' in made), 'outside revert applies cleanly');
    git(coordinator, 'push', '-q', 'origin', `${made.revertSha}:refs/heads/main`);
    outsideRevert = made.revertSha;
    return outsideRevert;
  };
  const baseReads = yard.reads({
    now: Date.now,
    ...(options.revertWatchMs !== undefined ? { revertWatchMs: options.revertWatchMs } : {}),
    trial: async (_sha, _files, _item, _base, onStep, _onTiming, _heads, _share, signal) => {
      onStep?.('install');
      return midTrial({ tip, state, signal, pushOutsideRevert });
    },
    push: async (sha, baseTip) => {
      try {
        git(coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${sha}:refs/heads/main`);
        gatePushes.push(sha);
        return 'pushed' as const;
      } catch {
        return 'rejected' as const;
      }
    },
    createWork: async (_input, key) => { relands.push(key ?? ''); return { key: 'GY-3' }; },
  }) as MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> };
  const reads: typeof baseReads = {
    ...baseReads,
    fetch: async () => {
      fetches += 1;
      if (options.failNextFetch?.()) throw new Error('transient fetch timeout');
      return baseReads.fetch();
    },
  };
  const record: GateRecord = yard.bootstrap();
  // Pass on the verified base and on any tip that already reverts the culprit; fail the landing tip.
  const ports = {
    ...batchGatePorts(reads, [culprit], () => null, state),
    checkpoint: async () => {},
    run: async (commit: string, checks: readonly string[]) => {
      const want = checks.map(entry => entry === 'affected' ? check : entry).filter(entry => entry === check);
      if (!want.length || commit === verified) return [];
      try {
        const body = git(coordinator, 'log', '--first-parent', '--format=%B', `${tip}..${commit}`);
        if (body.includes(`This reverts commit ${tip}.`)) return [];
      } catch { /* commit not fetched yet */ }
      return want;
    },
  };
  return { state, origin, tip, verified, record, relands, gatePushes, fetches: () => fetches, outside: () => outsideRevert, gate: () => runGate(ports, record) };
}

test('unit:gate-revert-yields-to-landed-revert — an outside revert pushed mid-trial aborts the gate revert trial, survives transient fetch errors, pushes no second revert, files no re-land, records the culprit reverted, lifts the push hold, and verifies the newest tip', { timeout: 60_000 }, async () => {
  let heldDuringTrial: ReturnType<typeof gatePushHold> = null;
  let failWatchFetch = false;
  let watchFetchFailed = false;
  let trialAborted = false;
  const yard = await world('gate-revert-yields-mid', async ({ tip, state, signal, pushOutsideRevert }) => {
    heldDuringTrial = gatePushHold(state);
    const landed = await pushOutsideRevert();
    assert.match(git(yard.origin, 'log', '-1', '--format=%B', landed), new RegExp(`This reverts commit ${tip}\\.`));
    // Trigger one transient fetch error on the first watch tick; watching must survive and abort on the next tick.
    failWatchFetch = true;
    try {
      await delay(10_000, undefined, { signal });
    } catch (error) {
      if (signal?.aborted) { trialAborted = true; throw new TrialCancelledError('cancelled for landed revert'); }
      throw error;
    }
    return passing;
  }, {
    revertWatchMs: 50,
    failNextFetch: () => {
      if (!failWatchFetch) return false;
      failWatchFetch = false;
      watchFetchFailed = true;
      return true;
    },
  });
  const outcome = await yard.gate();
  assert.equal(trialAborted, true, 'the gate aborted the running revert trial via its AbortSignal');
  assert.equal(watchFetchFailed, true, 'the watch loop survived a transient fetch error');
  assert.equal(outcome.outcome, 'verified', `the gate verifies the tip that already holds the revert: ${JSON.stringify(outcome)}`);
  const outside = yard.outside();
  assert.ok(outside, 'the outside revert was pushed');
  assert.equal((outcome as { tip: string }).tip, outside, 'verification targets the outside-revert tip');
  assert.equal(git(yard.origin, 'rev-parse', 'main'), outside, 'main still holds only the outside revert');
  assert.deepEqual(yard.gatePushes, [], 'the gate pushed no second revert');
  assert.deepEqual(yard.relands, [], 'the gate filed no second re-land');
  assert.ok(heldDuringTrial, 'the merge push hold stood while the revert trial ran');
  assert.equal(gatePushHold(yard.state), null, 'the push hold lifts once the gate yields');
  assert.equal(yard.record.verified, outside, 'the record names the newest tip verified');
  assert.deepEqual(yard.record.merges.filter(merge => merge.reverted).map(merge => merge.item), ['GY-2'], 'the culprit is recorded as reverted');
});

test('unit:gate-revert-yields-to-landed-revert — a revert trial with no outside revert still pushes the revert, files its re-land, polls on a bounded loop interval, and ends as reverted', { timeout: 60_000 }, async () => {
  let fetchesBeforeTrial = 0;
  let fetchesDuringTrial = 0;
  const yard = await world('gate-revert-yields-alone', async () => {
    fetchesBeforeTrial = yard.fetches();
    await delay(600);
    fetchesDuringTrial = yard.fetches() - fetchesBeforeTrial;
    return passing;
  });
  const outcome = await yard.gate();
  assert.equal(outcome.outcome, 'reverted', `without an outside revert the gate still reverts: ${JSON.stringify(outcome)}`);
  assert.equal(fetchesDuringTrial, 0, 'the default watch interval does not hammer fetch() during a 600 ms trial');
  assert.equal((outcome as { culprit: string }).culprit, 'GY-2');
  assert.equal(yard.gatePushes.length, 1, 'the gate pushed its revert');
  assert.equal(yard.relands.length, 1, 'the re-land is filed');
  assert.equal(gatePushHold(yard.state), null, 'the push hold ends once the revert lands');
  assert.match(git(yard.origin, 'log', '-1', '--format=%s', 'main'), /^Revert "Merge GY-2: change"$/);
  assert.deepEqual(yard.record.merges.filter(merge => merge.reverted).map(merge => merge.item), ['GY-2']);
});
