import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { sessionCooldown } from '../src/hosts.js';
import { remoteLaunchFaultOf } from '../src/master/dispatch.js';
import { noRoomReason } from '../src/model/capacity.js';
import { remoteFallbackExit, runRemoteSession } from '../src/remote-session.js';
import { shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';

// A build machine whose session slots are all taken answers run-session at once, and the Lead starts that
// attempt on its own machine without pausing the host's sessions; a real boot timeout still pauses them 30 minutes.
const proof = 'integration:full-build-machine-starts-locally-without-cooldown';
const image = 'mainworks-trial:full-host';
const target = 'gy-compute@full';
let hosts: ShardHostsFixture, holder: ChildProcess | undefined;

before(async () => {
  hosts = await shardHosts('full-build-machine', ['full'], { [image]: `sha256:${'f0f0'.repeat(16)}` });
  const state = join(hosts.home('full'), '.mainworks', 'shares-state');
  await mkdir(state, { recursive: true });
  await writeFile(join(hosts.home('full'), '.mainworks', 'shares.json'), JSON.stringify({ totals: { shards: 2, containers: 2, sessions: 1 }, owner: { shards: 2, containers: 2, sessions: 1 } }));
  // Another live session holds the machine's only session slot.
  const slot = join(state, 'run-sessions-424242-0');
  holder = spawn('python3', ['-c', 'import fcntl, json, os, sys, time\nfd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)\nfcntl.flock(fd, fcntl.LOCK_EX)\nos.write(fd, json.dumps({"install": "owner", "pid": os.getpid()}).encode())\nprint("held", flush=True)\ntime.sleep(600)', slot], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(holder.stdout!, 'data');
});
after(() => { holder?.kill(); });

test(`${proof} — a full build machine refuses the session at once and the attempt starts here with no cooldown`, { timeout: 120_000 }, async () => {
  const { root } = await shardRepository('full-build-machine-repo', []);
  const localRan = join(await temporaryDirectory('full-build-machine-local'), 'ran');
  let printed = '', local = false;
  const sink = { write(text: string) { printed += text; return true; } } as NodeJS.WritableStream;
  const hostsFile = join(hosts.root, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([{ target, sessions: 2, addedAt: new Date().toISOString() }]));
  const began = Date.now();
  const code = await withEnv({ PATH: `${hosts.bin}:${process.env.PATH}` }, () => runRemoteSession({ target, worktree: root, homes: [], cli: join(hosts.root, 'cli.mjs'), image, hostsFile,
    argv: [process.execPath, '-e', 'process.exit(3)'], localArgv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(localRan)}, 'here')`],
    env: {}, startupTimeoutMs: 60_000, onLocal: () => { local = true; }, output: sink, errors: sink }));
  assert.equal(code, 0, printed);
  assert.ok(local && existsSync(localRan), `the attempt started on this machine: ${printed}`);
  assert.ok(Date.now() - began < 45_000, 'it did not wait for the startup timeout');
  assert.match(printed, /no session slot is free on this host/);
  assert.match(printed, /gy-compute@full has no free session slot\. Starting this attempt on this machine\./);
  assert.equal(await sessionCooldown(target, hostsFile), null, 'a full host is not paused');
  // GY-5875: the real helper's refusal is capacity: never a launch fault of the host, whatever the attempt that started here went on to print.
  assert.equal(remoteLaunchFaultOf(printed), null);
  assert.equal(remoteLaunchFaultOf(`${printed}docker: Error response from daemon: this machine's container did not start\n`), null, "GY-5875: the helper's own refusal is not read as a fault of the host");
});

test(`${proof} — GY-5875: with the Lead machine full too, the real helper's refusal ends the attempt as a wait for room that names the host and pauses nothing`, { timeout: 120_000 }, async () => {
  const { root } = await shardRepository('full-build-machine-wait-repo', []);
  let printed = '';
  const sink = { write(text: string) { printed += text; return true; } } as NodeJS.WritableStream;
  const hostsFile = join(hosts.root, 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([{ target, sessions: 2, addedAt: new Date().toISOString() }]));
  const code = await withEnv({ PATH: `${hosts.bin}:${process.env.PATH}` }, () => runRemoteSession({ target, worktree: root, homes: [], cli: join(hosts.root, 'cli.mjs'), image, hostsFile, leadRoom: () => false,
    argv: [process.execPath, '-e', 'process.exit(3)'], env: {}, startupTimeoutMs: 60_000, output: sink, errors: sink }));
  assert.equal(code, remoteFallbackExit, printed);
  const reason = noRoomReason(printed.trimEnd().split('\n').at(-1) ?? '');
  assert.equal(reason, 'gy-compute@full has no free session slot', printed);
  assert.doesNotMatch(reason!, /sessions \d+ of \d+/, 'the helper gives no count, and none is made up');
  assert.equal(remoteLaunchFaultOf(printed), null);
  assert.equal(await sessionCooldown(target, hostsFile), null, 'a full host is not paused');
});

test(`${proof} — a session that never boots before the startup timeout still pauses the host`, async () => {
  const directory = await temporaryDirectory('silent-boot');
  const { root } = await gitRepo({ root: join(directory, 'repo'), files: { 'base.txt': 'base' } });
  const bin = join(directory, 'bin'), hostsFile = join(directory, 'hosts.json'), silent = 'gy-compute@silent';
  await mkdir(bin);
  await writeFile(join(bin, 'ssh'), '#!/bin/sh\nfor arg; do case "$arg" in -fNM|-O) exit 0;; esac; done\nexec sleep 30\n');
  await chmod(join(bin, 'ssh'), 0o755);
  const run: ChildRun = async (command, args, options) => {
    if (command === 'docker') return args[0] === 'images' ? '' : `sha256:${'ab'.repeat(32)}`;
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run')) return 'run trial-silent';
    if (command === 'ssh') return '';
    return defaultChildRun(command, args, options);
  };
  let printed = '', local = false;
  const sink = { write(text: string) { printed += text; return true; } } as NodeJS.WritableStream;
  const code = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runRemoteSession({ target: silent, worktree: root, homes: [], cli: join(directory, 'cli'), hostsFile, run,
    argv: [process.execPath, '-e', 'process.exit(3)'], localArgv: [process.execPath, '-e', 'process.exit(0)'], env: {}, startupTimeoutMs: 300, onLocal: () => { local = true; }, output: sink, errors: sink }));
  assert.equal(code, 0, printed);
  assert.ok(local, printed);
  assert.match((await sessionCooldown(silent, hostsFile))?.reason ?? '', /wrote no output before startup timeout/);
});
