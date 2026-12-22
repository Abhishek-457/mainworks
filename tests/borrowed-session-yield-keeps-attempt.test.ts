import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { builtEntry } from '../bin/built-entry.mjs';
import { supervise } from '../src/session-watch.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { sessionCooldown } from '../src/hosts.js';
import { runRemoteSession } from '../src/remote-session.js';
import { withEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { readWhenPresent, until, untilMirrors } from './helpers/until.js';
import { git, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-5225: the code-143 live-lease exits of GY-5194, GY-5223 and GY-5225 each ended on the build machine's helper line
// "mainworks-host-shim: yielded borrowed share": the Builder session held a borrowed session share there, another
// install took its share back, the helper was sent SIGTERM and exited 143, and the watch supervisor released the
// lease as an agent exit. The attempt now goes on on this machine, under the same lease, from the work the session
// mirrored here. The host runs the real helper; the reclaim is the SIGTERM the reclaiming helper sends to the pid
// the borrowed slot records.

const proof = 'integration:borrowed-session-yield-keeps-attempt';
const image = 'mainworks-trial:borrowed-session';
const target = 'gy-compute@sharehost';
const runtime = `#!/bin/sh
date +%s%N > progress.txt
: > .waiting
while :; do sleep 0.05; done
`;
let hosts: ShardHostsFixture, worktree: string, cli: string, holder: ChildProcess | undefined, restoreEnv: (() => void) | undefined;

before(async () => {
  hosts = await shardHosts('borrowed-session', ['sharehost'], { [image]: `sha256:${'b0b0'.repeat(16)}` });
  const state = join(hosts.home('sharehost'), '.mainworks', 'shares-state');
  await mkdir(state, { recursive: true });
  await writeFile(join(hosts.home('sharehost'), '.mainworks', 'shares.json'), JSON.stringify({ totals: { shards: 2, containers: 2, sessions: 2 }, owner: { shards: 1, containers: 1, sessions: 1 } }));
  // This install's own session slot is taken, so the session below runs on a borrowed one.
  holder = spawn('python3', ['-c', 'import fcntl, json, os, sys, time\nfd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)\nfcntl.flock(fd, fcntl.LOCK_EX)\nos.write(fd, json.dumps({"install": "owner", "pid": os.getpid(), "borrowed": False}).encode())\nprint("held", flush=True)\ntime.sleep(600)', join(state, 'run-sessions-424242-0')], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(holder.stdout!, 'data');
  const repository = await shardRepository('borrowed-session-repo', [], { 'bin/codex': runtime, '.gitignore': '.waiting\n' });
  git(repository.root, 'update-index', '--chmod=+x', 'bin/codex'); git(repository.root, 'commit', '-qm', 'runtime executable');
  worktree = join(await temporaryDirectory('borrowed-session-worktrees'), 'GY-1-1');
  git(repository.root, 'worktree', 'add', '-q', '-b', 'mainworks/gy-1-1', worktree);
  const tools = await temporaryDirectory('borrowed-session-cli');
  cli = join(tools, 'mainworks.mjs');
  await writeFile(cli, 'console.log("no call expected")\n');
  restoreEnv = patchEnv({ PATH: `${hosts.bin}:${worktree}/bin:${join(process.execPath, '..')}:${process.env.PATH}`, MAINWORKS_SESSION_SYNC_SECONDS: '0.1', MAINWORKS_TRIAL_IMAGE: image });
});
after(() => { holder?.kill(); restoreEnv?.(); });

test(`${proof} — a Builder session whose borrowed share is taken back goes on on this machine under the same lease, from its mirrored work`, { timeout: 300_000 }, async () => {
  const released: string[] = [];
  const renew = async () => ({ lease: { epoch: 1, expiresAt: new Date(Date.now() + 120_000).toISOString() }, updatedAt: new Date().toISOString() });
  const here = join(worktree, '.ran-here');
  // The attempt's local form: it records that it started on this machine with the session's mirrored work, then waits for the test.
  const local = [process.execPath, '-e', `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(here)}, String(fs.existsSync('progress.txt'))); const t = setInterval(() => { if (fs.existsSync('.go')) { clearInterval(t); } }, 50);`];
  const cwd = process.cwd();
  process.chdir(worktree);
  try {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const built = builtEntry(root, 'cli');
    const entry = built ? [built] : ['--import', createRequire(join(root, 'package.json')).resolve('tsx'), join(root, 'src', 'cli.ts')];
    const supervised = supervise(process.execPath, [...entry, 'host', 'session', target, '--env', 'PATH', '--local', JSON.stringify(local), '--cli', cli, '--', join(worktree, 'bin', 'codex')], 1, renew as any,
      { session: { surrender: async cause => { released.push(cause); } } });
    const runs = join(hosts.home('sharehost'), '.mainworks', 'runs');
    const checkout = await until(() => existsSync(runs) ? readdirSync(runs).map(name => join(runs, name, 'repo')).find(repo => existsSync(join(repo, '.waiting'))) : undefined, 'the session starts on the host', 60_000, 25);
    // GY-5826: the mirror replaces a file it already mirrored (git clean, then read-tree) when the session's work changes again — its first
    // sync can catch progress.txt before its writer finished — so the file can be gone between a look and the read after it.
    await untilMirrors(join(worktree, 'progress.txt'), join(checkout, 'progress.txt'), 'the session\'s work is mirrored here', 30_000, 25);
    // The reclaim: another install's helper sends SIGTERM to the pid the borrowed slot records.
    const state = join(hosts.home('sharehost'), '.mainworks', 'shares-state');
    const slot = readdirSync(state).filter(name => name.startsWith('run-sessions-')).map(name => JSON.parse(readFileSync(join(state, name), 'utf8'))).find(entry => entry.borrowed === true);
    assert.ok(slot, 'the session holds a borrowed session share');
    process.kill(Number(slot.pid), 'SIGTERM');
    // The local attempt creates .ran-here before it writes it, so existence alone can read ''.
    await until(async () => released.length > 0 || await readWhenPresent(here), 'the attempt goes on here or is released', 60_000, 25);
    assert.deepEqual(released, [], 'the lease is kept: the reclaimed share ends no attempt');
    assert.equal(readFileSync(here, 'utf8'), 'true', 'the attempt goes on here from the work the session mirrored');
    await writeFile(join(worktree, '.go'), '');
    const code = await supervised;
    assert.equal(code, 0);
    assert.ok(!released.some(cause => /code 143/.test(cause)), `no ending reads as an agent exit 143: ${JSON.stringify(released)}`);
  } finally { process.chdir(cwd); }
});

// The same ending as the build machine's helper writes it — the session started, wrote output, then the helper's
// yield line and exit 143 — for machines that cannot nest the fixture's bubblewrap.
async function endingAfterYieldLine(exit: number) {
  const directory = await temporaryDirectory('borrowed-session-yield');
  const { root } = await gitRepo({ root: join(directory, 'repo'), files: { 'base.txt': 'base' } });
  const bin = join(directory, 'bin'), hostsFile = join(directory, 'hosts.json'), reclaimed = 'gy-compute@reclaimed';
  await mkdir(bin);
  await writeFile(join(bin, 'ssh'), `#!/bin/sh\necho "$*" >> /tmp/gy5225-ssh.log\nfor arg; do case "$arg" in -fNM|-O) exit 0;; esac; done\nprintf '\\036mainworks-started {}\\n' >&2\necho working\necho 'mainworks-host-shim: yielded borrowed share' >&2\nexit ${exit}\n`);
  await chmod(join(bin, 'ssh'), 0o755);
  const run: ChildRun = async (command, args, options) => {
    if (command === 'docker') return args[0] === 'images' ? '' : `sha256:${'ab'.repeat(32)}`;
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run')) return 'run trial-reclaimed';
    if (command === 'ssh') return '';
    return defaultChildRun(command, args, options);
  };
  let printed = '', local = false;
  const sink = { write(text: string) { printed += text; return true; } } as NodeJS.WritableStream;
  const code = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runRemoteSession({ target: reclaimed, worktree: root, homes: [], cli: join(directory, 'cli'), hostsFile, run,
    argv: [process.execPath, '-e', 'process.exit(3)'], localArgv: [process.execPath, '-e', 'process.exit(0)'], env: {}, onLocal: () => { local = true; }, output: sink, errors: sink }));
  return { code, local, printed, reclaimed, hostsFile };
}

test(`${proof} — the helper's yield line and exit 143 start the attempt on this machine, with the host left open`, { timeout: 60_000 }, async () => {
  const { code, local, printed, reclaimed, hostsFile } = await endingAfterYieldLine(143);
  assert.equal(code, 0, printed);
  assert.ok(local, `the attempt went on on this machine: ${printed}`);
  assert.match(printed, /gy-compute@reclaimed took back the borrowed session share this session ran on\. Starting this attempt on this machine\./);
  assert.equal(await sessionCooldown(reclaimed, hostsFile), null, 'a reclaimed share pauses no host');
});

test(`${proof} — a session that ends 0 after the yield line is done, not started again on this machine`, { timeout: 60_000 }, async () => {
  const { code, local, printed } = await endingAfterYieldLine(0);
  assert.equal(code, 0, printed);
  assert.equal(local, false, `a finished session is not started again here: ${printed}`);
  assert.doesNotMatch(printed, /Starting this attempt on this machine/);
});
