import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';
import { brokenShellAttention, checkFaultAttention } from '../src/cli/master-status.js';
import { checkAccountLive, nextLiveCheck, observeAccount } from '../src/fleet.js';
import { hostAccountCheck } from '../src/host-accounts.js';
import { daemonEffects } from '../src/daemon/effects-production.js';
import { loadMasterConfig } from '../src/master/config.js';
import { workerLaunchHealth } from '../src/daemon/worker-launch-health.js';
import { itemFailures } from '../src/daemon/repeated-failure.js';
import { loopState } from './helpers/loop-fixture.js';
import { liveRun } from '../src/runner/registry.js';
import type { Cycle } from '../src/daemon/cycle.js';

// GY-5055: overnight on 2026-12-06 the muse runtime's shell failed before every command and the loop kept
// launching it (40+ attempts on GY-5048, GY-5053 and GY-5054). This is the end of GY-5054 epoch 14's run log:
// the session worked 2.5 minutes with file tools only, then exited 0 without submitting.
const failure = '`node $CLI status GY-5054` failed before starting: `bubblewrap setup failed before command execution: bwrap: Failed to make / slave: Operation not permitted`.';
const museEnding = [
  'Execution blocked — the sandbox shell is down, so I could not read GY-5054 or implement it.', '', 'What I observed:', '',
  `- ${failure}`,
  '- `muse.bash` with `sandbox_permissions: require_escalated` for the same command was denied: `unsandboxed execution requires human approval, but approval prompts are disabled`.',
  '- `muse.bash` with `shell: zsh` (`echo hi`) failed identically with the bwrap make-slave error.', '',
  'I used file tools instead. `tests/e2e-smoke-pinned.test.ts` holds the bound proof `unit:e2e-smoke-pinned`.', '',
  'Per the autonomy contract I would have recorded this with `node $CLI blocked GY-5054 14` naming the command and the bwrap error. That command needs the same shell, so recording is also impossible. No code was changed.',
];
const coordinator = { id: 'mainworks-master', role: 'coordinator' as const };

async function createItem(workers: HeadlessWorkers, title = 'Shell failure moves the work') {
  const admin = { id: 'fixture-admin', role: 'admin' as const };
  const created = await workers.api(admin, 'POST', 'work', {
    title, why: 'A broken shell is a host fault, not the item.', simplest: 'Hold the runtime on the host.',
    type: 'chore', priority: 1, criteria: [{ id: 'AC-1', text: 'The worker submits its change.', proofs: ['e2e:create-work-item'] }],
    policy: { checks: ['test'], review: false },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'Exercise shell failure' })).status, 200);
  return workers.stored(created.body.id);
}

test('unit:shell-failure-marks-runtime-broken — a Builder whose shell never started marks its runtime broken on the host, takes no strike, relaunches elsewhere, and returns only after a live shell check', { timeout: 120_000 }, async () => {
  const workers = await headlessWorkers('shell-failure-broken', 120, 'shell-broken', false);
  try {
    await workers.configure([
      { name: 'muse', kind: 'muse', wait: true, smokePass: true, afterWait: `for (const line of ${JSON.stringify(museEnding)}) console.log(line); process.exit(0);` },
      { name: 'muse-twin', kind: 'muse', smokePass: true },
      { name: 'next', kind: 'codex' },
    ]);
    // A second account of the same runtime on the same machine; its live checks run the same muse, ending the same way.
    const museHome = workers.homes.get('muse')!, twinHome = workers.homes.get('muse-twin')!, shellDown = join(museHome, 'shell-down');
    // GY-5186: Muse's live check asks for a shell command from the start; this Muse runs it unless its shell is down.
    const executable = join(museHome, 'bin/muse');
    const shellCheck = [
      "if (args.some(arg => arg.includes('MAINWORKS_SHELL_CHECK'))) {",
      `  if (fs.existsSync(${JSON.stringify(shellDown)})) {`,
      "    console.log('Execution blocked — the sandbox shell is down, so I could not run the command.');",
      "    console.log('- `echo \"$MAINWORKS_SHELL_CHECK\"` failed before starting: ' + " + JSON.stringify(failure) + ");",
      "  } else console.log(execFileSync('/bin/sh', ['-c', 'echo \"$MAINWORKS_SHELL_CHECK\"'], { encoding: 'utf8' }).trim());",
      "  process.exit(0);",
      "}",
    ].join('\n');
    await writeFile(executable, (await readFile(executable, 'utf8')).replace("const home = process.env.RUNTIME_HOME, args = process.argv.slice(2);", `const home = process.env.RUNTIME_HOME, args = process.argv.slice(2);\n${shellCheck}`));
    await writeFile(join(twinHome, 'release'), '');
    await workers.registry.mutate(coordinator, 'account.set', { account: { enabled: true, maxSessions: null, name: 'muse-twin', runtime: 'muse', model: 'fixture', credential: { host: workers.hostId, home: twinHome } }, reason: 'same runtime' }, randomUUID());
    // A live check before the failure leaves a pass in the host's check cache.
    const initial = await workers.registry.document(coordinator);
    assert.equal((await checkAccountLive(initial.accounts.find(entry => entry.name === 'muse')!, initial.runtimes.find(entry => entry.name === 'muse')!)).state, 'available');
    const work = await createItem(workers);
    const launched = await workers.dispatch(work, startupOn(account => account === 'muse' ? join(museHome, 'started.json') : null), { accounts: ['muse', 'next'] });
    assert.equal(launched.runtime, 'muse');
    await writeFile(join(museHome, 'release'), '');
    let stopped = await workers.stored(work.id);
    for (let n = 0; n < 2000 && (liveRun(workers.agentName) || !stopped.pipeline?.attempts.some(attempt => attempt.epoch === launched.epoch && attempt.endedAt)); n++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      stopped = await workers.stored(work.id);
    }
    const end = stopped.pipeline!.attempts.find(attempt => attempt.epoch === launched.epoch)!;
    assert.match(end.cause ?? '', /the agent process exited \(code 0\) while its lease was live/);
    assert.equal(stopped.submission?.epoch ?? null, null);

    // The loop's health read of the ended session, through the real registry write.
    const config = await loadMasterConfig(workers.root), state = loopState(config);
    const deps = { snapshot: async () => ({ work: [stopped], now: new Date().toISOString() }), mutate: async () => { throw new Error('unexpected mutation'); } };
    const effects = daemonEffects(workers.root, config, deps);
    const outcome = await workerLaunchHealth({ config, state, effects, clock: Date.now() } as Cycle, stopped, { ...stopped.sessions![0]!, state: 'finished' });
    assert.equal(outcome, `The muse runtime cannot start its shell on this host: ${failure}`);
    assert.deepEqual(itemFailures(stopped, state.actions), [], 'the loop charges no strike');
    assert.deepEqual(state.launchBackoff, {}, 'the item is not held; the runtime is');
    assert.equal(stopped.containedFailures?.length ?? 0, 0);
    assert.equal(stopped.pipeline?.reworkRounds ?? 0, 0);
    assert.equal(stopped.blocker, null);

    const view = await workers.registry.snapshot(workers.hostId);
    for (const name of ['muse', 'muse-twin']) {
      const account = view.accounts.find(entry => entry.name === name)!;
      assert.equal(account.quota, 'broken', `${name} is broken on this host`);
      assert.equal(account.reason, `shell failed before running commands: ${failure}`);
    }
    assert.notEqual(view.accounts.find(entry => entry.name === 'next')!.quota, 'broken', 'another runtime stays eligible');
    assert.deepEqual(brokenShellAttention(view).map(line => [line.subject, line.text]), [['runtime muse', `The muse runtime cannot start its shell on ${workers.hostId}: ${failure}`]]);

    // The host's cached live pass from before the failure is older than the mark, so folding it keeps the runtime broken.
    const before = await workers.registry.document(coordinator);
    const museAccount = before.accounts.find(entry => entry.name === 'muse')!;
    const cachedPass = hostAccountCheck(museHome)?.quota;
    assert.equal(cachedPass?.state, 'available', 'the host holds a live pass from before the failure');
    const reread = await observeAccount(museAccount, before.runtimes.find(entry => entry.name === 'muse')!, {}, before.accounts);
    await workers.registry.observe(coordinator, { host: workers.hostId, observations: [{ account: 'muse', quota: reread.quota }] }, randomUUID());
    assert.equal((await workers.registry.snapshot(workers.hostId)).accounts.find(entry => entry.name === 'muse')!.quota, 'broken', 'an older cached pass never restores a broken shell');

    // The item relaunches on another eligible account and is submitted there.
    const next = await workers.dispatch(stopped);
    assert.equal(next.runtime, 'codex');
    assert.equal(next.epoch, launched.epoch + 1);
    await workers.submitted(work.id, next.epoch);

    // A live check whose agent never runs a shell command keeps the runtime broken; one that runs it restores it.
    const doc = await workers.registry.document(coordinator);
    const runtime = doc.runtimes.find(entry => entry.name === 'muse')!;
    const live = async (probe: Parameters<typeof checkAccountLive>[2] = {}) => {
      const account = (await workers.registry.document(coordinator)).accounts.find(entry => entry.name === 'muse')!;
      const quota = await checkAccountLive(account, runtime, probe);
      await workers.registry.observe(coordinator, { host: workers.hostId, observations: [{ account: account.name, quota }] }, randomUUID());
      return quota;
    };
    await writeFile(shellDown, '');
    const failed = await live();
    assert.equal(failed.state, 'broken');
    assert.match(failed.reason ?? '', /^shell failed before running commands: /);
    assert.equal(brokenShellAttention(await workers.registry.snapshot(workers.hostId)).length, 1, 'still named while its shell is down');

    // A bwrap failure during the live shell check advances since instead of recording a check environment fault.
    const later = Date.parse(failed.since!) + 31 * 60_000;
    const bwrapFailed = await live({ now: () => later, smoke: async (_target, options) => { assert.equal(options?.shell, true); return { ok: false, error: 'bwrap: Failed to make / slave: Operation not permitted' }; } });
    assert.equal(bwrapFailed.state, 'broken');
    assert.equal(bwrapFailed.fault ?? null, null, 'a bwrap error during a shell check is not a check environment fault');
    assert.equal(bwrapFailed.since, new Date(later).toISOString(), 'bwrap failure advances since so the next check waits 30 minutes');
    assert.match(bwrapFailed.reason ?? '', /^shell failed before running commands: .*bwrap:/i);
    assert.ok(nextLiveCheck(bwrapFailed) > later);
    const afterBwrap = await workers.registry.snapshot(workers.hostId);
    assert.deepEqual(checkFaultAttention(afterBwrap), [], 'no contradictory checkFaultAttention line');
    assert.equal(brokenShellAttention(afterBwrap).length, 1);

    // A provider rate limit during the live shell check keeps the shell-broken mark so the next check still requires a shell command.
    const rateLimitedAt = later + 31 * 60_000;
    const rateLimited = await live({ now: () => rateLimitedAt, smoke: async (_target, options) => { assert.equal(options?.shell, true); return { ok: false, error: "You've hit your usage limit. Try again in 5 minutes." }; } });
    assert.equal(rateLimited.state, 'broken', 'rate limit during shell check does not drop the broken-shell hold');
    assert.match(rateLimited.reason ?? '', /^shell failed before running commands: /);

    await rm(shellDown);
    const passed = await live({ now: () => rateLimitedAt + 31 * 60_000 });
    assert.equal(passed.state, 'available', 'a live check that ran a shell command restores the runtime');
    const restored = await workers.registry.snapshot(workers.hostId);
    assert.equal(restored.accounts.find(entry => entry.name === 'muse')!.quota, 'available');
    const selected = await workers.registry.select(coordinator, { host: workers.hostId, role: 'worker', principal: 'worker-a', work: null, group: null, exclude: ['next', 'muse-twin'], observations: [] }, randomUUID());
    assert.equal((selected.account as { name: string } | null)?.name, 'muse', 'the restored account is selected again');
  } finally { await workers.stop(); }
});

// GY-5189: at 06:50Z on 2026-12-07 an opencode Builder's summary said nested bubblewrap failed in a test
// while its own shell commands ran, and the runtime was held as unable to start its shell. Only what the
// runtime printed as a tool result or error counts; the agent's own words never do.
const bwrapError = 'bwrap: Failed to make / slave: Operation not permitted';
const opencodeRow = (type: string, part: Record<string, unknown>) => JSON.stringify({ type, timestamp: 1796600000000, sessionID: 'ses_gy5189', part: { id: `prt_${type}`, sessionID: 'ses_gy5189', messageID: 'msg_gy5189', ...part } });
const bashTool = (command: string, state: Record<string, unknown>) => opencodeRow('tool_use', { type: 'tool', callID: 'call_1', tool: 'bash', state: { input: { command, description: command }, time: { start: 1, end: 2 }, ...state } });
const talkerEnding = [
  bashTool('npm run build', { status: 'completed', output: 'build ok\n', title: 'npm run build', metadata: { output: 'build ok\n', exit: 0 } }),
  bashTool('node --test tests/sandbox.test.ts', { status: 'completed', output: `not ok 1 - nested sandbox\n  error: '${bwrapError}'\n`, title: 'node --test', metadata: { exit: 1 } }),
  opencodeRow('text', { type: 'text', text: `The nested bubblewrap test failed: \`${bwrapError}\`; bwrap setup failed inside the test sandbox, so I left that test to the merge trial.` }),
];
const brokenEnding = [
  bashTool('node $CLI status GY-5189', { status: 'error', error: `bubblewrap setup failed before command execution: ${bwrapError}` }),
  opencodeRow('text', { type: 'text', text: 'My shell does not run commands here, so I stopped.' }),
];

test('unit:shell-failure-marks-runtime-broken — an opencode Builder whose words mention bwrap failing keeps its runtime; one whose bash tool result shows the bwrap error holds it', { timeout: 120_000 }, async () => {
  const workers = await headlessWorkers('shell-failure-words', 120, 'shell-words', false);
  try {
    const ending = (rows: string[]) => `for (const line of ${JSON.stringify(rows)}) console.log(line); process.exit(0);`;
    await workers.configure([
      { name: 'talker', kind: 'opencode', wait: true, smokePass: true, afterWait: ending(talkerEnding) },
      { name: 'broken', kind: 'opencode', wait: true, smokePass: true, afterWait: ending(brokenEnding) },
    ]);
    const config = await loadMasterConfig(workers.root);
    const run = async (account: string) => {
      const work = await createItem(workers, `Shell failure read from ${account}`), home = workers.homes.get(account)!;
      const launched = await workers.dispatch(work, startupOn(name => name === account ? join(home, 'started.json') : null), { accounts: [account] });
      await writeFile(join(home, 'release'), '');
      let stopped = await workers.stored(work.id);
      for (let n = 0; n < 2000 && (liveRun(workers.agentName) || !stopped.pipeline?.attempts.some(attempt => attempt.epoch === launched.epoch && attempt.endedAt)); n++) {
        await new Promise(resolve => setTimeout(resolve, 10));
        stopped = await workers.stored(work.id);
      }
      const state = loopState(config);
      const deps = { snapshot: async () => ({ work: [stopped], now: new Date().toISOString() }), mutate: async () => { throw new Error('unexpected mutation'); } };
      const outcome = await workerLaunchHealth({ config, state, effects: daemonEffects(workers.root, config, deps), clock: Date.now() } as Cycle, stopped, { ...stopped.sessions![0]!, state: 'finished' });
      return { outcome, quota: (await workers.registry.snapshot(workers.hostId)).accounts.find(entry => entry.name === account)!.quota };
    };

    const talker = await run('talker');
    assert.doesNotMatch(talker.outcome ?? '', /cannot start its shell/, 'the agent\'s own words about bwrap hold nothing');
    assert.notEqual(talker.quota, 'broken');

    const broken = await run('broken');
    assert.equal(broken.outcome, `The opencode runtime cannot start its shell on this host: bubblewrap setup failed before command execution: ${bwrapError}`);
    assert.equal(broken.quota, 'broken');
  } finally { await workers.stop(); }
});
