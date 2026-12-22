import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { emptyDaemonState } from '../src/daemon/state.js';
import { plannerStep } from '../src/daemon/planner.js';
import { stallAlarmKey } from '../src/daemon/stall-alarm.js';
import type { MasterConfig } from '../src/master/profiles.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { makeWork as sharedMakeWork, plannerMasterConfig } from './helpers/planner-fixture.js';
import { daemonActionFixture } from './helpers/loop-fixture.js';

const proof = 'unit:planner-cooldown-with-drafts-awaiting';
const start = Date.parse('2026-12-02T12:00:00Z');
const minute = 60_000;

const makeWork = (key: string, overrides: Partial<Work> = {}, at = start - 180 * minute) =>
  sharedMakeWork(key, overrides, at);

function awaitingDraft(key: string, minutesAgo: number): Work {
  return makeWork(
    key,
    {
      title: `Planner draft ${key}`,
      origin: 'planner',
      stage: 'backlog',
      ready: false,
      criteria: [],
    },
    start - minutesAgo * minute,
  );
}

async function makeConfig() {
  const directory = await temporaryDirectory('planner-cooldown-with-drafts-awaiting');
  await mkdir(join(directory, '.mainworks'), { recursive: true });
  return plannerMasterConfig(directory, {
    repository: 'owner/planner-cooldown-with-drafts-awaiting',
    workers: 4,
  });
}

function runStep(
  config: MasterConfig,
  work: Work[],
  options: {
    freeSlots?: number;
    releasableCount?: number;
    lastFiledMinutesAgo?: number;
    alarmMinutes?: number;
  } = {},
) {
  const state = emptyDaemonState(config);
  if (options.lastFiledMinutesAgo !== undefined) {
    const at = new Date(start - options.lastFiledMinutesAgo * minute).toISOString();
    state.planner = { at, filedAt: at, result: 'Filed 1 draft', failures: 0, nextAt: null };
  }
  if (options.alarmMinutes !== undefined) {
    const at = new Date(start - options.alarmMinutes * minute).toISOString();
    state.actions[stallAlarmKey] = daemonActionFixture({ detail: 'Stall: the line has no work to build', at, since: at });
  }
  let launches = 0;
  const tasks: Promise<void>[] = [];
  const launcher = {
    busy: () => false,
    submit: (_key: string, _resources: readonly string[], fn: () => Promise<void>) => {
      tasks.push(fn());
      return true;
    },
  };
  plannerStep(
    {
      config,
      state,
      effects: {
        persist: async () => {},
        planner: async () => {
          launches += 1;
          return { filed: ['GY-9999'], result: 'Filed 1 draft' };
        },
      } as any,
      snapshot: { work, now: new Date(start).toISOString() },
      clock: start,
      launcher: launcher as any,
      log: () => {},
    },
    {
      ...(options.freeSlots !== undefined ? { freeSlots: options.freeSlots } : {}),
      ...(options.releasableCount !== undefined ? { releasableCount: options.releasableCount } : {}),
    },
  );
  return { wait: () => Promise.all(tasks), launches: () => launches };
}

test(`${proof} — runs after 40m with 1 ready item, 2 drafts awaiting and free slots, and respects the 30-minute hold`, async () => {
  const config = await makeConfig();
  const ready = makeWork('GY-4601', { stage: 'ready', ready: true });

  // 1 ready item, 2 drafts awaiting criteria, free slots, last draft 40m ago -> 30m cooldown applies -> launches.
  const at40m = runStep(config, [ready, awaitingDraft('GY-4610', 180), awaitingDraft('GY-4611', 40)], {
    freeSlots: 2,
    releasableCount: 0,
    lastFiledMinutesAgo: 40,
  });
  await at40m.wait();
  assert.equal(at40m.launches(), 1, 'plannerStep must launch after 40m with 1 ready item, 2 drafts awaiting and free slots');

  // Same setup at 29m -> still inside the 30-minute cooldown -> no launch.
  const at29m = runStep(config, [ready, awaitingDraft('GY-4610', 180), awaitingDraft('GY-4611', 29)], {
    freeSlots: 2,
    releasableCount: 0,
    lastFiledMinutesAgo: 29,
  });
  await at29m.wait();
  assert.equal(at29m.launches(), 0, 'plannerStep must not launch before the 30-minute cooldown elapses');
});

test(`${proof} — keeps draft cap and 2-hour cooldown when supply reaches low-water or no builder slot is free`, async () => {
  const config = await makeConfig();
  const ready = makeWork('GY-4601', { stage: 'ready', ready: true });

  // 3 drafts awaiting criteria (= maxPlannerDrafts) -> never launches.
  const atCap = runStep(config, [ready, awaitingDraft('GY-4610', 180), awaitingDraft('GY-4611', 150), awaitingDraft('GY-4612', 120)], {
    freeSlots: 2,
    releasableCount: 0,
    lastFiledMinutesAgo: 120,
  });
  await atCap.wait();
  assert.equal(atCap.launches(), 0, 'plannerStep must not launch when drafts awaiting criteria reach maxPlannerDrafts');

  // 1 ready + 3 releasable (= 4, not below supplyLowWater), 2 drafts awaiting -> keeps 2-hour cooldown.
  const atLowWater40m = runStep(config, [ready, awaitingDraft('GY-4610', 180), awaitingDraft('GY-4611', 40)], {
    freeSlots: 2,
    releasableCount: 3,
    lastFiledMinutesAgo: 40,
  });
  await atLowWater40m.wait();
  assert.equal(atLowWater40m.launches(), 0, 'plannerStep keeps 2-hour cooldown when ready + releasable reaches supplyLowWater');

  const atLowWater120m = runStep(config, [ready, awaitingDraft('GY-4610', 180), awaitingDraft('GY-4611', 120)], {
    freeSlots: 2,
    releasableCount: 3,
    lastFiledMinutesAgo: 120,
  });
  await atLowWater120m.wait();
  assert.equal(atLowWater120m.launches(), 1, 'plannerStep launches after 2 hours when ready + releasable reaches supplyLowWater');

  // 1 ready, 2 drafts awaiting, no free builder slots, alarm standing -> keeps 2-hour cooldown.
  const noFreeSlots40m = runStep(config, [ready, awaitingDraft('GY-4610', 180), awaitingDraft('GY-4611', 40)], {
    freeSlots: 0,
    releasableCount: 0,
    lastFiledMinutesAgo: 40,
    alarmMinutes: 45,
  });
  await noFreeSlots40m.wait();
  assert.equal(noFreeSlots40m.launches(), 0, 'plannerStep keeps 2-hour cooldown when no builder slot is free');

  const noFreeSlots120m = runStep(config, [ready, awaitingDraft('GY-4610', 180), awaitingDraft('GY-4611', 120)], {
    freeSlots: 0,
    releasableCount: 0,
    lastFiledMinutesAgo: 120,
    alarmMinutes: 45,
  });
  await noFreeSlots120m.wait();
  assert.equal(noFreeSlots120m.launches(), 1, 'plannerStep launches after 2 hours when alarm stands with no free builder slots');
});
