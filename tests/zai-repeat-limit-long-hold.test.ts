import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import type { Principal } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { apiOk } from './helpers/api.js';
import { registryApplyFixture } from './helpers/registry-fixture.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { detectHeadlessExhaustion } from '../src/master/runtime-prompt.js';
import { recordObservedExhaustion, selectAccount } from '../src/master/environments.js';
import { limitSignalReset, zaiRateLimitEnvelope, zaiRateLimitHoldMs, zaiRateLimitRepeatHoldMs, zaiRateLimitRepeatWindowMs } from '../src/model/capacity.js';
import { fleetView, type AgentRegistry, type FleetAccount } from '../src/model/registry.js';
import { accountAllowances } from '../src/cli/master-status.js';
import type { WorkerProfile } from '../src/master/profiles.js';

// GY-5606: pi-b's 1302 ended GY-5592 and GY-5594 in six hours. Z.AI's 429 names no reset, so the account was held
// 15 minutes (GY-2943); a passing one-word live check then freed it, the next Builder was launched on it and stopped
// on the same 1302, which ended another attempt. A 1302 that comes back within an hour of the last 1302 hold ending
// now holds the account 5 hours, from a session's notice or a live request alike, and lead status says so.

/** The pane the incidents ended on: the provider's envelope, as pi prints it behind its own `Error: 429:` label. */
const envelope = '{"code":"1302","message":"Rate limit reached for requests"}';
const pane = `● Reading GY-5592 before editing.
  ⎿ Read 40 lines

Error: 429: ${envelope}
Retry failed after 3 attempts: 429 …
`;
/** What pi's live check reports of the same answer: the status and the envelope, no label. */
const liveError = `429: ${envelope}`;

const repository = 'owner/zai-repeat-hold', HOST = 'machine-a';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const credentials = [operator, coordinator].map(principal => ({ ...principal, token: `zai-repeat-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

const minute = 60_000, hour = 3_600_000;
const iso = (at: number) => new Date(at).toISOString();
/** `at 09:20` the same day, else `Thu 10 Dec 06:00`: how lead status writes a reset (GY-3499). */
const back = (at: number, now: number) => iso(at).slice(0, 10) === iso(now).slice(0, 10) ? `at ${iso(at).slice(11, 16)}` : `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(at).getUTCDay()]} ${new Date(at).getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][new Date(at).getUTCMonth()]} ${iso(at).slice(11, 16)}`;

let url: string, root: string;
useTestStore('zai-repeat-limit-long-hold', { leaseSeconds: 300, repository, credentials }, async ctx => {
  url = ctx.url;
  root = await temporaryDirectory('zai-repeat-hold');
  process.env[hostAccountsVariable] = await temporaryDirectory('host-records', root);
});

test('unit:zai-repeat-limit-long-hold — a 1302 holds a Z.AI account 15 minutes; one that returns within an hour of that hold ending holds it 5 hours, and the lead status account line says so', async () => {
  const now = Date.now();
  // The rule alone (src/model/capacity.ts): the envelope's 15 minutes, kept; a repeat within the hour, 5 hours.
  assert.equal(limitSignalReset(envelope, null, now), iso(now + zaiRateLimitHoldMs), 'a first 1302 is held 15 minutes');
  assert.equal(limitSignalReset(envelope, null, now, { reason: envelope, resetsAt: iso(now - 30 * minute) }), iso(now + zaiRateLimitRepeatHoldMs), 'a 1302 half an hour after the last hold ended is held 5 hours');
  assert.equal(limitSignalReset(envelope, null, now, { reason: envelope, resetsAt: iso(now - zaiRateLimitRepeatWindowMs + 1) }), iso(now + zaiRateLimitRepeatHoldMs), 'the hour is measured from the hold\'s end');
  assert.equal(limitSignalReset(envelope, null, now, { reason: envelope, resetsAt: iso(now - zaiRateLimitRepeatWindowMs) }), iso(now + zaiRateLimitHoldMs), 'an hour after the hold ended, a 1302 is a first one again');
  assert.equal(limitSignalReset(envelope, null, now, { reason: envelope, resetsAt: iso(now + 5 * minute) }), iso(now + zaiRateLimitHoldMs), 'a 1302 while the last hold still stands is no repeat');
  assert.equal(limitSignalReset("You've hit your session limit", null, now, { reason: envelope, resetsAt: iso(now - minute) }), iso(now + 6 * hour), 'a 1302 hold lengthens no other wording');
  assert.equal(limitSignalReset('Usage limit reached', null, now, { reason: envelope, resetsAt: iso(now - minute) }), null, 'an unknown reset stays unknown');

  // Two Pi accounts on Z.AI, the one that runs out of requests first in the role's first place.
  const homes: Record<string, string> = {};
  for (const name of ['pi-b', 'pi-a']) {
    homes[name] = join(root, name);
    await mkdir(homes[name]!, { recursive: true });
    await writeFile(join(homes[name]!, 'auth.json'), JSON.stringify({ zai: { key: `${name}-zai-key` } }), { mode: 0o600 });
  }
  await apiOk(url, token(operator), 'agent-registry/apply', { body: registryApplyFixture({ host: HOST, roles: { worker: 4 }, reason: 'Two Pi accounts on Z.AI, pi-b first', accounts: [{ name: 'pi-b', runtime: 'pi', home: homes['pi-b'] }, { name: 'pi-a', runtime: 'pi', home: homes['pi-a'] }] }) });
  const config = loopConfig({ url, credentialFile: join(root, 'coordinator.token'), hostId: HOST, repository,
    workers: [{ name: 'builder', principal: 'worker-a', agentName: 'agent-builder', mode: 'launch', kind: 'pi', credentialFile: join(root, 'builder.token') }] });
  await writeFile(config.credentialFile, token(coordinator), { mode: 0o600 });
  const builder = config.workers[0] as WorkerProfile;

  /** Z.AI's answer to the one-word live request: refused while the account is spent, answered otherwise. */
  const spent = new Set<string>(), liveRequests: string[] = [];
  const smoke = async (target: { name: string }) => { liveRequests.push(target.name); return spent.has(target.name) ? { ok: false, error: liveError } : { ok: true, error: null }; };
  const document = () => apiOk(url, token(coordinator), 'agent-registry/document') as Promise<AgentRegistry>;
  const accountOf = (doc: AgentRegistry, name: string): FleetAccount => doc.accounts.find(account => account.name === name)!;
  const piB = async () => accountOf(await document(), 'pi-b');
  /** The loop's next launch, as dispatch asks the registry for it. */
  const select = (at: number, work: string) => selectAccount(config, 'worker', builder, { quota: false, cacheMs: 0, now: () => at, work, smoke });
  /** A Builder on pi-b stops on the 1302 envelope: its notice is read as the headless runner reads it and holds its account. */
  const stoppedOn = async (at: number, work: string) => {
    const notice = detectHeadlessExhaustion(pane, 'pi', at, false);
    assert.ok(notice && zaiRateLimitEnvelope.test(notice.reason), 'the pane shows the provider\'s envelope');
    const hold = await recordObservedExhaustion(config, 'pi-b', { at: iso(at), reason: notice.reason, resetsAt: notice.resetsAt, role: 'worker', profile: 'builder', work }, at, { smoke });
    return { notice, hold, account: await piB() };
  };
  /** The account's line in lead status. */
  const statusLine = async (at: number) => accountAllowances(fleetView(await document(), at, HOST), at).find(line => line.startsWith('pi-b: '))!;

  // GY-5592: the first 1302 holds pi-b 15 minutes, as today; the registry remembers the hold.
  const t0 = Date.now();
  const first = await stoppedOn(t0, 'GY-5592');
  assert.equal(first.notice.resetsAt, iso(t0 + zaiRateLimitHoldMs));
  assert.equal(first.hold.until, iso(t0 + zaiRateLimitHoldMs), 'the first 1302 is held 15 minutes');
  assert.equal(first.account.quota.state, 'exhausted');
  assert.equal(first.account.quota.resetsAt, iso(t0 + 15 * minute));
  assert.deepEqual(first.account.quota.lastRateLimit, { reason: envelope, resetsAt: iso(t0 + 15 * minute) }, 'the registry keeps the hold on record');
  assert.equal(await statusLine(t0), `pi-b: held 15 minutes, back ${back(t0 + 15 * minute, t0)}`);

  // The next launch fails over to pi-a; no live request touches pi-b before its reset.
  const launched = await select(t0, 'GY-5594');
  assert.equal(launched.account?.name, 'pi-a', 'the held account is passed over');
  assert.ok(launched.skipped.some(skip => skip.environment === 'pi-b' && skip.reason.includes(`pi-b quota is exhausted until ${iso(t0 + 15 * minute)}`)), launched.skipped.map(skip => skip.reason).join('; '));
  assert.ok(!liveRequests.includes('pi-b'), 'a held account gets no live request before its reset');
  await launched.release!('test');

  // A second session's 1302 five minutes into the 15-minute hold changes nothing either.
  const duringFirst = await stoppedOn(t0 + 5 * minute, 'GY-5594');
  assert.equal(duringFirst.hold.until, iso(t0 + 15 * minute), 'a 1302 during the 15-minute hold neither shortens nor extends it');
  assert.equal(duringFirst.account.quota.since, iso(t0));

  // The hold ends; the one-word live request passes, and pi-b takes the next Builder again.
  let clock = t0 + 15 * minute + 1_000;
  const again = await select(clock, 'GY-5594');
  assert.equal(again.account?.name, 'pi-b', 'a passing live check frees the account, first in the role\'s order');
  assert.ok(liveRequests.includes('pi-b'));
  const freed = await piB();
  assert.equal(freed.quota.state, 'available');
  assert.deepEqual(freed.quota.lastRateLimit, { reason: envelope, resetsAt: iso(t0 + 15 * minute) }, 'the passing check leaves the last 1302 hold on record');
  await again.release!('test');

  // GY-5594: the same 1302 a minute after the hold ended holds pi-b 5 hours.
  const t1 = t0 + 16 * minute;
  const second = await stoppedOn(t1, 'GY-5594');
  assert.equal(second.hold.until, iso(t1 + zaiRateLimitRepeatHoldMs), '1302 again within an hour of the hold ending is held 5 hours');
  assert.equal(second.account.quota.resetsAt, iso(t1 + 5 * hour));
  assert.equal(second.account.quota.reason, envelope);
  assert.deepEqual(second.account.quota.lastRateLimit, { reason: envelope, resetsAt: iso(t1 + 5 * hour) });
  const held = fleetView(await document(), t1, HOST).accounts.find(account => account.name === 'pi-b')!;
  assert.ok(held.ineligible?.includes(`pi-b quota is exhausted until ${iso(t1 + 5 * hour)} (${envelope})`), held.ineligible ?? 'eligible');
  assert.equal(await statusLine(t1), `pi-b: held 5 hours, back ${back(t1 + 5 * hour, t1)}`);

  // Another Builder on pi-b meets the same 1302 while the hold stands: the hold is neither shortened nor extended.
  const during = await stoppedOn(t1 + 2 * minute, 'GY-5592');
  assert.equal(during.hold.until, iso(t1 + 5 * hour), 'a 1302 during the 5-hour hold leaves it standing');
  assert.equal(during.account.quota.resetsAt, iso(t1 + 5 * hour));
  assert.equal(during.account.quota.since, iso(t1), 'the hold still started when it was placed');
  assert.equal(await statusLine(t1 + 2 * minute), `pi-b: held 5 hours, back ${back(t1 + 5 * hour, t1 + 2 * minute)}`);

  // Builders keep off it until then: the registry refuses it, and no live request is made on it.
  const requests = liveRequests.filter(name => name === 'pi-b').length;
  for (const [at, work] of [[t1, 'GY-5592'], [t1 + 59 * minute, 'GY-5606'], [t1 + 4 * hour, 'GY-5606']] as const) {
    const elsewhere = await select(at, work);
    assert.equal(elsewhere.account?.name, 'pi-a', `${work} launches on pi-a at +${Math.round((at - t1) / minute)} min`);
    assert.ok(elsewhere.skipped.some(skip => skip.environment === 'pi-b' && skip.reason.includes(`until ${iso(t1 + 5 * hour)}`)));
    await elsewhere.release!('test');
  }
  assert.equal(liveRequests.filter(name => name === 'pi-b').length, requests, 'no live request before the 5-hour reset');

  // The 5 hours pass; the live request passes; pi-b serves again.
  clock = t1 + 5 * hour + 1_000;
  const backServing = await select(clock, 'GY-5606');
  assert.equal(backServing.account?.name, 'pi-b', 'after the 5-hour hold the account is free again');
  assert.deepEqual((await piB()).quota.lastRateLimit, { reason: envelope, resetsAt: iso(t1 + 5 * hour) });
  await backServing.release!('test');

  // Ten minutes after that hold ended it returns 1302 once more: 5 hours again.
  const t3 = t1 + 5 * hour + 10 * minute;
  const third = await stoppedOn(t3, 'GY-5606');
  assert.equal(third.hold.until, iso(t3 + 5 * hour), 'a 1302 within an hour of a 5-hour hold ending is held 5 hours too');

  // More than an hour after that hold ends, the live request itself meets the 1302: 15 minutes, as a session's notice would hold it.
  clock = t3 + 5 * hour + 61 * minute;
  spent.add('pi-b');
  const refused = await select(clock, 'GY-5606');
  assert.equal(refused.account?.name, 'pi-a');
  await refused.release!('test');
  const liveHeld = await piB();
  assert.equal(liveHeld.quota.state, 'exhausted');
  assert.equal(liveHeld.quota.resetsAt, iso(clock + 15 * minute), 'an hour after the last hold ended, the live request\'s 1302 is a first one: 15 minutes');
  assert.equal(liveHeld.quota.session, 'named');
  assert.equal(liveHeld.quota.reason, 'Rate limit reached for requests');
  assert.deepEqual(liveHeld.quota.lastRateLimit, { reason: 'Rate limit reached for requests', resetsAt: iso(clock + 15 * minute) });

  // Then again, from a live request, within the hour: 5 hours.
  spent.delete('pi-b');
  clock += 15 * minute + 1_000;
  const recovered = await select(clock, 'GY-5606');
  assert.equal(recovered.account?.name, 'pi-b');
  await recovered.release!('test');
  spent.add('pi-b');
  clock += 31 * minute;
  const repeat = await select(clock, 'GY-5606');
  assert.equal(repeat.account?.name, 'pi-a');
  await repeat.release!('test');
  const liveRepeat = await piB();
  assert.equal(liveRepeat.quota.resetsAt, iso(clock + 5 * hour), 'the live request\'s 1302 again within an hour of the hold ending holds it 5 hours');
  assert.equal(await statusLine(clock), `pi-b: held 5 hours, back ${back(clock + 5 * hour, clock)}`);

  // A different limit notice during that hold replaces it, as before: Z.AI's 1310 names its own reset, two days out.
  const later = clock + 3 * minute, weeklyReset = iso(later + 2 * 24 * hour);
  const weekly = await recordObservedExhaustion(config, 'pi-b', { at: iso(later), reason: 'Weekly/Monthly Limit Exhausted. Reset at 2026-12-17 08:27:35 (beijing time)', resetsAt: weeklyReset, role: 'worker', profile: 'builder', work: 'GY-5606' }, later, { smoke });
  assert.equal(weekly.until, weeklyReset, 'a notice that names its own reset is held until it, whatever stood before');
  const replaced = await piB();
  assert.equal(replaced.quota.resetsAt, weeklyReset);
  assert.deepEqual(replaced.quota.lastRateLimit, { reason: 'Rate limit reached for requests', resetsAt: iso(clock + 5 * hour) }, 'the last 1302 hold stays on record beneath it');
  assert.equal(await statusLine(later), `pi-b: held 2 days, back ${back(later + 2 * 24 * hour, later)}`);
});
