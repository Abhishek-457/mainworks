import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { sessionCooldown } from '../src/hosts.js';
import { readHostAccountReadiness } from '../src/host-account-readiness.js';
import { runRemoteSession } from '../src/remote-session.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';

// GY-5033: of the 58 attempts in the 24 h to 03:45Z on 2026-12-06 that the watch supervisor ended because the
// agent exited code 1 under a live lease, 41 share one last log line: Cursor's "Error: Authentication required.
// Please run 'agent login' first, or set CURSOR_API_KEY environment variable." Those Builders went to a build
// machine where the account's login is not, started, printed that and exited 1. runRemoteSession returned the 1,
// so the attempt ended, and the host still counted as ready for the account, so the next launch went there again.
// The replay below is one such ending: the build machine's session starts the agent, which prints the refusal and exits 1.
const proof = 'unit:exit-one-live-lease-cause-pinned';
const refusal = "Error: Authentication required. Please run 'agent login' first, or set CURSOR_API_KEY environment variable.";

/** A build machine whose run-session starts the agent, which prints `line` on stderr and exits `status`. */
async function buildMachine(label: string, line: string, status: number) {
  const directory = await temporaryDirectory(label);
  const { root } = await gitRepo({ root: join(directory, 'repo'), files: { 'base.txt': 'base' } });
  const bin = join(directory, 'bin'), hostsFile = join(directory, 'hosts.json'), target = `gy-compute@${label}`;
  await mkdir(bin);
  await writeFile(join(bin, 'ssh'), `#!/bin/sh\nfor arg; do case "$arg" in -fNM|-O) exit 0;; esac; done\nprintf '\\036mainworks-started 1\\n' >&2\nprintf '%s\\n' ${JSON.stringify(line)} >&2\nexit ${status}\n`);
  await chmod(join(bin, 'ssh'), 0o755);
  await writeFile(hostsFile, JSON.stringify([{ target, sessions: 2, addedAt: new Date().toISOString() }]));
  const run: ChildRun = async (command, args, options) => {
    if (command === 'docker') return args[0] === 'images' ? '' : `sha256:${'ab'.repeat(32)}`;
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run')) return `run trial-${label}`;
    if (command === 'ssh') return '';
    return defaultChildRun(command, args, options);
  };
  return { directory, root, bin, hostsFile, target, run };
}

test(`${proof} — a Builder signed out on a build machine is relaunched on this machine with no strike, and that account stays off the host`, { timeout: 60_000 }, async () => {
  const host = await buildMachine('signed-out', refusal, 1);
  const localRan = join(host.directory, 'ran');
  let printed = '', local = false;
  const sink = { write(text: string) { printed += text; return true; } } as NodeJS.WritableStream;
  const code = await withEnv({ PATH: `${host.bin}:${process.env.PATH}` }, () => runRemoteSession({ target: host.target, worktree: host.root, homes: [], account: 'cursor', cli: join(host.directory, 'cli'), hostsFile: host.hostsFile, run: host.run,
    argv: [process.execPath, '-e', 'process.exit(1)'], localArgv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(localRan)}, 'here')`],
    env: {}, startupTimeoutMs: 30_000, onLocal: () => { local = true; }, output: sink, errors: sink }));
  assert.match(printed, /Authentication required/, 'the agent started on the build machine and refused there');
  assert.equal(code, 0, `the attempt goes on instead of ending on exit 1: ${printed}`);
  assert.ok(local && existsSync(localRan), `the attempt is relaunched on this machine: ${printed}`);
  assert.match(printed, /cursor is signed out on gy-compute@signed-out: Error: Authentication required\..*Starting this attempt on this machine\./, 'the run log names the cause in one line');
  const readiness = await readHostAccountReadiness(host.target, 'cursor', host.hostsFile);
  assert.equal(readiness?.ok, false, 'the next cursor launch is kept off this host');
  assert.match(readiness?.reason ?? '', /Authentication required/, 'the cause is recorded with the hold');
  assert.equal(await sessionCooldown(host.target, host.hostsFile), null, 'one signed-out account does not pause the host for the others');
});

test(`${proof} — an agent that fails on the build machine for any other reason still ends the attempt with its own exit`, { timeout: 60_000 }, async () => {
  const host = await buildMachine('code-fault', 'TypeError: cannot read properties of undefined', 1);
  let printed = '', local = false;
  const sink = { write(text: string) { printed += text; return true; } } as NodeJS.WritableStream;
  const code = await withEnv({ PATH: `${host.bin}:${process.env.PATH}` }, () => runRemoteSession({ target: host.target, worktree: host.root, homes: [], account: 'cursor', cli: join(host.directory, 'cli'), hostsFile: host.hostsFile, run: host.run,
    argv: [process.execPath, '-e', 'process.exit(1)'], localArgv: [process.execPath, '-e', 'process.exit(0)'], env: {}, startupTimeoutMs: 30_000, onLocal: () => { local = true; }, output: sink, errors: sink }));
  assert.equal(code, 1, printed);
  assert.equal(local, false, printed);
  assert.equal((await readHostAccountReadiness(host.target, 'cursor', host.hostsFile))?.ok, true, 'the agent started there, so the host stays ready for the account');
});
