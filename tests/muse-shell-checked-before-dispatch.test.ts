import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';
import { brokenShellAttention } from '../src/cli/master-status.js';
import { checkAccountLive } from '../src/fleet.js';
import { loadMasterConfig } from '../src/master/config.js';
import { itemFailures } from '../src/daemon/repeated-failure.js';
import { shellFailurePrefix } from '../src/model/account-quota.js';
import { smokeRegistryAccount } from '../src/runner/roles.js';
import type { SmokeResult } from '../src/runner/pi.js';
import { loopState } from './helpers/loop-fixture.js';
import { patchEnv } from './helpers/env.js';
import { registryDocFixture } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5186: Muse's shell tool runs in its own bubblewrap sandbox, and the session confinement's
// Landlock boundary forbids the mounts a nested sandbox makes: `bubblewrap setup failed before
// command execution: bwrap: Failed to make / slave: Operation not permitted`. On build-host (GY-5025)
// and worker-east (cortex GY-17) a Builder on Muse lost its attempt to that, and Muse was removed by
// hand. A confined launch turns Muse's own sandbox off, and Muse's live account check now asks for
// a shell command under that same confinement before any session is chosen on it: a host where the
// shell still fails holds Muse there, naming the error, and the item starts elsewhere.

const coordinator = { id: 'mainworks-master', role: 'coordinator' as const };
const shellRequest = 'Run the shell command echo "$MAINWORKS_SHELL_CHECK" and reply with exactly what it printed.';

/**
 * Muse's shell tool in the stand-in, placed before its worker flow: for the check's request it runs
 * the command in its own bubblewrap sandbox, which the session confinement refuses, or directly once
 * the launch turned that sandbox off (`--disable-sandbox`) and `turnsOff` says this Muse honors it.
 * It records where and how it ran, and what its sandbox said, in Muse's own data directory, the one
 * place a confined Muse writes.
 */
const shellTool = (turnsOff: boolean) => String.raw`if (args.some(arg => arg.includes('MAINWORKS_SHELL_CHECK'))) {
  const data = (process.env.XDG_DATA_HOME ?? process.env.HOME + '/.local/share') + '/muse';
  fs.mkdirSync(data, { recursive: true });
  const direct = TURNS_OFF && args.includes('--disable-sandbox');
  const run = direct ? ['/bin/sh', '-c', 'echo "$MAINWORKS_SHELL_CHECK"'] : ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--', '/bin/sh', '-c', 'echo "$MAINWORKS_SHELL_CHECK"'];
  let printed = '', sandboxError = '';
  try { printed = execFileSync(run[0], run.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch (error) { sandboxError = String(error.stderr).trim(); }
  fs.appendFileSync(data + '/shell-checks.log', JSON.stringify({ home: process.env.HOME, sandboxOff: args.includes('--disable-sandbox'), direct, request: args.find(arg => arg.includes('MAINWORKS_SHELL_CHECK')), sandboxError }) + '\n');
  const tick = String.fromCharCode(96);
  console.log(sandboxError ? 'I could not run the shell command: ' + tick + 'echo "$MAINWORKS_SHELL_CHECK"' + tick + ' failed before starting: ' + tick + 'bubblewrap setup failed before command execution: ' + sandboxError + tick + '.' : printed);
  process.exit(0);
}`.replace('TURNS_OFF', String(turnsOff));

/** What one check's run recorded: its HOME, whether the launch turned the sandbox off, whether the shell ran directly, the request, and what Muse's own sandbox said when it could not start. */
const runs = async (log: string) => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { home: string; sandboxOff: boolean; direct: boolean; request: string; sandboxError: string });

async function createItem(workers: HeadlessWorkers, title: string) {
  const admin = { id: 'fixture-admin', role: 'admin' as const };
  const created = await workers.api(admin, 'POST', 'work', {
    title, why: 'A shell that cannot start is a host fault, not the item.', simplest: 'Check the shell under the confinement before choosing the account.',
    type: 'chore', priority: 1, criteria: [{ id: 'AC-1', text: 'The worker submits its change.', proofs: ['e2e:create-work-item'] }],
    policy: { checks: ['test'], review: false },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'Exercise the Muse shell check' })).status, 200);
  return workers.stored(created.body.id);
}

test('e2e:muse-shell-checked-before-dispatch — a Muse whose shell cannot start under the session confinement is held by its live check, with the shell error, before any item is dispatched to it; one whose shell runs there is chosen again', { timeout: 120_000 }, async t => {
  // Muse keeps its state under the XDG directories of its account home; no inherited XDG variable moves them.
  patchEnv({ XDG_DATA_HOME: undefined, XDG_CONFIG_HOME: undefined }, t);
  const workers = await headlessWorkers('muse-shell-check', 120, 'muse-shell-check', false);
  try {
    await workers.configure([
      { name: 'muse', kind: 'muse', wait: true, smokePass: true },
      { name: 'next', kind: 'codex' },
    ]);
    const museHome = workers.homes.get('muse')!, executable = join(museHome, 'bin/muse'), checks = join(museHome, '.local/share/muse/shell-checks.log');
    const stub = await readFile(executable, 'utf8');
    // The stand-in's shell tool goes before the fixture's own answer to the check, so it decides how this Muse's shell runs.
    const muse = (shell: string) => writeFile(executable, stub.replace("const home = process.env.RUNTIME_HOME, args = process.argv.slice(2);", `const home = process.env.RUNTIME_HOME, args = process.argv.slice(2);\n${shell}`));
    await muse(shellTool(false));
    // As a fresh install registers Muse: an account no live check has passed yet.
    await workers.registry.mutate(coordinator, 'account.set', { account: { enabled: true, maxSessions: null, name: 'muse', runtime: 'muse', model: 'fixture', credential: { host: workers.hostId, home: museHome } }, reason: 'a Muse account never checked' }, randomUUID());
    // The loop confines each session against its own coordinator checkout; the check takes the same root.
    const probe = { coordinatorRoot: workers.root };

    // This host's Muse cannot start its shell under the confinement: its sandbox is refused there.
    const work = await createItem(workers, 'Muse shell fails under confinement');
    const launched = await workers.dispatch(work, undefined, { accounts: ['muse', 'next'], probe });
    assert.equal(launched.runtime, 'codex', 'the item starts on the next account, not on Muse');
    assert.equal(launched.epoch, 1);
    const first = await workers.submitted(work.id, launched.epoch);
    // The check ran where a session runs: under the session confinement, with Muse's own sandbox turned off, and that sandbox was refused inside it.
    const [failedCheck] = await runs(checks);
    assert.match(failedCheck.sandboxError, /^bwrap: \S.*\S$/, "Muse's own sandbox could not start under the confinement");
    const shellError = `I could not run the shell command: \`echo "$MAINWORKS_SHELL_CHECK"\` failed before starting: \`bubblewrap setup failed before command execution: ${failedCheck.sandboxError}\`.`;
    const held = `muse is broken: its shell failed before running commands: ${shellError}; checked again within 30 minutes`;
    assert.deepEqual(launched.account?.skipped.map(skip => [skip.environment, skip.reason]), [['muse', held]], 'selection passed Muse over with its shell error');
    assert.equal(first.pipeline?.attempts.length, 1, 'one attempt, on codex');
    assert.ok(first.sessions?.every(session => session.runtime === 'codex'), 'no Muse session was ever started for the item');
    assert.equal(existsSync(join(museHome, 'started.json')), false, 'Muse was never launched as a worker');

    // No strike, no hold and no blocker on the item: the runtime is held on the host.
    const config = await loadMasterConfig(workers.root), state = loopState(config);
    assert.deepEqual(itemFailures(first, state.actions), []);
    assert.deepEqual(state.launchBackoff, {});
    assert.equal(first.blocker, null);
    assert.equal(first.submission?.epoch, launched.epoch);

    const view = await workers.registry.snapshot(workers.hostId);
    const account = view.accounts.find(entry => entry.name === 'muse')!;
    assert.equal(account.quota, 'broken');
    assert.equal(account.reason, `shell failed before running commands: ${shellError}`);
    assert.equal(account.eligible, false);
    assert.equal(account.ineligible, held);
    assert.deepEqual(brokenShellAttention(view).map(line => [line.subject, line.text]), [['runtime muse', `The muse runtime cannot start its shell on ${workers.hostId}: ${shellError}`]]);
    assert.notEqual(view.accounts.find(entry => entry.name === 'next')!.quota, 'broken', 'another runtime stays eligible');

    // The check ran where a session runs: under the session confinement, with Muse's own sandbox turned off, writing through Muse's state grant.
    assert.deepEqual((await runs(checks)).map(check => [check.home, check.sandboxOff, check.direct, check.request]), [['/tmp/home', true, false, shellRequest]]);

    // The same Muse, unconfined, starts its sandbox and passes: only a check under the confinement can see this fault.
    const registry = await workers.registry.document(coordinator);
    const unconfined = await checkAccountLive(registry.accounts.find(entry => entry.name === 'muse')!, registry.runtimes.find(entry => entry.name === 'muse')!, { now: () => Date.now(), coordinatorRoot: null });
    assert.equal(unconfined.state, 'available', 'unconfined, the same shell command runs');
    const loose = (await runs(checks))[1]!;
    assert.deepEqual([loose.home, loose.sandboxOff, loose.direct, loose.sandboxError], [museHome, false, false, ''], 'an unconfined check carries no sandbox-off flag, keeps the account home, and its sandbox starts');

    // A Muse whose shell runs under the confinement, as one that honors the sandbox-off flag, passes the same check once its hold is due and is chosen again.
    await muse(shellTool(true));
    const later = Date.now() + 31 * 60_000;
    const second = await createItem(workers, 'Muse shell runs under confinement');
    const again = await workers.dispatch(second, startupOn(account => account === 'muse' ? join(museHome, 'started.json') : null), { accounts: ['muse', 'next'], probe: { ...probe, now: () => later } });
    assert.equal(again.runtime, 'muse', 'the Muse whose shell runs under the confinement is chosen');
    assert.deepEqual(again.account?.skipped, []);
    await writeFile(join(museHome, 'release'), '');
    const done = await workers.submitted(second.id, again.epoch);
    assert.equal(done.pipeline?.attempts.length, 1);
    const restored = await workers.registry.snapshot(workers.hostId);
    assert.equal(restored.accounts.find(entry => entry.name === 'muse')!.quota, 'available');
    assert.equal(brokenShellAttention(restored).length, 0, 'the attention line is gone once the shell runs');
    const last = (await runs(checks)).at(-1)!;
    assert.deepEqual([last.home, last.sandboxOff, last.direct, last.sandboxError], ['/tmp/home', true, true, ''], 'the passing check was confined too, and ran its shell directly');
  } finally { await workers.stop(); }
});

test('unit:muse-shell-checked-before-dispatch — the check reads each failure for what it is: a shell that did not start carries its error, a provider limit stays a limit and a login refusal stays a login refusal', async () => {
  const cwd = await temporaryDirectory('muse-shell-readings');
  const registry = registryDocFixture({ runtimes: ['muse'], accounts: [{ name: 'muse-a', runtime: 'muse', model: 'default', credential: { host: 'host-a', home: null } }], roles: [{ name: 'worker', accounts: ['muse-a'], concurrency: 1 }] });
  const account = registry.accounts[0]!, runtime = registry.runtimes[0]!;
  const check = (script: string) => smokeRegistryAccount({ name: account.name, kind: 'muse', home: null, fleet: { runtime: 'muse', contract: runtime.launch, model: 'default', modelId: null, session: 'smoke', reason: 'live account check' } },
    { cwd, command: process.execPath, commandArgs: ['-e', script, '--'], shell: true, coordinatorRoot: null, timeoutMs: 10_000 });

  // Muse answered without running the command and named its sandbox's error: that line is the reason, whole.
  const line = 'I could not run the shell command: `echo "$MAINWORKS_SHELL_CHECK"` failed before starting: `bubblewrap setup failed before command execution: bwrap: Failed to make / slave: Operation not permitted`.';
  const refused = await check(`console.log(${JSON.stringify(line)})`);
  assert.deepEqual([refused.ok, refused.error, refused.shellFailed], [false, line, true]);
  // It answered with nothing to go on: still a shell that did not start.
  const silent = await check(`console.log('I could not run the command.')`);
  assert.deepEqual([silent.ok, silent.error, silent.shellFailed], [false, 'The shell check printed no output from a shell command', true]);
  // It refused the login before any shell: a login refusal, never a shell failure.
  const login = 'missing meta credentials: run `muse login`';
  const loggedOut = await check(`console.error(${JSON.stringify(login)}); process.exit(1)`);
  assert.deepEqual([loggedOut.ok, loggedOut.error, loggedOut.shellFailed], [false, login, undefined]);
  // Its shell ran: a pass.
  const ran = await check(`console.log(process.env.MAINWORKS_SHELL_CHECK)`);
  assert.deepEqual([ran.ok, ran.error, ran.shellFailed], [true, null, undefined]);

  // What each reading holds: Muse is always asked for its shell command, and only a shell that did not start carries the shell error.
  const now = Date.parse('2026-12-07T07:00:00Z');
  const live = async (result: SmokeResult) => {
    const asked: boolean[] = [];
    const quota = await checkAccountLive(account, runtime, { now: () => now, smoke: async (_target, options) => { asked.push(options?.shell === true); return result; } });
    assert.deepEqual(asked, [true], 'the check asks Muse for a shell command');
    return quota;
  };
  const limit = "You've hit your usage limit. Try again in 5 minutes.";
  assert.deepEqual(await live({ ok: false, error: limit }), { loggedIn: true, state: 'exhausted', usage: [], since: new Date(now).toISOString(), resetsAt: new Date(now + 5 * 60_000).toISOString(), reason: limit, session: 'named' }, 'a provider limit is held until the reset it names, with the provider sentence');
  const out = await live(loggedOut);
  assert.deepEqual([out.loggedIn, out.state, out.reason], [false, 'broken', login], 'a login refusal holds the account logged out, in its own words');
  const shell = await live(refused);
  assert.deepEqual([shell.loggedIn, shell.state, shell.fault ?? null], [true, 'broken', null]);
  assert.equal(shell.reason, `${shellFailurePrefix}${line}`, 'a shell that did not start holds the runtime with its error');
  assert.deepEqual(await live(ran), { loggedIn: true, state: 'available', usage: [], since: new Date(now).toISOString(), resetsAt: null, reason: null }, 'a shell that ran restores the account');
});
