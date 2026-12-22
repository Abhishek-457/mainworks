import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWork, plannerCycleFixture, plannerMasterStatus } from './helpers/planner-fixture.js';

// GY-5751: the batch gate on 3521b79fa8a6 failed e2e:create-work-item at step 24 (tests/idle-host-slots-reclaimed.test.ts)
// with "TypeError: Cannot read properties of undefined (reading 'filter')". GY-5720 made master status name the
// settled-deliveries view in its read's path (work-snapshot?view=bounded); the stand-in tests/helpers/planner-fixture.ts
// hands it answered the bare path alone, so lead status read a body with no work. The stand-in answers every view of the
// snapshot. This makes the status read that step's test makes, through the same stand-in, without the step's trials.
test('unit:e2e-create-work-item-pinned — the planner fixture\'s stand-in answers the snapshot read master status makes, so lead status serves the fixture\'s work', async () => {
  const empty = await plannerCycleFixture({ label: 'create-work-item-stand-in-empty', workers: 0, withPlanner: false, work: [] });
  const emptyReport = await plannerMasterStatus(empty.config, empty.state, empty.work(), empty.now());
  assert.deepEqual(emptyReport.items, [], 'an empty work list serves zero items without crashing');
  assert.equal(emptyReport.stallAlarm, null);

  const f = await plannerCycleFixture({ label: 'create-work-item-stand-in', workers: 0, withPlanner: false, work: [makeWork('GY-5751', { stage: 'build' })] });
  const report = await plannerMasterStatus(f.config, f.state, f.work(), f.now());
  assert.deepEqual(report.items.map(entry => entry.key), ['GY-5751'], 'lead status lists the fixture\'s item: the stand-in answered the read');
  assert.equal(report.stallAlarm, null);
});
