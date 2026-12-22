// GY-5865: a resumed Builder on a build machine receives the commit its brief names as the previous attempt's kept work.
// The dispatcher derives it from the same attempt record as the brief and hands it through the existing --source words;
// the real `mainworks host session` bundles it, and the session's checkout holds it beside the registered rework head.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { dispatchWorkItem, dispatchWorkerProfile, setupDispatchMaster } from './helpers/dispatch-fixture.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { loadMasterConfig } from '../src/master/config.js';
import { dispatchWork, workerPrompt } from '../src/master/dispatch.js';
import { preservePartialWork } from '../src/master/launch.js';
import { clearRuns } from '../src/runner/registry.js';
import type { HeadlessExec } from '../src/headless-session.js';
import type { PartialWork } from '../src/model/capacity.js';
import type { Work } from '../src/model.js';

const proof = 'e2e:kept-commit-reaches-builder';
const image = 'mainworks-trial:kept-source';
const target = 'gy-compute@keptsrc';
const runtimeName = 'resume-kept-work';
// What the resumed Builder sees in its checkout on the build machine, then the explicit cherry-pick of the kept commit.
const runtime = `#!/bin/sh
set -e
echo "start-head $(git rev-parse HEAD)"
if [ -e kept.txt ]; then echo "kept-file present"; else echo "kept-file absent"; fi
for ref in $(git for-each-ref --format='%(refname)' refs/mainworks/source/); do echo "source $ref $(git rev-parse "$ref")"; done
kept=$(git for-each-ref --format='%(refname:lstrip=3)' refs/mainworks/source/ | grep -E '^[0-9a-f]{40}$')
echo "show $(git show -s --format='%H %s' "$kept")"
git cherry-pick "$kept" >/dev/null
echo "picked $(git show -s --format=%s HEAD)"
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

let hosts: ShardHostsFixture, repository: string, worktree: string, clusterHome: string, relayCli: string, baseTip: string, ownerTip: string, reworkHead: string, kept: PartialWork;
let restoreEnv: (() => void) | undefined;

before(async () => {
  hosts = await shardHosts('kept-source', ['keptsrc'], { [image]: `sha256:${'5865'.repeat(16)}` });
  clusterHome = await temporaryDirectory('kept-source-cluster');
  const scratch = await temporaryDirectory('kept-source-scratch');
  await mkdir(join(scratch, 'bin'), { recursive: true });
  await writeFile(join(scratch, 'bin', 'ssh'), sessionSsh(join(hosts.bin, 'ssh'), hosts.home('keptsrc'), scratch), { mode: 0o755 });

  repository = (await shardRepository('kept-source-repo', [], { [`bin/${runtimeName}`]: runtime, '.gitignore': '.mainworks/\n' })).root;
  git(repository, 'update-index', '--chmod=+x', `bin/${runtimeName}`); git(repository, 'commit', '-qm', 'runtime executable');
  git(repository, 'config', 'user.name', 'Worker'); git(repository, 'config', 'user.email', 'worker@example.com');
  baseTip = git(repository, 'rev-parse', 'HEAD');
  // The dispatcher verifies the checkout against the server's GitHub repository; nothing is fetched from it.
  git(repository, 'remote', 'add', 'origin', 'https://github.com/owner/project.git');
  git(repository, 'update-ref', 'refs/remotes/origin/main', baseTip);
  // An explicit source the item names: the owner's branch, pushed nowhere.
  git(repository, 'checkout', '-qb', 'feat/owner-notes', baseTip);
  await writeFile(join(repository, 'owner.txt'), 'owner notes\n');
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'owner notes');
  ownerTip = git(repository, 'rev-parse', 'HEAD');
  git(repository, 'checkout', '-q', 'main');

  // Attempt 1 leaves uncommitted work; the loop keeps it as a commit, exactly as it does when an attempt stops.
  worktree = join(await temporaryDirectory('kept-source-worktrees'), 'GY-30-1');
  git(repository, 'worktree', 'add', '-q', '-b', 'mainworks/gy-30-1', worktree, baseTip);
  await writeFile(join(worktree, 'kept.txt'), 'started implementation\n');
  kept = await preservePartialWork(worktree, 'GY-30 attempt 1 stopped by the attempt bound');
  assert.equal(kept.state, 'committed');
  // Rework resets the branch to its registered head: the kept commit is now on no branch tip.
  git(worktree, 'reset', '-q', '--hard', baseTip);
  await writeFile(join(worktree, 'rework.txt'), 'registered rework head\n');
  git(worktree, 'add', '-A'); git(worktree, 'commit', '-qm', 'registered rework head');
  reworkHead = git(worktree, 'rev-parse', 'HEAD');

  // The relay the session writes at its --cli path in the container: a scratch file, so the real launcher is never overwritten.
  const tools = await temporaryDirectory('kept-source-cli');
  relayCli = join(tools, 'bin', 'mainworks.mjs');
  await mkdir(join(tools, 'bin'), { recursive: true });
  await writeFile(relayCli, 'console.log("ok");\n');

  restoreEnv = patchEnv({ PATH: `${join(scratch, 'bin')}:${hosts.bin}:${join(process.execPath, '..')}:${process.env.PATH}`, MAINWORKS_CLUSTER_HOME: clusterHome, MAINWORKS_TRIAL_IMAGE: image });
});

after(() => { restoreEnv?.(); clearRuns(); });

const resumed = (key: string, partialWork: PartialWork, sourceRefs: string[] = []): Work => dispatchWorkItem(key, {
  title: 'Resume the kept work', sourceRefs,
  capacity: { spent: [], exhaustions: [{ cause: 'interrupted', role: 'worker', epoch: 1, profile: 'w1', account: null, runtime: 'codex', reason: 'stopped by the attempt bound', resetsAt: null, partialWork, at: new Date().toISOString(), owner: null, recordedBy: 'loop' }] },
});

async function master(label: string) {
  const credentials = await temporaryDirectory(`${label}-credentials`);
  const workerCredential = await setupDispatchMaster(repository, credentials);
  const config = await loadMasterConfig(repository);
  const profile = dispatchWorkerProfile('w1', { principal: 'worker-1', agentName: `agent-${label}`, kind: 'codex', credentialFile: workerCredential });
  return { profile, probe: registryFixture(config.hostId!, ['codex']).probe };
}

/** The dispatcher's own `host session` words, run by the real launcher; only the runtime after `--` and the relay path are the fixture's. */
const hostSession = (args: string[]) => {
  const at = args.findIndex((word, index) => word === 'host' && args[index + 1] === 'session');
  return at < 0 ? [] : args.slice(at - 2, args.indexOf('--', at) + 1);
};
const runSessionWords: HeadlessExec = (_command, args, options) => new Promise((resolve, reject) => {
  const [program, ...words] = hostSession(args);
  words[words.indexOf('--cli') + 1] = relayCli;
  const child = spawn(program!, [...words, runtimeName], { cwd: options.cwd, env: { ...process.env, ...options.env, PATH: process.env.PATH! }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.on('close', code => (code === 0 ? resolve(output) : reject(new Error(`session exited ${code}: ${output}`))));
});

test(`${proof} — the dispatcher hands the kept commit, unreachable from any branch, to the build-machine session beside the item's source ref; HEAD stays the rework head until the Builder cherry-picks it`, { timeout: 300_000 }, async () => {
  assert.equal(git(repository, 'for-each-ref', '--contains', kept.commit!), '', 'the kept commit is on no branch or ref tip');
  const { profile, probe } = await master('kept-source');
  const work = resumed('GY-30', kept, ['feat/owner-notes']);
  let argv: string[] = [], session: Promise<string> | undefined;
  await dispatchWork(repository, work, profile, {
    allWork: [work], observedAt: new Date().toISOString(), prepare: async () => ({ epoch: 1, path: worktree, base: baseTip }), release: async () => {}, startupMs: 0, verificationMaps: async () => [], probe, remoteHost: async () => target,
    headless: (command, args, options) => { argv = args; session = runSessionWords(command, args, options); return session; },
  });
  const flags = hostSession(argv);
  assert.deepEqual(flags.flatMap((word, index) => (flags[index - 1] === '--source' ? [word] : [])), ['feat/owner-notes', kept.commit], `the item's source ref, then the kept commit: ${argv.join(' ')}`);
  assert.ok(workerPrompt({ cliPath: 'node bin/mainworks.mjs' }, work, profile, 1).includes(`its work is kept as commit ${kept.commit} on local branch mainworks/gy-30-1 (worktree ${worktree}); a build machine also holds it under refs/mainworks/source/${kept.commit}.`), 'the brief names the same commit and where the session holds it');
  const output = await session!;
  const lines = output.split('\n');
  assert.ok(lines.includes(`start-head ${reworkHead}`), `the session starts on the registered rework head, not the kept commit:\n${output}`);
  assert.ok(lines.includes('kept-file absent'), `the kept work is not silently applied:\n${output}`);
  assert.ok(lines.includes(`source refs/mainworks/source/${kept.commit} ${kept.commit}`), `the kept commit arrived under refs/mainworks/source/:\n${output}`);
  assert.ok(lines.includes(`source refs/mainworks/source/feat/owner-notes ${ownerTip}`), `the explicit source ref still arrives:\n${output}`);
  assert.ok(lines.includes(`show ${kept.commit} WIP: GY-30 attempt 1 stopped by the attempt bound`), `git show reads the kept commit in the receiving checkout:\n${output}`);
  assert.ok(lines.includes('picked WIP: GY-30 attempt 1 stopped by the attempt bound'), `the Builder brings it in with an explicit cherry-pick:\n${output}`);
  // The session's cherry-pick comes back to the coordinator's worktree, on the registered branch, over the rework head.
  assert.equal(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'mainworks/gy-30-1');
  assert.equal(git(worktree, 'rev-parse', 'HEAD^'), reworkHead);
  assert.equal(await readFile(join(worktree, 'kept.txt'), 'utf8'), 'started implementation\n');
});

test(`${proof} — a discarded record hands no kept source; a kept commit the coordinator lacks refuses before the claim`, async () => {
  const { profile, probe } = await master('kept-source-refusals');
  let claims = 0, argv: string[] = [];
  const options = { observedAt: new Date().toISOString(), release: async () => {}, startupMs: 0, verificationMaps: async () => [], probe, remoteHost: async () => target,
    prepare: async () => { claims++; return { epoch: 1, path: worktree, base: baseTip }; }, headless: (async (_command, args) => { argv = args; return 'done'; }) as HeadlessExec };

  const discarded = resumed('GY-31', { ...kept, state: 'discarded', detail: 'uncommitted changes could not be committed and were discarded' });
  await dispatchWork(repository, discarded, profile, { ...options, allWork: [discarded] });
  assert.ok(hostSession(argv).length, 'it starts as a build-machine session');
  assert.equal(hostSession(argv).includes('--source'), false, `a discarded attempt is not advertised as a kept source: ${argv.join(' ')}`);

  const missing = 'f'.repeat(40);
  const lost = resumed('GY-32', { ...kept, commit: missing });
  claims = 0; argv = [];
  await assert.rejects(dispatchWork(repository, lost, profile, { ...options, allWork: [lost] }),
    new RegExp(`source ref "${missing}" is not a branch or commit in the coordinator repository; name one it holds`));
  assert.deepEqual({ claims, launched: argv.length }, { claims: 0, launched: 0 }, 'no attempt and no session was spent on a handoff that cannot happen');
});
