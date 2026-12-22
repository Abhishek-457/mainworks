import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateRecordPath, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep, verifiedPushWaitMs } from '../src/daemon/cycle-batch-gate.js';
import { closePlaneWaitMs } from '../src/daemon/cycle-close.js';
import { itemPreviewWaitMs, mergeLandingWaitMs, mergeWriterIdle } from '../src/daemon/cycle-merge-writer.js';
import { Launcher, runCycle, stepTimeoutMs } from '../src/daemon/cycle.js';
import { masterWaitMs, registryWaitMs, tickWaitMs, writeWaitMs } from '../src/daemon/cycle-dispatch.js';
import { fleetRequestTimeoutMs } from '../src/fleet.js';
import { diskHeadroomKey, reclaimWaitMs } from '../src/daemon/disk-headroom.js';
import { daemonEffects } from '../src/daemon/effects.js';
import { mainworksRepository } from '../src/scenarios.js';
import { gateFixture } from './helpers/publish-tag-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { loopConfig, loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';
import { base, mergePortsFixture, mergeWriterReadsFixture, sha, testStageItem, workLedger } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-3397: removing an ended attempt's worktree (its dependency install included) can outlast the
// close step's timeout; the removal runs beside the cycle, so the close step settles at once.

const config = loopConfig({ cliPath: '/bin/mainworks' });

test('unit:loop-step-bounded — a slow worktree removal runs beside the cycle: the close step settles, the removal is not started twice, and its outcome is recorded when it ends', async () => {
  const now = Date.parse('2030-04-02T12:00:00Z');
  const path = '/repo/.mainworks/worktrees/GY-1-1';
  const work = [workFixture({ id: 'GY-1', key: 'GY-1', stage: 'build', sessions: [], updatedAt: new Date(now - 60_000).toISOString(), workspaces: [{ host: 'machine-a', epoch: 1, path, owner: 'worker', branch: 'mainworks/gy-1-1' }] })];
  let finish!: () => void;
  const removals: string[] = [];
  const effects = loopEffects({
    snapshot: async () => ({ work, now: new Date(now).toISOString() }),
    dispatchTick: async () => {},
    removeWorktree: target => { removals.push(target); return new Promise<boolean>(resolve => { finish = () => resolve(true); }); },
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const cycle = () => Promise.race([runCycle(config, state, effects, () => now, launcher, line => lines.push(line)),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the cycle waited on the worktree removal')), 2_000).unref())]);
  await cycle();
  assert.deepEqual(removals, [path], 'the removal started');
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
  await cycle();
  assert.equal(removals.length, 1, 'a removal still running is not started again');
  finish();
  await launcher.idle();
  assert.equal(state.actions['worktree:GY-1:1']?.state, 'done');
  const next = await cycle();
  assert.ok(next.actions.some(action => action.kind === 'reclaim' && action.detail.includes(path)), 'the settled removal is reported with the next cycle');
  assert.equal(removals.length, 1, 'a removed worktree is not removed again');
});

// GY-3410: the dispatch step read the agent-registry document twice in a row — once for the worker
// pool, again for the checkout-trust check — each under the 30 s registry bound, so a registry that
// did not answer took the step past its 60 s timeout. It now reads the document once per cycle.
test('unit:loop-step-bounded — an unanswering agent registry costs the dispatch step one bounded read, not two', async () => {
  const { root } = await gitRepo({ label: 'gy3410-root-' });
  const { config: registryConfig } = await loopConfigWithToken('gy3410-cred-', { url: 'https://plane.invalid', cliPath: '/bin/mainworks', repository: 'o/r', githubAppId: 1, hostId: 'm' }, 't'.repeat(40) + '\n');
  const delayMs = 400;
  let reads = 0;
  const original = globalThis.fetch;
  // The registry read that never answers in time: each one waits out its bound (shortened here) and aborts.
  globalThis.fetch = (async (url: string | URL) => {
    if (String(url).endsWith('/api/agent-registry/document')) reads++;
    await new Promise(resolve => setTimeout(resolve, delayMs));
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }) as typeof fetch;
  try {
    const production = daemonEffects(root, registryConfig, { snapshot: async () => ({ work: [], now: '' }), mutate: async () => ({}), run: (async () => '') as never });
    const effects = loopEffects({ registry: production.registry, checkoutTrust: production.checkoutTrust });
    const lines: string[] = [];
    const started = performance.now();
    await runCycle(registryConfig, loopState(registryConfig), effects, Date.now, undefined, line => lines.push(line));
    const elapsed = performance.now() - started;
    assert.equal(reads, 1, 'the dispatch step reads the registry document once a cycle');
    assert.ok(elapsed < 2 * delayMs, `the cycle waits on one registry bound, not two (${Math.round(elapsed)} ms)`);
    assert.ok(!lines.some(line => line.includes('the dispatch step failed')), lines.join('\n'));
  } finally { globalThis.fetch = original; }
});

// GY-3605: the dispatch step awaited the dispatcher's tick, whose session launches each have the
// launch bound — minutes, when a product review builds and serves its head before its session
// starts — so one such launch took the step past its 60 s timeout. The step now waits a tick out
// for tickWaitMs only; a slower tick runs on beside the cycle.
test('unit:loop-step-bounded — a dispatcher tick still launching a session runs beside the cycle: the dispatch step settles and the rest of the cycle goes on', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ticks = 0, persisted = 0;
  const effects = loopEffects({
    snapshot: async () => ({ work: [], now: '2030-04-02T12:00:00.000Z' }),
    persist: async () => { persisted++; },
    dispatchTick: () => { ticks++; return new Promise(() => {}); },
  });
  const lines: string[] = [];
  let done = false;
  const cycle = runCycle(config, loopState(config), effects, () => Date.parse('2030-04-02T12:00:00Z'), undefined, line => lines.push(line)).finally(() => { done = true; });
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  assert.equal(ticks, 1, 'the tick started');
  t.mock.timers.tick(tickWaitMs);
  await settle();
  assert.ok(done, 'the cycle ended once the tick had its wait, long before the step timeout');
  await cycle;
  assert.ok(!lines.some(line => line.includes('the dispatch step failed')), lines.join('\n'));
  assert.ok(persisted > 0, 'the cycle persisted');
});

// GY-5191: after the dispatcher's tick, the dispatch step awaited the Lead session's upkeep (pane
// screen reads, conversation capture, peer messages, wakes) with no bound, so one slow read took the
// step past its timeout. The step now waits it out for masterWaitMs only; a slower one runs on beside
// the cycle and is not started again while it runs.
test('unit:loop-step-bounded — a slow Lead session upkeep runs beside the cycle: the dispatch step settles, the upkeep is not started twice, and the next cycle tends it again once it ends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0, finish!: () => void;
  const effects = loopEffects({
    snapshot: async () => ({ work: [], now: '2030-04-02T12:00:00.000Z' }),
    masterMessages: () => { reads++; return new Promise(resolve => { finish = () => resolve([]); }); },
    masterSession: { wake: async () => {}, launch: async () => ({ pane: 'p', agentName: 'lead' }) } as never,
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  let firstDone = false;
  const first = runCycle(config, state, effects, () => Date.parse('2030-04-02T12:00:00Z'), launcher, line => lines.push(line)).finally(() => { firstDone = true; });
  await settle();
  assert.equal(reads, 1, 'the Lead session upkeep started');
  assert.equal(firstDone, false, 'the cycle gives a fast upkeep its bounded wait first');
  t.mock.timers.tick(masterWaitMs);
  await settle();
  assert.ok(firstDone, 'the cycle settled once the upkeep wait expired, long before the step timeout');
  await first;
  assert.ok(!lines.some(line => line.includes('the dispatch step failed')), lines.join('\n'));

  let secondDone = false;
  const second = runCycle(config, state, effects, () => Date.parse('2030-04-02T12:00:30Z'), launcher, line => lines.push(line)).finally(() => { secondDone = true; });
  await settle();
  assert.ok(secondDone, 'a cycle while the upkeep still runs settles without waiting');
  await second;
  assert.equal(reads, 1, 'an upkeep still running is not started again');
  assert.ok(lines.some(line => line.includes('the Lead session upkeep is still running since 2030-04-02T12:00:00.000Z')), 'the skipped upkeep is logged with when it began');

  finish();
  await settle();
  const third = runCycle(config, state, { ...effects, masterMessages: async () => { reads++; return []; } }, () => Date.parse('2030-04-02T12:01:00Z'), launcher, line => lines.push(line));
  await settle();
  await third;
  assert.equal(reads, 2, 'once the slow upkeep ended, the next cycle tends the Lead session again');
});

// GY-5457: the dispatch step waited the agent-registry read out under the request's own 30 s bound
// (fleetRequestTimeoutMs), and behind it the control-plane writes, the dispatcher tick and the Lead
// session upkeep each take their 10 s wait, so a control plane that did not answer took the step to
// its 60 s timeout (cycle 116714 on cryptob1/mainworks, 2026-12-08 09:24 PST). The read now gets
// registryWaitMs; a slower one ends beside the cycle, and this cycle goes on without the registry,
// as after a failed read.
test('unit:loop-step-bounded — an unanswering agent registry costs the dispatch step registryWaitMs, not its 30 s request bound: with slow writes, tick and Lead upkeep behind it, the step still settles inside its timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const now = Date.parse('2030-04-02T12:00:00Z');
  const held = workFixture({ key: 'GY-7', ready: false, stage: 'build', hold: true, holdUntil: { kind: 'time', at: '2030-04-02T11:00:00.000Z' } });
  let reads = 0, releases = 0, ticks = 0, upkeeps = 0;
  const effects = loopEffects({
    snapshot: async () => ({ work: [held], now: new Date(now).toISOString() }),
    persist: async () => {},
    // The registry read under its request bound: it ends in an abort well after the step's wait.
    registry: () => { reads++; return new Promise((_, reject) => { setTimeout(() => reject(new Error('The operation was aborted due to timeout')), fleetRequestTimeoutMs); }); },
    release: () => { releases++; return new Promise(() => {}); },
    dispatchTick: () => { ticks++; return new Promise(() => {}); },
    masterMessages: () => { upkeeps++; return new Promise(() => {}); },
    masterSession: { wake: async () => {}, launch: async () => ({ pane: 'p', agentName: 'lead' }) } as never,
  });
  const lines: string[] = [];
  let done = false;
  const cycle = runCycle(config, loopState(config), effects, () => now, undefined, line => lines.push(line)).finally(() => { done = true; });
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  assert.equal(reads, 1, 'the registry read started');
  assert.equal(releases, 0, 'the step waits the registry read before its writes');
  t.mock.timers.tick(registryWaitMs);
  await settle();
  assert.equal(releases, 1, 'once the registry wait expired, the writes start without the registry');
  assert.equal(done, false, 'a slow write holds the step for its own wait');
  t.mock.timers.tick(writeWaitMs);
  await settle();
  assert.equal(ticks, 1, 'the tick starts after the writes\' wait');
  t.mock.timers.tick(tickWaitMs);
  await settle();
  assert.equal(upkeeps, 1, 'the Lead upkeep starts after the tick\'s wait');
  t.mock.timers.tick(masterWaitMs);
  await settle();
  assert.ok(done, `the step settled after its four waits, ${(registryWaitMs + writeWaitMs + tickWaitMs + masterWaitMs) / 1_000} s in, inside its ${stepTimeoutMs(config) / 1_000} s timeout`);
  await cycle;
  assert.ok(!lines.some(line => line.includes('the dispatch step failed')), lines.join('\n'));
  assert.ok(registryWaitMs + writeWaitMs + tickWaitMs + masterWaitMs < stepTimeoutMs(config), 'the four waits leave the step room under its timeout');
});

// GY-3957: the release tag push was awaited inside the merge writer step, bounded only by the 90 s
// child default, so a slow remote took the step past its 60 s timeout. The push runs beside the cycle.
test('unit:loop-step-bounded — a slow release tag push runs beside the cycle: the merge writer step settles, the push is not started twice, and its tag is recorded when it ends', async () => {
  let pushes = 0, finish!: () => void;
  const f = await gateFixture(mainworksRepository, async () => { pushes++; await new Promise<void>(resolve => { finish = resolve; }); return 'v-slow'; });
  await f.gate();
  const commit = await f.merge(); await f.gate();
  await f.deploy(commit);
  const step = () => Promise.race([batchGateStep(f.cycle()), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the step waited on the tag push')), 2_000).unref())]);
  const first = await step();
  assert.equal(pushes, 1, 'the push started');
  await step();
  assert.equal(pushes, 1, 'a push still running is not started again');
  finish();
  await first!.tag;
  assert.equal(readGateRecord(gateRecordPath(f.coordinator))!.releaseTagged, commit);
  assert.ok(f.lines.some(line => line.includes('Pushed v-slow')), f.lines.join('\n'));
  await step();
  assert.equal(pushes, 1, 'a tagged release is not pushed again');
});

// GY-3980: measuring disk use by kind (walking worktrees, trial runs, CLI releases and running
// `docker system df -v`, whose own timeout is 60 s) was awaited inside diskHeadroomStep in the
// close step, so a slow reading took the close step past its 60 s timeout and started again on the
// next cycle before the first settled. The reading now runs beside the cycle, one at a time.
test('unit:loop-step-bounded — a slow disk-use-by-kind reading runs beside the cycle: the close step settles, the reading is not started twice, and its result is recorded when it ends', async () => {
  const now = Date.parse('2030-04-02T12:00:00Z');
  let finish!: (kinds: { kind: string; bytes: number }[]) => void;
  let reads = 0, persisted = 0;
  const effects = loopEffects({
    snapshot: async () => ({ work: [], now: new Date(now).toISOString() }),
    persist: async () => { persisted++; },
    diskVolumes: async () => [{ path: '/home', freeBytes: 100e9 }],
    diskUseByKind: () => { reads++; return new Promise(resolve => { finish = resolve; }); },
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const cycle = () => Promise.race([runCycle(config, state, effects, () => now, launcher, line => lines.push(line)),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the cycle waited on diskUseByKind')), 2_000).unref())]);
  await cycle();
  assert.equal(reads, 1, 'the disk-use reading started');
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
  await cycle();
  assert.equal(reads, 1, 'a disk-use reading still running is not started again');
  const beforeFinish = persisted;
  finish([{ kind: 'worktrees', bytes: 4e9 }, { kind: 'build cache', bytes: 9e9 }]);
  await launcher.idle();
  assert.equal(state.diskUse?.freeBytes, 100e9);
  assert.deepEqual(state.diskUse?.top, [{ kind: 'build cache', bytes: 9e9 }, { kind: 'worktrees', bytes: 4e9 }]);
  assert.ok(persisted > beforeFinish, 'the settled disk-use reading is persisted');
  await cycle();
  assert.equal(reads, 1, 'a fresh disk-use reading is not started again within the hour');
});

// GY-4128: the hourly job-leftovers reclaim (trial tree removal, Docker container/network/image
// cleanup and `docker buildx prune`, each with a 60 s timeout) and the hourly CLI release sweep
// (`git worktree remove --force` with a 300 s timeout per old release) were awaited directly inside
// the close step, so a slow cleanup took the close step past its 60 s timeout. Both now run beside
// the cycle, one at a time.
test('unit:loop-step-bounded — slow hourly job-leftovers reclaim and CLI release sweep run beside the cycle: the close step settles, neither starts twice, and both outcomes are recorded when they end', async () => {
  const now = Date.parse('2030-04-02T12:00:00Z');
  let finishLeftovers!: (removed: string[]) => void;
  let finishReleases!: (result: { removed: string[]; bytes: number; left: string[] }) => void;
  let leftoverRuns = 0, releaseRuns = 0;
  const effects = loopEffects({
    snapshot: async () => ({ work: [], now: new Date(now).toISOString() }),
    reclaimJobLeftovers: () => { leftoverRuns++; return new Promise(resolve => { finishLeftovers = resolve; }); },
    sweepCliReleases: () => { releaseRuns++; return new Promise(resolve => { finishReleases = resolve; }); },
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const cycle = () => Promise.race([runCycle(config, state, effects, () => now, launcher, line => lines.push(line)),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the cycle waited on hourly close-step cleanup')), 2_000).unref())]);
  await cycle();
  assert.equal(leftoverRuns, 1, 'the job-leftovers reclaim started');
  assert.equal(releaseRuns, 1, 'the CLI release sweep started');
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
  await cycle();
  assert.equal(leftoverRuns, 1, 'a job-leftovers reclaim still running is not started again');
  assert.equal(releaseRuns, 1, 'a CLI release sweep still running is not started again');
  finishLeftovers(['container mainworks-trial-1', 'network mainworks-preview-trial-1']);
  finishReleases({ removed: ['/install/cli-releases/old'], bytes: 50_000_000, left: [] });
  await launcher.idle();
  assert.equal(state.leftovers.counts.reclaimed, 1);
  assert.equal(state.leftovers.counts.networks, 1);
  assert.equal(state.leftovers.counts.cliReleases, 1);
  assert.equal(state.leftovers.counts.cliReleaseBytes, 50_000_000);
  const next = await cycle();
  assert.ok(next.actions.some(action => action.kind === 'reclaim' && action.detail.includes('container mainworks-trial-1')), 'the settled job-leftovers reclaim is reported with the next cycle');
  assert.ok(next.actions.some(action => action.kind === 'reclaim' && action.detail.includes('/install/cli-releases/old')), 'the settled CLI release sweep is reported with the next cycle');
});

// GY-4347: low-disk headroom reclaim (`reclaimDisk` -> `reclaimMainworksLeftovers`, which runs
// Docker container/network/image cleanup, `buildx prune`, and waits on the host image lock) was
// awaited unbounded inside diskHeadroomStep in the close step, so a slow reclaim took the close
// step past its 60 s timeout. It now waits out its short bound and finishes beside the cycle,
// one at a time, recording its outcome and clearing the shortage when it ends.
test('unit:loop-step-bounded — a slow disk headroom reclaim runs beside the cycle: the close step settles, the reclaim is not started twice, and its outcome clears the shortage when it ends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const now = Date.parse('2030-04-02T12:00:00Z');
  let freeBytes = 12e9, reclaims = 0, persisted = 0;
  let finish!: (removed: string[]) => void;
  const effects = loopEffects({
    snapshot: async () => ({ work: [], now: new Date(now).toISOString() }),
    persist: async () => { persisted++; },
    diskVolumes: async () => [{ path: '/home', freeBytes }],
    reclaimDisk: () => { reclaims++; return new Promise<string[]>(resolve => { finish = resolve; }); },
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  let firstDone = false;
  const first = runCycle(config, state, effects, () => now, launcher, line => lines.push(line)).finally(() => { firstDone = true; });
  await settle();
  assert.equal(reclaims, 1, 'the disk reclaim started');
  assert.equal(firstDone, false, 'the cycle gives a fast reclaim its bounded wait first');
  t.mock.timers.tick(reclaimWaitMs);
  await settle();
  assert.ok(firstDone, 'the cycle settled once the reclaim wait expired, long before the 60 s step timeout');
  await first;
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
  assert.ok(state.diskHeadroom, 'the shortage still holds launches while the reclaim runs');

  // A second cycle while the reclaim is still running settles immediately and does not start another.
  let secondDone = false;
  const second = runCycle(config, state, effects, () => now + 30_000, launcher, line => lines.push(line)).finally(() => { secondDone = true; });
  await settle();
  assert.ok(secondDone, 'a cycle while reclaim is already running settles without waiting');
  await second;
  assert.equal(reclaims, 1, 'a disk reclaim still running is not started again');

  // When the background reclaim finishes and frees room above the floor, its outcome is recorded and the shortage clears.
  const beforeFinish = persisted;
  freeBytes = 45e9;
  finish(['image mainworks-trial:old', 'container mainworks-trial-1']);
  await settle();
  assert.equal(state.leftovers.counts.reclaimed, 2);
  assert.equal(state.diskUse?.reclaimed?.bytes, 33e9);
  assert.equal(state.diskHeadroom, null, 'the shortage clears once the settled reclaim restores the floor');
  assert.equal(state.actions[diskHeadroomKey]?.state, 'done');
  assert.ok(Object.values(state.actions).some(action => action.kind === 'reclaim' && action.detail.includes('image mainworks-trial:old')), 'the settled reclaim is recorded');
  assert.ok(persisted > beforeFinish, 'the settled reclaim outcome is persisted');

  await runCycle(config, state, effects, () => now + 60_000, launcher, line => lines.push(line));
  assert.equal(reclaims, 1, 'no further reclaim starts once free space is back above the floor');

  // A background reclaim that fails logs its error and releases the guard so a later cycle retries.
  let fail!: (error: Error) => void;
  freeBytes = 10e9;
  effects.reclaimDisk = () => { reclaims++; return new Promise<string[]>((_, reject) => { fail = reject; }); };
  const third = runCycle(config, state, effects, () => now + 90_000, launcher, line => lines.push(line));
  await settle();
  t.mock.timers.tick(reclaimWaitMs);
  await third;
  assert.equal(reclaims, 2);
  fail(new Error('docker daemon busy'));
  await settle();
  assert.ok(lines.some(line => line.includes('the disk headroom reclaim failed: docker daemon busy')), lines.join('\n'));
  effects.reclaimDisk = async () => { reclaims++; freeBytes = 50e9; return ['image mainworks-trial:retry']; };
  await runCycle(config, state, effects, () => now + 120_000, launcher, line => lines.push(line));
  assert.equal(reclaims, 3, 'a failed background reclaim releases the guard for the next cycle');
  assert.equal(state.diskHeadroom, null);
});

// GY-4802: synchronous merge landings (`mergeOne`, whose remote git fetch/push carry the 90 s child
// default and whose push can wait on a batch-gate revert hold) were awaited unbounded inside
// mergeWriterStep, so a slow push or large queue took the merge writer step past its 60 s timeout.
// Landings now wait out their short bound and finish beside the cycle, one pass at a time.
test('unit:loop-step-bounded — a slow merge landing runs beside the cycle: the merge writer step settles, the landing is not started twice, and its outcome is recorded when it ends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const now = Date.parse('2030-04-02T12:00:00Z');
  const item = testStageItem('GY-1', 1, now);
  const work = [item];
  const ledger = workLedger(work);
  let pushes = 0, persisted = 0;
  let finishPush!: (outcome: 'pushed' | 'rejected') => void;
  const reads = mergeWriterReadsFixture({
    ...mergePortsFixture({
      now: () => now,
      fetch: async () => base,
      merge: async head => ({ mergeSha: sha(`merge:${head}`), files: ['src/app.ts'] }),
      push: () => { pushes++; return new Promise<'pushed' | 'rejected'>(resolve => { finishPush = resolve; }); },
      record: ledger.record,
    }),
  });
  const effects = loopEffects({
    snapshot: async () => ({ work, now: new Date(now).toISOString() }),
    persist: async () => { persisted++; },
    mergeWriter: reads,
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  let firstDone = false;
  const first = runCycle(config, state, effects, () => now, launcher, line => lines.push(line)).finally(() => { firstDone = true; });
  await settle();
  assert.equal(pushes, 1, 'the merge push started');
  assert.equal(firstDone, false, 'the cycle gives a fast landing its bounded wait first');
  t.mock.timers.tick(mergeLandingWaitMs);
  await settle();
  assert.ok(firstDone, 'the cycle settled once the landing wait expired, long before the 60 s step timeout');
  await first;
  assert.ok(!lines.some(line => line.includes('the merge writer step failed')), lines.join('\n'));

  // A second cycle while the landing is still running settles immediately and does not start another.
  let secondDone = false;
  const second = runCycle(config, state, effects, () => now + 20_000, launcher, line => lines.push(line)).finally(() => { secondDone = true; });
  await settle();
  assert.ok(secondDone, 'a cycle while a landing is already running settles without waiting');
  await second;
  assert.equal(pushes, 1, 'a landing still running is not started again');

  // When the background push finishes, the landing settles, updates state and persists.
  const beforeFinish = persisted;
  finishPush('pushed');
  await mergeWriterIdle(state);
  assert.equal(item.stage, 'done', 'the item delivered once its background push settled');
  assert.equal(state.mergeWriter.queue.length, 0, 'the landed item left the queue');
  assert.ok(state.mergeWriter.lastMergeAt, 'lastMergeAt is recorded when the background landing ends');
  assert.equal(state.actions[`merge-writer:GY-1:${item.candidate!.sha}`]?.state, 'done');
  assert.ok(persisted > beforeFinish, 'the settled landing outcome is persisted');

  // A background landing that fails records the failure and releases the guard so the next cycle retries.
  const secondItem = testStageItem('GY-2', 1, now + 40_000);
  work.push(secondItem);
  let failPush!: (error: Error) => void;
  reads.push = () => { pushes++; return new Promise<'pushed' | 'rejected'>((_, reject) => { failPush = reject; }); };
  const third = runCycle(config, state, effects, () => now + 40_000, launcher, line => lines.push(line));
  await settle();
  t.mock.timers.tick(mergeLandingWaitMs);
  await third;
  assert.equal(pushes, 2);
  failPush(new Error('remote hangup'));
  await mergeWriterIdle(state);
  assert.equal(state.actions[`merge-writer:GY-2:${secondItem.candidate!.sha}`]?.state, 'failed');
  reads.push = async () => { pushes++; return 'pushed'; };
  await runCycle(config, state, effects, () => now + 60_000, launcher, line => lines.push(line));
  await runCycle(config, state, effects, () => now + 80_000, launcher, line => lines.push(line));
  assert.equal(pushes, 3, 'a failed background landing releases the guard so the next cycles reconcile and retry');
  assert.equal(secondItem.stage, 'done');
});

// GY-4802: catching up an unpublished verified ref (`ports.publish` -> `git push`) was awaited
// unbounded inside batchGateStep in the merge writer step, bounded only by the 90 s child default.
// It now waits out its short bound and finishes beside the cycle, one at a time.
test('unit:loop-step-bounded — a slow verified-ref catch-up push runs beside the cycle: the merge writer step settles, the push is not started twice, and its commit is recorded when it ends', async t => {
  const f = await gateFixture(mainworksRepository, async () => 'v-tag');
  await f.gate();
  const commit = await f.merge(); await f.gate();
  const file = gateRecordPath(f.coordinator);
  const seeded = readGateRecord(file)!;
  seeded.published = undefined;
  seeded.notes = ['verified-ref: temporary network timeout'];
  await writeGateRecord(file, seeded);

  let pushes = 0;
  let finish!: () => void;
  const cycle = f.cycle();
  cycle.effects.mergeWriter = {
    ...cycle.effects.mergeWriter!,
    pushVerified: () => { pushes++; return new Promise<void>(resolve => { finish = resolve; }); },
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  let firstDone = false;
  const first = batchGateStep(cycle).finally(() => { firstDone = true; });
  await settle();
  assert.equal(pushes, 1, 'the verified-ref push started');
  assert.equal(firstDone, false, 'batchGateStep gives a fast verified-ref push its bounded wait first');
  t.mock.timers.tick(verifiedPushWaitMs);
  await settle();
  assert.ok(firstDone, 'batchGateStep settled once the verified-ref push wait expired');
  const firstFlight = await first;

  // A second cycle while the push is still running settles immediately and does not start another.
  let secondDone = false;
  const second = batchGateStep(cycle).finally(() => { secondDone = true; });
  await settle();
  assert.ok(secondDone, 'a cycle while a verified-ref push is already running settles without waiting');
  await second;
  assert.equal(pushes, 1, 'a verified-ref push still running is not started again');

  // Once the push settles, the gate record marks the commit published and clears the verified-ref note.
  finish();
  await firstFlight?.verifiedPush;
  assert.equal(readGateRecord(file)!.published, commit);
  assert.ok(!readGateRecord(file)!.notes?.some(note => note.startsWith('verified-ref: ')), 'verified-ref note cleared');
  t.mock.timers.reset();
  await firstFlight?.gate;
  await firstFlight?.diagnostics;
  await batchGateStep(cycle);
  assert.equal(pushes, 1, 'a published verified commit is not pushed again');
});

// GY-4992: the dispatch step awaited its control-plane writes (hold releases, backlog releases,
// reworks) one after another, each under the 30 s request bound, after the registry read's own 30 s
// bound, so a slow control plane took the step past its 60 s timeout. The writes now wait out
// writeWaitMs and finish beside the cycle, one batch at a time.
test('unit:loop-step-bounded — slow control-plane writes run beside the cycle: the dispatch step settles, the writes are not started twice, and their outcome is recorded when they end', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const now = Date.parse('2030-04-02T12:00:00Z');
  const held = workFixture({ key: 'GY-7', ready: false, stage: 'build', hold: true, holdUntil: { kind: 'time', at: '2030-04-02T11:00:00.000Z' } });
  let releases = 0, finish!: () => void;
  const effects = loopEffects({
    snapshot: async () => ({ work: [held], now: new Date(now).toISOString() }),
    release: () => { releases++; return new Promise(resolve => { finish = () => resolve({ ...held, ready: true, hold: false }); }); },
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  let firstDone = false;
  const first = runCycle(config, state, effects, () => now, launcher, line => lines.push(line)).finally(() => { firstDone = true; });
  await settle();
  assert.equal(releases, 1, 'the hold release started');
  assert.equal(firstDone, false, 'the cycle gives fast writes their bounded wait first');
  t.mock.timers.tick(writeWaitMs);
  await settle();
  assert.ok(firstDone, 'the cycle settled once the write wait expired, long before the 60 s step timeout');
  await first;
  assert.ok(!lines.some(line => line.includes('the dispatch step failed')), lines.join('\n'));

  let secondDone = false;
  const second = runCycle(config, state, effects, () => now + 30_000, launcher, line => lines.push(line)).finally(() => { secondDone = true; });
  await settle();
  assert.ok(secondDone, 'a cycle while the writes still run settles without waiting');
  await second;
  assert.equal(releases, 1, 'a hold release still running is not started again');

  finish();
  await settle();
  assert.equal(state.actions[`hold-release:${held.id}:${held.revision}`]?.state, 'done', 'the settled release is recorded');
});

// GY-4968: when the control plane stops answering (e.g. its SSH tunnel times out), closeStep made
// multiple sequential 30 s HTTP calls — session patches, agent-registry document, lease reclaim,
// registry-slot release, session history and environment unblock — stacking past the 60 s step
// timeout. Once a control-plane call fails as unreachable, closeStep skips its remaining
// control-plane calls for that cycle and retries them when the plane answers again, while still
// continuing past a per-item 4xx refusal.
test('unit:loop-step-bounded — an unanswering control plane costs the close step one bounded wait, recovers next cycle, and still runs past a 4xx refusal', async () => {
  const { root } = await gitRepo({ label: 'gy4968-root-' });
  const { config: closeConfig } = await loopConfigWithToken('gy4968-cred-', { url: 'https://plane.invalid', cliPath: '/bin/mainworks', repository: 'o/r', githubAppId: 1, hostId: 'machine-a' }, 't'.repeat(40) + '\n');
  const now = Date.parse('2030-04-02T12:00:00Z');
  const delayMs = 200;
  const sessionHandle = (overrides: { id: string; kind: 'implementation' | 'review'; principal: string; subject: string; pane?: string | null }) => ({
    epoch: overrides.kind === 'implementation' ? 1 : null, runtime: 'claude', host: 'machine-a',
    workspace: null, tab: null, pane: null, agentName: null, role: null, head: null, attach: null, transcript: null,
    state: 'running' as const, outcome: null, startedAt: new Date(now - 120_000).toISOString(), updatedAt: new Date(now - 60_000).toISOString(), endedAt: null,
    ...overrides,
  });
  const expiredLease = workFixture({
    id: 'GY-10', key: 'GY-10', stage: 'build', epoch: 1,
    lease: { owner: 'worker-1', epoch: 1, expiresAt: new Date(now - 60_000).toISOString() },
    sessions: [sessionHandle({ id: 'worker-1:1', kind: 'implementation', principal: 'worker-1', subject: 'GY-10' })],
  });
  const settledReview = workFixture({
    id: 'GY-11', key: 'GY-11', stage: 'done', epoch: 1,
    sessions: [sessionHandle({ id: 'rev-1', kind: 'review', principal: 'reviewer-1', subject: 'GY-11', pane: '%rev1' })],
  });
  const blockedItem = workFixture({
    id: 'GY-12', key: 'GY-12', stage: 'build', epoch: 1, revision: 2,
    blocker: 'Heavy-job slots on this host are full; retrying once a slot frees',
    blockedAt: new Date(now - 60_000).toISOString(),
  });
  const work = [expiredLease, settledReview, blockedItem];

  const calls = { recordSession: 0, registry: 0, endRegistrySession: 0, reclaimLease: 0, releaseRegistrySession: 0, unblock: 0 };
  let planeDown = true;
  const timeout = async () => {
    await new Promise(resolve => setTimeout(resolve, delayMs));
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };

  // Use real daemonEffects.registry against a timing-out fetch to prove FleetUnreachableError also short-circuits.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls.registry++;
    if (planeDown) return timeout();
    return new Response(JSON.stringify({ runtimes: [], accounts: [], roles: [], sessions: [{ id: 'foreign-1', role: 'worker', host: 'machine-b', work: 'GY-99', principal: 'w', account: 'a', runtime: 'claude', selectedAt: new Date(now - 60_000).toISOString() }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const production = daemonEffects(root, closeConfig, { snapshot: async () => ({ work, now: new Date(now).toISOString() }), mutate: async () => ({}), run: (async () => '') as never });
    const effects = loopEffects({
      snapshot: async () => ({ work, now: new Date(now).toISOString() }),
      dispatchTick: async () => {},
      recordSession: async () => { calls.recordSession++; if (planeDown) return timeout(); return {}; },
      registry: production.registry,
      endRegistrySession: async () => { calls.endRegistrySession++; if (planeDown) return timeout(); },
      reclaimLease: async () => { calls.reclaimLease++; if (planeDown) return timeout(); return {}; },
      releaseRegistrySession: async () => { calls.releaseRegistrySession++; if (planeDown) return timeout(); return 'slot-1'; },
      environmentReadings: async () => ({ slotsFree: true, cliCommit: 'abc', serverCommit: 'abc', writable: () => true }),
      unblock: async () => { calls.unblock++; if (planeDown) return timeout(); return {}; },
    });

    // 1. Control plane times out during phase 1 (recordSession): closeStep must not stack registry, reclaimLease, releaseRegistrySession, or unblock behind it.
    const state = loopState(closeConfig);
    const lines: string[] = [];
    const started = performance.now();
    await runCycle(closeConfig, state, effects, () => now, undefined, line => lines.push(line));
    const elapsed = performance.now() - started;
    assert.equal(calls.recordSession, 2, 'only phase 1 sessions ran in parallel before short-circuiting');
    assert.equal(calls.registry, 1, 'dispatchStep may still read registry once, but closeStep did not add a second read');
    assert.equal(calls.reclaimLease, 0, 'reclaimLease skipped while control plane is unreachable');
    assert.equal(calls.releaseRegistrySession, 0, 'releaseRegistrySession skipped while control plane is unreachable');
    assert.equal(calls.unblock, 0, 'unblock skipped while control plane is unreachable');
    assert.ok(elapsed < 3 * delayMs, `cycle waited on at most close phase 1 + dispatch registry, not 5+ sequential waits (${Math.round(elapsed)} ms)`);
    assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));

    // 2. When phase 1 makes no plane calls and real daemonEffects.registry throws FleetUnreachableError, later closeStep phases still short-circuit.
    const calls2 = { registry: 0, reclaimLease: 0, unblock: 0 };
    const work2 = [
      workFixture({ id: 'GY-20', key: 'GY-20', stage: 'build', epoch: 1, lease: { owner: 'worker-1', epoch: 1, expiresAt: new Date(now - 60_000).toISOString() }, sessions: [] }),
      blockedItem,
    ];
    const effects2 = loopEffects({
      snapshot: async () => ({ work: work2, now: new Date(now).toISOString() }),
      dispatchTick: async () => {},
      registry: async () => { calls2.registry++; return production.registry!(); },
      endRegistrySession: async () => {},
      reclaimLease: async () => { calls2.reclaimLease++; return timeout(); },
      environmentReadings: async () => ({ slotsFree: true, cliCommit: 'abc', serverCommit: 'abc', writable: () => true }),
      unblock: async () => { calls2.unblock++; return timeout(); },
    });
    await runCycle(closeConfig, loopState(closeConfig), effects2, () => now, undefined, () => {});
    assert.equal(calls2.reclaimLease, 0, 'FleetUnreachableError from registry short-circuits reclaimLease');
    assert.equal(calls2.unblock, 0, 'FleetUnreachableError from registry short-circuits unblock');

    // 3. Recovery: once the control plane answers again on the next cycle, every skipped close action runs and succeeds.
    planeDown = false;
    await runCycle(closeConfig, state, effects, () => now + 30_000, undefined, line => lines.push(line));
    assert.ok(calls.endRegistrySession >= 1, 'foreign registry session ended after recovery');
    assert.equal(calls.reclaimLease, 1, 'expired lease reclaimed after recovery');
    assert.equal(calls.releaseRegistrySession, 1, 'settled review registry session released after recovery');
    assert.equal(calls.unblock, 1, 'environment blocker cleared after recovery');

    // 4. A per-item 4xx confirmed refusal must NOT short-circuit subsequent items or phases.
    const refusalCalls = { recordSession: 0, reclaimLease: 0, unblock: 0 };
    const refusalWork = [
      workFixture({ id: 'GY-30', key: 'GY-30', stage: 'build', epoch: 1, lease: { owner: 'worker-1', epoch: 1, expiresAt: new Date(now - 60_000).toISOString() }, sessions: [sessionHandle({ id: 'worker-1:1', kind: 'implementation', principal: 'worker-1', subject: 'GY-30' })] }),
      blockedItem,
    ];
    const refusalEffects = loopEffects({
      snapshot: async () => ({ work: refusalWork, now: new Date(now).toISOString() }),
      dispatchTick: async () => {},
      recordSession: async () => { refusalCalls.recordSession++; throw Object.assign(new Error('{"error":"conflict"}'), { status: 409, confirmedRefusal: true }); },
      reclaimLease: async () => { refusalCalls.reclaimLease++; return {}; },
      environmentReadings: async () => ({ slotsFree: true, cliCommit: 'abc', serverCommit: 'abc', writable: () => true }),
      unblock: async () => { refusalCalls.unblock++; return {}; },
    });
    await runCycle(closeConfig, loopState(closeConfig), refusalEffects, () => now, undefined, () => {});
    assert.equal(refusalCalls.recordSession, 1);
    assert.equal(refusalCalls.reclaimLease, 1, '4xx refusal on recordSession does not skip reclaimLease');
    assert.equal(refusalCalls.unblock, 1, '4xx refusal on recordSession does not skip unblock');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// GY-5203: the attempt-bound stop keeps the attempt's uncommitted work (git status, add and commit in
// its worktree) and writes the capacity record; under a loaded host two such stops took the close
// step past its 60 s timeout. The stop now runs beside the cycle.
test('unit:loop-step-bounded — a slow attempt-bound stop runs beside the cycle: the close step settles, the stop is not started twice, and its outcome is recorded when it ends', async () => {
  const now = Date.parse('2030-04-02T12:00:00Z'), claimedAt = new Date(now - 9 * 3_600_000).toISOString();
  const session = { id: 'w:1', kind: 'implementation', principal: 'w', epoch: 1, runtime: 'claude', host: 'machine-a', workspace: null, tab: null, pane: 'p1', agentName: 'agent-w', role: null, head: null, attach: null, transcript: null, subject: 'GY-1: Stalls', startedAt: claimedAt, updatedAt: claimedAt, endedAt: null, state: 'running', outcome: null, workTree: { head: 'a'.repeat(40), dirty: null, at: claimedAt } };
  const work = [workFixture({ id: 'GY-1', key: 'GY-1', stage: 'build', epoch: 1, lease: { owner: 'w', epoch: 1, expiresAt: new Date(now + 3_600_000).toISOString() },
    lastAssignment: { owner: 'w', epoch: 1, claimedAt }, sessions: [session], updatedAt: claimedAt,
    workspaces: [{ host: 'machine-a', epoch: 1, path: '/repo/.mainworks/worktrees/GY-1-1', owner: 'w', branch: 'mainworks/gy-1-1' }] } as never)];
  let finish!: () => void;
  const stops: string[] = [], recorded: string[] = [];
  const effects = loopEffects({
    snapshot: async () => ({ work, now: new Date(now).toISOString() }),
    dispatchTick: async () => {},
    worktreeState: () => ({ head: 'a'.repeat(40), dirty: null }),
    recordSession: async (_item, handle) => { recorded.push(handle.state); },
    endAttemptBound: (item, _session, why) => { stops.push(`${item.key}: ${why}`); return new Promise(resolve => { finish = () => resolve({ state: 'committed', commit: 'b'.repeat(40), detail: 'kept' }); }); },
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const cycle = () => Promise.race([runCycle(config, state, effects, () => now, launcher, line => lines.push(line)),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the cycle waited on the attempt-bound stop')), 2_000).unref())]);
  await cycle();
  assert.equal(stops.length, 1, 'the stop started');
  assert.match(stops[0]!, /8h ceiling/);
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
  await cycle();
  assert.equal(stops.length, 1, 'a stop still running is not started again');
  finish();
  await launcher.idle();
  assert.equal(state.actions['close:GY-1:w:1']?.state, 'done');
  assert.match(state.actions['close:GY-1:w:1']!.detail, /its uncommitted work is kept as bbbbbbbbbbbb/);
  assert.deepEqual(recorded, ['finished'], 'the stopped session is recorded finished');
  const next = await cycle();
  assert.ok(next.actions.some(action => action.kind === 'close' && action.detail.startsWith('Ended w:1')), 'the settled stop is reported with the next cycle');
  assert.equal(stops.length, 1, 'a stopped attempt is not stopped again');
});

// GY-5294: reconciling an open merge intent (`reconcileIntents` -> remote `git fetch` / `holds` /
// control-plane ledger writes) was awaited unbounded before `landingFlights` in mergeWriterStep, so
// a slow fetch or contended ref turn took the merge writer step past its 60 s timeout. It now runs
// inside the bounded landing flight beside the cycle, one pass at a time.
test('unit:loop-step-bounded — a slow open-intent reconciliation runs beside the cycle: the merge writer step settles, reconciliation is not started twice, and its outcome is recorded when it ends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const now = Date.parse('2030-04-02T12:00:00Z');
  const item = testStageItem('GY-1', 1, now);
  const head = item.candidate!.sha.toLowerCase();
  const mergeSha = sha('open-intent:GY-1');
  item.mergeLedger = {
    state: 'intent', key: 'GY-1', head, mergeSha, baseTip: base,
    updatedAt: new Date(now - 30_000).toISOString(),
  } as never;
  const work = [item];
  const ledger = workLedger(work);
  let fetches = 0, persisted = 0;
  let finishFetch!: (tip: string) => void;
  const reads = mergeWriterReadsFixture({
    ...mergePortsFixture({
      now: () => now,
      fetch: () => { fetches++; return new Promise<string>(resolve => { finishFetch = resolve; }); },
      holds: async candidate => candidate === mergeSha,
      record: ledger.record,
    }),
  });
  const effects = loopEffects({
    snapshot: async () => ({ work, now: new Date(now).toISOString() }),
    persist: async () => { persisted++; },
    mergeWriter: reads,
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  let firstDone = false;
  const first = runCycle(config, state, effects, () => now, launcher, line => lines.push(line)).finally(() => { firstDone = true; });
  await settle();
  assert.equal(fetches, 1, 'open-intent reconciliation started');
  assert.equal(firstDone, false, 'the cycle gives a fast reconciliation its bounded wait first');
  t.mock.timers.tick(mergeLandingWaitMs);
  await settle();
  assert.ok(firstDone, 'the cycle settled once the landing wait expired, long before the 60 s step timeout');
  await first;
  assert.ok(!lines.some(line => line.includes('the merge writer step failed')), lines.join('\n'));

  // A second cycle while reconciliation is still running settles immediately and does not start another.
  let secondDone = false;
  const second = runCycle(config, state, effects, () => now + 20_000, launcher, line => lines.push(line)).finally(() => { secondDone = true; });
  await settle();
  assert.ok(secondDone, 'a cycle while reconciliation is already running settles without waiting');
  await second;
  assert.equal(fetches, 1, 'a reconciliation still running is not started again');

  // When the background fetch finishes, reconciliation delivers the item, updates state and persists.
  const beforeFinish = persisted;
  finishFetch(base);
  await mergeWriterIdle(state);
  assert.equal(item.stage, 'done', 'the item delivered once its background reconciliation settled');
  assert.ok(state.mergeWriter.lastMergeAt, 'lastMergeAt is recorded when background reconciliation delivers');
  assert.equal(state.actions[`merge-writer-reconcile:GY-1:${mergeSha}`]?.state, 'done');
  assert.ok(persisted > beforeFinish, 'the settled reconciliation outcome is persisted');

  // A background reconciliation that fails logs its error and releases the guard so the next cycle retries.
  const item2 = testStageItem('GY-2', 1, now + 40_000);
  const mergeSha2 = sha('open-intent:GY-2');
  item2.mergeLedger = {
    state: 'intent', key: 'GY-2', head: item2.candidate!.sha.toLowerCase(), mergeSha: mergeSha2, baseTip: base,
    updatedAt: new Date(now + 10_000).toISOString(),
  } as never;
  work.push(item2);
  let failFetch!: (error: Error) => void;
  reads.fetch = () => { fetches++; return new Promise<string>((_, reject) => { failFetch = reject; }); };
  reads.holds = async candidate => candidate === mergeSha2;
  const third = runCycle(config, state, effects, () => now + 40_000, launcher, line => lines.push(line));
  await settle();
  t.mock.timers.tick(mergeLandingWaitMs);
  await third;
  assert.equal(fetches, 2);
  failFetch(new Error('remote fetch hangup'));
  await mergeWriterIdle(state);
  assert.ok(lines.some(line => line.includes('the background merge landing failed: remote fetch hangup')), lines.join('\n'));
  reads.fetch = async () => { fetches++; return base; };
  await runCycle(config, state, effects, () => now + 60_000, launcher, line => lines.push(line));
  await mergeWriterIdle(state);
  assert.equal(fetches, 3, 'a failed background reconciliation releases the guard for the next cycle');
  assert.equal(item2.stage, 'done');
});

// GY-5294: `itemPreviewStep` (which runs Compose preview sweeps and idle-stack stops, holding the
// host image lock and invoking `docker` with 120 s timeouts) was awaited unbounded inside
// mergeWriterStep, stalling the step past its 60 s timeout. It now waits out its short bound and
// finishes beside the cycle, one pass at a time.
test('unit:loop-step-bounded — a slow item preview step runs beside the cycle: the merge writer step settles, the preview pass is not started twice, and the next cycle runs it again once it ends', async t => {
  const lockRoot = await temporaryDirectory('gy5294-locks-');
  const previousLockRoot = process.env.MAINWORKS_LOCK_ROOT;
  process.env.MAINWORKS_LOCK_ROOT = lockRoot;
  t.after(() => { if (previousLockRoot === undefined) delete process.env.MAINWORKS_LOCK_ROOT; else process.env.MAINWORKS_LOCK_ROOT = previousLockRoot; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const now = Date.parse('2030-04-02T12:00:00Z');
  let dockerCalls = 0;
  let signalStarted!: () => void;
  const dockerStarted = new Promise<void>(resolve => { signalStarted = resolve; });
  let finishDocker!: (out: string) => void;
  const delivery = {
    mode: 'local' as const,
    previews: 'local' as const,
    candidateMaxChanges: null,
    productionVerification: false,
    applications: [{ id: 'app', kind: 'compose' as const, file: 'compose.yml', service: 'web', port: 8080 }],
    cases: {},
    source: 'default' as const,
  };
  const reads = mergeWriterReadsFixture({
    ...mergePortsFixture({ now: () => now }),
    itemPreviews: {
      root: '/repo',
      base: '/tmp/previews',
      timeoutMs: 30_000,
      now: () => now,
      delivery: () => delivery,
      baseTip: async () => base,
      record: async () => {},
      docker: (args) => {
        if (args[0] === 'ps' || args[0] === 'image') {
          dockerCalls++;
          if (dockerCalls === 1) {
            signalStarted();
            return new Promise<string>(resolve => { finishDocker = resolve; });
          }
        }
        return Promise.resolve('');
      },
    },
  });
  const effects = loopEffects({
    snapshot: async () => ({ work: [], now: new Date(now).toISOString() }),
    mergeWriter: reads,
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
  let firstDone = false;
  const first = runCycle(config, state, effects, () => now, launcher, line => lines.push(line)).finally(() => { firstDone = true; });
  await dockerStarted;
  await settle();
  assert.equal(dockerCalls, 1, 'the item preview step started');
  assert.equal(firstDone, false, 'the cycle gives a fast preview step its bounded wait first');
  t.mock.timers.tick(itemPreviewWaitMs);
  await settle();
  assert.ok(firstDone, 'the cycle settled once the preview wait expired, long before the 60 s step timeout');
  await first;
  assert.ok(!lines.some(line => line.includes('the merge writer step failed')), lines.join('\n'));

  // A second cycle while the preview step is still running settles immediately and does not start another.
  let secondDone = false;
  const second = runCycle(config, state, effects, () => now + 70_000, launcher, line => lines.push(line)).finally(() => { secondDone = true; });
  await settle();
  assert.ok(secondDone, 'a cycle while the preview step is still running settles without waiting');
  await second;
  assert.equal(dockerCalls, 1, 'a preview step still running is not started again');

  // Once the slow docker call finishes, the guard releases and the next cycle past the 60 s reconcile interval runs again.
  finishDocker('');
  await mergeWriterIdle(state);
  const beforeNext = dockerCalls;
  reads.itemPreviews!.now = () => now + 130_000;
  await runCycle(config, state, effects, () => now + 130_000, launcher, line => lines.push(line));
  await mergeWriterIdle(state);
  assert.ok(dockerCalls > beforeNext, 'once the slow preview step ended, the next cycle runs itemPreviewStep again');
});

// GY-5484: the close step awaited its control-plane calls one after another — a session record for each
// live Builder whose worktree changed, then the registry document, registry-session ends, lease
// reclaims, unblocks and closures — and on cryptob1/mainworks every one of them queued on the plane's
// coordination lock, where a write held it 5-7 s and waited 10-19 s behind the others (master status,
// 2026-12-09 01:43-02:50Z). Calls that answer slowly never trip the unreachable short-circuit (GY-4968),
// so a loaded plane took the step past its 60 s timeout (cycles 117278, 117280 and 117293). The calls
// now share closePlaneWaitMs per cycle: those still waiting finish beside the cycle and record their
// outcomes, the rest wait for the next cycle, and no new round starts while one is still waiting.
test('unit:loop-step-bounded — a slow control plane costs the close step closePlaneWaitMs, not its 60 s timeout: the step settles, the calls still waiting finish beside the cycle and are recorded, and no new round starts until they settle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const now = Date.parse('2030-04-02T12:00:00Z'), claimedAt = new Date(now - 10 * 60_000).toISOString();
  const head = 'a'.repeat(40);
  const live = (key: string, index: number) => workFixture({ id: `id-${key}`, key, stage: 'build', epoch: 1, ready: false,
    lease: { owner: 'w', epoch: 1, expiresAt: new Date(now + 3_600_000).toISOString() }, lastAssignment: { owner: 'w', epoch: 1, claimedAt }, updatedAt: claimedAt,
    workspaces: [{ host: 'machine-a', epoch: 1, path: `/repo/.mainworks/worktrees/${key}-1`, owner: 'w', branch: `mainworks/${key.toLowerCase()}-1` }],
    sessions: [{ id: `w:${index}`, kind: 'implementation', principal: 'w', epoch: 1, runtime: 'claude', host: 'machine-a', workspace: null, tab: null, pane: `p${index}`, agentName: `agent-${index}`, role: null, head: null, attach: null, transcript: null, subject: key, startedAt: claimedAt, updatedAt: claimedAt, endedAt: null, state: 'running', outcome: null, workTree: { head, dirty: 'last-cycle', at: claimedAt } }],
  } as never);
  // An ended attempt whose session the step closes through the plane behind the live sessions' records: its pane takes a moment to close, so its record is last in the lock's queue.
  const ended = workFixture({ id: 'id-GY-99', key: 'GY-99', stage: 'build', epoch: 2, ready: false,
    lease: { owner: 'w2', epoch: 2, expiresAt: new Date(now + 3_600_000).toISOString() }, updatedAt: claimedAt, workspaces: [],
    sessions: [{ id: 'w-old:1', kind: 'implementation', principal: 'w', epoch: 1, runtime: 'claude', host: 'machine-a', workspace: null, tab: null, pane: 'p-old', agentName: 'agent-old', role: null, head: null, attach: null, transcript: null, subject: 'GY-99', startedAt: claimedAt, updatedAt: claimedAt, endedAt: null, state: 'running', outcome: null }],
  } as never);
  const work = [...Array.from({ length: 10 }, (_, index) => live(`GY-${index + 1}`, index + 1)), ended];
  // The plane's coordination lock: each write holds it 7 s, so the writes queue one behind another; 0 once the plane answers again.
  const lockHoldMs = 7_000;
  let holdMs = lockHoldMs, lock = Promise.resolve();
  const records: string[] = [], endedRegistry: string[] = [];
  const effects = loopEffects({
    snapshot: async () => ({ work, now: new Date(now).toISOString() }),
    persist: async () => {},
    closeSession: () => new Promise<void>(resolve => setTimeout(resolve, 3_000)),
    worktreeState: async () => ({ head, dirty: 'this-cycle' }),
    endAttemptBound: async () => ({ state: 'not-applicable', detail: 'no worktree' }),
    recordSession: async (_item, handle) => { records.push(`${handle.id}:${handle.state}`); lock = lock.then(() => new Promise<void>(resolve => holdMs ? setTimeout(resolve, holdMs) : resolve())); await lock; return {}; },
    // A registry session recorded on another host, which the close step ends once it reads the registry.
    registry: () => Promise.resolve({ runtimes: [], accounts: [], roles: [{ name: 'worker', accounts: [], concurrency: 4 }], sessions: [{ id: 'foreign-1', role: 'worker', account: 'a', runtime: 'claude', model: 'm', host: 'machine-b', work: 'GY-1', principal: 'w9', selectedAt: claimedAt, selectedBy: 'lead', reason: 'dispatch', skipped: [], endedAt: null, endReason: null }] }),
    endRegistrySession: async id => { endedRegistry.push(id); },
  });
  const state = loopState(config), launcher = new Launcher(), lines: string[] = [];
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };

  // 1. Every live session's record and the ended session's close wait on the lock; the step gives them its one wait and settles.
  let done = false;
  const first = runCycle(config, state, effects, () => now, launcher, line => lines.push(line)).finally(() => { done = true; });
  await settle();
  assert.equal(records.length, 10, 'ten progress records wait on the plane at once');
  assert.equal(done, false, 'the step gives the plane its bounded wait first');
  t.mock.timers.tick(3_000);
  await settle();
  assert.equal(records.length, 11, 'the close, its pane closed 3 s in, queues behind them');
  t.mock.timers.tick(closePlaneWaitMs - 3_000);
  await settle();
  assert.ok(done, `the cycle settled once the plane's wait was spent, ${closePlaneWaitMs / 1_000} s in, inside the step's ${stepTimeoutMs(config) / 1_000} s timeout`);
  await first;
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
  assert.ok(lines.some(line => line.includes(`the close step's control-plane calls outlasted their ${closePlaneWaitMs / 1_000} s wait this cycle`)), 'the spent wait is one journal line');
  assert.deepEqual(endedRegistry, [], 'the plane\'s later calls wait for the next cycle');

  // 2. A cycle while that round is still waiting settles at once and starts no new calls.
  let secondDone = false;
  const second = runCycle(config, state, effects, () => now + 20_000, launcher, line => lines.push(line)).finally(() => { secondDone = true; });
  await settle();
  assert.ok(secondDone, 'a cycle while the earlier calls still wait settles without waiting');
  await second;
  assert.equal(records.length, 11, 'no new round starts while the earlier calls still wait');
  assert.deepEqual(endedRegistry, []);
  assert.ok(lines.some(line => line.includes('the close step makes no control-plane calls this cycle; its earlier calls are still waiting on the plane')), 'the skipped round is one journal line');

  // 3. The waiting records land beside the cycle, and the close the last one carries is recorded.
  for (let hold = 0; hold < 11; hold++) { t.mock.timers.tick(lockHoldMs); await settle(); }
  assert.equal(state.actions['close:id-GY-99:w-old:1']?.state, 'done', 'the close is recorded once its record lands');

  // 4. The next cycle reports that close, and with the plane answering again asks it for everything: progress records, the foreign registry session's end, and no second close.
  holdMs = 0;
  const before = records.length;
  const third = runCycle(config, state, effects, () => now + 40_000, launcher, line => lines.push(line));
  await settle();
  const next = await third;
  assert.ok(next.actions.some(action => action.kind === 'close' && action.detail === 'Closed w-old:1 (pane p-old): GY-99\'s attempt 1 has ended'), 'the late close is reported with the next cycle');
  assert.equal(records.length, before + 10, 'the live sessions\' progress records go to the plane again');
  assert.equal(records.filter(entry => entry.endsWith(':finished')).length, 1, 'a session recorded closed is not closed again');
  assert.deepEqual(endedRegistry, ['foreign-1'], 'the registry session ends on the first cycle that reads the registry');
  assert.ok(!lines.some(line => line.includes('the close step failed')), lines.join('\n'));
});
