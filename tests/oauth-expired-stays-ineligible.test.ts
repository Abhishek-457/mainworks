import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';
import { loggedOutAttention } from '../src/cli/master-status.js';
import { checkAccountLive } from '../src/fleet.js';
import { detectLoggedOut, detectPaneLoggedOut } from '../src/master/runtime-prompt.js';
import { runLogTail } from '../src/headless-session.js';
import { loadMasterConfig } from '../src/master/config.js';
import { workerLaunchHealth } from '../src/daemon/worker-launch-health.js';
import { itemFailures } from '../src/daemon/repeated-failure.js';
import { loopState, loopEffects } from './helpers/loop-fixture.js';
import type { Cycle } from '../src/daemon/cycle.js';

// GY-5072: Claude Code's answer once its OAuth login lapses. The stub runtime gives it both to the
// Builder launch and to the live probe, as claude-d did, until the owner signs in again.
const expiry = 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token or refresh your existing token."}}';

async function createItem(workers: HeadlessWorkers, title: string) {
  const admin = { id: 'fixture-admin', role: 'admin' as const };
  const created = await workers.api(admin, 'POST', 'work', {
    title, why: 'An expired login must not count against work.', simplest: 'Move to the next account.',
    type: 'chore', priority: 1, criteria: [{ id: 'AC-1', text: 'The worker submits its change.', proofs: ['e2e:create-work-item'] }],
    policy: { checks: ['test'], review: false },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const ready = await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'Exercise OAuth expiry' });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  return workers.stored(created.body.id);
}

test('unit:oauth-expired-stays-ineligible — the runtime\'s own OAuth expiry answers read as signed out, on a launch and in a pane', () => {
  for (const answer of [expiry, 'OAuth session expired · Please sign in again', 'Failed to authenticate', 'OAuth token has expired. Please obtain a new token or refresh your existing token.'])
    assert.ok(detectLoggedOut(answer), answer);
  assert.ok(detectPaneLoggedOut(`working\n● ${expiry}`));
  assert.ok(detectPaneLoggedOut('⎿ OAuth session expired'));
  assert.equal(detectPaneLoggedOut('I will add a test for Failed to authenticate'), null, 'agent prose quoting it is not a refusal');
});

test('unit:oauth-expired-stays-ineligible — an account answering OAuth expiry on launch and on probe takes no session until a probe passes, and the attempt moves without a strike', { timeout: 120_000 }, async () => {
  const workers = await headlessWorkers('oauth-expired', 120, 'builder-oauth', false);
  const coordinator = { id: 'mainworks-master', role: 'coordinator' as const };
  try {
    // No smokePass: the live probe gets the same expiry answer as the launch.
    await workers.configure([{ name: 'expired', kind: 'claude', failure: expiry }, { name: 'next', kind: 'codex' }]);
    const starts = async () => (await readFile(join(workers.homes.get('expired')!, 'starts'), 'utf8').catch(() => '')).length;

    // The launch reaches the account once, hits the expiry, and the same dispatch relaunches on the next account.
    const work = await createItem(workers, 'OAuth expiry on launch');
    const launched = await workers.dispatch(work, startupOn());
    assert.equal(await starts(), 1);
    assert.equal(launched.epoch, 2, JSON.stringify((await workers.stored(work.id)).capacity));
    const submitted = await workers.submitted(work.id, launched.epoch);
    assert.equal(submitted.containedFailures?.length ?? 0, 0, 'an expired login is not a failed worker step');
    assert.equal(submitted.pipeline?.reworkRounds ?? 0, 0);
    assert.equal(submitted.blocker, null);
    const config = await loadMasterConfig(workers.root), state = loopState(config);
    const first = submitted.sessions!.find(session => session.epoch === 1)!;
    await workerLaunchHealth({ config, state, effects: loopEffects({ sessionScreen: async () => runLogTail(workers.root, first.id) }), clock: Date.now() } as Cycle, submitted, { ...first, state: 'finished' });
    assert.deepEqual(itemFailures(submitted, state.actions), [], 'the loop charges no strike');

    let view = await workers.registry.snapshot(workers.hostId);
    const held = view.accounts.find(account => account.name === 'expired')!;
    assert.equal(held.loggedIn, false);
    assert.equal(held.eligible, false);
    // Lead status names the account and the sign-in command for its home.
    const [line] = loggedOutAttention(view);
    assert.match(line!.text, /^Claude sign-in expired on .* \(expired\): run .+ there$/);
    assert.match(line!.next, new RegExp(`run .*${workers.homes.get('expired')!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*claude`));

    // A live probe that still gets the expiry answer keeps the account signed out and ineligible.
    let doc = await workers.registry.document(coordinator);
    const runtime = doc.runtimes.find(entry => entry.name === 'expired')!;
    const probed = await checkAccountLive(doc.accounts.find(account => account.name === 'expired')!, runtime);
    assert.equal(probed.loggedIn, false, probed.reason ?? '');
    await workers.registry.observe(coordinator, { host: workers.hostId, observations: [{ account: 'expired', quota: probed }] }, crypto.randomUUID());
    view = await workers.registry.snapshot(workers.hostId);
    assert.equal(view.accounts.find(account => account.name === 'expired')!.eligible, false);
    assert.equal(loggedOutAttention(view).length, 1);

    // A further launch never reaches the account.
    const again = await createItem(workers, 'Launch while expired');
    const second = await workers.dispatch(again, startupOn());
    assert.equal(second.epoch, 1, 'the next launch goes straight to another account');
    await workers.submitted(again.id, second.epoch);
    assert.equal(await starts(), 1, 'no further launch reached the expired account');

    // The owner signs in again: the next live probe passes and the account takes sessions again.
    const executable = join(workers.homes.get('expired')!, 'bin/claude');
    await writeFile(executable, (await readFile(executable, 'utf8')).replace(/printf '%s\\n' '[^\n]*' >&2; exit 1\n  fi/, "printf 'OK\\n'; exit 0\n  fi"));
    doc = await workers.registry.document(coordinator);
    const passed = await checkAccountLive(doc.accounts.find(account => account.name === 'expired')!, runtime);
    assert.equal(passed.loggedIn, true, passed.reason ?? '');
    await workers.registry.observe(coordinator, { host: workers.hostId, observations: [{ account: 'expired', quota: passed }] }, crypto.randomUUID());
    view = await workers.registry.snapshot(workers.hostId);
    assert.equal(view.accounts.find(account => account.name === 'expired')!.eligible, true);
    assert.deepEqual(loggedOutAttention(view), []);
  } finally { await workers.stop(); }
});
