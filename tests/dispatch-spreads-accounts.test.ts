import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import type { Store } from '../src/store.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { NoHealthyAccountError, selectAccount } from '../src/master/environments.js';
import { capacityRefusal, type FleetClient } from '../src/fleet.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';

const actor = { id: 'executor', role: 'coordinator' as const };
const hostId = 'dispatch-spread-host';
let store: Store, registry: AgentRegistry, root: string;

useTestStore('dispatch-spreads-accounts', {}, async ctx => {
  root = await temporaryDirectory('dispatch-spreads-accounts');
  store = ctx.store;
  registry = new AgentRegistry(store);
});

const client = (): FleetClient => ({
  document: () => registry.document(actor),
  select: request => registry.select(actor, request, randomUUID()) as ReturnType<FleetClient['select']>,
  end: async (id, reason) => { await registry.endSession(actor, id, { reason }, randomUUID()); },
  observe: request => registry.observe(actor, request, randomUUID()),
});

async function executor(label: string) {
  return (await loopConfigWithToken(label, { url: 'https://unused.example', hostId, cliPath: join(root, 'mainworks.mjs'), masterAgentName: 'master', githubAppId: undefined }, 'fixture-token')).config;
}

const runtimes = proposedRuntimes.filter(runtime => ['claude', 'codex', 'cursor', 'opencode'].includes(runtime.name));
const models = [
  { name: 'opus', id: 'claude-opus-5', provider: 'anthropic' },
  { name: 'gpt', id: 'gpt-5.2-codex', provider: 'openai' },
  { name: 'cursor-model', id: 'cursor-auto', provider: 'cursor' },
  { name: 'glm', id: 'zai/glm-5', provider: 'zai' },
];

test('integration:dispatch-spreads-accounts — four worker accounts at limit 2 spread 8 items evenly (2 each), a 9th waits, and reservations skip accounts not in the role, exhausted, or at their limit', async () => {
  const config = await executor('spread');
  const fleet = client();

  // Four eligible worker accounts (preference order: claude-a, claude-c, codex, cursor) at limit 2,
  // plus opencode-b registered on the host but NOT in the worker role.
  await registry.mutate(actor, 'apply', {
    runtimes,
    models,
    accounts: [
      { name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: hostId, home: null } },
      { name: 'claude-c', runtime: 'claude', model: 'opus', credential: { host: hostId, home: null } },
      { name: 'codex', runtime: 'codex', model: 'gpt', credential: { host: hostId, home: null } },
      { name: 'cursor', runtime: 'cursor', model: 'cursor-model', credential: { host: hostId, home: null } },
      { name: 'opencode-b', runtime: 'opencode', model: 'glm', credential: { host: hostId, home: null } },
    ],
    roles: [{ name: 'worker', accounts: ['claude-a', 'claude-c', 'codex', 'cursor'], concurrency: 2 }],
    reason: 'four eligible worker accounts at limit 2',
  }, randomUUID());

  const selections: Awaited<ReturnType<typeof selectAccount>>[] = [];
  for (let i = 1; i <= 8; i++) {
    const chosen = await selectAccount(config, 'worker', { name: `worker-${i}`, principal: `worker-${i}` }, { registry: fleet, work: `GY-900${i}`, quota: false });
    selections.push(chosen);
  }

  // Ties break by role preference: first 4 land 1 each, next 4 land 1 more each.
  assert.deepEqual(
    selections.map(entry => entry.account?.name),
    ['claude-a', 'claude-c', 'codex', 'cursor', 'claude-a', 'claude-c', 'codex', 'cursor'],
    'each launch picks the eligible account with the fewest live sessions, breaking ties by role preference',
  );

  const counts = new Map<string, number>();
  for (const entry of selections) {
    const name = entry.account!.name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  assert.deepEqual(Object.fromEntries(counts), { 'claude-a': 2, 'claude-c': 2, codex: 2, cursor: 2 });

  // Ninth item must wait: all four worker accounts are at limit 2, and opencode-b is not in the role.
  await assert.rejects(
    selectAccount(config, 'worker', { name: 'worker-9', principal: 'worker-9' }, { registry: fleet, work: 'GY-9009', quota: false }),
    (error: unknown) => error instanceof NoHealthyAccountError && !!capacityRefusal(error),
  );

  // Inverse action: ending one session on codex frees its slot so the 9th item immediately lands on codex.
  const codexSelection = selections.find(entry => entry.account?.name === 'codex')!;
  await codexSelection.release!('completed');
  const ninth = await selectAccount(config, 'worker', { name: 'worker-9', principal: 'worker-9' }, { registry: fleet, work: 'GY-9009', quota: false });
  assert.equal(ninth.account?.name, 'codex', 'freed slot takes the waiting item');

  // Release all sessions before testing per-account maxSessions, exhaustion, and non-role skips.
  await ninth.release!('cleanup');
  for (const entry of selections) {
    if (entry !== codexSelection) await entry.release!('cleanup');
  }

  // Case 2: maxSessions lower than role limit (claude-a: 1 < 2), exhausted worker account (claude-c),
  // and opencode-b NOT in the worker role, exhausted, and with maxSessions: 3.
  await registry.mutate(actor, 'account.set', {
    account: { name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: hostId, home: null }, enabled: true, maxSessions: 1 },
    reason: 'cap claude-a at 1 session (lower than worker limit 2)',
  }, randomUUID());
  const futureReset = new Date(Date.now() + 3_600_000).toISOString();
  await registry.mutate(actor, 'account.quota', {
    name: 'claude-c',
    quota: { loggedIn: true, state: 'exhausted', usage: [], resetsAt: futureReset, reason: '429 rate limit' },
    reason: 'operator marked claude-c exhausted',
  }, randomUUID());

  // Rework continuation targeting an account removed from the worker role must be refused, not reserved.
  await assert.rejects(
    selectAccount(config, 'worker', { name: 'worker-rework', principal: 'worker-rework' }, { registry: fleet, work: 'GY-9099', only: 'opencode-b', quota: false }),
    (error: unknown) => error instanceof NoHealthyAccountError,
    'account removed from worker role must never be reserved via only',
  );

  // Mark opencode-b exhausted as well so failover also skips it.
  await registry.mutate(actor, 'account.quota', {
    name: 'opencode-b',
    quota: { loggedIn: true, state: 'exhausted', usage: [], resetsAt: futureReset, reason: '429 rate limit' },
    reason: 'operator marked opencode-b exhausted',
  }, randomUUID());

  const exhaustedSmoke = async (account: { name: string }) =>
    account.name === 'claude-c' || account.name === 'opencode-b'
      ? { ok: false, error: `Usage limit reached: 429 rate limit; resets at ${futureReset}` }
      : { ok: true, error: null };

  // Available capacity is now: claude-a (maxSessions 1), codex (role limit 2), cursor (role limit 2) = 5 total.
  // claude-c is exhausted (0), and opencode-b is not in the worker role and exhausted (0).
  const capped: Awaited<ReturnType<typeof selectAccount>>[] = [];
  for (let i = 1; i <= 5; i++) {
    const chosen = await selectAccount(
      config,
      'worker',
      { name: `capped-${i}`, principal: `capped-${i}` },
      { registry: fleet, work: `GY-910${i}`, quota: false, smoke: exhaustedSmoke },
    );
    capped.push(chosen);
  }
  assert.deepEqual(
    capped.map(entry => entry.account?.name),
    ['claude-a', 'codex', 'cursor', 'codex', 'cursor'],
    'skips exhausted claude-c, respects claude-a maxSessions 1, and spreads remaining sessions across codex and cursor',
  );

  // A 6th item must wait even though roleLimit (4 * 2 = 8) > 5 live:
  // claude-a is at maxSessions (1/1), codex and cursor are at worker limit (2/2), claude-c and opencode-b are exhausted.
  await assert.rejects(
    selectAccount(config, 'worker', { name: 'capped-6', principal: 'capped-6' }, { registry: fleet, work: 'GY-9106', quota: false, smoke: exhaustedSmoke }),
    (error: unknown) => error instanceof NoHealthyAccountError,
    'sixth item waits instead of overflowing into exhausted opencode-b or exceeding per-account limits',
  );

  for (const entry of capped) await entry.release!('cleanup');
});
