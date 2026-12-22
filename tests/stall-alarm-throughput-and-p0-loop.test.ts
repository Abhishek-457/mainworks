import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DaemonState } from '../src/daemon/state.js';
import { stallAlarmKey } from '../src/daemon/stall-alarm.js';
import type { Work } from '../src/model.js';
import { makeWork as sharedMakeWork, plannerCycleFixture, plannerMasterStatus, runningSession } from './helpers/planner-fixture.js';

const proof = 'integration:stall-alarm-throughput-and-p0-loop';
const start = Date.parse('2026-12-03T10:00:00Z');
const minute = 60_000;
const baseTip = 'a'.repeat(40);
const headSha = 'b'.repeat(40);

const makeWork = (key: string, overrides: Partial<Work> = {}) => sharedMakeWork(key, overrides, start);
const alarmOf = (state: DaemonState) => state.actions[stallAlarmKey]?.detail;

async function fixture(work: Work[]) {
  return plannerCycleFixture({
    label: 'stall-alarm-throughput-and-p0-loop',
    repository: 'owner/stall-alarm-throughput',
    hostId: 'stall-host',
    start,
    work,
    workers: 4,
    masterPresent: true,
    allowLaunches: false,
    withPlanner: false,
  });
}

test(`${proof} — AC-1: raises structured stallAlarm when items wait in merge/test queue with 0 merges in 2h, naming base failure and held repair chain, and clears once a merge lands`, async () => {
  const baseFailureReason = `base failure: tests tests/foo.test.ts fail on the base tip ${baseTip} too: foo breaks on main`;
  const queuedItem = makeWork('GY-501', {
    stage: 'test',
    ready: true,
    candidate: { sha: headSha, baseSha: baseTip, branch: 'mainworks/GY-501', pr: 1, createdAt: new Date(start - 30 * minute).toISOString() } as any,
    submission: { epoch: 1, pr: 1 },
    observation: { source: 'control-plane', merged: false, candidate: { sha: headSha, baseSha: baseTip }, reviews: [], checks: [] } as any,
    gates: [{ name: 'build', passed: true, reasons: [] }],
    mergeLedger: {
      key: 'GY-501',
      head: headSha,
      state: 'refused',
      refusal: { kind: 'merge', cause: 'base-failure', reason: baseFailureReason },
    } as any,
  });
  const heldRepair = makeWork('GY-500', {
    title: 'Base branch main fails test test: foo breaks on main',
    priority: 0,
    stage: 'build',
    ready: true,
    hold: true,
    holdReason: 'waiting on fixture reset',
  } as Partial<Work>);

  const f = await fixture([queuedItem, heldRepair]);
  f.state.mergeWriter.lastMergeAt = new Date(start - 90 * minute).toISOString();
  f.state.mergeWriter.queue = [
    {
      key: 'GY-501',
      id: queuedItem.id,
      head: headSha,
      submittedAt: new Date(start - 30 * minute).toISOString(),
      waitingMs: 30 * minute,
    },
  ];

  // At 90 minutes since last merge (< 2 hours): no throughput stall alarm.
  await f.cycle();
  assert.equal(alarmOf(f.state), undefined, 'no throughput stall alarm before 2 hours without a merge');

  // Advance 30 minutes -> 2 hours since last merge with GY-501 waiting in merge/test queue.
  f.advance(30);
  await f.cycle();

  const alarm = alarmOf(f.state) ?? '';
  assert.ok(alarm, 'raises stallAlarm when >=1 item is queued for merge/test and 0 merges landed in 2 hours');
  assert.match(alarm, /^Stall:.*Cause: zero-merge throughput stall/i, 'alarm carries structured zero-merge throughput stall cause');
  assert.match(alarm, /GY-501/, 'alarm names the queued item');
  assert.match(alarm, /tests\/foo\.test\.ts/, 'alarm names the base failure');
  assert.match(alarm, /GY-500/, 'alarm names the held repair item');
  assert.match(alarm, /waiting on fixture reset/, 'alarm names the held repair reason');

  const status = await plannerMasterStatus(f.config, f.state, f.work(), f.now());
  assert.equal(Object.keys(status)[0], 'stallAlarm', 'stallAlarm heads master status');
  assert.equal(status.stallAlarm, alarm);
  assert.ok(f.wakes.some(text => text.includes('zero-merge throughput stall')), 'Lead is woken with the throughput stall cause');

  // Once a merge lands, the throughput stall alarm clears automatically.
  const merged = makeWork('GY-502', {
    stage: 'done',
    ready: true,
    delivery: {
      mergeSha: 'c'.repeat(40),
      mergedAt: new Date(f.now()).toISOString(),
    } as any,
  });
  f.setWork([queuedItem, heldRepair, merged]);
  await f.cycle();

  assert.equal(alarmOf(f.state), undefined, 'throughput stall alarm clears automatically once a merge lands');
  assert.equal((await plannerMasterStatus(f.config, f.state, f.work(), f.now())).stallAlarm, null);
});

test(`${proof} — AC-2: raises structured stallAlarm when an open P0 item reaches >=3 attempts without merging even while a worker session is running, and clears once it merges`, async () => {
  const activeWorker = runningSession('worker-1:2', start - 10 * minute, { principal: 'worker-1' });
  const p0AtAttempt2 = makeWork('GY-600', {
    title: 'Hotfix: restore main build',
    priority: 0,
    stage: 'build',
    ready: true,
    epoch: 2,
    sessions: [activeWorker],
    lastRework: { reason: 'trial failed on tests/bar.test.ts', binding: 'trial', at: new Date(start - 15 * minute).toISOString() },
  });

  const f = await fixture([p0AtAttempt2]);
  // Recent merge (< 2 hours ago) so only the P0 loop condition is under test.
  f.state.mergeWriter.lastMergeAt = new Date(start - 10 * minute).toISOString();

  // Attempt 2: no P0 loop alarm yet.
  await f.cycle();
  assert.equal(alarmOf(f.state), undefined, 'no P0 loop alarm at attempt 2');

  // Attempt 3 with an actively running worker session: alarm must fire.
  const p0AtAttempt3 = makeWork('GY-600', {
    title: 'Hotfix: restore main build',
    priority: 0,
    stage: 'build',
    ready: true,
    epoch: 3,
    sessions: [runningSession('worker-1:3', start, { principal: 'worker-1' })],
    lastRework: { reason: 'trial failed on tests/bar.test.ts', binding: 'trial', at: new Date(start - 5 * minute).toISOString() },
  });
  f.setWork([p0AtAttempt3]);
  f.advance(5);
  await f.cycle();

  const alarm = alarmOf(f.state) ?? '';
  assert.ok(alarm, 'raises stallAlarm when open P0 item reaches attempt >= 3 even while a worker session is active');
  assert.match(alarm, /^Stall:.*Cause: looping P0 repair/i, 'alarm carries structured looping P0 repair cause');
  assert.match(alarm, /GY-600/, 'alarm names the looping P0 item');
  assert.match(alarm, /attempt 3/i, 'alarm names the attempt count');
  assert.match(alarm, /worker session active/i, 'alarm notes the active worker session');
  assert.match(alarm, /trial failed on tests\/bar\.test\.ts/, 'alarm names the failure cause');

  const status = await plannerMasterStatus(f.config, f.state, f.work(), f.now());
  assert.equal(status.stallAlarm, alarm);
  assert.ok(f.wakes.some(text => text.includes('looping P0 repair')), 'Lead is woken with the looping P0 repair cause');

  // Once the P0 item merges, the alarm clears automatically.
  const p0Merged = makeWork('GY-600', {
    title: 'Hotfix: restore main build',
    priority: 0,
    stage: 'done',
    ready: true,
    epoch: 3,
    sessions: [],
    delivery: {
      mergeSha: 'd'.repeat(40),
      mergedAt: new Date(f.now()).toISOString(),
    } as any,
  });
  f.setWork([p0Merged]);
  f.advance(5);
  await f.cycle();

  assert.equal(alarmOf(f.state), undefined, 'looping P0 alarm clears automatically once the P0 item merges');
  assert.equal((await plannerMasterStatus(f.config, f.state, f.work(), f.now())).stallAlarm, null);
});
