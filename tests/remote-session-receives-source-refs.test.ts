import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-5185 AC-1: an item names source refs — branches or commits of the coordinator repository — and a Builder
// session on a build machine holds their commits under refs/mainworks/source/*, with no network fetch. The host
// (the fixture's, with the real mainworks-host-shim) receives only the item's base commit through its mirror;
// the session, started by the real `mainworks host session` command, gets the owner's branch in its handover,
// lands it with one fast-forward merge, and the commit comes back to the coordinator's worktree.

const proof = 'integration:remote-session-receives-source-refs';
const image = 'mainworks-trial:source-refs';
const target = 'gy-compute@ownerhost';
const repo = fileURLToPath(new URL('..', import.meta.url));
const launcher = join(repo, 'bin', 'mainworks.mjs');
const runtimeName = 'land-owner-branch';
const runtime = `#!/bin/sh
set -e
# Each source the item names is under refs/mainworks/source/, without its refs/heads/ or refs/remotes/ prefix.
test "$(git rev-parse refs/mainworks/source/feat/android-bubble-feedback)" = "$SOURCE_TIP"
test "$(git rev-parse refs/mainworks/source/owner/android-cb0aa89)" = "$SOURCE_TIP"
test "$(git rev-parse "refs/mainworks/source/$SOURCE_TIP")" = "$SOURCE_TIP"
test "$(git rev-parse refs/mainworks/source/main)" = "$BASE_TIP"
test "$(git cat-file -t "$SOURCE_TIP")" = commit
# Nothing else came: no branch or remote-tracking ref of the coordinator's.
if git rev-parse -q --verify refs/heads/feat/android-bubble-feedback >/dev/null; then echo "a branch was copied" >&2; exit 1; fi
if git rev-parse -q --verify refs/remotes/owner/android-cb0aa89 >/dev/null; then echo "a remote-tracking ref was copied" >&2; exit 1; fi
# The host's own mirror, this checkout's only remote, lacks the owner's commit: the handover brought it.
if git --git-dir="$(git remote get-url origin)" cat-file -e "$SOURCE_TIP" 2>/dev/null; then echo "the host's mirror holds the owner's commit" >&2; exit 1; fi
# The item lands the existing owner branch.
git merge -q --ff-only refs/mainworks/source/owner/android-cb0aa89
test "$(git rev-parse HEAD)" = "$SOURCE_TIP"
`;
/** What Docker's `run-session` start does, as a direct process in the run's checkout: a session sandbox cannot nest bubblewrap, as the fixture's container would. */
const sessionSsh = (fixtureSsh: string, hostHome: string, scratch: string) => `#!${process.execPath}
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
const args = process.argv.slice(2), run = /^run-session (trial-[\\w-]+)$/.exec(args.at(-1) ?? '');
if (!run) process.exit(spawnSync(${JSON.stringify(fixtureSsh)}, args, { stdio: 'inherit' }).status ?? 1);
const checkout = join(${JSON.stringify(hostHome)}, '.mainworks', 'runs', run[1], 'repo');
let buffered = Buffer.alloc(0), child = null;
process.stdin.on('data', chunk => {
  buffered = Buffer.concat([buffered, chunk]);
  if (!child) {
    const end = buffered.indexOf(10);
    if (end < 0) return;
    const request = JSON.parse(buffered.subarray(0, end).toString());
    buffered = buffered.subarray(end + 1);
    const argv = request.argv.map(word => word.replace('/tmp/mainworks-session', ${JSON.stringify(join(scratch, 'session'))}));
    const env = { ...request.env, HOME: ${JSON.stringify(join(scratch, 'container-home'))}, PATH: checkout + '/bin:' + (request.env.PATH ?? '/usr/bin:/bin') };
    child = spawn(argv[0], argv.slice(1), { cwd: checkout, env, stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.on('error', () => {});
    child.on('close', code => process.exit(code ?? 1));
  }
  if (buffered.length) { child.stdin.write(buffered); buffered = Buffer.alloc(0); }
});
process.stdin.on('end', () => { if (child) child.stdin.end(); });
`;
let hosts: ShardHostsFixture, worktree: string, origin: string, clusterHome: string, cli: string, repository: string, baseTip: string, sourceTip: string;
let restoreEnv: (() => void) | undefined;

before(async () => {
  hosts = await shardHosts('source-refs', ['ownerhost'], { [image]: `sha256:${'5185'.repeat(16)}` });
  clusterHome = await temporaryDirectory('source-refs-cluster');
  const scratch = await temporaryDirectory('source-refs-scratch');
  const sessionBin = join(scratch, 'bin');
  await mkdir(sessionBin, { recursive: true });
  await writeFile(join(sessionBin, 'ssh'), sessionSsh(join(hosts.bin, 'ssh'), hosts.home('ownerhost'), scratch), { mode: 0o755 });

  repository = (await shardRepository('source-refs-repo', [], { [`bin/${runtimeName}`]: runtime })).root;
  git(repository, 'update-index', '--chmod=+x', `bin/${runtimeName}`); git(repository, 'commit', '-qm', 'runtime executable');
  git(repository, 'config', 'user.name', 'Worker'); git(repository, 'config', 'user.email', 'worker@example.com');
  baseTip = git(repository, 'rev-parse', 'HEAD');

  // The owner's branch is pushed nowhere: it exists only in the coordinator repository.
  origin = join(await temporaryDirectory('source-refs-origin'), 'origin.git');
  git(repository, 'init', '-q', '--bare', '-b', 'main', origin);
  git(repository, 'remote', 'add', 'origin', origin);
  git(repository, 'push', '-q', 'origin', 'main');
  git(repository, 'checkout', '-qb', 'feat/android-bubble-feedback', baseTip);
  await mkdir(join(repository, 'app'));
  await writeFile(join(repository, 'app', 'bubble.txt'), 'bubble feedback\n');
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'android bubble feedback');
  await writeFile(join(repository, 'app', 'bubble-followup.txt'), 'bubble feedback, followed up\n');
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'follow-up on the bubble feedback');
  sourceTip = git(repository, 'rev-parse', 'HEAD');
  git(repository, 'checkout', '-q', 'main');
  // As another install's coordinator holds it: a remote-tracking ref of the owner's.
  git(repository, 'update-ref', 'refs/remotes/owner/android-cb0aa89', sourceTip);

  worktree = join(await temporaryDirectory('source-refs-worktrees'), 'GY-20-1');
  git(repository, 'worktree', 'add', '-q', '-b', 'mainworks/gy-20-1', worktree, baseTip);

  const tools = await temporaryDirectory('source-refs-cli');
  cli = join(tools, 'bin', 'mainworks.mjs');
  await mkdir(join(tools, 'bin'), { recursive: true });
  await writeFile(cli, 'console.log("ok");\n');

  restoreEnv = patchEnv({ PATH: `${sessionBin}:${hosts.bin}:${join(process.execPath, '..')}:${process.env.PATH}`, MAINWORKS_CLUSTER_HOME: clusterHome, MAINWORKS_TRIAL_IMAGE: image });
});

after(() => { restoreEnv?.(); });

/** One session on the host through the real launcher: `mainworks host session TARGET --source REF… -- RUNTIME`, with its exit code and output. */
const session = (sources: readonly string[], env: Record<string, string> = {}) => new Promise<{ code: number; output: string }>(resolve => {
  const child = spawn(process.execPath, [launcher, 'host', 'session', target,
    ...sources.flatMap(source => ['--source', source]), ...Object.keys(env).flatMap(name => ['--env', name]), '--cli', cli, '--', runtimeName],
  { cwd: worktree, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.on('close', code => resolve({ code: code ?? 1, output }));
});
const holds = (directory: string, commit: string) => { try { git(directory, 'cat-file', '-e', commit); return true; } catch { return false; } };

test(`${proof} — the session holds the owner's branch and commits under refs/mainworks/source/*, lands them, and neither origin nor the host's mirror ever got them`, { timeout: 300_000 }, async () => {
  assert.equal(holds(origin, sourceTip), false, 'the owner pushed the branch nowhere');
  const { code, output } = await session(['feat/android-bubble-feedback', 'refs/remotes/owner/android-cb0aa89', sourceTip, 'main'], { SOURCE_TIP: sourceTip, BASE_TIP: baseTip, PATH: process.env.PATH! });
  assert.equal(code, 0, output);
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), sourceTip, 'the item landed the owner branch: its tip is the worktree head, mirrored back');
  assert.deepEqual(git(worktree, 'log', '--format=%s', '-3').split('\n'), ['follow-up on the bubble feedback', 'android bubble feedback', git(repository, 'log', '-1', '--format=%s', baseTip)], "the owner's own commits landed");
  assert.equal(await readFile(join(worktree, 'app', 'bubble.txt'), 'utf8'), 'bubble feedback\n');
  assert.equal(await readFile(join(worktree, 'app', 'bubble-followup.txt'), 'utf8'), 'bubble feedback, followed up\n');
  const [mirror] = await readdir(join(hosts.home('ownerhost'), '.mainworks', 'mirrors'));
  assert.equal(holds(join(hosts.home('ownerhost'), '.mainworks', 'mirrors', mirror!), sourceTip), false, "the host's mirror holds only the base: the session got the owner's commits from its handover, not from a fetch");
  assert.equal(holds(origin, sourceTip), false, 'origin still lacks the branch');
});

test(`${proof} — a source the coordinator repository lacks refuses the session in one line, and the worktree is untouched`, { timeout: 300_000 }, async () => {
  const { code, output } = await session(['no-such-branch'], { PATH: process.env.PATH! });
  assert.notEqual(code, 0, output);
  assert.match(output, /source ref "no-such-branch" is not a branch or commit in the coordinator repository; name one it holds/);
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), sourceTip, 'the worktree is as the last session left it');
});
