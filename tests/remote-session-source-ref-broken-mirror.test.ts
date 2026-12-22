import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mirrorName } from '../src/merge-writer/remote-shards.js';
import { sessionCooldown } from '../src/hosts.js';
import type { Principal } from '../src/model.js';
import { api } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-5261 AC-1: an item stored in a real Postgres names a source ref the coordinator holds only under
// refs/remotes/. Its Builder session, started by the real `mainworks host session` command on a stub compute host
// whose install mirror is an empty directory and which has no network, still starts there: the real
// mainworks-host-shim makes the mirror a repository again, and the source commit rides the one bundle the session is
// handed beside the item's earlier attempt. When that bundle cannot be made, the session starts on this machine with
// one line that names the ref; the bundle is made on this machine, so the host stays open (GY-5513).

const proof = 'e2e:remote-session-source-ref-broken-mirror';
const image = 'mainworks-trial:source-ref-broken-mirror';
const target = 'gy-compute@brokenhost';
const repo = fileURLToPath(new URL('..', import.meta.url));
const launcher = join(repo, 'bin', 'mainworks.mjs');
const runtimeName = 'land-owner-branch';
const sourceRef = 'refs/remotes/owner/android-cb0aa89';
const runtime = `#!/bin/sh
set -e
# The host has no network, so the owner's commit and the earlier attempt's can only have come from the handover.
echo "$WHERE" > where.txt
test "$(git rev-parse refs/mainworks/source/owner/android-cb0aa89)" = "$SOURCE_TIP"
test "$(git show mainworks/gy-20-1:earlier.txt)" = "earlier attempt"
git merge -q --ff-only refs/mainworks/source/owner/android-cb0aa89
git add where.txt && git commit -qm "landed on $WHERE"
`;
/** What Docker's `run-session` start does, as a direct process in the run's checkout, with no network: a session sandbox cannot nest bubblewrap, as the fixture's container would. */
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
    // No network: every request dies on a closed proxy, and git takes the file transport only.
    const env = { ...request.env, WHERE: 'host', HOME: ${JSON.stringify(join(scratch, 'container-home'))}, PATH: checkout + '/bin:' + (request.env.PATH ?? '/usr/bin:/bin'),
      http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', GIT_ALLOW_PROTOCOL: 'file' };
    child = spawn(argv[0], argv.slice(1), { cwd: checkout, env, stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.on('error', () => {});
    child.on('close', code => process.exit(code ?? 1));
  }
  if (buffered.length) { child.stdin.write(buffered); buffered = Buffer.alloc(0); }
});
process.stdin.on('end', () => { if (child) child.stdin.end(); });
`;
/** git as on this machine, except that its bundle step fails while the file \`$FAIL_BUNDLE\` exists. */
const failingBundleGit = (realGit: string) => `#!/bin/sh
if [ -n "$FAIL_BUNDLE" ] && [ -e "$FAIL_BUNDLE" ]; then
  for word; do case "$word" in bundle) echo "fatal: bundle step failed" >&2; exit 128 ;; esac; done
fi
exec ${realGit} "$@"
`;

const human: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const credentials = [{ ...human, token: `${human.id}-token-${'x'.repeat(32)}` }];
let url: string;
useTestStore('remote-session-source-ref-broken-mirror', { credentials }, ctx => { ({ url } = ctx); });

let hosts: ShardHostsFixture, worktree: string, clusterHome: string, cli: string, baseTip: string, sourceTip: string, failBundle: string, mirror: string;
let restoreEnv: (() => void) | undefined;

before(async () => {
  hosts = await shardHosts('source-ref-broken-mirror', ['brokenhost'], { [image]: `sha256:${'5261'.repeat(16)}` });
  clusterHome = await temporaryDirectory('source-ref-broken-mirror-cluster');
  const scratch = await temporaryDirectory('source-ref-broken-mirror-scratch');
  const sessionBin = join(scratch, 'bin');
  await mkdir(sessionBin, { recursive: true });
  await writeFile(join(sessionBin, 'ssh'), sessionSsh(join(hosts.bin, 'ssh'), hosts.home('brokenhost'), scratch), { mode: 0o755 });
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(sessionBin, 'git'), failingBundleGit(realGit), { mode: 0o755 });
  failBundle = join(scratch, 'fail-bundle');

  const repository = (await shardRepository('source-ref-broken-mirror-repo', [], { [`bin/${runtimeName}`]: runtime })).root;
  git(repository, 'update-index', '--chmod=+x', `bin/${runtimeName}`); git(repository, 'commit', '-qm', 'runtime executable');
  git(repository, 'config', 'user.name', 'Worker'); git(repository, 'config', 'user.email', 'worker@example.com');
  git(repository, 'remote', 'add', 'origin', 'https://github.com/owner/project.git');
  baseTip = git(repository, 'rev-parse', 'HEAD');
  // The item's earlier attempt (epoch 1) left a commit on its own branch.
  git(repository, 'checkout', '-q', '-b', 'mainworks/gy-20-1', baseTip);
  await writeFile(join(repository, 'earlier.txt'), 'earlier attempt\n');
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'earlier attempt');
  // The owner's commit is held only under the coordinator's refs/remotes/: no branch names it, and it was pushed nowhere.
  git(repository, 'checkout', '-q', '--detach', baseTip);
  await writeFile(join(repository, 'bubble.txt'), 'bubble feedback\n');
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'android bubble feedback');
  sourceTip = git(repository, 'rev-parse', 'HEAD');
  git(repository, 'update-ref', sourceRef, sourceTip);
  git(repository, 'checkout', '-q', 'main');

  worktree = join(await temporaryDirectory('source-ref-broken-mirror-worktrees'), 'GY-20-2');
  git(repository, 'worktree', 'add', '-q', '-b', 'mainworks/gy-20-2', worktree, baseTip);

  // The host's install mirror for this repository is an empty directory: not a repository. The coordinator names it after
  // the repository root git resolves for the worktree, so the test reads that root the same way.
  mirror = join(hosts.home('brokenhost'), '.mainworks', 'mirrors', `${mirrorName(dirname(git(worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir')))}.git`);
  await mkdir(mirror, { recursive: true });

  const tools = await temporaryDirectory('source-ref-broken-mirror-cli');
  cli = join(tools, 'bin', 'mainworks.mjs');
  await mkdir(join(tools, 'bin'), { recursive: true });
  await writeFile(cli, 'console.log("ok");\n');

  restoreEnv = patchEnv({ PATH: `${sessionBin}:${hosts.bin}:${join(process.execPath, '..')}:${process.env.PATH}`, MAINWORKS_CLUSTER_HOME: clusterHome, MAINWORKS_TRIAL_IMAGE: image });
});

after(() => { restoreEnv?.(); });

/** The item as the Lead stores it, with the one source ref it lands. */
async function storedItem(title: string) {
  const created = await api(url, credentials[0]!.token, 'work', { method: 'POST', body: {
    why: 'An item that lands an existing owner branch starts on a compute host.', simplest: 'One item naming its source ref.',
    title, description: 'Lands the owner branch.', type: 'chore', priority: 3,
    criteria: [{ id: 'AC-1', text: 'The owner branch lands', proofs: [proof] }], policy: { checks: ['test'], review: true }, sourceRefs: [sourceRef],
  } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const read = await api(url, credentials[0]!.token, `work/${encodeURIComponent(created.body.key as string)}`);
  assert.deepEqual(read.body.sourceRefs, [sourceRef], 'Postgres keeps the source ref');
  return read.body as { sourceRefs: string[] };
}

/** One session through the real launcher with the stored item's sources, as dispatch words it: `host session TARGET --source REF… -- RUNTIME`. */
const session = (sources: readonly string[], env: Record<string, string>, here: Record<string, string> = {}) => new Promise<{ code: number; output: string }>(resolve => {
  const child = spawn(process.execPath, [launcher, 'host', 'session', target,
    ...sources.flatMap(source => ['--source', source]), ...Object.keys(env).flatMap(name => ['--env', name]), '--cli', cli, '--', runtimeName],
  { cwd: worktree, env: { ...process.env, ...env, ...here }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.on('close', code => resolve({ code: code ?? 1, output }));
});
/** A session that, started on the host, finds the source ref and the earlier attempt there and lands the owner's commit; started here, it fails on the ref this machine lacks. */
const landed = () => ({ SOURCE_TIP: sourceTip, PATH: `${worktree}/bin:${process.env.PATH}`, WHERE: 'local' });
const backAtBase = () => { git(worktree, 'reset', '-q', '--hard', baseTip); git(worktree, 'clean', '-fdq'); };

test(`${proof} — on a host whose mirror is an empty directory, then half-written, the session starts there with the source commit and the earlier attempt; the mirror is a repository after`, { timeout: 300_000 }, async () => {
  const work = await storedItem('Land the owner branch on a broken-mirror host');
  const { code, output } = await session(work.sourceRefs, landed());
  assert.equal(code, 0, output);
  assert.doesNotMatch(output, /Sessions paused|Starting this attempt on this machine/, output);
  assert.equal(await readFile(join(worktree, 'where.txt'), 'utf8'), 'host\n', 'the session ran on the compute host');
  assert.equal(git(worktree, 'rev-parse', 'HEAD^'), sourceTip, "the worktree holds the owner's commit, landed on the host");
  assert.equal(await readFile(join(worktree, 'bubble.txt'), 'utf8'), 'bubble feedback\n');
  assert.equal(git(mirror, 'rev-parse', '--is-bare-repository'), 'true', 'the mirror is a valid repository afterwards');
  git(mirror, 'cat-file', '-e', `${baseTip}^{commit}`);
  assert.equal(git(worktree, 'for-each-ref', '--format=%(refname)', 'refs/mainworks'), '', 'the coordinator repository gained no ref of its own');
  assert.equal(await sessionCooldown(target), null, 'no host fault');

  // A half-written mirror — a lone HEAD file and no objects — is not a repository either: the host makes it anew.
  backAtBase();
  await rm(mirror, { recursive: true, force: true }); await mkdir(mirror);
  await writeFile(join(mirror, 'HEAD'), 'ref: refs/heads/main\n');
  const again = await session(work.sourceRefs, landed());
  assert.equal(again.code, 0, again.output);
  assert.equal(await readFile(join(worktree, 'where.txt'), 'utf8'), 'host\n', 'the session ran on the compute host');
  assert.equal(git(worktree, 'rev-parse', 'HEAD^'), sourceTip);
  assert.equal(git(mirror, 'rev-parse', '--is-bare-repository'), 'true', 'the half-written mirror is a valid repository afterwards');
  git(mirror, 'cat-file', '-e', `${baseTip}^{commit}`);
  assert.equal(await sessionCooldown(target), null, 'no host fault');
});

test(`${proof} — when the bundle step fails, the session starts on this machine and one line names the ref and the host stays open`, { timeout: 300_000 }, async () => {
  backAtBase();
  // The mirror is an empty directory again: the host makes it a repository before the session's bundle step runs.
  await rm(mirror, { recursive: true, force: true }); await mkdir(mirror);
  await writeFile(failBundle, '');
  const work = await storedItem('Land the owner branch when the bundle fails');
  const { code, output } = await session(work.sourceRefs, landed(), { FAIL_BUNDLE: failBundle });
  await rm(failBundle);
  assert.equal(await readFile(join(worktree, 'where.txt'), 'utf8'), 'local\n', 'the session started on this machine');
  // The runtime ran here, where no refs/mainworks/source ref exists: that is the launch, not a second fault.
  assert.equal(code, 1, output);
  assert.doesNotMatch(output, /Sessions paused/, output);
  const faults = output.split('\n').filter(line => line.startsWith('could not bundle the commits of '));
  assert.equal(faults.length, 1, output);
  assert.match(faults[0]!, new RegExp(`^could not bundle the commits of ${sourceRef.replace(/\//g, '\\/')} for this session: fatal: bundle step failed\\. Starting this attempt on this machine\\.$`), 'one line names the ref and what git said');
  assert.equal(await sessionCooldown(target), null, 'a bundle made on this machine does not pause the host');
  assert.equal(git(mirror, 'rev-parse', '--is-bare-repository'), 'true', 'the mirror is a valid repository afterwards');
});
