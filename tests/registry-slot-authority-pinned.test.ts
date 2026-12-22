import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { recordObservedExhaustion, selectAccount } from '../src/master/environments.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import type { FleetClient } from '../src/fleet.js';
import { claudeAccountsWithOwnHomes } from './helpers/registry-slot-fixture.js';
import { opensDashboard } from './helpers/run-tests.js';

// GY-3674: tests/registry-slot-authority.test.ts runs the dashboard E2E cases through the e2e
// runner against dist/. A remote shard's fresh checkout has no dist/, so the runner must build the
// dashboard for it, or the sign-in page never appears and work-item-detail times out.
const repo = new URL('..', import.meta.url).pathname;

test('unit:registry-slot-authority-pinned — a test file that runs E2E cases gets the dashboard built on a fresh shard checkout', () => {
  assert.equal(opensDashboard(repo, ['tests/registry-slot-authority.test.ts']), true);
});

// GY-5128: the slot-authority fixture's two home-less accounts were one login (GY-5004), so a limit on
// one held both. Accounts at their own homes are separate logins; accounts sharing a home are one.
const actor = { id: 'executor', role: 'coordinator' as const }, hostId = 'registry-pinned-host';
let registry: AgentRegistry, root: string;
useTestStore('registry-slot-authority-pinned', {}, async ctx => {
  root = await temporaryDirectory('registry-slot-authority-pinned');
  registry = new AgentRegistry(ctx.store);
  // account-c signs in at account-a's home, so it is account-a's login; account-b has its own.
  const accounts = await claudeAccountsWithOwnHomes(root, hostId, ['account-a', 'account-c', 'account-b'], name => join(root, name === 'account-c' ? 'account-a' : name));
  await registry.mutate(actor, 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'), models: [{ name: 'opus', id: 'opus' }],
    accounts, roles: [{ name: 'worker', accounts: ['account-a', 'account-c', 'account-b'], concurrency: 1 }], reason: 'pinned',
  }, randomUUID());
});
const client = (): FleetClient => ({
  document: () => registry.document(actor),
  select: request => registry.select(actor, request, randomUUID()) as ReturnType<FleetClient['select']>,
  end: async (id, reason) => { await registry.endSession(actor, id, { reason }, randomUUID()); },
  observe: request => registry.observe(actor, request, randomUUID()),
});

test('unit:registry-slot-authority-pinned — a limit on one login home holds its accounts and leaves another home selectable', async () => {
  const config = (await loopConfigWithToken('pinned', { url: 'https://unused.example', hostId, cliPath: join(root, 'mainworks.mjs'), masterAgentName: 'master', githubAppId: undefined }, 'fixture-token')).config;
  const until = new Date(Date.now() + 3_600_000).toISOString();
  await recordObservedExhaustion(config, 'account-a', { at: new Date().toISOString(), resetsAt: until,
    reason: 'provider session limit', role: 'worker', profile: 'worker', work: 'GY-6' }, Date.now(), { registry: client(), smoke: async () => ({ ok: false, error: `Usage limit reached; resets at ${until}` }) });
  const selected = await selectAccount(config, 'worker', { name: 'worker', principal: 'worker' }, { registry: client(), quota: false, work: 'GY-7' });
  assert.equal(selected.account?.name, 'account-b');
  assert.match(selected.skipped.map(skip => `${skip.environment}: ${skip.reason}`).join('\n'), /account-c: .*exhausted/);
  await selected.release!('test session finished');
});
