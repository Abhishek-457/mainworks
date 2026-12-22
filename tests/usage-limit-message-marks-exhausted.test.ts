import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';
import { runLogTail } from '../src/headless-session.js';
import { detectRuntimeExhaustion } from '../src/master/runtime-prompt.js';
import { loadMasterConfig } from '../src/master/config.js';
import { workerLaunchHealth } from '../src/daemon/worker-launch-health.js';
import { itemFailures } from '../src/daemon/repeated-failure.js';
import { loopState, loopEffects } from './helpers/loop-fixture.js';
import type { Cycle } from '../src/daemon/cycle.js';

// GY-5065: on 12-06 cursor hit its weekly limit and three Builders (GY-5034, GY-5056, GY-5058) each
// ended in under 60 s on the message below. The loop read the notice and held the account, but the
// attempt had already been ended by the watch supervisor as "the agent process exited (code 1)" and
// worker-launch-health charged each a launch failure. A run that ends on its provider's own limit
// notice ends the attempt as the provider's doing, with no strike, and the item moves to another account.
const weeklyLimit = 'ActionRequiredError: Weekly usage limit reached. It resets in 3 days. Buy credits to keep going now, or upgrade your plan for more weekly usage.';
const day = 86_400_000;

async function createItem(workers: HeadlessWorkers, title: string) {
  const admin = { id: 'fixture-admin', role: 'admin' as const };
  const created = await workers.api(admin, 'POST', 'work', {
    title, why: 'A provider limit is not a worker fault.', simplest: 'End the attempt on the notice and move on.',
    type: 'chore', priority: 1, criteria: [{ id: 'AC-1', text: 'The worker submits its change.', proofs: ['e2e:create-work-item'] }],
    policy: { checks: ['test'], review: false },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const ready = await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'Exercise a provider limit at the end of a Builder run' });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  return workers.stored(created.body.id);
}

test('unit:usage-limit-message-marks-exhausted — cursor\'s weekly-limit message, as a tail line or with an absolute reset, is its provider\'s notice with the reset it names', () => {
  const now = Date.parse('2026-12-06T09:57:30.610Z');
  for (const [line, resetsAt] of [
    [weeklyLimit, new Date(now + 3 * day).toISOString()],
    ['ActionRequiredError: Weekly usage limit reached. It resets in 12 hours. Buy credits to keep going now.', new Date(now + 12 * 3_600_000).toISOString()],
    ['ActionRequiredError: Weekly usage limit reached. It resets at 2026-12-09T09:57:30Z.', '2026-12-09T09:57:30.000Z'],
  ] as const) {
    const signal = detectRuntimeExhaustion(`Preparing gy-compute@worker-east-compute: sending this commit and any test image it lacks\n<string>:425: DeprecationWarning: This process (pid=2324471) is multi-threaded, use of fork() may lead to deadlocks in the child.\n${line}\n`, 'cursor', now);
    assert.ok(signal, line);
    assert.equal(signal.reason, line);
    assert.equal(signal.resetsAt, resetsAt, line);
  }
  // The runtime's catalog, not a worker's prose: a Builder writing about the message is working.
  assert.equal(detectRuntimeExhaustion(`I saw "${weeklyLimit}" in the log and added a test for it.\n`, 'cursor', now), null);
});

test('unit:usage-limit-message-marks-exhausted — a Builder run that ends on cursor\'s weekly-limit message holds its account until the stated reset, ends the attempt without a strike and relaunches on another account', { timeout: 120_000 }, async () => {
  const workers = await headlessWorkers('usage-limit-message', 120, 'builder-limit', false);
  try {
    await workers.configure([
      // The real run works until the limit hits (the test's `release`), then prints the message and exits 1; from then the account's smoke request is refused the same way.
      { name: 'spent', kind: 'cursor', wait: true, afterWait: `console.error(${JSON.stringify(weeklyLimit)}); process.exit(1);` },
      { name: 'next', kind: 'cursor' },
    ]);
    const executable = join(workers.homes.get('spent')!, 'bin/cursor-agent');
    await writeFile(executable, (await readFile(executable, 'utf8')).replace("if (args.includes('Reply with the single word OK.'))", "if (args.includes('Reply with the single word OK.') && fs.existsSync(home + '/release')) { console.error(\"ActionRequiredError: Weekly usage limit reached. It resets in 3 days. Buy credits to keep going now, or upgrade your plan for more weekly usage.\"); process.exit(1); }\nif (args.includes('Reply with the single word OK.'))"));
    const work = await createItem(workers, 'Builder ends on the weekly limit');
    // The run outlives its startup observation, as the 12-06 runs on a remote host did, so the supervisor ends the attempt when the runtime exits.
    const launched = await workers.dispatch(work, startupOn(account => account === 'spent' ? join(workers.homes.get(account)!, 'started.json') : null));
    assert.equal(launched.runtime, 'cursor');
    assert.equal(launched.account?.environment, 'spent');
    assert.equal(launched.epoch, 1);
    const before = Date.now();
    await writeFile(join(workers.homes.get('spent')!, 'release'), '');
    let stopped = await workers.stored(work.id);
    for (let n = 0; n < 2000 && !stopped.capacity?.exhaustions.some(entry => entry.account === 'spent'); n++) {
      await new Promise(resolve => setTimeout(resolve, 15));
      stopped = await workers.stored(work.id);
    }
    const after = Date.now();

    // The quota: the account is held in the registry until the stated reset, three days out.
    const spent = stopped.capacity?.exhaustions.find(entry => entry.account === 'spent');
    assert.ok(spent, JSON.stringify(stopped.capacity));
    assert.equal(spent.runtime, 'cursor');
    assert.ok(spent.reason.includes(weeklyLimit), spent.reason);
    assert.ok(Date.parse(spent.resetsAt!) >= before + 3 * day - 1000 && Date.parse(spent.resetsAt!) <= after + 3 * day, `reset ${spent.resetsAt} is not three days out`);
    const held = (await workers.registry.snapshot(workers.hostId)).accounts.find(account => account.name === 'spent')!;
    assert.equal(held.quota, 'exhausted');
    assert.equal(held.eligible, false);
    assert.ok(Date.parse(held.resetsAt!) >= before + 3 * day - 1000 && Date.parse(held.resetsAt!) <= after + 3 * day, `registry reset ${held.resetsAt}`);
    assert.equal(stopped.lease, null, 'the attempt ended');

    // No strike: the attempt's ending is the quota ending the loop itself records (the notice and reset stay on the exhaustion record), not the process exit, and the loop charges no launch failure.
    const attempt = stopped.pipeline?.attempts.find(entry => entry.epoch === 1);
    assert.equal(attempt?.end, 'released');
    assert.equal(attempt?.cause, 'Watch supervisor ended attempt 1: the worker ran out of quota');
    assert.doesNotMatch(attempt?.cause ?? '', /exited \(code/);
    assert.ok(!stopped.sessions!.some(session => /exited at once|exited unsuccessfully|stopped \(code/.test(session.outcome ?? '')), JSON.stringify(stopped.sessions));
    // The loop's close step judges each of the item's implementation sessions, as the daemon does.
    const config = await loadMasterConfig(workers.root), state = loopState(config);
    const effects = loopEffects({ sessionScreen: async () => runLogTail(workers.root, launched.run!) });
    const sessions = stopped.sessions!.filter(session => session.kind === 'implementation');
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.id, `worker-a:1`);
    assert.deepEqual(await Promise.all(sessions.map(session => workerLaunchHealth({ config, state, effects, clock: Date.now() } as Cycle, stopped, session))), [null], 'the loop charges no strike');
    assert.deepEqual(state.actions, {});
    assert.deepEqual(itemFailures(stopped, state.actions), []);
    assert.deepEqual(state.launchBackoff, {}, 'the runtime stays usable for this item');
    assert.equal(stopped.blocker, null);

    // The relaunch: the item's next attempt runs on another account of the same runtime.
    const next = await workers.dispatch(stopped, startupOn());
    assert.equal(next.epoch, 2);
    assert.equal(next.runtime, 'cursor');
    assert.equal(next.account?.environment, 'next', 'the held account is not launched again');
    assert.equal(await readFile(join(workers.homes.get('spent')!, 'starts'), 'utf8'), '1', 'the spent account ran once');
    const submitted = await workers.submitted(work.id, 2);
    assert.equal(submitted.submission?.epoch, 2);
  } finally { await workers.stop(); }
});

test('unit:usage-limit-message-marks-exhausted — a Builder that fails on its own words after startup is still ended as its exit and charged the launch failure', { timeout: 120_000 }, async () => {
  const workers = await headlessWorkers('usage-limit-own-crash', 120, 'builder-crash', false);
  try {
    await workers.configure([
      { name: 'crashing', kind: 'cursor', wait: true, afterWait: `console.error(${JSON.stringify("TypeError: cannot read properties of undefined (reading 'head')")}); process.exit(1);` },
      { name: 'next', kind: 'cursor' },
    ]);
    const work = await createItem(workers, 'Builder crashes after startup');
    const launched = await workers.dispatch(work, startupOn(account => account === 'crashing' ? join(workers.homes.get(account)!, 'started.json') : null));
    assert.equal(launched.account?.environment, 'crashing');
    await writeFile(join(workers.homes.get('crashing')!, 'release'), '');
    let stopped = await workers.stored(work.id);
    for (let n = 0; n < 2000 && stopped.lease; n++) { await new Promise(resolve => setTimeout(resolve, 15)); stopped = await workers.stored(work.id); }
    assert.equal(stopped.lease, null);
    assert.equal(stopped.pipeline?.attempts.find(entry => entry.epoch === 1)?.cause, "Watch supervisor ended attempt 1: the agent process exited (code 1) while its lease was live: TypeError: cannot read properties of undefined (reading 'head')", 'the ending names the crash it printed (GY-5232)');
    assert.equal(stopped.capacity?.exhaustions.length ?? 0, 0, 'no account is held for a crash');
    assert.equal((await workers.registry.snapshot(workers.hostId)).accounts.find(account => account.name === 'crashing')!.eligible, true);
    const config = await loadMasterConfig(workers.root), state = loopState(config);
    // With no durable run record the ending keeps its launch failure on the item; with a record and no Mainworks call, GY-5069 cools the account instead.
    const effects = loopEffects({ sessionScreen: async () => runLogTail(workers.root, launched.run!) });
    const sessions = stopped.sessions!.filter(session => session.kind === 'implementation');
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.id, `worker-a:1`);
    const [judged] = await Promise.all(sessions.map(session => workerLaunchHealth({ config, state, effects, clock: Date.now() } as Cycle, stopped, session)));
    assert.match(judged ?? '', /exited unsuccessfully \(code 1\)/);
    assert.equal(itemFailures(stopped, state.actions).length, 1, 'the crash is one launch failure');
    assert.equal(state.launchBackoff[`cursor:${work.id}`]?.failures, 1, 'the runtime backs off this item');
  } finally { await workers.stop(); }
});
