import { observeAccount } from '../src/fleet.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { Store } from '../src/store.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { proposedRuntimes, type AgentRegistry as Registry } from '../src/model/registry.js';
import type { Principal, Work } from '../src/model.js';
import { registryApplyFixture } from './helpers/registry-fixture.js';

// GY-3096: the hold a provider limit notice places lives in the control-plane registry, not in the
// loop process that read the notice, so a freshly started loop's next selection skips the account.
const HOST = 'loop-host';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'mainworks-cursor-2', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

let store: Store, url: string;
const ok = (principal: Principal, path: string, body?: unknown) => apiOk(url, token(principal), path, { body });

useTestStore('limit-notice-hold', { leaseSeconds: 7200, repository: 'owner/limit-notice', credentials: credentials }, ctx => { ({ store, url } = ctx); });

test('unit:limit-notice-hold-persists — a session ended on its provider limit notice marks its account exhausted in the registry with the notice and reset, and a fresh loop\'s next selection for any role skips it', async () => {
  const runtime = proposedRuntimes.find(entry => entry.name === 'claude')!;
  await ok(operator, 'agent-registry/apply', registryApplyFixture({ runtimes: [runtime], models: [{ name: 'opus', id: 'claude-opus-5' }], host: HOST,
    accounts: ['claude-c', 'claude-d'].map(name => ({ name, home: `/home/fixture/${name}` })), roles: { worker: 10, reviewer: 10 }, reason: 'Two subscriptions' }));
  const loggedIn = ['claude-c', 'claude-d'].map(account => ({ account, quota: { loggedIn: true, state: 'available' } }));
  const select = (registry: AgentRegistry, role: 'worker' | 'reviewer', work: string) =>
    registry.select(coordinator, { role, host: HOST, work, principal: worker.id, observations: loggedIn }, randomUUID()) as Promise<{ session: { id: string; account: string } | null; skipped: { account: string; reason: string }[] }>;

  const filed = await ok(operator, 'work', { why: 'w', simplest: 's', title: 'Spend an account', type: 'chore', criteria: [{ id: 'AC-1', text: 'Held', proofs: ['unit:limit-notice-hold-persists', 'e2e:create-work-item'] }] }) as Work;
  await ok(operator, `work/${filed.id}/ready`, {});
  // The loop that dispatched the attempt: the registry hands it claude-c.
  const first = (await select(new AgentRegistry(store), 'worker', filed.key)).session!;
  assert.equal(first.account, 'claude-c');
  await ok(worker, `work/${filed.id}/claim`, {});

  // The loop ends the session on its pane's limit notice; it could not name the account (the incident's null).
  const resetsAt = new Date(Date.now() + 5 * 3_600_000).toISOString(), notice = 'Usage limit reached · limit resets 1pm';
  await ok(coordinator, `work/${filed.id}/capacity`, { event: 'exhausted', role: 'worker', epoch: 1, profile: 'mainworks-cursor-2', account: null, runtime: 'claude',
    reason: `the session stopped on its provider's limit notice: ${notice}`, resetsAt, partialWork: { state: 'not-applicable', detail: 'fixture' } });

  const held = ((await ok(coordinator, 'agent-registry/document')) as Registry).accounts.find(account => account.name === 'claude-c')!.quota;
  assert.equal(held.state, 'unknown', 'a narrative requests a check, not a hold');
  assert.equal(held.resetsAt, null);
  assert.ok(held.reason?.includes(notice), held.reason ?? 'no reason');
  const document = await new AgentRegistry(store).document(coordinator);
  const checked = await observeAccount(document.accounts.find(account => account.name === 'claude-c')!, runtime,
    { quota: false, smoke: async () => ({ ok: false, error: `Usage limit reached; resets at ${resetsAt}` }) });
  await new AgentRegistry(store).observe(coordinator, { host: HOST, observations: [{ account: 'claude-c', quota: checked.quota }] }, randomUUID());
  assert.equal(checked.quota.state, 'exhausted');
  assert.equal(checked.quota.resetsAt, resetsAt);

  // The pane closed, so the session no longer counts against the account's plan.
  await ok(coordinator, `agent-registry/sessions/${first.id}/end`, { reason: 'the pane closed on its limit notice' });
  // A freshly started loop holds nothing in memory; its probes still read claude-c available. Every role skips it.
  for (const role of ['worker', 'reviewer'] as const) {
    const fresh = await select(new AgentRegistry(store), role, `GY-${role === 'worker' ? 9001 : 9002}`);
    assert.equal(fresh.session?.account, 'claude-d', `${role} selection skips the held account`);
    assert.match(fresh.skipped.find(entry => entry.account === 'claude-c')?.reason ?? '', /exhausted/);
    await ok(coordinator, `agent-registry/sessions/${fresh.session!.id}/end`, { reason: 'fixture' });
  }
});
