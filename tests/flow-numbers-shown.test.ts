import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gitRepo } from './helpers/git-repo.js';
import { useTestStore } from './helpers/test-store.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import { apiOk, measuredFlow } from './helpers/api.js';
import { Store } from '../src/store.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import type { Principal } from '../src/model.js';
import { emptyDispatchCursor, writeDispatchCursor } from '../src/dispatch/cursor.js';

// GY-3624: the real control plane reads flow numbers from the ledger: four attempts ended in the
// last 24 hours, one sent back by the merge trial, so first-pass yield is 75%; an item has waited
// two hours in review, so master status raises one attention line naming review and that item.
// GY-5574: the dispatcher's saved Lead load readings show as the median and peak load against the cores.
// GY-5596: the two fixes among the merges show split by source in /api/flow and master status.
const operator: Principal = { id: 'operator', role: 'admin' };
const token = `operator-${'t'.repeat(32)}`;
let store: Store, url: string;

useTestStore('flow-numbers-shown', { repository: 'owner/game', credentials: [{ ...operator, token }] }, ctx => { ({ store, url } = ctx); });

const api = (path: string, body?: unknown) => apiOk(url, token, path, { body });
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const attempt = (claimed: number, ended: number, end: string) => ({ epoch: 1, owner: 'worker', claimedAt: ago(claimed), endedAt: ago(ended), end });

test('e2e:flow-numbers-shown — /api/flow and master status read 75% first pass, the review wait and one attention line from the ledger', async () => {
  const items = [];
  for (const n of [1, 2, 3, 4, 5]) {
    const item = await api('work', { title: `Change ${n}`, why: 'Flow is visible.', simplest: 'One line.', type: 'feature', criteria: [{ id: 'AC-1', text: 'It works', proofs: ['e2e:fixture'] }] });
    await api(`work/${item.id}/ready`, { reason: 'Seeded' });
    items.push(item);
  }
  const set = (id: string, fields: Record<string, unknown>) => store.pool.query('UPDATE work_items SET document = document || $2::jsonb WHERE id=$1', [id, JSON.stringify(fields)]);
  const timeline = (attempts: unknown[]) => ({ pipeline: { attempts, submittedAt: null, resubmittedAt: null, reworkRounds: 0, interventions: { blocked: 0, requirements: 0 } } });
  // Three merged on their first attempt, settled as a delivery is: the fleet serves them from the work index, without their timeline.
  for (const [index, merged] of [30, 60, 90].entries())
    await set(items[index].id, { stage: 'done', stageEnteredAt: ago(merged), delivery: { mergedAt: ago(merged), mergeSha: 'a'.repeat(40), authorizationRevision: 1 },
      nextAction: null, queue: null, lease: null, actionQueue: { actions: [] }, sessions: [], ...timeline([attempt(merged + 60, merged + 30, 'submitted')]) });
  // GY-5596: two of them are fixes: a diagnostic failure on main, by its fault key, and a priority-0 repair.
  await set(items[0].id, { title: 'Diagnostic failure on main: test:tests/x.test.ts', faultKey: 'diagnostic:test:tests/x.test.ts' });
  await set(items[1].id, { priority: 0 });
  assert.equal((await store.pool.query('SELECT count(*)::int AS n FROM work_index WHERE settled')).rows[0].n, 3);
  // One sent back by the merge trial, waiting for its next worker.
  await set(items[3].id, { stage: 'ready', stageEnteredAt: ago(100), ...timeline([attempt(200, 150, 'submitted')]) });
  await store.pool.query('INSERT INTO events(work_id,actor,kind,payload,created_at) VALUES($1,$2,$3,$4,$5)', [items[3].id, 'operator', 'rework',
    JSON.stringify({ details: { reason: `${items[3].key}: the merge writer's trial of candidate ${'b'.repeat(12)} failed: trial failed: tests/x.test.ts`, binding: `${'b'.repeat(40)}:merge-writer-trial-failed` } }), ago(100)]);
  // One waiting two hours in review.
  await set(items[4].id, { stage: 'review', stageEnteredAt: ago(120), ...timeline([attempt(180, 120, 'submitted')]) });

  const { config } = await loopConfigWithToken('flow-numbers-shown', { url, repository: 'owner/game', hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } }, token);
  const reading = (minutes: number, load: number) => ({ at: ago(minutes), load, cores: 16 });
  await writeDispatchCursor(config, { ...emptyDispatchCursor(config), lastTickAt: ago(0), leadLoad: [reading(20 * 60, 30), reading(300, 4), reading(180, 9), reading(120, 6), reading(60, 18)] });

  const flow = await measuredFlow(url, token);
  assert.equal('flow' in await api('status'), false);
  const day = flow['24h'];
  assert.deepEqual({ attempts: day.attempts, merges: day.merges, firstPassYield: day.firstPassYield }, { attempts: 4, merges: 3, firstPassYield: 0.75 });
  assert.equal(day.rework['merge trial'], 1);
  assert.deepEqual({ p90: day.stations.review.p90, oldest: day.stations.review.oldest.key }, { p90: 120, oldest: items[4].key });
  assert.deepEqual(Object.keys(flow).sort(), ['24h', '6h', '7d', 'ageSeconds', 'asOf', 'attention', 'limits', 'onboarding', 'outcomes']);
  for (const window of ['6h', '24h'] as const) assert.deepEqual({ reactiveMerges: flow[window].reactiveMerges, reactiveBySource: flow[window].reactiveBySource }, { reactiveMerges: 2, reactiveBySource: { 'diagnostic failure': 1, other: 1 } });
  assert.deepEqual(flow['6h'].leadLoad, { median: 6, peak: 18, cores: 16, samples: 4 });
  assert.deepEqual(flow['24h'].leadLoad, { median: 9, peak: 30, cores: 16, samples: 5 });

  const { root } = await gitRepo({ label: 'flow-numbers-shown-root' });
  const report = await masterStatusReport(root, config, api, async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
  assert.deepEqual(Object.keys(report.flow!).sort(), ['24h', '6h', '7d', 'costPerMerge', 'onboarding']);
  assert.equal(report.flow!['24h'].firstPassYield, 0.75);
  assert.deepEqual({ '6h': report.flow!['6h'].reactiveBySource, '24h': report.flow!['24h'].reactiveBySource }, { '6h': flow['6h'].reactiveBySource, '24h': flow['24h'].reactiveBySource });
  assert.deepEqual({ '6h': report.flow!['6h'].leadLoad, '24h': report.flow!['24h'].leadLoad }, { '6h': flow['6h'].leadLoad, '24h': flow['24h'].leadLoad });
  const lines = report.attention.filter(line => line.subject === 'review');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, `Review is slow: the slowest tenth waited 2 h over the last 24 hours. Oldest: ${items[4].key} Change 5, 2 h.`);
});
