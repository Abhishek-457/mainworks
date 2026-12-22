// GY-4839: one stuck warm-image send must not stop a factory. A send that moves no byte for two
// minutes is ended and its host counts as not warm meanwhile, so trials place shards elsewhere until
// its next use sends again; a deploy restart never waits on a send, not even one an older release
// left holding the image lock; and every ssh control master a shard run opens closes when the run ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultChildRun, runChild, type ChildRun } from '../src/child-runner.js';
import { deployOnce, deployRecordPath } from '../src/deploy-watch.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { hostBench, hostKnownHostsFile } from '../src/hosts.js';
import { imageLock, withHostLock } from '../src/host-lock.js';
import { composeAdapter, type AdapterContext, type AdapterObservation } from '../src/install/adapters.js';
import { Vault } from '../src/install/secrets.js';
import { HostDroppedError, readShardHosts, remoteShardSession, runShardsOnHosts, type PlacedHost } from '../src/merge-writer/remote-shards.js';
import { shardSshSession } from '../src/merge-writer/shard-ssh.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { git, shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { runTests } from './helpers/run-tests.js';
import { mainworksRepository } from '../src/release.js';

const proof = 'integration:stalled-image-send-is-bounded';
const msi = 'gy-compute@worker-west-compute', other = 'gy-compute@other-compute', warm = 'mainworks-warm:aaaaaaaaaaaa-bbbbbbbbbbbb-cccccccccccc';
const a = 'a'.repeat(40), b = 'b'.repeat(40), sha = 'c'.repeat(40);
const stallReason = 'image send made no byte progress for 2 min';

const waitFor = async (check: () => boolean | Promise<boolean>, what: string, attempts = 1_200) => {
  for (let i = 0; i < attempts && !await check(); i++) await delay(25);
  assert.ok(await check(), what);
};
/** Fails `what` when `work` is still pending after `ms`. */
const within = async <T>(work: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(what)), ms); })]);
  } finally { clearTimeout(timer); }
};

/** A machine reached through a stand-in `ssh` whose control master is a process of its own, as a real one is: `-fNM` starts it, `-O exit` ends it. Its `receive-image` stalls while `stall-<machine>` exists. */
async function hosts(label: string) {
  const root = await temporaryDirectory(label), bin = join(root, 'bin'), masters = join(root, 'masters');
  await mkdir(bin); await mkdir(masters);
  await writeFile(join(bin, 'docker'), '#!/bin/sh\ncase "$1" in save) printf warm-image-bytes\\n;; info) printf fake;; esac\n', { mode: 0o755 });
  await writeFile(join(bin, 'ssh'), `#!/bin/sh
root="$STALL_SSH_ROOT"
if [ "$1" = -G ]; then exec /usr/bin/ssh "$@"; fi
socket=; target=
for arg; do case "$prev" in -S) socket="$arg";; esac; case "$arg" in *@*) target="$arg";; esac; prev="$arg"; done
name="$(basename "$socket")"
case " $* " in
  *" -fNM "*)
    sleep 1200 </dev/null >/dev/null 2>&1 &
    echo $! > "$root/masters/$name.pid"
    exit 0;;
  *" -O exit "*)
    [ ! -f "$root/masters/$name.pid" ] || { kill "$(cat "$root/masters/$name.pid")" 2>/dev/null; rm -f "$root/masters/$name.pid"; }
    exit 0;;
esac
for last; do :; done
machine="\${target#*@}"
case "$last" in
  probe)
    echo "shim ${hostShimDigest}"
    echo "verbs ${hostShimVerbs.join(' ')}"
    echo "cores 8"; echo "load 0"; echo "cpu  100 0 100 700 0 0 0 0 0 0"; echo "runs 0";;
  "prepare-run "*) if [ -f "$root/sent-$machine" ]; then echo "run /runs/1"; else echo need-image; fi;;
  receive-image*)
    : > "$root/receiving-$machine"
    if [ -e "$root/stall-$machine" ]; then exec sleep 1200; fi
    cat > /dev/null; : > "$root/sent-$machine";;
  clean*) exit 0;;
  *) echo "no stand-in for: $last" >&2; exit 1;;
esac
`, { mode: 0o755 });
  const seen = { progress: false };
  const run: ChildRun = (command, args, options) => runChild(command, args, { ...options,
    env: { ...process.env, ...options?.env, PATH: `${bin}:${process.env.PATH}`, STALL_SSH_ROOT: root },
    onStderr: chunk => { if (chunk.includes('mainworks-image-bytes')) seen.progress = true; options?.onStderr?.(chunk); } });
  return { root, run, seen, stall: (machine: string, stalled: boolean) => stalled ? writeFile(join(root, `stall-${machine}`), '') : rm(join(root, `stall-${machine}`), { force: true }) };
}

/** Every control master still running under `root`: each `-fNM` left a process and a pid file, and `-O exit` ended the process and removed the file. */
const liveMasters = async (root: string): Promise<number[]> => {
  const alive: number[] = [];
  for (const file of await readdir(join(root, 'masters')).catch(() => [] as string[])) {
    const pid = Number(await readFile(join(root, 'masters', file), 'utf8'));
    try { if (!/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'))) alive.push(pid); } catch { /* ended */ }
  }
  return alive;
};
/** What a failed run leaves behind goes now, so no stand-in master outlives the file. */
const endLeftoverMasters = async (root: string) => {
  for (const file of await readdir(join(root, 'masters')).catch(() => [] as string[])) {
    const path = join(root, 'masters', file), pid = Number(await readFile(path, 'utf8'));
    try { process.kill(pid, 'SIGKILL'); } catch { /* already ended */ }
    await rm(path, { force: true });
  }
};

test(`${proof} — a send that moves no byte for 2 minutes is ended, its host counts as not warm so shards go elsewhere until its next use sends again, and no control master outlives the run`, { timeout: 90_000 }, async t => {
  const { root, run, seen, stall } = await hosts('stalled-send-bound');
  try {
    await withEnv({ HOME: root, MAINWORKS_LOCK_ROOT: join(root, 'locks') }, async () => {
      const hostsFile = join(dirname(hostKnownHostsFile()), 'hosts.json'), transport = shardSshSession(run);
      // A trial reads its machines through its run's transport before it places a shard.
      assert.deepEqual((await readShardHosts([msi, other], run, 4, transport, hostsFile)).map(reading => reading.away), [false, false, false]);
      const open = (extra: { signal?: AbortSignal } = {}) =>
        remoteShardSession({ root, sha, image: 'mainworks-trial:stalled-send', run, deadline: Date.now() + 900_000, hostsFile, transport, warm: async () => warm, ...extra });
      await stall('worker-west-compute', true);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const session = open();
      let ended = false;
      const stalled = session.ready(msi).then(() => null, (error: unknown) => { ended = true; return error; });
      try {
        await waitFor(() => existsSync(join(root, 'receiving-worker-west-compute')), 'the stalled receive-image is reached');
        await waitFor(() => seen.progress, 'the send reports its first bytes');
        t.mock.timers.tick(119_999);
        assert.equal(ended, false, 'two minutes without a byte, not a shorter total-send timeout');
        t.mock.timers.tick(1);
        await waitFor(() => ended, 'the send ends within its bound');
        const error = await stalled;
        assert.ok(error instanceof HostDroppedError, String(error));
        assert.equal(error.host, msi);
        assert.equal(error.reason, stallReason);
        assert.equal((await hostBench(msi, hostsFile))?.reason, stallReason, 'the stalled host is benched: it counts as not warm meanwhile');
      } finally { t.mock.timers.reset(); await session.close(); }
      await assert.rejects(session.ready(other), /ended/, 'a run that ended prepares no late shard');
      // A trial re-reads its hosts through its run's transport: one read that comes after the run ended opens no control master.
      const [late] = (await readShardHosts([other], run, 4, transport, hostsFile)).slice(1);
      assert.equal(late!.away, true, 'the ended run answers no probe');
      await waitFor(async () => (await liveMasters(root)).length === 0, 'every control master the run opened is closed');

      // A later trial reads the machine away with the stall's reason, so its shards go elsewhere.
      const [here, benched, ready] = await readShardHosts([msi, other], run, 4, undefined, hostsFile);
      assert.equal(here!.away, false);
      assert.deepEqual([benched!.away, benched!.reason], [true, stallReason]);
      assert.equal(ready!.away, false);
      const placed = remoteShardSession({ root, sha, image: 'mainworks-trial:stalled-send', run, deadline: Date.now() + 900_000, hostsFile, warm: async () => warm });
      try {
        const placement = await runShardsOnHosts({ count: 4, breadth: 1,
          hosts: [here!, benched!, ready!].map((reading, index): PlacedHost<string> => ({ name: reading.name, room: index === 0 ? 0 : 4, reading })),
          run: async (host, index) => { await placed.ready(host.name); await writeFile(join(root, `shard-${index}`), host.name); } });
        assert.deepEqual(placement.ran, Array(4).fill(other), 'the whole workload is placed on the machine that is warm');
        for (let index = 0; index < 4; index++) assert.equal(await readFile(join(root, `shard-${index}`), 'utf8'), other);
      } finally { await placed.close(); }
      // The bench clears; the machine's next use sends again and it takes shards.
      const bench = (await readdir(dirname(hostsFile))).find(file => file.startsWith('host-bench-'));
      assert.ok(bench, 'the bench is on disk');
      await rm(join(dirname(hostsFile), bench));
      await stall('worker-west-compute', false);
      const retry = remoteShardSession({ root, sha, image: 'mainworks-trial:stalled-send', run, deadline: Date.now() + 900_000, hostsFile, warm: async () => warm });
      try { assert.equal(await retry.ready(msi), '/runs/1', 'the next use retries the send'); } finally { await retry.close(); }
      await waitFor(async () => (await liveMasters(root)).length === 0, 'no control master remains after the trial');
    });
  } finally { await endLeftoverMasters(root); }
});

test(`${proof} — a deploy restart completes while a warm image send is stalled, beside one an older release left holding the image lock`, { timeout: 90_000 }, async () => {
  const { root, run, stall } = await hosts('stalled-send-deploy');
  const locks = await temporaryDirectory('stalled-send-locks'), deployRoot = await temporaryDirectory('stalled-send-deploy-dir'), sourceRoot = await temporaryDirectory('stalled-send-source');
  const observation: AdapterObservation = { installed: true, database: true, app: true, compute: false, url: 'http://127.0.0.1:4311', variables: {}, variablesObserved: true, detail: [] };
  try {
    await withEnv({ HOME: root, MAINWORKS_LOCK_ROOT: locks }, async () => {
      let release!: () => void, serving = a;
      const held = new Promise<void>(resolve => { release = resolve; });
      // An older release's send holds the image lock, as every send did before GY-4770.
      const older = withHostLock(imageLock, () => held, { holder: `a warm image send to ${msi}` });
      await stall('worker-west-compute', true);
      const abort = new AbortController();
      const session = remoteShardSession({ root, sha, image: 'mainworks-trial:stalled-send', run, deadline: Date.now() + 900_000, signal: abort.signal, warm: async () => warm });
      let ended = false;
      const stalled = session.ready(msi).then(() => null, (error: unknown) => { ended = true; return error; });
      try {
        await waitFor(() => existsSync(join(root, 'receiving-worker-west-compute')), 'the stalled receive-image is reached');
        const deploy = deployOnce(deployRecordPath(deployRoot), deployPorts(b, a, {
          managesImageLock: true,
          restart: async (commit, options) => {
            // The real provision of a compose install: it takes the image lock around its image work.
            const ctx: AdapterContext = {
              provider: 'compose', repository: mainworksRepository, installId: 'test', service: 'svc', domain: null,
              image: `mainworks-local:${commit.slice(0, 12)}`, workdir: sourceRoot, sourceRoot, databasePassword: 'pw', port: 4311, wait: async () => {}, fetch, vault: new Vault(),
              log: line => options?.onOutput?.(`${line}\n`),
              transport: { description: 'fake', async exec(program, args) {
                if (program === 'docker' && args[0] === 'image' && args[1] === 'inspect') return { stdout: '', stderr: '', code: 1 };
                if (program === 'mktemp') return { stdout: `${sourceRoot}/tmp-img\n`, stderr: '', code: 0 };
                return { stdout: '', stderr: '', code: 0 };
              }, async putFile() {} },
            };
            await composeAdapter.provision(ctx, observation);
            serving = commit;
          },
          health: async commit => { if (serving !== commit) throw new Error(`serves ${serving.slice(0, 12)}`); },
          lockFile: `${deployRoot}/deploy.lock`, install: 'core',
        }), () => {}, null);
        assert.equal(await within(deploy, 20_000, 'the deploy restart waited on a warm image send'), 'deployed');
        assert.equal(ended, false, 'the restart needed no end of the stalled send');
        // The trial ends: its stalled send ends with it, and no control master outlives it.
        abort.abort();
        await within(stalled, 10_000, 'an ended trial leaves its send running');
        await session.close();
        await waitFor(async () => (await liveMasters(root)).length === 0, 'no control master remains after the trial');
      } finally { abort.abort(); release(); await stalled; await session.close(); await older; }
    });
  } finally { await endLeftoverMasters(root); }
});

test(`${proof} — the login-home workload locates its CLI from a fresh working directory`, { timeout: 90_000 }, async () => {
  const cwd = await temporaryDirectory('login-scratch-cwd');
  const result = await runTests({ cwd, args: ['--test-name-pattern=caretaker and planner', join(process.cwd(), 'tests/login-home-every-role-borrows.test.ts')], stdio: 'pipe' });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /caretaker and planner on host B borrow host A login in memory/);
});

// The smoke case runs whole on a remote host, including its /var/tmp login isolation checks.
test(`${proof} — the read-only remote E2E trial runs the login-home isolation workload in its private allocation`, { timeout: 180_000 }, async () => {
  const image = 'mainworks-trial:login-scratch';
  const hosts = await shardHosts('stalled-send-login-scratch', ['box'], { [image]: `sha256:${'4839'.repeat(16)}` });
  await mkdir(hosts.state('box'), { recursive: true });
  await writeFile(join(hosts.state('box'), 'read-only-root'), '');
  const file = 'tests/login-home-every-role-borrows.test.ts';
  const source = process.cwd();
  const repo = await shardRepository('login-scratch-repo', [], {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
    [file]: readFileSync(join(source, file), 'utf8'),
  });
  // Copy sources: the outer smoke checkout can itself be under /var/tmp, which this inner trial masks.
  for (const path of ['src', 'bin', 'tests/helpers']) await cp(join(source, path), join(repo.root, path), { recursive: true });
  git(repo.root, 'add', '-A'); git(repo.root, 'commit', '-qm', 'copy workload sources');
  await withEnv({ PATH: `${hosts.bin}:${process.env.PATH}`, MAINWORKS_STANDIN_NODE_MODULES: realpathSync(join(source, 'node_modules')) }, async () => {
    const session = remoteShardSession({ root: repo.root, sha: git(repo.root, 'rev-parse', 'HEAD'), image, run: defaultChildRun, deadline: Date.now() + 150_000 });
    try {
      await session.ready('gy-compute@box'); // Build and send the cold warm image before executing the workload.
      const ended = await session.run('gy-compute@box', 0, [file], (_list, records) => ['sh', '-c',
        'file="$PWD/$2"; cd "$MAINWORKS_E2E_ROOT"; unset MAINWORKS_E2E_ROOT; "$0" --import "$1" --test --test-reporter=spec "$file"; code=$?; echo ran > "$3"; exit $code',
        process.execPath, import.meta.resolve('tsx'), file, records], 2, 'run-e2e');
      assert.equal(ended.ok, true, ended.out);
      assert.match(ended.out, /✔ integration:login-home-every-role-borrows/);
    } finally { await session.close(); }
  });
});
