import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { detectExhaustion, providerLimit } from '../src/model/capacity.js';
import { detectRuntimeExhaustion } from '../src/master/runtime-prompt.js';
import { observedExhaustions, recordObservedExhaustion } from '../src/master/environments.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { holdRepeatedLimitAccount } from '../src/master/launch-account.js';
import { proposedRuntimes, type AgentRegistry } from '../src/model/registry.js';
import { registryDocFixture } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-3100: a claude-c session's "Usage limit reached" held opencode-c — the profile's latest
// selection — and the same notice held it again after the master set it available; a free
// model's own allowance marked an OpenCode plan spent.

test('unit:limit-notice-charged-to-session-account — a notice holds only its session\'s account, once, and a free-model notice holds its account', async () => {
  const root = await temporaryDirectory('limit-notice-session-account');
  const credentialFile = join(root, 'coordinator.token');
  await writeFile(credentialFile, 'token', { mode: 0o600 });
  const config = { credentialFile, hostId: 'host-a' } as Pick<MasterConfig, 'credentialFile' | 'hostId'>;
  const now = Date.now(), iso = (at: number) => new Date(at).toISOString();
  // Imported here so the file loads on a tree without it, failing as this test case.
  const { releasedSince } = await import('../src/master/environments.js') as unknown as Record<string, (...args: any[]) => Promise<any>>;

  // The hold stands until an operator sets the account available after it in the registry; a notice printed before that is never re-applied.
  const registry = (state: 'available' | 'exhausted', observedAt: number, source: 'operator' | 'probe' = 'operator') => registryDocFixture({ runtimes: proposedRuntimes, accounts: [{ name: 'opencode-c', runtime: 'opencode', credential: { host: 'host-a', home: null }, quota: { loggedIn: true, state, usage: [], resetsAt: null, reason: null, observedAt: iso(observedAt), observedBy: 'master', source } }] });
  const observed: unknown[] = [];
  const client = (document: AgentRegistry) => ({ document: async () => document, observe: async (request: unknown) => { observed.push(request); return document; } }) as never;
  const hold = await recordObservedExhaustion(config, 'opencode-c', { at: iso(now - 10_000), resetsAt: null, reason: 'Usage limit reached', role: 'worker', profile: 'builder', work: 'GY-2' }, now - 10_000, { registry: client(registry('exhausted', now - 10_000, 'probe')), smoke: async () => ({ ok: false, error: 'Usage limit reached' }) });
  assert.equal(observed.length, 1, 'the notice is reported to the registry');
  assert.equal(await releasedSince(config, 'opencode-c', hold.at, client(registry('available', now - 20_000))), false, 'an operator mark older than the hold does not release it');
  assert.equal(await releasedSince(config, 'opencode-c', hold.at, client(registry('available', now, 'probe'))), false, 'a probe is not an operator release');
  const released = client(registry('available', now));
  assert.equal(await releasedSince(config, 'opencode-c', hold.at, released), true, 'the notice already applied is not applied again');
  assert.equal((await observedExhaustions(config, now, released))['opencode-c'], undefined, 'the registry no longer holds it');
  assert.equal(await releasedSince(config, 'opencode-c', iso(now + 1_000), released), false, 'a notice printed after the release holds the account');

  // The repeated-limit hold reads the same notices again: after the release it places nothing.
  const exhaustion = (epoch: number, at: number) => ({ at: iso(at), role: 'worker' as const, epoch, account: 'opencode-c', profile: 'builder', reason: 'Usage limit reached', resetsAt: null,
    recordedBy: 'loop', owner: null, runtime: 'opencode', partialWork: { state: 'not-applicable' as const, detail: 'n/a' } });
  const work = { key: 'GY-2', epoch: 2, capacity: { spent: [], exhaustions: [exhaustion(1, now - 20_000), exhaustion(2, now - 10_000)] } };
  observed.length = 0;
  assert.equal(await holdRepeatedLimitAccount(config, work as any, now, { registry: released, smoke: async () => ({ ok: false, error: 'Usage limit reached' }) }), null);
  assert.equal(observed.length, 0, 'nothing is reported');
  const later = { ...work, epoch: 3, capacity: { spent: [], exhaustions: [...work.capacity.exhaustions, exhaustion(3, now + 5_000)] } };
  assert.ok(await holdRepeatedLimitAccount(config, later as any, now + 6_000, { registry: released, smoke: async () => ({ ok: false, error: 'Usage limit reached' }) }), 'a fresh notice after the release holds it again');
  assert.equal(observed.length, 1);

  // GY-3302: a free model's allowance spends the account that runs it (api-backend retried one across six items).
  const free = 'Free usage limit reached. Upgrade or subscribe to OpenCode Go to keep using this model.';
  assert.ok(detectRuntimeExhaustion(`working...\n${free}\n`, 'opencode', now));
  assert.ok(detectExhaustion(`${free}\n`, now));
  assert.ok(providerLimit(free, now));
  assert.ok(detectRuntimeExhaustion('Usage limit reached · limit resets 1pm\n', 'claude', now), 'a plan notice still holds');
});
