import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { daemonStatePath } from '../src/daemon/state.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { plannerE2eWorld } from './helpers/planner-fixture.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-3835: on a running test install an empty board for 30 minutes yields at most three unreleased
// draft items listed in master status.
test('e2e:planner-drafts-on-empty-board — running test install with an empty board for 30 minutes yields at most three unreleased draft items listed in master status', { timeout: 120_000 }, async () => {
  const plannerOutput = JSON.stringify([
    { title: 'Trim slowest trial test', why: 'Cuts merge trial wait time.', simplest: 'Cache the test fixture once per file.' },
    { title: 'Auto-sync stale branch', why: 'Cuts base-moved rework rounds.', simplest: 'Rebase onto main before submitting.' },
    { title: 'Surface idle slot count', why: 'Shows the owner when capacity sits idle.', simplest: 'Add the count to the header.' },
    { title: 'Extra fourth draft', why: 'Should be capped out.', simplest: 'Dropped by cap of three.' },
  ]);
  const p = await plannerE2eWorld('planner-drafts-on-empty-board', {
    workers: 1,
    brief: '## Problem\nKeep the line fed overnight.\n## What success looks like\n4 to 6 merged changes an hour.',
    plannerOutput,
  });
  try {
    await p.cycle();
    await writeFile(daemonStatePath(p.config), JSON.stringify(p.state));
    const snapshot = await p.masterApi('work-snapshot');
    assert.equal(snapshot.work.length, 3, 'at most three unreleased draft items were created');
    for (const item of snapshot.work) {
      assert.equal(item.ready, false, `${item.key} is unreleased`);
      assert.deepEqual(item.criteria, [], `${item.key} has no criteria`);
      assert.ok(item.why && item.simplest, `${item.key} has why and simplest`);
    }

    const { root } = await gitRepo({ label: 'planner-drafts-e2e-status' });
    const report = await masterStatusReport(
      root,
      p.config,
      path => p.masterApi(path),
      async (command, args) =>
        isHerdrCommand(command)
          ? herdrSubcommand(args)[1] === 'list'
            ? JSON.stringify({ agents: [] })
            : ''
          : `${p.world.base}\n`,
    );

    for (const item of snapshot.work) {
      assert.ok(
        report.attention.some(entry => entry.subject === item.key || entry.text.includes(item.key)),
        `master status lists planner draft ${item.key} under attention`,
      );
    }
  } finally {
    await p.close();
  }
});
