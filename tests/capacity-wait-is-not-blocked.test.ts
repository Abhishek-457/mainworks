import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Work } from '../src/model.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { Launcher, runCycle } from '../src/daemon/cycle.js';
import { dispatchKey } from '../src/daemon/reconcile.js';
import { masterCauses } from '../src/daemon/master-stalled-delivery.js';
import { bottleneckWake, overviewBottleneck } from '../src/model/overview-bottleneck.js';
import { workState } from '../src/model/work-state.js';
import HomePage from '../web/pages/home.js';
import { dashboard } from './helpers/dashboard-fixture.js';
import { loopConfigWithToken, loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5474: on 12-08 GY-5356 showed 'Work blocked · 5h' and woke the Lead four times: its merge trial was refused,
// rework was requested, and every dispatch of a Builder for it waited for worker capacity. Such an item waits for a
// Builder (GY-5434 landed the rule in workState): it lists under Queued, raises no bottleneck and wakes nobody.

const minute = 60_000;
const clock = Date.parse('2030-01-01T12:00:00Z');
const iso = (offset: number) => new Date(clock + offset).toISOString();
const sha = (seed: string) => seed.repeat(40).slice(0, 40);
const visibleText = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const banner = (html: string) => /data-overview-alert[^>]*>(.*?)<\/button>/s.exec(html)?.[1] ?? null;

/** GY-5356's shape: in build after the merge writer's trial refused its head, rework requested, no blocker, no lease. */
const refusedRework = (key: string, extra: Partial<Work> = {}) => workFixture({
  key, title: 'Show goal progress', stage: 'build', stageEnteredAt: iso(-5 * 60 * minute), createdAt: iso(-8 * 60 * minute), updatedAt: iso(-5 * 60 * minute),
  epoch: 3, reworkRequested: true, sessions: [],
  candidate: { sha: sha('f'), baseSha: sha('b'), pr: 900, branch: `mainworks/${key.toLowerCase()}-3`, author: 'worker', createdAt: iso(-6 * 60 * minute) },
  submission: { epoch: 3, pr: 900 },
  mergeLedger: { key, state: 'refused', head: sha('f'), baseTip: sha('b'), mergeSha: null, risk: 'normal', intentAt: iso(-6 * 60 * minute), pushedAt: null, observedTip: null,
    refusal: { kind: 'merge', cause: 'trial-failed', reason: 'trial failed: tests/goal-progress.test.ts' }, events: 2 },
  gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: false, reasons: ['Worker has not submitted implementation for this attempt'] }],
  ...extra,
} as Partial<Work>);

test('unit:capacity-wait-is-not-blocked — a rework item whose dispatches wait only for worker capacity waits for a Builder and wakes nobody; a real blocker still reads Work blocked', async () => {
  const item = refusedRework('GY-5356');
  const { directory, credentialFile } = await loopConfigWithToken('capacity-wait-is-not-blocked');
  const workerToken = join(directory, 'worker.token'); await writeFile(workerToken, 'worker-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const config = loopConfig({ credentialFile, run: { masterHeartbeatMinutes: 240 },
    workers: [{ name: 'worker-1', principal: 'worker-1-principal', agentName: 'agent-worker-1', mode: 'launch', kind: 'codex', credentialFile: workerToken, agentArgs: [], approvals: 'auto', environment: {} }] });
  const state = emptyDaemonState(config), launcher = new Launcher();
  let work: Work[] = [item], now = clock, dispatches = 0;
  const effects = loopEffects({
    credentials: async list => Object.fromEntries(list.map(entry => [entry.name, { available: true, reason: null }])),
    snapshot: async () => ({ work, now: iso(now - clock) }),
    dispatch: async () => {
      dispatches += 1;
      if (dispatches % 2) throw Object.assign(new Error('role worker is at its concurrency limit (5 of 5 live)'), { roleAtCapacity: 'role worker is at its concurrency limit (5 of 5 live)' });
      throw Object.assign(new Error('no machine has load headroom for a new Builder'), { loadWait: 'every machine is over its cores' });
    },
  });
  const cycle = async () => { await runCycle(config, state, effects, () => now, launcher); await launcher.idle(); };

  // The loop dispatches it and the worker launcher refuses for capacity, first a worker slot, then load headroom.
  await cycle();
  assert.ok(dispatches >= 1, 'the loop tried to dispatch the rework');
  assert.equal(state.actions[dispatchKey(item)]?.state, 'waiting', JSON.stringify(state.actions));
  assert.match(state.actions[dispatchKey(item)]!.detail, /waits for a worker slot/);
  now += 2 * minute;
  await cycle();
  assert.ok(dispatches >= 2);
  assert.match(state.actions[dispatchKey(item)]!.detail, /load headroom/);

  // Five hours on: the Overview names the wait, raises no bottleneck, and the Lead is not woken for it.
  now = clock + 5 * 60 * minute;
  const status = { setup: {} };
  assert.equal(workState(item, null, now).blocked, false);
  const bottleneck = overviewBottleneck(status, work, now);
  assert.equal(bottleneck, null, JSON.stringify(bottleneck));
  const html = renderToStaticMarkup(createElement(HomePage, dashboard({ work, status: { ...status, bottleneck }, observedAt: now, board: null })));
  assert.equal(banner(html), null, 'no Work blocked banner');
  assert.match(visibleText(html), /1 Queued 0 Held/, 'listed as queued, not held');
  assert.doesNotMatch(visibleText(html), /Work blocked|Blocked/);
  assert.equal(masterCauses(work, state.actions, {}, now, [], {}, [], bottleneck).filter(cause => cause.key === 'bottleneck').length, 0);

  // The same refused head before the Lead returned it for rework still waits on the Lead: Work blocked.
  assert.equal(overviewBottleneck(status, [{ ...item, reworkRequested: false }], now)?.title, 'Work blocked');

  // An item with a real blocker beside it still shows Work blocked and wakes the Lead after 30 minutes.
  const blocked = workFixture({ key: 'GY-5400', title: 'Export the monthly report', stage: 'build', stageEnteredAt: iso(4 * 60 * minute), blocker: 'The export helper throws on empty months', blockedAt: iso(4 * 60 * minute), epoch: 1 } as Partial<Work>);
  work = [item, blocked];
  const real = overviewBottleneck(status, work, now);
  assert.equal(real?.title, 'Work blocked');
  assert.equal(real?.item?.key, 'GY-5400');
  assert.equal(real?.count, 1, 'only the real blocker is counted');
  const page = visibleText(renderToStaticMarkup(createElement(HomePage, dashboard({ work, status: { ...status, bottleneck: real }, observedAt: now, board: null }))));
  assert.match(page, /Work blocked · 1h/);
  assert.match(page, /1 Queued 1 Held/, 'the rework waits in Queued; only the blocked item is Held');
  const wake = bottleneckWake(real, now);
  assert.ok(wake?.includes('for GY-5400 (Export the monthly report)'), wake ?? 'no wake');
  assert.ok(!wake?.includes('GY-5356'), wake ?? '');
  assert.equal(masterCauses(work, state.actions, {}, now, [], {}, [], real).filter(cause => cause.key === 'bottleneck').length, 1);
});

