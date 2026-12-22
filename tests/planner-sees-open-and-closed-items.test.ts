import { test } from 'node:test';
import type { Work } from '../src/model/work.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { emptyDaemonState, daemonStatePath, type DaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { daemonActionFixture, loopEffects } from './helpers/loop-fixture.js';
import { stallAlarmKey } from '../src/daemon/stall-alarm.js';
import { recentlyClosedItems, type PlannerInput } from '../src/daemon/planner.js';
import { runPlanner } from '../src/master/planner.js';
import { workerProfiles } from './helpers/planner-fixture.js';
import { adminToken, coordinatorToken, pipelineWorld } from './helpers/pipeline-world.js';
import { apiOk, measuredFlow } from './helpers/api.js';

// GY-4760: real API writes feed the open-only loop and full-snapshot planner fallback.
test('integration:planner-sees-open-and-closed-items — planner sees all open titles and recent closures from real writes', { timeout: 120_000 }, async () => {
  const world = await pipelineWorld('planner-sees-open-and-closed-items');
  try {
    const credentialFile = join(world.root, 'coordinator.token');
    await writeFile(credentialFile, coordinatorToken, { mode: 0o600 });

    const workers = workerProfiles(4);
    const config = { ...world.config, credentialFile, workers };

    const operatorAgentToken = `planner-operator-agent-${'z'.repeat(32)}`;
    await apiOk(world.url, adminToken, 'operator-agents', {
      key: 'e2e-provision-operator-agent',
      body: {
        id: 'master-operator-agent',
        displayName: 'Master Operator Agent',
        capabilities: [],
        scope: { repositories: [config.repository], workItems: ['*'] },
        token: operatorAgentToken,
        reason: 'Provision the master operator-agent identity for the planner-sees-open-and-closed-items test',
      },
    });

    const masterApi = (path: string, body?: unknown) => apiOk(world.url, body === undefined ? coordinatorToken : operatorAgentToken, path, { body });

    // Close a non-planner item through the API, just like the Lead does.
    const draftTitle = 'Split merge-writer trial cache by shard';
    const closeReason = 'Not needed; cache hit rate is already above 95%';
    const created = await masterApi('work', {
      title: draftTitle,
      why: 'Faster trial cache lookups reduce merge latency.',
      simplest: 'Partition the cache directory by shard number.',
      type: 'chore',
      priority: 2,
      criteria: [],
      reason: 'Empty-board planner draft.',
    });
    assert.ok(created?.id && created?.key, 'planner draft was created');

    const closed = await masterApi(`work/${encodeURIComponent(created.id)}/close`, {
      kind: 'obsolete',
      reason: closeReason,
    });
    assert.equal(closed.stage, 'done', 'closed draft moved to done');
    assert.equal(closed.closure?.reason, closeReason, 'closed draft recorded its reason');

    const openItems: Work[] = [];
    for (let index = 0; index < 21; index++) {
      openItems.push(await masterApi('work', {
        title: `Open subject ${index}: keep worker leases warm`,
        why: 'Keep work running.', simplest: 'Renew the lease.',
        type: 'chore', priority: 2, criteria: [], reason: 'Planner context proof.',
      }));
    }
    const closedAt = Date.parse(closed.closure.at);
    assert.equal(recentlyClosedItems([closed], closedAt + 24 * 60 * 60_000).length, 1);
    assert.deepEqual(recentlyClosedItems([closed], closedAt + 24 * 60 * 60_000 + 1), []);
    assert.deepEqual(recentlyClosedItems(openItems, closedAt), []);
    for (const fullSnapshot of [false, true]) {
      const now = Date.now();
      const state = emptyDaemonState(config);
      state.lock = {
        id: 'lock',
        pid: process.pid,
        host: config.hostId,
        startedAt: new Date(now - 50 * 60_000).toISOString(),
        heartbeatAt: new Date(now).toISOString(),
      };
      state.projectMemory.brief = {
        markdown: '## Problem\nKeep the line fed overnight.',
        updatedAt: new Date(now).toISOString(),
        by: 'lead',
        why: 'seed',
        history: [],
      };
      state.actions[stallAlarmKey] = daemonActionFixture({ detail: `Stall: 4 free builder slot(s) and no ready, released or releasable work since ${new Date(now - 50 * 60_000).toISOString()}.`, at: new Date(now - 31 * 60_000).toISOString(), since: new Date(now - 31 * 60_000).toISOString() });

      const prompts: string[] = [];
      await runCycle(
        config,
        state,
        loopEffects({
          // Cover the live open-only snapshot fallback and a full snapshot with a failed refresh.
          snapshot: async () => ({ work: fullSnapshot ? [...openItems, closed] : openItems, now: new Date(now).toISOString() }),
          agents: () => [{ name: config.masterAgentName, pane_id: 'pLead', agent_status: 'idle' }],
          herdr: () => ({ agents: [{ name: config.masterAgentName, pane_id: 'pLead', agent_status: 'idle' }], available: true }),
          credentials: async () => Object.fromEntries(workers.map(w => [w.name, { available: true, reason: null }])),
          persist: async (next: DaemonState) => {
            await writeFile(daemonStatePath(config), JSON.stringify(next));
          },
          masterSession: {
            wake: async () => {},
            launch: async () => ({
              agentName: config.masterAgentName,
              pane: 'pLead',
              runtime: 'codex',
              account: 'account',
              session: 'lead-session',
            }),
          },
          planner: (input: PlannerInput) =>
            runPlanner(world.root, config, input, {
              flow: async () => measuredFlow(world.url, coordinatorToken),
              ...(fullSnapshot ? { workSnapshot: async () => { throw new Error('Snapshot unavailable'); } } : {}),
              select: async () => ({
                account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
                health: null,
                skipped: [],
                release: async () => true,
              }),
              headless: async (_command, args, options) => {
                prompts.push(options.stdin ?? args.at(-1) ?? '');
                return '[]';
              },
              createWork: payload => masterApi('work', payload),
            }),
        } as unknown as Parameters<typeof loopEffects>[0]),
        () => now,
      );

      assert.equal(prompts.length, 1, 'planner session launched once');
      const prompt = prompts[0]!;
      assert.match(prompt, /closed in the last 24 hours/i);
      for (const item of openItems) assert.ok(prompt.includes(item.title), `missing open title: ${item.title}`);
      assert.match(prompt, /skip.*draft.*covers.*subject/i);
      assert.ok(prompt.includes(`${created.key}: ${draftTitle}`), 'planner prompt contains the recently closed draft key and title');
      assert.ok(prompt.includes(closeReason), 'planner prompt contains the close reason');
    }
  } finally {
    await world.close();
  }
});
