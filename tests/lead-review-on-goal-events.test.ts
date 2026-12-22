import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { loopEffects } from './helpers/loop-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { apiOk } from './helpers/api.js';
import { coordinatorToken, cycleUntil, pipelineWorld, worldLoop } from './helpers/pipeline-world.js';
import { goalLastItem, reactiveFix, spikeReview } from './helpers/lead-review-fixture.js';
import { emptyDaemonState, writeDaemonState, type DaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { loopPresenceHeader } from '../src/model/loop-presence.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import type { Principal } from '../src/model.js';

// GY-5233: a goal finishing, a goal whose open items none can move for 30 minutes, and reactive fixes
// over 30% of the last 24 hours' merges each wake the Lead exactly once per episode with its review
// prompt, and lead status shows the last review and its cause. Real merges through the loop's merge
// writer on a real temporary Postgres; the Lead's loop reads the board as the live loop does and runs on a fake clock.
test('e2e:lead-review-on-goal-events — a goal done, a stalled goal and a reactive-fix spike each wake the Lead once with the review prompt; lead status shows the last review', { timeout: 240_000 }, async () => {
  const world = await pipelineWorld('lead-review-on-goal-events');
  try {
    const operator: Principal = { id: 'operator', role: 'admin' };
    const config = { ...world.config, credentialFile: join(world.root, 'coordinator.token') };
    const state = emptyDaemonState(config);
    let offset = 0;
    const clock = () => Date.now() + offset;
    const wakes: string[] = [];
    const lead = () => runCycle(config, state, loopEffects({
      // The live loop's own read: the open-only coordination view, with the last day's merges.
      snapshot: async () => apiOk(world.url, coordinatorToken, 'work-snapshot', { headers: { [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '60' } }),
      agents: () => [{ name: config.masterAgentName, pane_id: 'pLead', agent_status: 'idle' }],
      herdr: () => ({ agents: [{ name: config.masterAgentName, pane_id: 'pLead', agent_status: 'idle' }], available: true }),
      // GY-5694: the loop's own cursor writer. A cycle persists in the background without awaiting, and a plain
      // writeFile per persist let a late one truncate the cursor `lead status` reads.
      persist: (next: DaemonState) => writeDaemonState(config, next),
      masterSession: {
        wake: async (_target: string, text: string) => { wakes.push(text); },
        launch: async () => { throw new Error('the Lead is live; nothing launches'); },
      },
    } as unknown as DaemonEffects), clock);
    const count = (pattern: RegExp) => wakes.filter(text => pattern.test(text)).length;
    // Reads the cursor the loop's last cycle persisted.
    const status = async () => {
      const { root } = await gitRepo({ label: 'lead-review-status' });
      return masterStatusReport(root, config, path => apiOk(world.url, coordinatorToken, path),
        async (command, args) => isHerdrCommand(command) ? herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '' : `${world.base}\n`);
    };
    const merge = worldLoop(world, { gate: false });
    const deliver = async (title: string, file: string, options: { goal?: string; type?: 'chore' | 'bug' }) => {
      const item = await world.submit(title, { [file]: `${title}\n` }, options);
      await cycleUntil(merge, `${item.key} merged`, async () => (await world.work()).find(entry => entry.id === item.id)?.stage === 'done');
      return item;
    };
    const goalDone = /Milestone "Readable map" is done: its last item GY-\d+ merged\. Review the plan/;
    const reactive = spikeReview;
    const stalled = /Milestone "Quiet alerts" has 2 open item\(s\) and none could move since .*Review the plan/;

    // 1. Finishing the goal's last item wakes the Lead once.
    const last = await deliver(goalLastItem.title, goalLastItem.file, goalLastItem.options);
    await lead(); await lead();
    assert.equal(count(goalDone), 1, `one goal-done review: ${JSON.stringify(wakes)}`);
    assert.ok(wakes.some(text => text.includes(`its last item ${last.key} merged`)), 'the review names the goal\'s last item');
    assert.equal(count(reactive), 0, 'one merge of a chore is no reactive spike');
    let report = await status();
    assert.match(report.lastReview?.cause ?? '', goalDone, 'lead status shows the goal-done review as the last');
    assert.ok(report.lastReview?.at, 'lead status shows when the review was');

    // 2. Reactive fixes over 30% of the last day's merges wake the Lead once. GY-5597: the share counts a fault or a repair (a hotfix,
    // priority 0, a base or gate repair), never a plain bug; the spike is the fixture's hotfix, which the pin holds to that rule.
    await deliver(reactiveFix.title, reactiveFix.file, reactiveFix.options);
    await lead(); await lead();
    assert.equal(count(reactive), 1, `one reactive-spike review: ${JSON.stringify(wakes)}`);
    assert.equal(count(goalDone), 1, 'the goal-done episode does not wake again');
    report = await status();
    assert.match(report.lastReview?.cause ?? '', reactive, 'lead status shows the reactive review as the last');

    // 3. A goal with open items, none of which can move, wakes the Lead once after 30 minutes.
    for (const title of ['Mute repeated alerts', 'Batch alert digests']) {
      let item = await world.engine.execute(operator, 'create', null, { type: 'chore', title, goal: 'Quiet alerts', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:declared', 'e2e:fixture'] }] }, randomUUID());
      item = await world.engine.execute(operator, 'ready', item.id, {}, randomUUID());
      await world.engine.execute(operator, 'hold', item.id, { reason: 'waiting on the owner\'s alert budget' }, randomUUID());
    }
    await lead();
    offset = 29 * 60_000;
    await lead();
    assert.equal(count(stalled), 0, 'no stall review before 30 minutes');
    offset = 31 * 60_000;
    await lead(); await lead();
    offset = 45 * 60_000;
    await lead();
    assert.equal(count(stalled), 1, `one stalled-goal review: ${JSON.stringify(wakes)}`);
    assert.equal(count(goalDone), 1, 'still one goal-done review');
    assert.equal(count(reactive), 1, 'still one reactive review');
    report = await status();
    assert.match(report.lastReview?.cause ?? '', stalled, 'lead status shows the stalled-goal review and its cause');
  } finally {
    await world.close();
  }
});
