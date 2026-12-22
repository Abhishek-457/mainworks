import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import { measuredFlow } from './helpers/api.js';
import { dispatchEffectsFixture } from './helpers/dispatch-fixture.js';
import { emptyDispatchCursor, readDispatchCursor, writeDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import type { Principal } from '../src/model.js';

// GY-5574: the dispatcher's own tick reads the Lead machine's load and cores, keeps one reading a
// minute for 24 hours on its cursor, and saves it to the control plane; /api/flow reports the median
// and peak 1-minute load beside the core count for 6 hours and 24 hours.
const operator: Principal = { id: 'operator', role: 'admin' };
const token = `operator-${'t'.repeat(32)}`;
let url: string;
useTestStore('flow-reports-lead-load', { repository: 'owner/game', credentials: [{ ...operator, token }] }, ctx => { ({ url } = ctx); });

test('unit:flow-reports-lead-load — the dispatch tick records the Lead load each minute and the flow reports its 6 h and 24 h median and peak against the cores', async () => {
  const { config } = await loopConfigWithToken('flow-reports-lead-load', { url, repository: 'owner/game' }, token);
  const now = Date.now(), ago = (minutes: number) => now - minutes * 60_000;
  // [minutes ago, load]: one reading 25 h old, which the later ticks drop; one 20 h old, the day's peak;
  // four in the last 6 hours; and a second reading inside the same minute as the newest, which is not kept.
  const readings: [number, number][] = [[25 * 60, 40], [20 * 60, 30], [5 * 60, 4], [3 * 60, 9], [2 * 60, 6], [60, 18], [60 - 0.5, 50]];
  let cursor = emptyDispatchCursor(config);
  for (const [minutes, load] of readings) {
    await runDispatchTick(config, cursor, dispatchEffectsFixture({
      snapshot: async () => ({ work: [], now: new Date(ago(minutes)).toISOString() }),
      leadLoad: () => ({ load, cores: 16 }),
      persist: next => writeDispatchCursor(config, next),
    }), () => ago(minutes));
    cursor = await readDispatchCursor('', config);
  }
  assert.deepEqual(cursor.leadLoad.map(reading => reading.load), [30, 4, 9, 6, 18], 'one reading a minute, none older than 24 hours');

  const flow = await measuredFlow(url, token);
  assert.deepEqual(flow['6h'].leadLoad, { median: 6, peak: 18, cores: 16, samples: 4 });
  assert.deepEqual(flow['24h'].leadLoad, { median: 9, peak: 30, cores: 16, samples: 5 });
});
