import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import type { Principal } from '../src/model.js';

// GY-5034: each SRE action is one append-only row with who did it, the setting, its old and new value,
// why, and the flow number it expects to move with that number before and, later, after. Only identities
// that may change settings record one; the owner's off switch, flipped only from the owner's own signed-in
// session, refuses every action while off, and each flip is itself a row.
const principals: Principal[] = [
  { id: 'owner', role: 'admin', sessionKind: 'human', displayName: 'Alex' },
  { id: 'owner-agent', role: 'admin', sessionKind: 'ai' },
  { id: 'lead', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: ['owner/project'], workItems: ['*'] } } as Principal,
  { id: 'control-plane', role: 'coordinator', sessionKind: 'ai' },
  { id: 'builder', role: 'worker', sessionKind: 'ai', runtime: 'claude' },
  { id: 'viewer', role: 'reader', sessionKind: 'human' },
];
const token = (id: string) => `sre-action-${id}-${'x'.repeat(32)}`;
let url = '', pool: any;
useTestStore('sre_action_log', { credentials: principals.map(principal => ({ ...principal, token: token(principal.id) })) }, context => { url = context.url; pool = context.engine.store.pool; });

const action = { setting: 'Builder concurrency', from: '2', to: '3', reason: 'Builders queue for 40 minutes', metric: 'Merges an hour', before: 8.5 };
const read = (who = 'viewer') => apiOk(url, token(who), 'sre-actions');

test('unit:sre-action-log — an SRE action is recorded append-only with who, what, why and the number before and after; others are refused; the owner\'s off switch stops it and each flip is recorded', async () => {
  // Empty: on, nothing recorded.
  assert.deepEqual(await read(), { enabled: true, actions: [] });

  // Only identities that may change settings record an action.
  for (const who of ['builder', 'viewer', 'lead']) assert.equal((await api(url, token(who), 'sre-actions', { body: action })).status, 403, who);
  assert.equal((await api(url, token('builder'), 'sre-actions', { body: action })).body.error, 'Only the owner or the control plane records an SRE action');
  assert.deepEqual((await read()).actions, []);

  // The control plane records one; it reads back whole, with no after value yet.
  const recorded = await apiOk(url, token('control-plane'), 'sre-actions', { body: action });
  const [first] = recorded.actions;
  assert.equal(recorded.actions.length, 1);
  assert.deepEqual({ ...first, id: undefined, at: undefined }, { id: undefined, at: undefined, kind: 'action', by: 'control-plane', ...action, after: null });
  assert.ok(Date.parse(first.at) > 0);

  // Later its after value; only once, and only for an action.
  assert.equal((await api(url, token('builder'), 'sre-actions/after', { body: { action: first.id, after: 9.5 } })).status, 403);
  const measured = await apiOk(url, token('control-plane'), 'sre-actions/after', { body: { action: first.id, after: 9.5 } });
  assert.equal(measured.actions[0].after, 9.5);
  assert.equal((await api(url, token('control-plane'), 'sre-actions/after', { body: { action: first.id, after: 10 } })).body.error, 'That action already has its after value');
  assert.equal((await read()).actions[0].after, 9.5);

  // Append-only: the database refuses changing or removing a row.
  await assert.rejects(pool.query('UPDATE sre_action_log SET reason = $1', ['rewritten']), /append-only/);
  await assert.rejects(pool.query('DELETE FROM sre_action_log'), /append-only/);

  // Newest first.
  await apiOk(url, token('owner'), 'sre-actions', { body: { ...action, setting: 'Reviewer concurrency', from: '1', to: '2', metric: 'Approval to live (minutes)', before: 42 } });
  assert.deepEqual((await read()).actions.map((row: any) => row.setting), ['Reviewer concurrency', 'Builder concurrency']);

  // Only the owner's own signed-in session flips the switch: not an agent, not an admin token without a person.
  for (const who of ['lead', 'control-plane', 'builder', 'viewer', 'owner-agent']) assert.equal((await api(url, token(who), 'sre-actions/switch', { body: { enabled: false } })).status, 403, who);
  assert.equal((await api(url, token('owner-agent'), 'sre-actions/switch', { body: { enabled: false } })).body.error, 'Only the owner turns SRE actions on or off, signed in on the dashboard');
  assert.equal((await read()).enabled, true);

  // Off: the flip is recorded, and no action is recorded while off.
  const off = await apiOk(url, token('owner'), 'sre-actions/switch', { body: { enabled: false } });
  assert.equal(off.enabled, false);
  assert.deepEqual({ ...off.actions[0], id: undefined, at: undefined }, { id: undefined, at: undefined, kind: 'switch', by: 'owner', setting: 'SRE actions', from: 'on', to: 'off', reason: 'Turned off by the owner', metric: null, before: null, after: null });
  for (const who of ['control-plane', 'owner']) {
    const refused = await api(url, token(who), 'sre-actions', { body: action });
    assert.equal(refused.status, 409, who);
    assert.equal(refused.body.error, 'SRE actions are off: the owner turns them on in Settings › More');
  }
  assert.equal((await read()).actions.filter((row: any) => row.kind === 'action').length, 2);

  // On again: recorded, and actions record again.
  const on = await apiOk(url, token('owner'), 'sre-actions/switch', { body: { enabled: true } });
  assert.equal(on.enabled, true);
  assert.deepEqual([on.actions[0].kind, on.actions[0].from, on.actions[0].to], ['switch', 'off', 'on']);
  const again = await apiOk(url, token('control-plane'), 'sre-actions', { body: action });
  assert.deepEqual(again.actions.map((row: any) => `${row.kind} ${row.to}`), ['action 3', 'switch on', 'switch off', 'action 2', 'action 3']);
});
