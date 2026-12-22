import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { headlessWorkers } from './helpers/headless-workers.js';
import { builderFixture } from './helpers/builder-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { piHome } from './helpers/pi-fixture.js';
import { loopState, loopEffects } from './helpers/loop-fixture.js';
import { workFixture } from './helpers/work-fixture.js';
import { shellQuote } from '../src/shell-quote.js';
import { failureText } from '../src/disk-space.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { capacityRefusal, checkAccountLive } from '../src/fleet.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { recordObservedExhaustion } from '../src/master/environments.js';
import { detectHeadlessExhaustion } from '../src/master/runtime-prompt.js';
import { accountZaiKey, smokeRegistryAccount } from '../src/runner/roles.js';
import { runLogTail } from '../src/headless-session.js';
import { loadMasterConfig } from '../src/master/config.js';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { accountIneligibility, emptyRegistry, fleetView, proposedRuntimes, type AgentRegistry } from '../src/model/registry.js';
import { workerLaunchHealth } from '../src/daemon/worker-launch-health.js';
import { itemFailures } from '../src/daemon/repeated-failure.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { Work } from '../src/model.js';

// GY-5124: on 12-06 at 19:00Z GY-5087 epochs 26 and 27 on opencode-a each exited at once on Z.AI's
// 1308 refusal below, yet the registry still showed opencode-a and pi-a (whose key command reads
// opencode-a's login file) available: the smoke that followed the notice passed on another model, and a
// passing check decided the account was fine. A stopped session's own refusal, with the reset it names,
// is the provider's answer on the model the account works with: it holds the account and every other
// account on its key until that reset, and costs the item no attempt.

/** The run's last output line, as opencode-a's worker run printed it (run 16b9489f, 2026-12-06T19:00:16.686Z). */
const recordedEvent = JSON.stringify({ type: 'error', timestamp: 1796583616685, sessionID: 'ses_db3459827ffeWTfna0xZkgeCuN',
  error: { type: 'provider.quota', message: 'Usage limit reached for 5 hour. Your limit will reset at 2026-12-07 04:39:31', status: 429,
    response: { body: JSON.stringify({ error: { code: '1308', message: 'Usage limit reached for 5 hour. Your limit will reset at 2026-12-07 04:39:31' } }) } } });
/** When the run printed it, and the reset it names: 2026-12-07 04:39:31 is Z.AI's own clock, Beijing time. */
const refusedAt = Date.parse('2026-12-06T19:00:16.686Z'), refused = new Date(refusedAt).toISOString();
const recordedReset = '2026-12-06T20:39:31.000Z';
const recordedMessage = 'Usage limit reached for 5 hour. Your limit will reset at 2026-12-07 04:39:31';
const HOST = 'build-host';
const sharedKey = 'zai-fixture-shared-key';

/** The Z.AI event in the recorded shape, naming a reset `ms` from `at` on Z.AI's clock. */
const refusalAt = (at: number, ms: number) => {
  const resetAt = new Date(Math.floor((at + ms) / 1000) * 1000);
  const wall = new Date(resetAt.getTime() + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  const message = `Usage limit reached for 5 hour. Your limit will reset at ${wall}`;
  return { resetAt: resetAt.toISOString(), event: JSON.stringify({ type: 'error', timestamp: at, sessionID: 'ses_db3459827ffeWTfna0xZkgeCuN',
    error: { type: 'provider.quota', message, status: 429, response: { body: JSON.stringify({ error: { code: '1308', message } }) } } }) };
};

/** OpenCode's login file under a home set as XDG_DATA_HOME. */
const opencodeLogin = async (home: string, key: string) => { await mkdir(join(home, 'opencode'), { recursive: true }); await writeFile(join(home, 'opencode', 'auth.json'), JSON.stringify({ 'zai-coding-plan': { type: 'api', key } }), { mode: 0o600 }); };

test('unit:quota-refusal-marks-shared-accounts — the recorded Z.AI 1308 refusal holds its account, and the Pi account whose key command reads its login, until the stated reset in Beijing time', async () => {
  process.env[hostAccountsVariable] = await temporaryDirectory('quota-refusal-host');
  const opencodeA = await temporaryDirectory('opencode-a'), piA = await piHome({ dir: await temporaryDirectory('pi-a') });
  const piKey = await temporaryDirectory('pi-key'), piEmpty = await temporaryDirectory('pi-empty');
  const piB = await piHome({ dir: await temporaryDirectory('pi-b'), authKey: 'zai-fixture-own-key' }), opencodeB = await temporaryDirectory('opencode-b');
  await opencodeLogin(opencodeA, sharedKey);
  // pi-a is set up as the production account is: its zai key is a command reading opencode-a's login file.
  await writeFile(join(piA, 'auth.json'), JSON.stringify({ zai: { type: 'api_key', key: `!jq -r '."zai-coding-plan".key' ${shellQuote(join(opencodeA, 'opencode', 'auth.json'))}` } }), { mode: 0o600 });
  // pi-key names its shared key via registry credential.key (a 0600 file in its login home).
  await writeFile(join(piKey, 'zai.key'), `${sharedKey}\n`, { mode: 0o600 });
  // pi-empty's key command answers nothing: it resolves to no key (null, not empty string) and stays untouched.
  await writeFile(join(piEmpty, 'auth.json'), JSON.stringify({ zai: { type: 'api_key', key: '!true' } }), { mode: 0o600 });
  await opencodeLogin(opencodeB, 'zai-fixture-other-key');
  const registry: AgentRegistry = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(runtime => ['opencode', 'pi', 'codex'].includes(runtime.name)),
    models: [{ name: 'glm-5.4', id: 'zai-coding-plan/glm-5.4' }, { name: 'codex', id: null }],
    accounts: [
      { name: 'opencode-a', runtime: 'opencode', model: 'glm-5.4', credential: { host: HOST, home: opencodeA } },
      { name: 'pi-a', runtime: 'pi', model: 'glm-5.4', credential: { host: HOST, home: piA } },
      { name: 'pi-key', runtime: 'pi', model: 'glm-5.4', credential: { host: HOST, home: piKey, key: { variable: 'ZAI_API_KEY', file: 'zai.key' } } },
      { name: 'pi-empty', runtime: 'pi', model: 'glm-5.4', credential: { host: HOST, home: piEmpty } },
      { name: 'pi-b', runtime: 'pi', model: 'glm-5.4', credential: { host: HOST, home: piB } },
      { name: 'opencode-b', runtime: 'opencode', model: 'glm-5.4', credential: { host: HOST, home: opencodeB } },
      { name: 'codex', runtime: 'codex', model: 'codex', credential: { host: HOST, home: null } },
    ],
    roles: [{ name: 'worker', accounts: ['opencode-a', 'pi-a', 'pi-key', 'pi-empty', 'pi-b', 'opencode-b', 'codex'], concurrency: 4 }], reason: 'GY-5124 fixture',
  }, { actor: 'operator', at: refused }).registry;
  const { client } = memoryRegistry(registry, { now: () => refusedAt });
  const held = (name: string) => registry.accounts.find(account => account.name === name)!;
  assert.equal(await accountZaiKey(held('pi-key'), 'pi', piKey), sharedKey);
  assert.equal(await accountZaiKey(held('pi-empty'), 'pi', piEmpty), null);

  // The runtime's own error event names a reset on Z.AI's clock; an agent's prose about it is work.
  const notice = detectHeadlessExhaustion(`{"type":"step_start","timestamp":1796583616557,"sessionID":"ses_db3459827ffeWTfna0xZkgeCuN","part":{"type":"step-start"}}\n${recordedEvent}\n`, 'opencode', refusedAt);
  assert.deepEqual(notice, { reason: recordedMessage, resetsAt: recordedReset });
  assert.equal(detectHeadlessExhaustion(`I saw "${recordedMessage}" in opencode-a's run and added a test for it.\n`, 'opencode', refusedAt), null);

  // The loop records the refusal as it reads it off the ended run; the account's own smoke would have passed.
  let smokes = 0;
  const hold = await recordObservedExhaustion({ credentialFile: '', hostId: HOST }, 'opencode-a', { at: refused, reason: notice!.reason, resetsAt: notice!.resetsAt, role: 'worker', profile: 'builder', work: 'GY-5087' }, refusedAt,
    { registry: client, smoke: async () => { smokes++; return { ok: true, error: null, output: 'OK' }; } });
  assert.equal(smokes, 0, 'no smoke decides it: the run itself was the request the provider refused');
  assert.equal(hold.available, false);
  assert.equal(hold.until, recordedReset);
  assert.equal(hold.reason, recordedMessage);

  // The account and every other account on its key (both ! command and credential.key file) are held until the reset, with the error as the reason.
  const at = refusedAt + 60_000;
  for (const name of ['opencode-a', 'pi-a', 'pi-key']) {
    const quota = held(name).quota;
    assert.equal(quota.state, 'exhausted', name);
    assert.equal(quota.resetsAt, recordedReset, name);
    assert.equal(quota.reason, recordedMessage, name);
    assert.equal(quota.session, 'named', name);
    assert.equal(quota.since, refused, name);
    assert.match(accountIneligibility(registry, held(name), at, HOST)!, new RegExp(`^${name} quota is exhausted until ${recordedReset} \\(${recordedMessage}\\)$`));
  }
  // An account on another key, one whose key command answered nothing, and one with no Z.AI key, are untouched.
  for (const name of ['pi-empty', 'pi-b', 'opencode-b', 'codex']) {
    assert.notEqual(held(name).quota.state, 'exhausted', name);
    assert.equal(accountIneligibility(registry, held(name), at, HOST), null, name);
  }
  const view = fleetView(registry, at, HOST);
  assert.deepEqual(view.accounts.filter(account => !account.eligible).map(account => [account.name, account.quota, account.resetsAt]), [['opencode-a', 'exhausted', recordedReset], ['pi-a', 'exhausted', recordedReset], ['pi-key', 'exhausted', recordedReset]]);
  assert.match(view.accounts.find(account => account.name === 'pi-a')!.ineligible ?? '', /Usage limit reached for 5 hour/);

  // A check that passes on the account's own model clears the hold before the reset; the same check naming no model (OpenCode's json run) does not.
  const runtime = registry.runtimes.find(entry => entry.name === 'opencode')!;
  const naming = (ran: string | null) => async () => ({ ok: true, error: null, output: ran ? `> build · ${ran}\nOK` : 'OK' });
  const silent = await checkAccountLive(held('opencode-a'), runtime, { now: () => refusedAt + 10 * 60_000, smoke: naming(null) }, 'zai-coding-plan/glm-5.4');
  assert.equal(silent.state, 'exhausted', 'a passing OpenCode check that names no model leaves the hold');
  assert.equal(silent.resetsAt, recordedReset);
  const ownModel = await checkAccountLive(held('opencode-a'), runtime, { now: () => refusedAt + 10 * 60_000, smoke: naming('glm-5.4') }, 'zai-coding-plan/glm-5.4');
  assert.equal(ownModel.state, 'available', 'a passing check on the model the account works with clears it');
  // pi-a's own check reports its model (pi's message_end), so a pass on glm-5.4 is its account's answer.
  const piRuntime = registry.runtimes.find(entry => entry.name === 'pi')!;
  assert.equal((await checkAccountLive(held('pi-a'), piRuntime, { now: () => refusedAt + 10 * 60_000, smoke: async () => ({ ok: true, error: null, output: JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'glm-5.4', content: [{ type: 'text', text: 'OK' }] } }) }) }, 'zai/glm-5.4')).state, 'available');
});

test('unit:quota-refusal-marks-shared-accounts — a Builder that exits on the refusal costs its item no attempt: its account and the other account on its key are held until the reset, a passing flash check leaves the hold, and a pass at the reset ends it', { timeout: 180_000 }, async () => {
  const workers = await headlessWorkers('quota-refusal-marks', 120, 'quota-refusal', false);
  try {
    const { resetAt, event } = refusalAt(Date.now(), 2 * 3_600_000);
    await workers.configure([{ name: 'opencode-a', kind: 'opencode', printed: event, smokePass: true }, { name: 'pi-a', kind: 'pi' }, { name: 'next', kind: 'codex' }]);
    const home = (name: string) => workers.homes.get(name)!;
    // The account works with glm-5.4; its smoke is asked for glm-5.4 and answers on glm-5.3-flash, saying nothing of it — OpenCode's json run.
    await workers.registry.mutate({ id: 'mainworks-master', role: 'coordinator' }, 'model.set', { model: { name: 'fixture', id: 'zai-coding-plan/glm-5.4' }, reason: 'GY-5124: the account works with glm-5.4' }, randomUUID());
    const stub = join(home('opencode-a'), 'bin', 'opencode');
    await writeFile(stub, (await readFile(stub, 'utf8')).replace("console.log('OK'); process.exit(0); }",
      "fs.appendFileSync(home + '/served', `${args[args.indexOf('--model') + 1]} asked, glm-5.3-flash served\\n`); console.log('OK'); process.exit(0); }"));
    // opencode-a's key is its OpenCode login; pi-a's key command reads that file, as the production pair does.
    await opencodeLogin(home('opencode-a'), sharedKey);
    await writeFile(join(home('pi-a'), 'auth.json'), JSON.stringify({ zai: { type: 'api_key', key: `!jq -r '."zai-coding-plan".key' ${shellQuote(join(home('opencode-a'), 'opencode', 'auth.json'))}` } }), { mode: 0o600 });

    const work = await workers.readyItem('GY-5124');
    const launched = await workers.dispatch(work);
    const item = await workers.stored(work.id);
    // The run moved on at once to another account, under the next epoch.
    assert.equal(launched.runtime, 'codex');
    assert.equal(launched.epoch, 2);
    assert.equal(launched.account?.environment, 'next');
    // The refusal is on the item's record with the reset it stated, and the account's own smoke never ran.
    const spent = item.capacity?.exhaustions.find(entry => entry.epoch === 1);
    assert.equal(spent?.account, 'opencode-a');
    assert.equal(spent?.resetsAt, resetAt, 'Z.AI names Beijing time; the reset is the instant it names');
    assert.match(spent?.reason ?? '', /Usage limit reached for 5 hour\. Your limit will reset at /);
    assert.equal(await readFile(join(home('opencode-a'), 'starts'), 'utf8'), '1', 'the refused account ran once');
    await assert.rejects(readFile(join(home('opencode-a'), 'served')), 'no smoke decided the hold');

    // Both accounts on the key are held in the registry until the reset, with the error as the reason; the next account takes work.
    const snapshot = await workers.registry.snapshot(workers.hostId);
    for (const name of ['opencode-a', 'pi-a']) {
      const account = snapshot.accounts.find(entry => entry.name === name)!;
      assert.equal(account.quota, 'exhausted', name);
      assert.equal(account.eligible, false, name);
      assert.equal(account.resetsAt, resetAt, name);
      assert.match(account.ineligible ?? '', /Usage limit reached for 5 hour\. Your limit will reset at /, name);
    }
    assert.equal(snapshot.accounts.find(entry => entry.name === 'next')!.eligible, true);

    // No strike: whichever of the launcher and its supervisor ended the attempt, it ended as the provider's doing (its JSON
    // error event read as a notice, as a banner is), the loop charges no launch failure, and the runtime is not backed off this item.
    const first = item.pipeline?.attempts.find(entry => entry.epoch === 1);
    assert.equal(first?.end, 'released');
    assert.match(first?.cause ?? '', /ran out of quota|stopped at once on its provider's limit notice/);
    assert.doesNotMatch(first?.cause ?? '', /exited \(code/);
    assert.ok(!item.sessions!.some(session => /exited at once|exited unsuccessfully|stopped \(code/.test(session.outcome ?? '')), JSON.stringify(item.sessions));
    const config = await loadMasterConfig(workers.root), state = loopState(config);
    const sessions = item.sessions!.filter(session => session.kind === 'implementation');
    assert.equal(sessions.length, 2);
    assert.deepEqual(await Promise.all(sessions.map(session => workerLaunchHealth({ config, state, effects: loopEffects({ sessionScreen: async () => runLogTail(workers.root, session.transcript?.slice('run:'.length) ?? '') }), clock: Date.now() } as Cycle, item, session))), [null, null], 'no launch failure is charged');
    assert.deepEqual(itemFailures(item, state.actions), []);
    assert.deepEqual(state.actions, {});
    assert.deepEqual(state.launchBackoff, {});

    // GY-5124 AC-4: the account's live check passes, on glm-5.3-flash; the glm-5.4 limit stays in force until its reset.
    const document = await workers.registry.document({ id: 'mainworks-master', role: 'coordinator' });
    const opencodeA = document.accounts.find(entry => entry.name === 'opencode-a')!, runtime = document.runtimes.find(entry => entry.name === opencodeA.runtime)!;
    const smoke = (target: Parameters<typeof smokeRegistryAccount>[0]) => smokeRegistryAccount(target, { command: stub, timeoutMs: 10_000 });
    const before = await checkAccountLive(opencodeA, runtime, { smoke }, 'zai-coding-plan/glm-5.4');
    assert.equal(before.state, 'exhausted', JSON.stringify(before));
    assert.equal(before.resetsAt, resetAt);
    assert.match(before.reason ?? '', /Usage limit reached for 5 hour/);
    assert.match(await readFile(join(home('opencode-a'), 'served'), 'utf8'), /zai-coding-plan\/glm-5\.4 asked, glm-5\.3-flash served/, 'the check passed on the flash model');
    await workers.registry.observe({ id: 'mainworks-master', role: 'coordinator' }, { host: workers.hostId, observations: [{ account: 'opencode-a', quota: before }] }, randomUUID());
    const kept = (await workers.registry.snapshot(workers.hostId)).accounts.find(entry => entry.name === 'opencode-a')!;
    assert.equal(kept.quota, 'exhausted');
    assert.equal(kept.eligible, false);
    assert.equal(kept.resetsAt, resetAt, 'held until the reset it stated');
    // At the reset, the same passing check ends the hold.
    const heldAccount = (await workers.registry.document({ id: 'mainworks-master', role: 'coordinator' })).accounts.find(entry => entry.name === 'opencode-a')!;
    const atReset = await checkAccountLive(heldAccount, runtime, { now: () => Date.parse(resetAt) + 1000, smoke }, 'zai-coding-plan/glm-5.4');
    assert.equal(atReset.state, 'available');
    assert.equal(atReset.resetsAt, null);

    const submitted = await workers.submitted(work.id, 2);
    assert.equal(submitted.submission?.epoch, 2);
  } finally { await workers.stop(); }
});

// GY-5124 AC-5, AC-6: the worker role is a Builder's fence. A rework returns to its previous account only while
// that account is in the role and not exhausted; no dispatch path — a first launch, the failover after a profile's
// account failed, a rework or a resume — launches outside the role or on a held account, and with nothing able in
// the role the launch waits for capacity instead of taking a fleet account.

async function reworkScenario(label: string) {
  const yard = await builderFixture(label);
  const path = join(yard.root, '.mainworks', 'worktrees', 'GY-1-1');
  await mkdir(path, { recursive: true });
  let claims = 0;
  const dispatch = (item: unknown) => dispatchWork(yard.root, item as Work, yard.profile, { allWork: [item as Work], prepare: async () => ({ epoch: ++claims, path, base: 'c'.repeat(40) }), release: async () => {}, headless: yard.exec, probe: yard.probe(), startupMs: 2_000 });
  const item = workFixture({ id: 'work-1', key: 'GY-1', title: 'Widgets', priority: 1, lane: 'low', pipeline: { reworkRounds: 0, attempts: [] }, criteria: [{ id: 'AC-1', text: 'Two widgets', proofs: ['unit:rework-continues-the-builders-session'] }], createdAt: '', updatedAt: '', stageEnteredAt: '' } as never) as never as Work;
  const sentBack = () => ({ ...item, epoch: claims, stage: 'build', reworkRequested: true, submission: { epoch: claims, head: 'a'.repeat(40) }, candidate: { sha: 'a'.repeat(40), branch: 'mainworks/gy-1-1' },
    pipeline: { reworkRounds: 1, attempts: [], submittedAt: new Date(Date.now() - 60_000).toISOString() }, lastRework: { reason: 'trial failed: tests/widget.test.ts expected 2 widgets, got 1', binding: null, at: new Date().toISOString() } }) as unknown as Work;
  await dispatch(item);
  const resumed = await dispatch(sentBack());
  const previous = yard.runs.at(-1)!.account!;
  assert.equal(resumed.continued?.account, previous, 'the rework first returns to the previous account while it can serve');
  return { yard, dispatch, sentBack, previous };
}

for (const [change, apply, why] of [
  ['removed from the worker role', async (yard: Awaited<ReturnType<typeof builderFixture>>, account: string) => yard.role(['claude-a', 'claude-b'].filter(name => name !== account)), /is not available: No healthy agent account for worker profile .*: no eligible account for worker/],
  ['marked exhausted until a reset', async (yard: Awaited<ReturnType<typeof builderFixture>>, account: string) => {
    const config = await loadMasterConfig(yard.root);
    await recordObservedExhaustion(config, account, { at: new Date().toISOString(), resetsAt: new Date(Date.now() + 3_600_000).toISOString(), reason: recordedMessage, role: 'worker', profile: yard.profile.name, work: 'GY-1' }, Date.now(), { registry: yard.client, smoke: async () => ({ ok: true, error: null, output: 'OK' }) });
  }, /is not available: No healthy agent account for worker profile .*: no eligible account for worker: claude-a quota is exhausted until .*Usage limit reached for 5 hour/],
] as const) test(`unit:quota-refusal-marks-shared-accounts — a rework whose previous account was ${change} launches on another account of the role, fresh, with the reason recorded`, { timeout: 60_000 }, async () => {
  const { yard, dispatch, sentBack, previous } = await reworkScenario(`quota-rework-${change.startsWith('removed') ? 'role' : 'held'}`);
  await apply(yard, previous);
  const next = await dispatch(sentBack());
  const run = yard.runs.at(-1)!;
  assert.equal(next.continued, null, 'the previous account is not resumed');
  assert.match(next.fresh ?? '', why);
  assert.ok(!run.runtime.includes('--resume'), 'the launch is fresh');
  assert.notEqual(run.account, previous, 'another account serves');
  assert.ok((await yard.client.document()).roles.find(role => role.name === 'worker')!.accounts.includes(run.account!), 'an account of the role');
});

test('unit:quota-refusal-marks-shared-accounts — no dispatch path launches outside the worker role or on a held account: a failed first account moves the launch to an eligible account of the role, and with none able the launch waits', { timeout: 240_000 }, async () => {
  const workers = await headlessWorkers('quota-role-fence', 120, 'quota-fence', false);
  try {
    await workers.configure([
      { name: 'opencode-a', kind: 'opencode', failure: 'TypeError: cannot read properties of undefined (reading "head")' },
      { name: 'opencode-b', kind: 'opencode' }, { name: 'opencode-c', kind: 'opencode' }, { name: 'next', kind: 'codex' }, { name: 'outsider', kind: 'claude' },
    ]);
    const home = (name: string) => workers.homes.get(name)!;
    const coordinator = { id: 'mainworks-master', role: 'coordinator' as const };
    const started = async (name: string) => existsSync(join(home(name), 'starts')) ? (await readFile(join(home(name), 'starts'), 'utf8')).length : 0;
    // opencode-b leaves the worker role; the outsider is in none. The other accounts of the role stay.
    const role = (await workers.registry.document(coordinator)).roles.find(entry => entry.name === 'worker')!;
    await workers.registry.mutate(coordinator, 'role.set', { role: { ...role, accounts: role.accounts.filter(name => name !== 'opencode-b' && name !== 'outsider') }, reason: 'GY-5124: opencode-b leaves the worker role' }, randomUUID());
    // opencode-c is held until a reset, as a session's refusal holds it.
    const config = await loadMasterConfig(workers.root);
    const notice = refusalAt(Date.now(), 3_600_000), noticeMessage = JSON.parse(notice.event).error.message as string;
    const hold = (account: string) => recordObservedExhaustion(config, account, { at: new Date().toISOString(), resetsAt: notice.resetAt, reason: noticeMessage, role: 'worker', profile: config.workers[0]!.name, work: 'GY-5125' }, Date.now(), { smoke: async () => ({ ok: true, error: null, output: 'OK' }) });
    await hold('opencode-c');

    // The first launch takes the role's first able account, which fails to start at once: that attempt ends as its exit (a
    // start failure is a fault of the runtime, not the provider's), and nothing launches outside the role for it.
    const work = await workers.readyItem('GY-5125');
    const failed = await workers.dispatch(work).then(() => null, (error: Error) => error);
    assert.match(failureText(failed), /the opencode worker exited at once: [\s\S]*TypeError: cannot read properties of undefined \(reading "head"\)/);
    for (const name of ['opencode-b', 'outsider']) assert.equal(await started(name), 0, `${name} never ran`);
    let item = await workers.stored(work.id);
    assert.equal(item.pipeline?.attempts.find(entry => entry.epoch === 1)?.end, 'released');

    // The next profile has no eligible account of its own to fail on again: the first account is held too, so the launch
    // moves past the held accounts to the role's able one — never to the account that left the role or the one in no role.
    await hold('opencode-a');
    const launched = await workers.dispatch(item, 5000, { agentName: 'quota-fence-second' });
    assert.equal(launched.epoch, 2, 'the next claim after the failed one');
    assert.equal(launched.account?.environment, 'next', 'the launch lands on an eligible account of the role');
    for (const name of ['opencode-b', 'outsider']) assert.equal(await started(name), 0, `${name} never ran`);

    // With nothing able in the role, the next launch waits for capacity rather than taking an account outside the role.
    await hold('next');
    const other = await workers.readyItem('GY-5126');
    const refusal = await workers.dispatch(other, 5000, { agentName: 'quota-fence-third' }).then(() => null, (error: Error) => error);
    assert.ok(refusal, 'the launch is refused');
    assert.match(capacityRefusal(refusal) ?? '', /^no eligible account for worker: opencode-a quota is exhausted until /, 'a wait for capacity, not a fault: the loop retries it when an account frees');
    for (const name of ['opencode-a', 'opencode-c', 'next']) assert.match(refusal.message, new RegExp(`${name} quota is exhausted until ${notice.resetAt} \\(${noticeMessage}\\)`));
    assert.doesNotMatch(refusal.message, /opencode-b|outsider/, 'accounts outside the role are not even considered');
    for (const name of ['opencode-b', 'outsider']) assert.equal(await started(name), 0, `${name} never ran`);
    assert.equal((await workers.stored(other.id)).lease, null, 'nothing was claimed for the refused launch');

    const submitted = await workers.submitted(work.id, 2);
    assert.equal(submitted.submission?.epoch, 2);
  } finally { await workers.stop(); }
});

