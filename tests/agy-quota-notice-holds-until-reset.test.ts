import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkAccountLive, accountCheckIntervalMs, fleetRoleHealth, nextLiveCheck, selectFleetSession, type FleetProbe } from '../src/fleet.js';
import { parseProbeFailure } from '../src/model/account-quota.js';
import { parseResetTime, providerLimit } from '../src/model/capacity.js';
import { detectRuntimeExhaustion } from '../src/master/runtime-prompt.js';
import { proposedRuntimes } from '../src/model/registry.js';
import { registryDocFixture, memoryRegistry } from './helpers/registry-fixture.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { smokeRegistryAccount } from '../src/runner/roles.js';

// GY-5450: on 2026-12-08 agy's quota ran out for 101 hours. Its print-mode check answered with agy
// 1.5.12's error envelope, whose sentence sits in `short_error`; the live check read no sentence out
// of it, recorded the label `AGY_ERROR` and marked the account broken — so lead status said "broken"
// and hid that the account was simply out of quota until 12-12.

/** The live check's output on 2026-12-08, as agy 1.5.12's print mode writes it to stderr before exiting 3. */
const agyQuotaEnvelope = 'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 101h10m44s.","status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":false}';
/** The provider's sentence inside it: what agy's smoke test lifts out of wherever agy prints it (GY-5452). */
const agySentence = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 101h10m44s.';
/** The envelope's whole `short_error`: the status agy names ahead of its sentence. */
const agyNotice = `RESOURCE_EXHAUSTED (code 429): ${agySentence}`;
/** The fixed clock the check runs on (GY-1694): 2026-12-08T03:00:00Z as a millisecond epoch. The notice's wait ends at 2026-12-12T08:10:44Z. */
const checkedAt = Date.parse('2026-12-08T03:00:00Z');
const resetsAt = new Date(checkedAt + (101 * 3_600 + 10 * 60 + 44) * 1_000).toISOString();
const host = 'agy-host';

const agyRuntime = () => structuredClone(proposedRuntimes.find(entry => entry.name === 'agy') ?? {
  name: 'agy', description: 'Antigravity CLI',
  launch: { kind: 'agy', args: [], environment: {}, homeVariable: 'AGY_CONFIG_DIR', modelFlag: '--model', login: null, loginFile: null },
});
/** An agy account's login home on this host. */
async function agyHome() {
  const home = await temporaryDirectory('agy-quota-home');
  await writeFile(join(home, 'antigravity-oauth-token'), 'oauth-token-fixture', { mode: 0o600 });
  return home;
}
/**
 * A stand-in agy. Its print mode answers a spent account with `envelope` on stderr, between the
 * file-watcher log lines the real one writes, and exits 3; otherwise it answers `OK` and exits 0.
 */
function writeStubAgy(bin: string, name: string, envelope: string | null) {
  const file = join(bin, `${name}.cjs`);
  writeFileSync(file, `#!/usr/bin/env node
const log = () => console.error('E1125 03:48:00.000001 111 file_watcher.go:194] skipping empty or temporary file /tmp/scratch/file-watcher');
log();
if (${JSON.stringify(envelope)} === null) { console.log('OK'); process.exit(0); }
console.error(${JSON.stringify(envelope)});
log();
process.exit(3);
`);
  chmodSync(file, 0o755);
  return file;
}
/** An in-memory control-plane registry holding one agy account on `home` in the worker role; it folds what it observes as the control plane does. */
function agyRegistry(home: string, clock: () => number) {
  const mem = memoryRegistry(undefined, { now: clock, actor: host });
  mem.mutate('apply', {
    runtimes: [agyRuntime()], models: [{ name: 'agy-default', id: 'gemini-3-pro' }],
    accounts: [{ name: 'agy', runtime: 'agy', model: 'agy-default', credential: { host, home } }],
    roles: [{ name: 'worker', accounts: ['agy'], concurrency: 1 }], reason: 'GY-5450 fixture',
  });
  return mem;
}
/** A registry document with one agy account per home; each `output` is handed to the live check's probe seam as agy's failed answer. */
async function checkedThroughTheSeam(label: string, outputs: string[]) {
  process.env[hostAccountsVariable] = await temporaryDirectory(label);
  const homes = await Promise.all(outputs.map(() => agyHome()));
  const registry = registryDocFixture({ runtimes: [agyRuntime()], models: [{ name: 'agy-default', id: 'gemini-3-pro' }],
    accounts: homes.map((home, index) => ({ name: `agy-${index}`, runtime: 'agy', model: 'agy-default', credential: { host, home } })),
    roles: [{ name: 'worker', accounts: homes.map((_, index) => `agy-${index}`), concurrency: 1 }], reason: 'GY-5450 fixture', at: new Date(checkedAt - 60_000).toISOString() });
  const results = [];
  for (const [index, output] of outputs.entries()) results.push(await checkAccountLive(registry.accounts[index]!, registry.runtimes[0]!, { now: () => checkedAt, smoke: async () => ({ ok: false, error: output }) }, 'gemini-3-pro'));
  return results;
}

test('unit:agy-quota-notice-holds-until-reset — agy\'s RESOURCE_EXHAUSTED envelope is a limit notice: the live check records the account quota exhausted until the check time plus 101h10m44s, quoting the notice, and the fleet\'s next selection refuses it until then', async () => {
  process.env[hostAccountsVariable] = await temporaryDirectory('agy-quota-host-accounts');
  let clock = checkedAt;
  const home = await agyHome(), bin = await temporaryDirectory('agy-quota-bin');
  const { client, current } = agyRegistry(home, () => clock);
  const config = loopConfig({ hostId: host, repository: 'owner/gy-5450' });
  const quota = () => current().accounts.find(account => account.name === 'agy')!.quota;
  // The scheduled check's own path: agy's print-mode answer on stderr, read by its smoke test, through the probe seam.
  const spent = writeStubAgy(bin, 'agy-spent', agyQuotaEnvelope);
  let probes = 0;
  const smoke = (command: string): FleetProbe['smoke'] => target => { probes++; return smokeRegistryAccount(target, { command, timeoutMs: 10_000 }); };
  const probe: FleetProbe = { registry: client, now: () => clock, quota: false, cacheMs: 0, logins: async () => [], smoke: smoke(spent) };
  const roleHealth = async () => { const health = await fleetRoleHealth(config, 'worker', probe); assert.ok(health, 'the worker role is configured in the registry'); return health; };
  const health = await roleHealth();
  assert.equal(probes, 1, 'the check asked agy once');
  assert.equal(quota().state, 'exhausted', `the registry holds the account, rather than marking it broken: ${JSON.stringify(quota())}`);
  assert.equal(quota().resetsAt, resetsAt, 'held until the check time plus the notice\'s 101h10m44s');
  assert.equal(quota().reason, agySentence, 'the reason is the notice agy wrote');
  assert.equal(quota().loggedIn, true, 'a spent account is still signed in');
  assert.deepEqual(health.accounts, [{ environment: 'agy', healthy: false, reason: `agy quota is exhausted until ${resetsAt} (${agySentence})`, quota: 'exhausted', resetsAt }], 'the role names the account spent until its reset');
  assert.equal(health.available, false);
  // The fleet's next selection refuses the held account, naming when it is back, and asks agy nothing more.
  await assert.rejects(selectFleetSession(config, 'worker', { name: 'builder' }, probe), new RegExp(`No healthy agent account for worker profile builder: .*agy quota is exhausted until ${resetsAt}`));
  assert.equal(probes, 1, 'a fresh check stands');
  // Half an hour later, when any held account is asked again, agy says the same and the hold is recorded afresh from that check's clock.
  clock = checkedAt + accountCheckIntervalMs + 1;
  const again = await roleHealth();
  assert.equal(probes, 2, 'the account is asked again within the interval, as every held account is');
  assert.equal(quota().state, 'exhausted', `the account stays held: ${JSON.stringify(quota())}`);
  assert.equal(quota().resetsAt, new Date(clock + (101 * 3_600 + 10 * 60 + 44) * 1_000).toISOString(), 'the reset is the notice\'s wait from the check that read it');
  assert.equal(again.accounts[0]!.healthy, false);
  // Once the reset has passed, a passing answer frees the account.
  clock = Date.parse(quota().resetsAt!) + 60_000;
  probe.smoke = smoke(writeStubAgy(bin, 'agy-rested', null));
  const freed = await roleHealth();
  assert.equal(probes, 3);
  assert.equal(quota().state, 'available', `a passing check after the reset frees the account: ${JSON.stringify(quota())}`);
  assert.equal(freed.accounts[0]!.healthy, true);
});

test('unit:agy-quota-notice-holds-until-reset — the envelope itself, handed to the probe seam, is read the same: its sentence is the reason and the wait it names is the reset', async () => {
  process.env[hostAccountsVariable] = await temporaryDirectory('agy-envelope-host-accounts');
  const home = await agyHome();
  const { client, current } = agyRegistry(home, () => checkedAt);
  // The probe's failure, read on its own: the envelope's sentence, and the wait it names from the check's clock.
  assert.deepEqual(parseProbeFailure(agyQuotaEnvelope, checkedAt), { reason: agyNotice, resetsAt, apiError: null });
  // Through the scheduled check and its registry write.
  const probe: FleetProbe = { registry: client, now: () => checkedAt, quota: false, cacheMs: 0, logins: async () => [], smoke: async () => ({ ok: false, error: agyQuotaEnvelope }) };
  const health = await fleetRoleHealth(loopConfig({ hostId: host, repository: 'owner/gy-5450' }), 'worker', probe);
  assert.ok(health, 'the worker role is configured in the registry');
  const quota = current().accounts.find(account => account.name === 'agy')!.quota;
  assert.equal(quota.state, 'exhausted', `the registry holds the account, rather than marking it broken: ${JSON.stringify(quota)}`);
  assert.equal(quota.resetsAt, resetsAt, 'held until the check time plus the notice\'s 101h10m44s');
  assert.equal(quota.reason, agyNotice, 'the reason is the notice agy wrote, its status and all');
  assert.equal(health.accounts[0]!.healthy, false);
  // A wait reads the same compact or spaced, and a word that merely starts like a unit is no wait.
  assert.equal(parseResetTime('Resets in 101h10m44s.', checkedAt), resetsAt);
  assert.equal(parseResetTime('Resets in 101h 10m 44s.', checkedAt), resetsAt);
  assert.equal(parseResetTime('Your plan renews in 3months.', checkedAt), null);
  // The headless run's error parser, the probe's sibling, reads the same compact wait.
  assert.equal(providerLimit('Error: 429: Quota exceeded. Resets in 2h30m.', checkedAt)?.resetsAt, new Date(checkedAt + (2 * 3_600 + 30 * 60) * 1_000).toISOString());
  // The status is a notice in agy's envelope alone: a session's own prose about it is still work.
  for (const prose of ['RESOURCE_EXHAUSTED is now read as a limit notice; the probe parser and its tests are updated.', 'Done: handled the RESOURCE_EXHAUSTED (code 429) envelope in the probe parser.'])
    assert.equal(detectRuntimeExhaustion(`● Update(src/model/account-quota.ts)\n  ⎿ ${prose}\n`, 'agy', checkedAt), null, prose);
});

test('unit:agy-quota-notice-holds-until-reset — a spent account whose sentence agy\'s smoke test does not recognise is held all the same: the envelope\'s status is the limit, and its wait the reset', async () => {
  process.env[hostAccountsVariable] = await temporaryDirectory('agy-weekly-host-accounts');
  const home = await agyHome(), bin = await temporaryDirectory('agy-weekly-bin');
  const registry = registryDocFixture({ runtimes: [agyRuntime()], models: [{ name: 'agy-default', id: 'gemini-3-pro' }],
    accounts: [{ name: 'agy', runtime: 'agy', model: 'agy-default', credential: { host, home } }], roles: [{ name: 'worker', accounts: ['agy'], concurrency: 1 }],
    reason: 'GY-5450 fixture', at: new Date(checkedAt - 60_000).toISOString() });
  const notice = 'RESOURCE_EXHAUSTED (code 429): Weekly quota reached. Resets in 2d5h.';
  const weekly = writeStubAgy(bin, 'agy-weekly', `AGY_ERROR: {"short_error":"${notice}","status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":false}`);
  const quota = await checkAccountLive(registry.accounts[0]!, registry.runtimes[0]!, { now: () => checkedAt, smoke: target => smokeRegistryAccount(target, { command: weekly, timeoutMs: 10_000 }) }, 'gemini-3-pro');
  assert.equal(quota.state, 'exhausted', `the status alone makes it a limit: ${JSON.stringify(quota)}`);
  assert.equal(quota.resetsAt, new Date(checkedAt + (2 * 86_400 + 5 * 3_600) * 1_000).toISOString(), 'held until the check time plus 2d5h');
  assert.equal(quota.reason, notice, 'the reason quotes the notice');
});

test('unit:agy-quota-notice-holds-until-reset — an AGY_ERROR that is not a limit notice still marks the account broken, asked again within 30 minutes', async () => {
  process.env[hostAccountsVariable] = await temporaryDirectory('agy-failing-host-accounts');
  const home = await agyHome(), bin = await temporaryDirectory('agy-failing-bin');
  const registry = registryDocFixture({ runtimes: [agyRuntime()], models: [{ name: 'agy-default', id: 'gemini-3-pro' }],
    accounts: [{ name: 'agy', runtime: 'agy', model: 'agy-default', credential: { host, home } }],
    roles: [{ name: 'worker', accounts: ['agy'], concurrency: 1 }], reason: 'GY-5450 fixture', at: new Date(checkedAt - 60_000).toISOString() });
  const sentence = 'UNAVAILABLE (code 503): The model is overloaded. Try again later.';
  const failing = writeStubAgy(bin, 'agy-unavailable', `AGY_ERROR: {"short_error":"${sentence}","status":"UNAVAILABLE","error_code":503,"retryable":true}`);
  const quota = await checkAccountLive(registry.accounts[0]!, registry.runtimes[0]!, { now: () => checkedAt, smoke: target => smokeRegistryAccount(target, { command: failing, timeoutMs: 10_000 }) }, 'gemini-3-pro');
  assert.equal(quota.state, 'broken', `any other status is still a broken account: ${JSON.stringify(quota)}`);
  assert.equal(quota.resetsAt, null, 'a broken account is held to no reset');
  assert.equal(quota.reason, sentence, 'the reason is what agy said');
  assert.equal(nextLiveCheck(quota), checkedAt + accountCheckIntervalMs, 'a broken account is asked again within the 30-minute interval');
});

test('unit:agy-quota-notice-holds-until-reset — a limit notice that names no reset is held for the check interval, an envelope with no sentence is read as before, and a login refusal inside it reads as its bare sentence', async () => {
  const sentence = 'UNAUTHENTICATED (code 401): Authentication required. Please log in first.';
  const refusal = 'Authentication required. Please log in first.';
  const [unnamed, silent, wrapped, bare] = await checkedThroughTheSeam('agy-unnamed-host-accounts', [
    // A spent account whose notice states no wait is a limit still: held for the check interval, its reset unknown.
    'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits.","status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":false}',
    // An envelope carrying no sentence is read as it was before: the label, and a broken account.
    'AGY_ERROR: {"status":"INTERNAL","error_code":500,"retryable":true}',
    // agy 1.5.12 wrapped every print-mode failure in the envelope: a login refusal inside it reads as its bare sentence always has.
    `AGY_ERROR: {"short_error":"${sentence}","status":"UNAUTHENTICATED","error_code":401,"retryable":false}`,
    refusal,
  ]);
  assert.equal(unnamed.state, 'exhausted', `a limit with no stated reset is never a broken account: ${JSON.stringify(unnamed)}`);
  assert.equal(unnamed.resetsAt, new Date(checkedAt + accountCheckIntervalMs).toISOString(), 'held for the check interval');
  assert.equal(unnamed.session, 'guessed');
  assert.deepEqual(parseProbeFailure('AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":false}', checkedAt), { reason: 'AGY_ERROR', resetsAt: null, apiError: null });
  assert.equal(silent.state, 'broken', `an envelope with no sentence is a broken account: ${JSON.stringify(silent)}`);
  assert.equal(silent.reason, 'AGY_ERROR');
  assert.deepEqual([wrapped.loggedIn, wrapped.state, wrapped.reason], [false, 'broken', sentence], `the wrapped refusal: ${JSON.stringify(wrapped)}`);
  assert.deepEqual([bare.loggedIn, bare.state], [wrapped.loggedIn, wrapped.state], 'signed out and broken, as the bare sentence reads');
});
