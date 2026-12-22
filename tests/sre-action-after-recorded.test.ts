import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCycle } from '../src/daemon/cycle.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk, measuredFlow } from './helpers/api.js';
import { sreActionLine } from '../web/components/sre-actions.js';
import type { Store } from '../src/store.js';
import type { Principal } from '../src/model.js';

// GY-5078: each loop pass records the after value of every logged SRE action whose 6-hour window has
// elapsed and has none yet, read from the control plane's current flow numbers, once per action. The
// loop reads and posts through the real routes under its coordinator identity.
const owner: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const loop: Principal = { id: 'loop-a', role: 'coordinator' };
const token = (id: string) => `sre-after-${id}-${'x'.repeat(32)}`;
let url = '', store: Store;
useTestStore('sre_action_after', { repository: 'owner/project', credentials: [owner, loop].map(principal => ({ ...principal, token: token(principal.id) })) }, ctx => { url = ctx.url; store = ctx.engine.store; });

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const hour = 3_600_000;

test('unit:sre-action-after-recorded — loop passes past the 6-hour window record one after value equal to the current flow number, and the Lead line shows before, after and the change', async () => {
  // Three merges in the last six hours: the 6-hour flow reads 0.5 merges an hour.
  for (const [n, minutes] of [30, 90, 150].entries()) {
    const item = await apiOk(url, token('owner'), 'work', { body: { title: `Change ${n}`, why: 'Flow moves.', simplest: 'One line.', type: 'feature', criteria: [{ id: 'AC-1', text: 'It works', proofs: ['e2e:fixture'] }] } });
    await store.pool.query('UPDATE work_items SET document = document || $2::jsonb WHERE id = $1', [item.id, JSON.stringify({ stage: 'done', stageEnteredAt: ago(minutes),
      delivery: { mergedAt: ago(minutes), mergeSha: 'a'.repeat(40), authorizationRevision: 1 }, nextAction: null, queue: null, lease: null, actionQueue: { actions: [] }, sessions: [] })]);
  }
  const action = { setting: 'Builder concurrency', from: '2', to: '3', reason: 'Builders queue for 40 minutes', metric: 'Merges an hour', before: 8.5 };
  const logged = (await apiOk(url, token('owner'), 'sre-actions', { body: action })).actions[0];
  const loggedAt = Date.parse(logged.at);
  // An action naming no flow number is never measured and does not stop the others.
  await apiOk(url, token('owner'), 'sre-actions', { body: { ...action, metric: 'Cups of tea' } });
  const switchRow = await apiOk(url, token('owner'), 'sre-actions/switch', { body: { enabled: false } });
  assert.equal(switchRow.actions[0].kind, 'switch');

  const config = loopConfig(), state = loopState(config);
  const effects = loopEffects({ sreActions: {
    read: () => apiOk(url, token('loop-a'), 'sre-actions'),
    flow: () => measuredFlow(url, token('loop-a')),
    record: (id, after) => apiOk(url, token('loop-a'), 'sre-actions/after', { body: { action: id, after } }),
  } });
  const pass = async (at: number) => {
    const lines: string[] = [];
    await runCycle(config, state, { ...effects, snapshot: async () => ({ work: [], now: new Date(at).toISOString() }) }, () => at, undefined, line => lines.push(line));
    return lines;
  };
  const afterRows = async () => (await store.pool.query(`SELECT action, metric_after, by FROM sre_action_log WHERE kind = 'after'`)).rows;

  // Inside the window: nothing is recorded.
  await pass(loggedAt + hour);
  await pass(loggedAt + 6 * hour - 60_000);
  assert.deepEqual(await afterRows(), []);

  // Past it, over several passes: one after value, the current 6-hour flow number, by the loop.
  const current = (await measuredFlow(url, token('owner')))['6h'].mergesPerHour;
  assert.equal(current, 0.5);
  for (const at of [loggedAt + 6 * hour + 60_000, loggedAt + 7 * hour, loggedAt + 9 * hour]) assert.deepEqual((await pass(at)).filter(line => line.includes('SRE')), []);
  assert.deepEqual((await afterRows()).map(row => ({ action: Number(row.action), after: row.metric_after, by: row.by })), [{ action: logged.id, after: current, by: 'loop-a' }]);

  // The Lead page shows before, after and the change.
  const shown = (await apiOk(url, token('owner'), 'sre-actions')).actions.find((row: { id: number }) => row.id === logged.id);
  assert.equal(shown.after, 0.5);
  assert.equal(sreActionLine(shown), 'Builder concurrency 2 → 3 · Builders queue for 40 minutes · Merges an hour 8.5 → 0.5 (−8)');
});
