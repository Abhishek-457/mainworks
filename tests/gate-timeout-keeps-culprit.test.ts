import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readGateRecord } from '../src/batch-gate.js';
import { batchGateStep, noteBatchGateStopping } from '../src/daemon/cycle-batch-gate.js';
import { afterGateRevert, gatePushHold } from '../src/daemon/gate-revert-hold.js';
import type { MergeRecordEvent, MergeTrialRun } from '../src/merge-writer/executor.js';
import { revertMergeCommit, tipRevertsMerge } from '../src/merge-writer/serve-revert.js';
import { gateTrialKey, TrialHeatError } from '../src/merge-writer/trial-load.js';
import { TrialHostFaultError, TrialTimeoutError } from '../src/merge-writer/trial-log.js';
import type { Work } from '../src/model.js';
import { gateWorld, passingTrial } from './helpers/gate-world.js';
import { git } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5284: on 2026-12-07 the gate bisected e2e:smoke to GY-5117, then its revert trial ran past the
// 56-minute bound and timed out. The retry on newest main dropped the verdict, lifted the push hold and
// bisected for 2 h again while main stayed red. A revert that times out now keeps its culprit: the next
// run on a tip that still holds the culprit's merge starts with that revert, under the same push hold,
// until an outcome acts on the verdict; and nothing else keeps one.

const check = 'build';
const item = (key: string, proofs: readonly string[] = ['unit:works']): Work => workFixture({ key, title: `${key} change`, description: `${key} change`, criteria: [{ id: 'AC-1', text: 'works', proofs: [...proofs] }], mergeLedger: null });
const failing = { ...passingTrial, build: 'fail' } as MergeTrialRun;
const timedOut = () => new TrialTimeoutError('tests', 56 * 60_000, '');

/** What the gate asked its runner: a check on a commit, or the trial of a culprit's revert. */
type Call = { check: string } | { revert: string };
type World = Awaited<ReturnType<typeof gateWorld>>;
interface Scene {
  /** The check GY-2's merge breaks (default `build`). */
  check?: string;
  /** What a run answers on a commit that holds GY-2's merge un-reverted (default: `build` fails). */
  breaking?: MergeTrialRun;
  /** Files of main's verified base. */
  files?: Record<string, string>;
  /** The proofs GY-2 binds; an `e2e:` one is a case the gate waits for. */
  bound?: readonly string[];
  /** What a check answers instead of the default on its nth run (1-based over every check); a rejection is that run's own end. */
  answer?: (run: number, commit: string) => Promise<MergeTrialRun | null> | MergeTrialRun | null;
}

/**
 * Main past its verified base holds GY-1, GY-2 and GY-3 as merges, and the scene's check fails on every
 * commit holding GY-2's merge unless that commit reverts it. The gate runs as the loop's own step over
 * the coordinator checkout, its checks answering from git and each of GY-2's revert trials answered by `trial`.
 * `restart` is the loop restarting over the same checkout and record.
 */
async function world(label: string, trial: (revert: number, culpritSha: string, yard: World, state: object) => Promise<MergeTrialRun>, scene: Scene = {}) {
  const breaking = scene.breaking ?? failing;
  const yard = await gateWorld(label, { files: scene.files, change: async land => {
    await land.merge('gy-1', 'one.ts', 'one\n', 'GY-1: change', 'Merge GY-1: change');
    await land.merge('gy-2', 'two.ts', 'two\n', 'GY-2: change', 'Merge GY-2: change');
    return land.merge('gy-3', 'three.ts', 'three\n', 'GY-3: change', 'Merge GY-3: change');
  } });
  const { coordinator, tip } = yard, culpritSha = git(coordinator, 'rev-parse', `${tip}^1`);
  const calls: Call[] = [], pushes: string[] = [], relands: { key: string; title: string }[] = [], ledger: { item: string; event: MergeRecordEvent }[] = [];
  const broken = async (commit: string) => {
    const holds = await yard.git(['merge-base', '--is-ancestor', culpritSha, commit]).then(() => true, () => false);
    return holds && !await tipRevertsMerge(yard.git, commit, culpritSha);
  };
  const reads = yard.reads({
    trial: async (sha, _files, trialled, _base, onStep) => {
      onStep?.('install');
      if (trialled.key === gateTrialKey) {
        calls.push({ check: sha });
        const run = calls.filter(call => 'check' in call).length, answer = await scene.answer?.(run, sha);
        return answer ?? (await broken(sha) ? breaking : passingTrial);
      }
      calls.push({ revert: trialled.key });
      return trial(calls.filter(call => 'revert' in call).length, culpritSha, yard, cycle.state);
    },
    push: async (sha, baseTip) => {
      try { git(coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${sha}:refs/heads/main`); pushes.push(sha); return 'pushed' as const; }
      catch { return 'rejected' as const; }
    },
    createWork: async (input, key) => { relands.push({ key: key ?? '', title: input.title }); return { key: 'GY-9' }; },
    record: async (target, event) => { ledger.push({ item: target.key, event }); },
  });
  const work = [item('GY-1'), item('GY-2', scene.bound), item('GY-3'), item('GY-5')];
  let cycle = yard.cycle(reads);
  cycle.snapshot.work = work;
  /** One loop cycle; a timed-out run's retry happens inside it, as in the loop. */
  const gate = async () => { const flight = (await batchGateStep(cycle))!; await flight.gate; await flight.diagnostics; };
  /** What the loop's standing lines say of the gate. */
  const notes = () => Object.values(cycle.state.actions).map(action => action.detail);
  /** The loop restarting over the same checkout: a fresh cycle, which adopts whatever the gate left in flight. */
  const restart = () => { cycle = yard.cycle(reads); cycle.snapshot.work = work; };
  return { ...yard, get state() { return cycle.state; }, culpritSha, calls, pushes, relands, ledger, gate, notes, restart };
}

/** The calls of the run that timed out, up to and including its revert trial. */
const timedOutRun = (calls: readonly Call[]) => { const end = calls.findIndex(call => 'revert' in call); return end < 0 ? [] : calls.slice(0, end + 1); };
/** The loop's line for a gate outcome on `tip`. */
const said = (tip: string, outcome: string, reason: string | null) => `Batch gate on ${tip.slice(0, 12)}: ${outcome}${reason !== null ? `: ${reason}` : ''}`;

test('integration:gate-timeout-keeps-culprit — a revert that times out keeps its culprit: the retry on the newer tip starts with that revert, bisects nothing, holds merge pushes until it lands, and the next cycle verifies main', { timeout: 60_000 }, async () => {
  let newer = '', released = false;
  /** The push hold standing at the start of each revert trial: the timed-out one's and the retry's. */
  const holds: ReturnType<typeof gatePushHold>[] = [];
  /** What the retry's revert trial finds: the record, main and the waiting merge push. */
  const retries: { culprit: unknown; main: string; released: boolean; held: string[] | undefined }[] = [];
  const yard = await world('gate-timeout-keeps-culprit', async (revert, _culpritSha, yard, state) => {
    holds.push(gatePushHold(state));
    if (revert === 1) {
      // The trial outruns the gate's bound; a merge lands on main meanwhile.
      newer = await yard.merge('gy-5', 'five.ts', 'five\n', 'GY-5: change', 'Merge GY-5: change');
      throw timedOut();
    }
    // A merge push arriving while the retry's revert trials: it waits on the hold.
    void afterGateRevert(state, 'GY-9').then(() => { released = true; });
    retries.push({ culprit: readGateRecord(yard.file)?.culprit, main: git(yard.origin, 'rev-parse', 'main'), released, held: gatePushHold(state)?.held });
    return passingTrial;
  });

  await yard.gate();

  const first = timedOutRun(yard.calls);
  assert.deepEqual(first.at(-1), { revert: 'GY-2' }, `the first run bisected ${check} to GY-2 and started its revert: ${JSON.stringify(yard.calls)}`);
  assert.ok(first.slice(2).some(call => 'check' in call && call.check === yard.culpritSha), `the bisect ran the check on GY-2's own merge: ${JSON.stringify(first)}`);
  assert.deepEqual(yard.calls.slice(first.length), [{ revert: 'GY-2' }], `the retry started with GY-2's revert: no check and no bisect step ran: ${JSON.stringify(yard.calls)}`);

  assert.deepEqual(retries.map(retry => retry.culprit), [{ sha: yard.culpritSha, check }], 'the timeout recorded the culprit whose revert it was reverting');
  const holding = 'the batch gate is landing its revert of GY-2; merges push to main once it lands or is abandoned';
  assert.deepEqual(holds.map(hold => hold?.reason), [holding, holding], 'merge pushes were held through the timed-out revert and the retry\'s');
  assert.deepEqual(retries.map(retry => retry.held), [['GY-9']], 'a merge push waits on the retry\'s revert');
  assert.deepEqual(retries.map(retry => retry.released), [false], 'and is still waiting while the revert trials');
  assert.deepEqual(retries.map(retry => retry.main), [newer], 'nothing was pushed for the timed-out revert; the retry finds the newer tip that still holds GY-2\'s merge');

  const record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.reason, record.lastOutcome?.tip], ['reverted', `reverted GY-2 for failing ${check}`, newer]);
  assert.equal(record.culprit, undefined, 'the landed revert ends the kept verdict');
  const revertSha = git(yard.origin, 'rev-parse', 'main');
  assert.deepEqual(yard.pushes, [revertSha], 'the gate pushed the one revert');
  assert.equal(git(yard.origin, 'rev-parse', `${revertSha}^`), newer, 'onto the newer tip');
  assert.match(git(yard.origin, 'log', '-1', '--format=%B', 'main'), new RegExp(`^Revert "Merge GY-2: change"\n\nThis reverts commit ${yard.culpritSha}\.$`));
  assert.deepEqual(git(yard.origin, 'ls-tree', '-r', '--name-only', 'main').split('\n'), ['five.ts', 'mainworks.json', 'one.ts', 'three.ts'], 'main keeps every other landing');
  assert.deepEqual(yard.relands, [{ key: `gate-reland:${yard.culpritSha}`, title: 'Re-land GY-2: GY-2 change' }], "GY-2's re-land is filed once");
  assert.deepEqual(yard.ledger.map(entry => entry.item), ['GY-2'], "the revert goes on GY-2's ledger");
  const event = yard.ledger[0]?.event;
  assert.deepEqual(event && { ...event, at: undefined }, { kind: 'serve-revert', outcome: 'reverted', reason: null, serve: newer, mergeSha: yard.culpritSha, revertSha, reland: 'GY-9', failingCase: check, failingStep: null, failingReason: `the batch gate's check ${check} failed`, at: undefined });
  assert.ok(event?.kind === 'serve-revert' && event.at);
  assert.equal(gatePushHold(yard.state), null, 'the hold lifts once the revert lands');
  assert.equal(released, true, 'so the held merge push went free');
  assert.deepEqual(yard.notes(), [
    said(yard.tip, 'timeout', 'past 45 minutes; retrying now on the newest main'),
    said(newer, 'reverted', `reverted GY-2 for failing ${check}`),
  ], 'the loop said the run timed out and its retry reverted');

  // The next cycle verifies main as it stands: the kept verdict is gone, so nothing reverts twice.
  await yard.gate();
  const after = readGateRecord(yard.file)!;
  assert.deepEqual([after.verified, after.lastOutcome?.outcome, after.culprit], [revertSha, 'verified', undefined]);
  assert.deepEqual(yard.pushes, [revertSha], 'no second revert');
  assert.deepEqual(after.merges.filter(merge => merge.reverted).map(merge => merge.item), ['GY-2']);
});

test('integration:gate-timeout-keeps-culprit — when main already reverts the culprit by the retry, it records that revert and verifies the tip instead of pushing a second one', { timeout: 60_000 }, async () => {
  let landed = '';
  const yard = await world('gate-timeout-keeps-culprit-yields', async (_revert, culpritSha, yard) => {
    // Someone reverts GY-2 on main while the gate's own trial of that revert runs past its bound.
    const made = await revertMergeCommit(yard.git, { mergeSha: culpritSha, before: git(yard.coordinator, 'rev-parse', `${culpritSha}^1`), baseTip: yard.tip, subject: git(yard.coordinator, 'log', '-1', '--format=%s', culpritSha) });
    assert.ok('revertSha' in made, 'the outside revert applies cleanly');
    git(yard.coordinator, 'push', '-q', 'origin', `${made.revertSha}:refs/heads/main`);
    landed = made.revertSha;
    throw timedOut();
  });

  await yard.gate();

  const first = timedOutRun(yard.calls);
  assert.deepEqual(first.at(-1), { revert: 'GY-2' }, `the first run bisected ${check} to GY-2 and started its revert: ${JSON.stringify(yard.calls)}`);
  assert.deepEqual(yard.calls.slice(first.length), [{ check: landed }], `the retry went to the revert, found main already held it and verified that tip: ${JSON.stringify(yard.calls)}`);
  const record = readGateRecord(yard.file)!;
  assert.deepEqual([record.verified, record.lastOutcome?.outcome, record.culprit], [landed, 'verified', undefined]);
  assert.deepEqual(record.merges.filter(merge => merge.reverted).map(merge => merge.item), ['GY-2'], 'GY-2 is recorded reverted');
  assert.deepEqual([yard.pushes, yard.relands, yard.ledger, gatePushHold(yard.state)], [[], [], [], null], 'the gate pushed nothing, filed no re-land and holds no push');
  assert.equal(git(yard.origin, 'rev-parse', 'main'), landed, 'main holds the one revert');
});

test('integration:gate-timeout-keeps-culprit — a kept revert that fails or waits keeps the verdict: a trial the host ends and a leased push a merge refuses are each followed by a run that starts with the revert again, until it lands', { timeout: 60_000 }, async () => {
  const tips: string[] = [];
  const yard = await world('gate-timeout-keeps-culprit-retries', async (revert) => {
    if (revert === 1) throw timedOut();
    if (revert === 2) {
      // The retry's trial cannot start its container; a merge lands on main meanwhile.
      tips.push(await yard.merge('gy-5', 'five.ts', 'five\n', 'GY-5: change', 'Merge GY-5: change'));
      throw new TrialHostFaultError('tests', null, 'docker start: could not start the container');
    }
    if (revert === 3) {
      // The next cycle's revert trials well, but a merge lands under its leased push.
      tips.push(await yard.merge('gy-7', 'seven.ts', 'seven\n', 'GY-7: change', 'Merge GY-7: change'));
    }
    return passingTrial;
  });
  const verdict = { sha: yard.culpritSha, check };

  await yard.gate();
  const first = timedOutRun(yard.calls);
  assert.deepEqual(first.at(-1), { revert: 'GY-2' }, `the first run bisected ${check} to GY-2 and started its revert: ${JSON.stringify(yard.calls)}`);
  let record = readGateRecord(yard.file)!;
  const hostFault = 'the trial\'s tests step could not start its container: docker start: could not start the container; this is the trial host\'s load, not the head\'s';
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.reason, record.lastOutcome?.tip, record.culprit, record.inFlight, gatePushHold(yard.state)],
    ['error', `Trial-host fault: ${hostFault}`, yard.tip, verdict, null, null], 'the failed run ended with no verdict of its own, so the kept one stands and nothing is held');

  await yard.gate();
  record = readGateRecord(yard.file)!;
  const [moved, under] = tips;
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.reason, record.lastOutcome?.tip, record.culprit, gatePushHold(yard.state)],
    ['retry', 'the leased push of the revert of GY-2\'s merge was rejected; the base moved', moved, verdict, null], 'the refused push left the verdict on the record');

  await yard.gate();
  record = readGateRecord(yard.file)!;
  assert.deepEqual(yard.calls.slice(first.length), [{ revert: 'GY-2' }, { revert: 'GY-2' }, { revert: 'GY-2' }], `every later run started with GY-2's revert: no check and no bisect step ran: ${JSON.stringify(yard.calls)}`);
  const revertSha = git(yard.origin, 'rev-parse', 'main');
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.tip, record.culprit, record.verified], ['reverted', under, undefined, yard.verified], 'the third run landed the revert, which ends the verdict; main stays served at the last verified commit until the revert is verified');
  assert.deepEqual(yard.pushes, [revertSha], 'one revert was pushed');
  assert.equal(git(yard.origin, 'rev-parse', `${revertSha}^`), under, 'onto the tip that moved under the refused push');
  assert.deepEqual(yard.relands, [{ key: `gate-reland:${yard.culpritSha}`, title: 'Re-land GY-2: GY-2 change' }], "GY-2's re-land is filed once, by the revert that landed");
  assert.deepEqual(yard.ledger.map(entry => entry.item), ['GY-2'], 'and its ledger holds that one revert');
  assert.deepEqual(yard.notes(), [
    said(yard.tip, 'timeout', 'past 45 minutes; retrying now on the newest main'),
    `The batch gate failed and runs again next cycle: Trial-host fault: ${hostFault}`,
    said(moved, 'retry', 'the leased push of the revert of GY-2\'s merge was rejected; the base moved'),
    said(under, 'reverted', `reverted GY-2 for failing ${check}`),
  ], 'the loop said what each run came to');
});

test('integration:gate-timeout-keeps-culprit — a kept revert whose trial the host\'s heat ends waits and starts with the revert again: no batch is adopted re-cut to the failed test file, which would verify main untested', { timeout: 60_000 }, async () => {
  let newer = '';
  const yard = await world('gate-timeout-keeps-culprit-heat', async (revert) => {
    if (revert === 1) {
      newer = await yard.merge('gy-5', 'five.ts', 'five\n', 'GY-5: change', 'Merge GY-5: change');
      throw timedOut();
    }
    // The retry's revert trial fails a test file after its containers waited out the heat.
    if (revert === 2) throw new TrialHeatError('tests', 120, ['tests/a.test.ts']);
    return passingTrial;
  });

  await yard.gate();
  const first = timedOutRun(yard.calls);
  assert.deepEqual(first.at(-1), { revert: 'GY-2' }, `the first run bisected ${check} to GY-2 and started its revert: ${JSON.stringify(yard.calls)}`);
  let record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.tip, record.culprit, record.inFlight],
    ['retry', newer, { sha: yard.culpritSha, check }, null], 'the run waits to retry with the verdict kept, and keeps no batch of its own to adopt');

  await yard.gate();
  record = readGateRecord(yard.file)!;
  assert.deepEqual(yard.calls.slice(first.length), [{ revert: 'GY-2' }, { revert: 'GY-2' }], `the next cycle started with the revert again, and no check ran: ${JSON.stringify(yard.calls)}`);
  assert.deepEqual([record.lastOutcome?.outcome, record.culprit, record.verified], ['reverted', undefined, yard.verified], 'the revert landed and ended the verdict; the last verified commit is still the one served');
  assert.deepEqual(yard.pushes, [git(yard.origin, 'rev-parse', 'main')], 'the one revert on main is the retry\'s');
  assert.match(git(yard.origin, 'log', '-1', '--format=%s', 'main'), /^Revert "Merge GY-2: change"$/);
});

test('integration:gate-timeout-keeps-culprit — a loop restart during the kept revert\'s trial adopts the run, which starts with that revert: the stop wrote no outcome, and nothing is bisected again', { timeout: 60_000 }, async () => {
  let newer = '';
  const yard = await world('gate-timeout-keeps-culprit-restart', async (revert, _culpritSha, yard, state) => {
    if (revert === 1) {
      newer = await yard.merge('gy-5', 'five.ts', 'five\n', 'GY-5: change', 'Merge GY-5: change');
      throw timedOut();
    }
    // The loop stops while the retry's revert trials: its children are killed, and that is no outcome.
    if (revert === 2) { noteBatchGateStopping(state); throw new Error('killed by the loop stopping'); }
    return passingTrial;
  });

  await yard.gate();
  const first = timedOutRun(yard.calls);
  assert.deepEqual(first.at(-1), { revert: 'GY-2' }, `the first run bisected ${check} to GY-2 and started its revert: ${JSON.stringify(yard.calls)}`);
  const stopped = readGateRecord(yard.file)!;
  assert.deepEqual([stopped.lastOutcome?.outcome, stopped.lastOutcome?.tip, stopped.culprit, stopped.inFlight?.tip, stopped.inFlight?.step],
    ['timeout', yard.tip, { sha: yard.culpritSha, check }, newer, `reverting GY-2 for ${check}`], 'the stop wrote no outcome: the record still holds the timeout\'s verdict over the run it interrupted');
  assert.deepEqual(yard.notes(), [said(yard.tip, 'timeout', 'past 45 minutes; retrying now on the newest main')], 'and the loop said nothing of the stopped run');
  assert.deepEqual([yard.pushes, gatePushHold(yard.state)], [[], null], 'nothing was pushed and no push is held');

  yard.restart();
  await yard.gate();
  const record = readGateRecord(yard.file)!;
  assert.deepEqual(yard.calls.slice(first.length), [{ revert: 'GY-2' }, { revert: 'GY-2' }], `the restarted loop's run started with the revert: no check and no bisect step ran: ${JSON.stringify(yard.calls)}`);
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.tip, record.culprit, record.inFlight], ['reverted', newer, undefined, null], 'the adopted run landed the revert, which ends the verdict');
  assert.deepEqual(yard.pushes, [git(yard.origin, 'rev-parse', 'main')], 'the one revert on main is the restarted run\'s');
  assert.deepEqual(yard.notes(), [said(newer, 'reverted', `reverted GY-2 for failing ${check}`)], 'the restarted loop said what its run came to');
});

test('integration:gate-timeout-keeps-culprit — a revert that times out twice keeps its culprit both times: each retry starts with the revert again, and the third lands it', { timeout: 60_000 }, async () => {
  /** The kept culprit, and the timeouts counted so far, on the record at the start of each revert trial. */
  const kept: unknown[] = [], timeouts: (number | undefined)[] = [];
  const yard = await world('gate-timeout-keeps-culprit-twice', async (revert, _culpritSha, yard) => {
    const record = readGateRecord(yard.file);
    timeouts.push(record?.attempt.timeouts);
    if (revert > 1) kept.push(record?.culprit);
    if (revert < 3) throw timedOut();
    return passingTrial;
  });

  await yard.gate();

  const first = timedOutRun(yard.calls);
  assert.deepEqual(first.at(-1), { revert: 'GY-2' }, `the first run bisected ${check} to GY-2 and started its revert: ${JSON.stringify(yard.calls)}`);
  assert.deepEqual(yard.calls.slice(first.length), [{ revert: 'GY-2' }, { revert: 'GY-2' }], `both retries started with the revert: no check and no bisect step ran: ${JSON.stringify(yard.calls)}`);
  const verdict = { sha: yard.culpritSha, check };
  assert.deepEqual(kept, [verdict, verdict], 'each retry found the culprit on the record: the second timeout kept it too');
  assert.deepEqual(timeouts, [0, 1, 2], 'each timed-out run left one more timeout on the record for its retry');
  const record = readGateRecord(yard.file)!;
  // GY-5610: a run that ends in a verdict (verified, reverted or held) also ends the run of timeouts, so the count starts again from zero.
  assert.deepEqual([record.lastOutcome?.outcome, record.attempt.timeouts, record.culprit, gatePushHold(yard.state)], ['reverted', 0, undefined, null], 'the third run landed the revert, which ends the verdict, clears the two timeouts and lifts the push hold');
  assert.deepEqual(yard.pushes, [git(yard.origin, 'rev-parse', 'main')], 'the one revert on main is the third run\'s');
  assert.deepEqual(yard.notes(), [said(yard.tip, 'reverted', `reverted GY-2 for failing ${check}`)], 'the loop keeps one line per tip, saying what its latest run came to');
});

test('integration:gate-timeout-keeps-culprit — a hold ends the kept verdict: a revert that no longer applies cleanly holds the gate on that tip, and the next tip is gated from its checks again', { timeout: 60_000 }, async () => {
  let newer = '';
  const yard = await world('gate-timeout-keeps-culprit-held', async (revert) => {
    if (revert === 1) {
      // A merge rewrites the culprit's own file while the gate's trial of its revert runs past its bound.
      newer = await yard.merge('gy-5', 'two.ts', 'five\n', 'GY-5: change', 'Merge GY-5: change');
      throw timedOut();
    }
    return passingTrial;
  });

  await yard.gate();
  const first = timedOutRun(yard.calls);
  assert.deepEqual(first.at(-1), { revert: 'GY-2' }, `the first run bisected ${check} to GY-2 and started its revert: ${JSON.stringify(yard.calls)}`);
  assert.deepEqual(yard.calls.slice(first.length), [], `the retry ran no check and reached no trial: it went straight to the revert, which no longer applies on the newer tip: ${JSON.stringify(yard.calls)}`);
  let record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.tip, record.culprit, record.held?.tip], ['held', newer, undefined, newer], 'the hold ended the kept verdict');
  const unapplied = (tip: string) => `the revert of GY-2's merge ${yard.culpritSha.slice(0, 12)} does not apply cleanly on ${tip.slice(0, 12)}: two.ts`;
  assert.equal(record.held?.reason, `${unapplied(newer)}; hotfix GY-9 is filed`, 'the hold names the hotfix the gate filed before it held (GY-5626)');
  assert.deepEqual([yard.pushes, gatePushHold(yard.state)], [[], null], 'nothing was pushed, and no push is held');
  assert.deepEqual(yard.relands, [{ key: 'held-revert:GY-2:build', title: 'Hotfix: main fails build since GY-2' }], 'the hotfix is the one thing filed');

  // The held tip waits for main to move; on the next tip the gate starts from its checks, as any batch does.
  await yard.gate();
  assert.equal(yard.calls.length, first.length, 'nothing ran on the held tip');
  const later = await yard.merge('gy-7', 'seven.ts', 'seven\n', 'GY-7: change', 'Merge GY-7: change');
  await yard.gate();
  assert.deepEqual(yard.calls.slice(first.length), [
    { check: later }, { check: later }, { check: yard.culpritSha }, { check: git(yard.coordinator, 'rev-parse', `${yard.culpritSha}^`) },
  ], `the next tip ran its batch and bisected again before its revert, which was refused the same way: ${JSON.stringify(yard.calls)}`);
  record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.tip, record.culprit], ['held', later, undefined]);
  assert.equal(record.held?.reason, `${unapplied(later)}; hotfix GY-9 is already filed`, 'a later hold for the same culprit and check names the same hotfix');
});

test('integration:gate-timeout-keeps-culprit — a timeout anywhere else names no culprit: a batch run that times out is retried from its checks, which bisect once', { timeout: 60_000 }, async () => {
  /** The record's kept culprit, and the timeouts counted so far, at each revert trial. */
  const kept: unknown[] = [], timeouts: (number | undefined)[] = [];
  const yard = await world('gate-timeout-names-no-culprit', async (_revert, _culpritSha, yard) => { const record = readGateRecord(yard.file); kept.push(record?.culprit); timeouts.push(record?.attempt.timeouts); return passingTrial; },
    { answer: run => { if (run === 1) throw timedOut(); return null; } });

  await yard.gate();

  const first = git(yard.coordinator, 'rev-parse', `${yard.culpritSha}^`);
  assert.deepEqual(yard.calls, [
    { check: yard.tip }, { check: yard.tip }, { check: yard.tip }, { check: yard.verified }, { check: first }, { check: yard.culpritSha }, { revert: 'GY-2' },
  ], 'the retry ran the batch, its re-run and the probe, then bisected to GY-2 before its revert');
  assert.deepEqual(kept, [undefined], 'no culprit was kept for a timeout outside a revert');
  assert.deepEqual(timeouts, [1], 'the one timeout was still counted when the bisected revert began');
  const record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.culprit, record.attempt.timeouts], ['reverted', undefined, 0], 'the revert that ends the verdict also clears its one timeout (GY-5610)');
});

test('integration:gate-timeout-keeps-culprit — a kept culprit reverts only for a check the next run still gates: once a newer merge retires the bound case it failed, the retry runs its batch and verifies main', { timeout: 60_000 }, async () => {
  let newer = '';
  const yard = await world('gate-timeout-keeps-culprit-ungated', async (_revert, _culpritSha, yard) => {
    // A merge retires the case while the gate's trial of GY-2's revert runs past its bound.
    git(yard.pusher, 'rm', '-q', 'e2e/cases/gone.json');
    git(yard.pusher, 'commit', '-q', '-m', 'GY-5: retire the case');
    git(yard.pusher, 'push', '-q', 'origin', 'HEAD:main');
    newer = git(yard.pusher, 'rev-parse', 'HEAD');
    throw timedOut();
  }, {
    check: 'e2e:gone', bound: ['e2e:gone'], files: { 'e2e/cases/gone.json': '{}' },
    breaking: { ...passingTrial, e2e: [{ proof: 'e2e:gone', case: 'gone', executed: 1, failed: 1 }] } as MergeTrialRun,
  });

  await yard.gate();

  const first = timedOutRun(yard.calls);
  assert.deepEqual(first.at(-1), { revert: 'GY-2' }, `the first run bisected e2e:gone to GY-2 and started its revert: ${JSON.stringify(yard.calls)}`);
  assert.deepEqual(yard.calls.slice(first.length), [{ check: newer }], `the retry ran its batch on the newer tip and reverted nothing: ${JSON.stringify(yard.calls)}`);
  const record = readGateRecord(yard.file)!;
  assert.deepEqual([record.verified, record.lastOutcome?.outcome, record.culprit], [newer, 'verified', undefined], 'with nothing gating the case, main verifies and the kept verdict ends');
  assert.ok(record.notes?.includes('gone: GY-2 bound this case; it is gone from the catalog, so the gate skips it'), `the record says why the case was skipped: ${JSON.stringify(record.notes)}`);
  assert.deepEqual([yard.pushes, yard.relands, yard.ledger, gatePushHold(yard.state)], [[], [], [], null], 'the gate pushed nothing, filed no re-land and holds no push');
});
