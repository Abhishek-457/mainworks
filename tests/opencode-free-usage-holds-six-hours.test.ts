import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { capacityWaitHint, checkAccountLive, nextLiveCheck, probeRegistryAccount, selectFleetSession, type FleetProbe } from '../src/fleet.js';
import { hostAccountCheck, hostAccountsVariable } from '../src/host-accounts.js';
import { recordObservedExhaustion } from '../src/master/environments.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { detectRuntimeExhaustion } from '../src/master/runtime-prompt.js';
import { accountIneligibility, fleetView, foldObservation, proposedRuntimes, type FleetRoleName } from '../src/model/registry.js';
import { accountStatus } from '../web/agent-status.js';
import { AccountCard } from '../web/pages/fleet.js';
import { patchEnv } from './helpers/env.js';
import { opencodeProbe } from './helpers/opencode-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5590 (re-land of GY-5571): opencode-b's free-usage notice ended six Builder attempts in 6 h
// because the account was held only 30 minutes. The notice holds it 6 hours, still read as broken,
// never as spent.
const modelId = 'zai-coding-plan/glm-5.3';
const notice = 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.';
const unusedReason = (account: string) => `${account}'s plan model ${modelId} was not used: OpenCode answered on another model`;
const brokenReason = new RegExp(`^opencode-b is broken: its live request failed \\(opencode-b's plan model zai-coding-plan/glm-5\\.3 was not used: OpenCode answered on another model\\); checked again at 2026-12-09 18:00 UTC$`);
const sixHours = 6 * 3_600_000;
const iso = (at: number) => new Date(at).toISOString();
const roles: readonly FleetRoleName[] = ['worker', 'reviewer', 'producer'];
/** A live request that passes: the answer that released the spent account after 30 minutes and relaunched Builders onto it. */
const passingSmoke = (counted: { liveChecks: number }): FleetProbe['smoke'] => async () => { counted.liveChecks++; return { ok: true, error: null, output: 'OK' }; };

test('unit:opencode-free-usage-holds-six-hours — a Builder ending on the free-usage notice holds its account 6 hours as broken; every role launches on the next account', async t => {
  const scratch = await temporaryDirectory('opencode-free-usage-hold');
  patchEnv({ [hostAccountsVariable]: join(scratch, 'host-records') }, t);
  // Three logins, each in its own home: opencode-b and pi-b spend one key, opencode-c another.
  const login = async (name: string, key: string, folder = 'opencode') => {
    const home = join(scratch, name);
    await mkdir(join(home, folder), { recursive: true, mode: 0o700 });
    await writeFile(join(home, folder, 'auth.json'), JSON.stringify({ 'zai-coding-plan': { type: 'api', key } }), { mode: 0o600 });
    return home;
  };
  const homeB = await login('opencode-b', 'shared-key'), homeC = await login('opencode-c', 'other-key'), homePi = await login('pi-b', 'shared-key', '');
  const credentialFile = join(scratch, 'coordinator.token');
  await writeFile(credentialFile, 'token', { mode: 0o600 });
  const now = Date.parse('2026-12-09T12:00:00Z');
  let clock = now;
  const counted = { liveChecks: 0 }, passing = passingSmoke(counted);
  const mem = memoryRegistry(undefined, { now: () => clock });
  mem.mutate('apply', {
    runtimes: proposedRuntimes.filter(runtime => ['opencode', 'pi'].includes(runtime.name)), models: [{ name: 'glm-5.3', id: modelId }],
    accounts: [{ name: 'opencode-b', runtime: 'opencode', model: 'glm-5.3', credential: { host: 'host', home: homeB } },
      { name: 'opencode-c', runtime: 'opencode', model: 'glm-5.3', credential: { host: 'host', home: homeC } },
      // A Pi account that resolves to the same key is held with it (GY-5124).
      { name: 'pi-b', runtime: 'pi', model: 'glm-5.3', credential: { host: 'host', home: homePi } }],
    roles: roles.map(name => ({ name, accounts: ['opencode-b', 'opencode-c'], concurrency: 4 })), reason: 'fixture',
  });
  const accountOf = (name: string) => mem.current().accounts.find(account => account.name === name)!;

  // The Builder's tail, as the loop reads it before it holds the account (src/master/dispatch.ts checkStoppedLimit).
  const signal = detectRuntimeExhaustion(`working on GY-5408\n${notice}\n`, 'opencode', now);
  assert.ok(signal, 'the Builder\'s tail reads as the account\'s notice');
  assert.equal(signal.resetsAt, iso(now + sixHours), 'the notice names no reset, so its own default is 6 hours');
  const config = { credentialFile, hostId: 'host' } as Pick<MasterConfig, 'credentialFile' | 'hostId'>;
  const hold = await recordObservedExhaustion(config, 'opencode-b', { at: iso(now), resetsAt: signal.resetsAt, reason: signal.reason, role: 'worker', profile: 'builder', work: 'GY-5408' }, now, { registry: mem.client, smoke: passing });
  assert.equal(hold.until, iso(now + sixHours), 'the notice itself holds the account 6 hours');
  assert.equal(hold.available, false);
  assert.equal(counted.liveChecks, 0, 'no live request is asked, so none can release the hold');

  const held = accountOf('opencode-b'), runtime = mem.current().runtimes.find(entry => entry.name === 'opencode')!;
  assert.equal(held.quota.state, 'broken', 'its plan model was not used: broken, never exhausted');
  assert.equal(held.quota.resetsAt, iso(now + sixHours));
  assert.equal(held.quota.reason, unusedReason('opencode-b'));
  assert.equal(nextLiveCheck(held.quota), now + sixHours, 'its next live check waits out the hold');
  assert.equal(hostAccountCheck(homeB)?.nextCheck, iso(now + sixHours), 'the host record every install shares waits out the hold too');
  const sibling = accountOf('pi-b');
  assert.equal(sibling.quota.state, 'broken', 'an account on the same key is held with it');
  assert.equal(sibling.quota.resetsAt, iso(now + sixHours));
  assert.equal(sibling.quota.reason, unusedReason('pi-b'));
  assert.equal(hostAccountCheck(homePi)?.nextCheck, iso(now + sixHours));
  assert.equal(accountOf('opencode-c').quota.state, 'unknown', 'an account on another key is not held');

  // It reads broken with the time it is checked again: never spent, held for quota or exhausted.
  const fleet = fleetView(mem.current(), now), shown = fleet.accounts.find(account => account.name === 'opencode-b')!;
  assert.equal(shown.quota, 'broken');
  assert.equal(shown.eligible, false);
  assert.equal(shown.ineligible, `opencode-b is broken: its live request failed (${unusedReason('opencode-b')}); checked again at 2026-12-09 18:00 UTC`);
  assert.equal(shown.evidence, null, 'no allowance reads as spent');
  assert.equal(accountStatus(shown, fleet, now).chip, 'unavailable');
  // A dispatch refused for want of an account waits out the hold: lead status names its time, not the 30-minute recheck.
  assert.equal(capacityWaitHint(`no eligible account for worker: ${shown.ineligible}`), 'earliest reset 2026-12-09T18:00:00.000Z');
  assert.equal(capacityWaitHint(`no eligible account for reviewer: opencode-c is broken: its live request failed (The live request failed); checked again within 30 minutes; ${shown.ineligible}`), 'earliest reset 2026-12-09T18:00:00.000Z; broken accounts are checked again within 30 minutes');
  const page = renderToStaticMarkup(createElement(AccountCard, { account: shown, now }));
  assert.match(page, /Quota: broken/);
  assert.match(page, /checked again at 2026-12-09 18:00 UTC/);
  assert.doesNotMatch(page, /exhausted|held until|limit reached|Resets: unknown/i);

  for (const at of [now + 30 * 60_000 + 1, now + sixHours - 60_000]) {
    clock = at;
    // The caretaker's `caretaker registry account probe NAME` (src/master/caretaker.ts) asks through probeRegistryAccount.
    const probed = await probeRegistryAccount(mem.current(), held, runtime, { now: () => at, smoke: passing });
    assert.equal(probed.state, 'broken', `still held at ${iso(at)}, though a live request would pass`);
    assert.equal(probed.resetsAt, iso(now + sixHours));
    assert.match(accountIneligibility(mem.current(), held, at, 'host') ?? '', brokenReason);
    for (const role of roles) {
      // The loop's own selection (src/master/environments.ts selectRegistryAccount): it observes each account, then chooses.
      const launched = await selectFleetSession(config, role, { name: 'builder' }, { registry: mem.client, now: () => at, smoke: passing, quota: false, opencodeAuth: null, opencodeModels: null, work: 'GY-5590' });
      try {
        assert.equal(launched.account.name, 'opencode-c', `${role} launches on the next account at ${iso(at)}`);
        assert.match(launched.skipped.find(skip => skip.environment === 'opencode-b')?.reason ?? '', /^opencode-b is broken: its live request failed \(opencode-b's plan model /);
      } finally { await launched.release('proof'); }
    }
    assert.equal(counted.liveChecks, 0, `no live request reached a held account at ${iso(at)}`);
  }

  // At the hold's end the next live check runs, and a pass frees the account.
  clock = now + sixHours;
  const freed = await probeRegistryAccount(mem.current(), held, runtime, { now: () => clock, smoke: passing });
  assert.equal(freed.state, 'available', 'the check after the hold runs and a pass frees it');
  assert.equal(counted.liveChecks, 1, 'one live request ran in 6 hours: the one after the hold');
  await mem.client.observe!({ host: 'host', observations: [{ account: 'opencode-b', quota: freed }] });
  const after = fleetView(mem.current(), clock).accounts.find(account => account.name === 'opencode-b')!;
  assert.equal(after.quota, 'available');
  assert.equal(after.eligible, true, 'released, it takes sessions again');
});

test('unit:opencode-free-usage-holds-six-hours — a live check answered with the free-usage notice holds the account 6 hours as broken', async () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  const { check, account, registry } = await opencodeProbe('opencode-free-usage-check', modelId, now, { at: now - 86_400_000 });
  // Any other broken check is rechecked within the interval, as before.
  const other = await check({ smoke: async () => ({ ok: false, error: `Model unavailable: ${modelId}` }) });
  assert.equal(other.state, 'broken');
  assert.equal(other.resetsAt, null);
  assert.equal(nextLiveCheck(other), now + 30 * 60_000);
  const quota = await check({ smoke: async () => ({ ok: false, error: notice }) });
  assert.equal(quota.state, 'broken');
  assert.equal(quota.reason, unusedReason('opencode-b'));
  assert.equal(quota.resetsAt, iso(now + sixHours));
  assert.equal(nextLiveCheck(quota), now + sixHours);
  // Folded into the registry, the hold outlasts the checks the loop and the caretaker make before it ends.
  foldObservation(account, quota, { actor: 'host', at: iso(now) });
  const runtime = registry.runtimes[0]!, counted = { liveChecks: 0 }, passing = passingSmoke(counted);
  for (const at of [now + 30 * 60_000, now + sixHours - 1]) {
    const again = await checkAccountLive(account, runtime, { now: () => at, smoke: passing }, modelId);
    assert.equal(again.state, 'broken', `still held at ${iso(at)}, though a live request would pass`);
    assert.equal(again.resetsAt, iso(now + sixHours));
    assert.match(accountIneligibility(registry, account, at, 'host') ?? '', brokenReason);
  }
  assert.equal(counted.liveChecks, 0, 'no live request ran inside the hold');
  // Past its hold and not yet rechecked, it is still broken and due a check within the interval.
  assert.match(accountIneligibility(registry, account, now + sixHours, 'host') ?? '', /^opencode-b is broken: .*; checked again within 30 minutes$/);
  // At the hold's end the check runs: still refused, the account is held 6 hours more from that check.
  const refusedAgain = await checkAccountLive(account, runtime, { now: () => now + sixHours, smoke: async () => ({ ok: false, error: notice }) }, modelId);
  assert.equal(refusedAgain.state, 'broken');
  assert.equal(refusedAgain.resetsAt, iso(now + 2 * sixHours));
  foldObservation(account, refusedAgain, { actor: 'host', at: iso(now + sixHours) });
  assert.equal((await checkAccountLive(account, runtime, { now: () => now + 2 * sixHours - 1, smoke: passing }, modelId)).resetsAt, iso(now + 2 * sixHours), 'the new hold is kept to its end too');
  assert.equal(counted.liveChecks, 0);
  // A pass at the hold's end frees the account.
  assert.equal((await checkAccountLive(account, runtime, { now: () => now + 2 * sixHours, smoke: passing }, modelId)).state, 'available', 'a pass after the hold frees the account');
  assert.equal(counted.liveChecks, 1);
});
