import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep, fetchRefusalKey } from '../src/daemon/cycle-batch-gate.js';
import { mergeWriterIdle, mergeWriterStep } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { mergeTrialRunFixture, cycleConfig, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4378: batchGateStep called reads.fetch() directly instead of taking a turn through sharedTurns
// with mergeWriterStep. When a merge flight's push and the batch gate's fetch overlapped on the
// coordinator checkout's refs/remotes/origin/main.lock, git fetch failed, recording a fetch-refusal
// attention entry and stalling the batch gate in a 60-second backoff.

const repository = 'owner/pipeline';
const passingTrial: MergeTrialRun = mergeTrialRunFixture({ e2e: [] });

test('unit:pipeline-gate-known-flaky-pinned — batchGateStep serializes its fetch with mergeWriterStep through sharedTurns so concurrent push and fetch never collide on refs/remotes/origin/main.lock', { timeout: 30_000 }, async () => {
  const root = await temporaryDirectory('pipeline-gate-known-flaky-pinned');
  const checkout = join(root, 'checkout');
  const { origin } = await gitRepo({
    root: checkout,
    label: 'pipeline-gate-known-flaky-pinned',
    origin: true,
    files: { '.gitignore': '.mainworks/\n', 'mainworks.json': '{}' },
  });
  const base = git(origin, 'rev-parse', 'main');
  git(checkout, 'checkout', '-qb', 'mainworks/gy-2-1', 'origin/main');
  writeFileSync(join(checkout, 'change.txt'), 'ok\n');
  git(checkout, 'add', 'change.txt');
  git(checkout, 'commit', '-qm', 'GY-2: change');
  const head = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'checkout', '-q', '--detach', base);

  const gateFile = gateRecordPath(checkout);
  await writeGateRecord(gateFile, { ...bootstrapGate(repository, base), diagnosticsAt: new Date().toISOString() });

  let pushEntered!: () => void;
  const enteredPush = new Promise<void>(resolve => { pushEntered = resolve; });
  let releasePush!: () => void;
  const pushMayFinish = new Promise<void>(resolve => { releasePush = resolve; });
  let fetchWhilePushing = false;
  let pushing = false;

  const lockFile = join(checkout, '.git', 'refs', 'remotes', 'origin', 'main.lock');
  const reads = mergeWriterReadsFixture({ parallel: 1,
    git: async args => git(checkout, ...args),
    fetch: async () => {
      if (pushing) fetchWhilePushing = true;
      git(checkout, 'fetch', '--no-tags', 'origin', 'main');
      return git(checkout, 'rev-parse', 'refs/remotes/origin/main');
    },
    merge: async (commitHead, baseTip) => {
      const tree = git(checkout, 'merge-tree', '--write-tree', baseTip, commitHead);
      const mergeSha = git(checkout, 'commit-tree', tree, '-p', baseTip, '-p', commitHead, '-m', 'Merge GY-2: change');
      return { mergeSha, files: ['change.txt'], addedOrModified: ['change.txt'], added: ['change.txt'] };
    },
    trial: async () => passingTrial,
    push: async (mergeSha) => {
      // Advance origin/main and hold the coordinator checkout's remote-tracking ref lock,
      // reproducing the exact window during git push when refs/remotes/origin/main is updated.
      git(checkout, 'push', '--no-tags', origin, `${mergeSha}:refs/heads/main`);
      writeFileSync(lockFile, '', { flag: 'wx' });
      pushing = true;
      pushEntered();
      try {
        await pushMayFinish;
      } finally {
        pushing = false;
        rmSync(lockFile, { force: true });
      }
      git(checkout, 'update-ref', 'refs/remotes/origin/main', mergeSha);
      return 'pushed';
    },
    holds: async sha => {
      try { git(checkout, 'merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main'); return true; }
      catch { return false; }
    },
    gate: { root: checkout, repository },
  });

  const config = cycleConfig({ repository, url: 'http://127.0.0.1:1', credentialFile: '/unused', cliPath: '/unused', githubAppId: 1, hostId: 'fixture', masterAgentName: 'fixture',
    run: { mergeWriter: { deployKeyFile: join(root, 'unused-key'), parallel: 1 } },
  });
  const state = emptyDaemonState(config);
  const item = workFixture({
    id: 'w2', key: 'GY-2', type: 'chore', stage: 'test', priority: 1, epoch: 1, risk: 'routine',
    submission: { pr: 1, epoch: 1 },
    observation: { source: 'control-plane', merged: false, candidate: { sha: head, pr: 1, branch: 'mainworks/gy-2-1', baseSha: base, author: 'worker' }, reviews: [] },
    candidate: { sha: head, branch: 'mainworks/gy-2-1', baseSha: base, author: 'worker' },
    gates: [...['ready', 'build', 'review', 'acceptance'].map(name => ({ name, passed: true, reasons: [] })), ...['test', 'merge'].map(name => ({ name, passed: false, reasons: ['waiting for the merge'] }))],
    criteria: [{ id: 'AC-1', text: 'Works', proofs: [] }], mergeLedger: null,
  } as never);

  const cycle = {
    config,
    state,
    effects: { mergeWriter: reads, persist: async () => {} } as never,
    now: Date.now,
    snapshot: { work: [item], now: new Date().toISOString() },
    clock: Date.now(),
    herdr: { agents: [], available: true },
    credentials: {},
    performed: [],
    launcher: { submit: () => false, held: () => new Set<string>() } as never,
    reservedProfiles: new Set<string>(),
    log: () => {},
  };

  // Start the landing and wait until it is mid-push holding refs/remotes/origin/main.lock.
  const writing = mergeWriterStep(cycle);
  await Promise.race([enteredPush, delay(5_000).then(() => { throw new Error(`push never entered: ${JSON.stringify(state.mergeWriter)}`); })]);

  // Start the batch gate while the landing's push is in progress.
  const gating = batchGateStep(cycle);
  await delay(50);
  releasePush();
  const gateFlight = await gating;
  await writing;
  await gateFlight?.gate;
  await mergeWriterIdle(state);

  assert.equal(fetchWhilePushing, false, 'batchGateStep must wait for mergeWriterStep\'s push turn instead of fetching concurrently');
  assert.equal(state.actions[fetchRefusalKey], undefined, 'no false fetch-refusal backoff is recorded');
  assert.equal(readGateRecord(gateFile)?.verified, git(origin, 'rev-parse', 'main'), 'the batch gate verifies the pushed tip on the first pass without backing off');
});
