import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { runLogTail } from '../src/headless-session.js';
import { loadMasterConfig } from '../src/master/config.js';
import { workerLaunchHealth } from '../src/daemon/worker-launch-health.js';
import { advanceFailureRuns, failureHeld, itemFailures } from '../src/daemon/repeated-failure.js';
import { workerPreference } from '../src/model-boundary/worker-preference.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { SessionHandle } from '../src/model/sessions.js';
import type { Principal, Work } from '../src/model.js';

// GY-5736: five of 86 attempts in 6 hours ended because the account ran out of quota, and each item still
// paid an attempt. An attempt its provider's usage limit ended counts toward no bound of the item: not the
// loop's strikes (the three-failures stop), not the three-in-a-row release stop, not the attempt count that
// moves an item to the strong runtimes. It relaunches on another account. Any other ending counts as before.
const proof = 'e2e:usage-limit-attempt-not-counted';
const weeklyLimit = 'ActionRequiredError: Weekly usage limit reached. It resets in 3 days. Buy credits to keep going now, or upgrade your plan for more weekly usage.';

async function createItem(workers: HeadlessWorkers, title: string) {
  const admin = { id: 'fixture-admin', role: 'admin' as const };
  const created = await workers.api(admin, 'POST', 'work', {
    title, why: 'A provider limit is not the item\'s fault.', simplest: 'Leave the bound alone for a quota ending.',
    type: 'chore', priority: 1, criteria: [{ id: 'AC-1', text: 'The worker submits its change.', proofs: ['e2e:create-work-item'] }],
    policy: { checks: ['test'], review: false },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const ready = await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'Exercise a provider limit that ends a run mid-work' });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  return workers.stored(created.body.id);
}

test(`${proof} — a Builder run its provider's limit notice ends takes no strike and relaunches on another account with the commits it finished`, { timeout: 120_000 }, async () => {
  const workers = await headlessWorkers('usage-limit-not-counted', 120, 'builder-limit-zero', false);
  try {
    await workers.configure([
      // The run works and commits until the limit hits (the test's `release`), then prints the notice and exits 1.
      { name: 'spent', kind: 'cursor', wait: true, afterWait: `execFileSync('git', ['add', '-A']); execFileSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@example.invalid', 'commit', '-qm', 'finished before the limit']); console.error(${JSON.stringify(weeklyLimit)}); process.exit(1);` },
      { name: 'next', kind: 'cursor' },
    ]);
    const executable = join(workers.homes.get('spent')!, 'bin/cursor-agent');
    await writeFile(executable, (await readFile(executable, 'utf8')).replace("if (args.includes('Reply with the single word OK.'))", `if (args.includes('Reply with the single word OK.') && fs.existsSync(home + '/release')) { console.error(${JSON.stringify(weeklyLimit)}); process.exit(1); }\nif (args.includes('Reply with the single word OK.'))`));
    const work = await createItem(workers, 'Builder ends on the weekly limit');
    const launched = await workers.dispatch(work, startupOn(account => account === 'spent' ? join(workers.homes.get(account)!, 'started.json') : null));
    assert.equal(launched.account?.environment, 'spent');
    assert.equal(launched.epoch, 1);
    await writeFile(join(workers.homes.get('spent')!, 'release'), '');
    let stopped = await workers.stored(work.id);
    for (let n = 0; n < 2000 && !stopped.capacity?.exhaustions.some(entry => entry.account === 'spent'); n++) { await new Promise(resolve => setTimeout(resolve, 15)); stopped = await workers.stored(work.id); }
    assert.equal(stopped.lease, null, 'the attempt ended');
    assert.equal(stopped.pipeline?.attempts.find(entry => entry.epoch === 1)?.cause, 'Watch supervisor ended attempt 1: the worker ran out of quota');

    // The loop's close step charges no strike, so no run of failures builds toward the stop.
    const config = await loadMasterConfig(workers.root), state = loopState(config);
    const effects = loopEffects({ sessionScreen: async () => runLogTail(workers.root, launched.run!) });
    const sessions = stopped.sessions!.filter(session => session.kind === 'implementation');
    assert.deepEqual(await Promise.all(sessions.map(session => workerLaunchHealth({ config, state, effects, clock: Date.now() } as Cycle, stopped, session))), [null], 'the loop charges no strike');
    assert.deepEqual(itemFailures(stopped, state.actions), []);
    assert.deepEqual(state.launchBackoff, {}, 'the runtime stays usable for this item');

    // The relaunch runs on the other account, from the commit the spent run finished, and finishes.
    const next = await workers.dispatch(stopped, startupOn());
    assert.equal(next.epoch, 2);
    assert.equal(next.account?.environment, 'next', 'the spent account is not launched again');
    // Handed over as for any interrupted attempt: the exhaustion record keeps the finished commit and the next prompt names it.
    const kept = stopped.capacity!.exhaustions.find(entry => entry.account === 'spent')!.partialWork;
    assert.ok(kept.commit, JSON.stringify(kept));
    assert.match(execFileSync('git', ['-C', kept.path ?? workers.root, 'log', '--format=%s', kept.commit], { encoding: 'utf8' }), /finished before the limit/);
    assert.ok((await workers.started('next')).args.join(' ').includes(`its work is kept as commit ${kept.commit}`), 'the relaunch is told to carry the finished commit over');
    assert.equal((await workers.submitted(work.id, 2)).submission?.epoch, 2);
  } finally { await workers.stop(); }
});

const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `quota-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let url: string;
useTestStore('usage-limit-attempt-not-counted', { leaseSeconds: 7200, credentials }, ctx => { ({ url } = ctx); });
const ok = (actor: Principal, path: string, body: unknown = {}) => apiOk(url, token(actor), path, { body });
const view = async (id: string) => ((await api(url, token(coordinator), 'work-snapshot', { headers: { 'X-Mainworks-View': 'coordination' } })).body as { work: Work[] }).work.find(item => item.id === id)!;

async function filed(title: string) {
  // A normal-risk change on a named path: its first attempts go to the fast runtimes.
  const item = await ok(operator, 'work', { title, why: 'w', simplest: 's', type: 'chore', priority: 1, policy: { checks: ['test'], review: true },
    criteria: [{ id: 'AC-1', text: 'docs/notes.md names the quota rule.', proofs: ['unit:works', proof] }] }) as Work;
  await ok(operator, `work/${item.id}/ready`);
  return item;
}
/** One attempt the loop ends on its provider's limit notice, before its session started: claim, then the loop's capacity record. */
async function quotaEnds(id: string, account: string) {
  const claimed = await ok(worker, `work/${id}/claim`) as Work;
  await ok(coordinator, `work/${id}/capacity`, { event: 'exhausted', role: 'worker', epoch: claimed.epoch, profile: 'w1', account, runtime: 'claude',
    reason: weeklyLimit, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), partialWork: { state: 'clean' } });
  return claimed.epoch;
}
/** One attempt that ends with CAUSE, as the worker launcher releases a refused launch. */
async function releasedWith(id: string, cause: string) {
  const claimed = await ok(worker, `work/${id}/claim`) as Work;
  await ok(worker, `work/${id}/release`, { epoch: claimed.epoch, failure: { message: cause } });
  return claimed.epoch;
}
/** The loop's judgement of attempt EPOCH's ended session, its screen showing SCREEN. */
async function judged(item: Work, epoch: number, screen: string, state = loopState()) {
  const config = loopConfig({ hostId: 'machine-a' });
  const startedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const session = { id: `${worker.id}:${epoch}`, kind: 'implementation', epoch, principal: worker.id, runtime: 'claude', host: 'machine-a', state: 'finished', startedAt, runtimeStartedAt: startedAt, subject: item.title } as SessionHandle;
  const reason = await workerLaunchHealth({ config, state, effects: loopEffects({ sessionScreen: async () => screen }), clock: Date.now() } as Cycle, item, session);
  return { reason, state };
}

test(`${proof} — attempts ended by their provider's usage limit count toward no bound of the item; any other ending still counts`, { timeout: 120_000 }, async () => {
  // Three attempts in a row the limit ends before any session starts, each on another account.
  const spent = await filed('Three accounts spent in a row');
  for (const account of ['a1', 'a2', 'a3']) await quotaEnds(spent.id, account);
  let item = await view(spent.id);
  assert.equal(item.epoch, 3);
  assert.equal(item.blocker, null, 'three quota endings do not stop the relaunch');
  assert.equal(workerPreference(item), 'fast', 'three quota endings are not three attempts on the item\'s own work');
  // A session that printed a lease refusal after the loop ended its attempt on the limit takes no strike.
  const quota = await judged(item, 3, 'Lease missing, expired, or superseded');
  assert.equal(quota.reason, null);
  advanceFailureRuns(quota.state, [item], []);
  assert.equal(failureHeld(quota.state.failureRuns[item.id]), false);
  assert.deepEqual(itemFailures(item, quota.state.actions), []);

  // AC-2: three attempts released with one launch refusal still stop the relaunch and count as attempts.
  const refused = await filed('Three launch refusals in a row');
  const refusal = 'Reserving mainworks/gy-1-1 failed: Invalid Mainworks branch name';
  for (let n = 0; n < 3; n++) await releasedWith(refused.id, refusal);
  item = await view(refused.id);
  assert.equal(item.blocker, refusal, 'three equal refusals block the item as before');
  assert.equal(workerPreference(item), 'strong', 'three refused attempts move the item to the strong runtimes');

  // AC-2: a quota ending between them does not break the run of refusals, and the lease refusal of an ordinary ending is a strike.
  const mixed = await filed('Refusals around a spent account');
  await releasedWith(mixed.id, refusal);
  await quotaEnds(mixed.id, 'a4');
  assert.equal(workerPreference(await view(mixed.id)), 'fast', 'one attempt on the item\'s own work');
  await releasedWith(mixed.id, refusal);
  item = await view(mixed.id);
  assert.equal(item.blocker, null, 'two refusals are not yet three');
  assert.equal(workerPreference(item), 'strong', 'two attempts on the item\'s own work move it to the strong runtimes, as before');
  await releasedWith(mixed.id, refusal);
  assert.equal((await view(mixed.id)).blocker, refusal, 'the third refusal blocks, the quota ending between them uncounted');

  const lost = await filed('A lease lost on the item\'s own work');
  const epoch = await releasedWith(lost.id, 'the agent process exited (code 1) while its lease was live');
  const charged = await judged(await view(lost.id), epoch, 'Lease missing, expired, or superseded');
  assert.match(charged.reason ?? '', /lease loss|Lease missing|exited after lease loss/);
  assert.equal(itemFailures(await view(lost.id), charged.state.actions).length, 1, 'an ordinary ending is still a strike');
});
