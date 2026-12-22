import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, statfsSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { catalogHosts, readShardHosts } from '../src/merge-writer/remote-shards.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { dockerCreates, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-4685 AC-1, AC-2: E2e shards on build machines run their checkout and temporary directories
// from a short durable root so Unix sockets 60 characters deep under the checkout stay within
// the 108-byte sockaddr_un.sun_path limit and listen without EINVAL.

const proof = 'integration:shard-root-fits-socket-paths';
const image = 'mainworks-trial:gy-4685-socket-root';
const repository = join(import.meta.dirname, '..');

let hosts: ShardHostsFixture;
let repo: { root: string; sha: string };
let restoreEnv: (() => void) | undefined;

before(async () => {
  hosts = await shardHosts('gy-4685-hosts', ['box'], { [image]: `sha256:${'4685'.repeat(16)}` });
  const checkScript = `
    import { createServer } from 'node:net';
    import { mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
    import { dirname, join } from 'node:path';

    const checkout = process.cwd();
    const rel = 'dir-twenty-five-chars-001/sub-twenty-four-chars-02/live.sock';
    if (rel.length !== 60) throw new Error('expected 60-char relative path, got ' + rel.length);
    const checkoutSock = join(checkout, rel);
    const tmpSock = join(process.env.TMPDIR || '', 'herdr-home-123456/.config/herdr/herdr.sock');
    const homeSock = join(process.env.HOME || '', '.config/herdr/herdr.sock');

    const listenOnce = (sockPath) => new Promise((resolve, reject) => {
      mkdirSync(dirname(sockPath), { recursive: true });
      const server = createServer();
      server.once('error', reject);
      server.listen(sockPath, () => server.close(() => resolve()));
    });

    const fsType = Number(statfsSync(checkout).type);
    const onTmpfs = fsType === 0x01021994 || fsType === 0x858458f6;
    await listenOnce(checkoutSock);
    await listenOnce(tmpSock);
    await listenOnce(homeSock);

    // Report through the original checkout, which Docker already mounts writable.
    const original = dirname(dirname(readFileSync(join(checkout, '.git/objects/info/alternates'), 'utf8').trim()));
    writeFileSync(join(original, 'socket-paths.json'), JSON.stringify({
      checkout,
      tmp: process.env.TMPDIR || '',
      home: process.env.HOME || '',
      checkoutSock,
      tmpSock,
      homeSock,
      onTmpfs,
    }));
  `;

  repo = await shardRepository('gy-4685-repo', [], {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
    'mainworks.json': JSON.stringify({
      delivery: { mode: 'local', applications: [{ id: 'app', kind: 'static', directory: 'public', build: null }] },
    }),
    'public/index.html': 'ok\n',
    'scripts/check-sockets.mjs': checkScript,
    'e2e/cases/socket-path.json': JSON.stringify({
      id: 'socket-path',
      title: 'Unix socket 60 chars deep under checkout listens',
      tags: ['api'],
      target: 'any',
      required: false,
      steps: [{ kind: 'command', name: 'listen on 60-char checkout socket', run: 'node scripts/check-sockets.mjs', timeoutSeconds: 30 }],
    }),
  });

  restoreEnv = patchEnv({
    MAINWORKS_TRIAL_IMAGE: image,
    MAINWORKS_STANDIN_NODE_MODULES: join(repository, 'node_modules'),
    PATH: `${hosts.bin}:${process.env.PATH}`,
  });
});

after(() => restoreEnv?.());

test(`${proof} — e2e shard on a stub build machine runs from a short durable root so a 60-char socket under checkout listens and cleans up`, { timeout: 120_000 }, async () => {
  const run: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });

  const remote = await catalogHosts({
    root: repo.root,
    commit: repo.sha,
    image,
    hosts: ['gy-compute@box'],
    run,
    deadline: Date.now() + 90_000,
    read: async (named, transport) => (await readShardHosts(named, run, 2, transport)).map((reading, index) => index === 0
      ? { ...reading, cores: 2, busy: 2, steal: 0, celsius: null }
      : { ...reading, cores: 4, busy: 0, steal: 0, celsius: 45, away: false }),
  });

  let socketReport = '', shardRoot = '';
  try {
    assert.equal(remote.hosts.length, 1, 'stub build machine is ready for e2e');
    const results = await remote.run('gy-compute@box', 0, ['e2e:socket-path']);
    assert.equal(results.length, 1, `expected one case result: ${JSON.stringify(results)}`);
    assert.deepEqual(
      [results[0]?.proof, results[0]?.executed, results[0]?.failed, results[0]?.failingStep ?? null],
      ['e2e:socket-path', 1, 0, null],
      `e2e shard socket check must pass: ${JSON.stringify(results[0])}`,
    );
    const mount = (await dockerCreates(hosts.state('box'))).at(-1)!.find(value => value.startsWith('type=bind,src=') && value.endsWith(',dst=/mnt'));
    assert.ok(mount, 'the shard uses its writable /mnt bind');
    shardRoot = mount.split(',')[1].slice(4);
    socketReport = await readFile(join(dirname(shardRoot), 'repo', 'socket-paths.json'), 'utf8');
    assert.equal(existsSync(shardRoot), false, `shard root ${shardRoot} must be removed after the shard finishes`);
  } finally {
    await remote.close();
  }

  const info = JSON.parse(socketReport) as {
    checkout: string;
    tmp: string;
    home: string;
    checkoutSock: string;
    tmpSock: string;
    homeSock: string;
    onTmpfs: boolean;
  };
  assert.equal(info.onTmpfs, false, `shard checkout must sit on durable storage, not tmpfs (${info.checkout})`);
  assert.ok(Buffer.byteLength(info.checkoutSock) <= 107, `checkout socket path must fit 108-byte limit, got ${Buffer.byteLength(info.checkoutSock)}: ${info.checkoutSock}`);
  assert.ok(Buffer.byteLength(info.tmpSock) <= 107, `tmp socket path must fit 108-byte limit, got ${Buffer.byteLength(info.tmpSock)}: ${info.tmpSock}`);
  assert.ok(Buffer.byteLength(info.homeSock) <= 107, `home socket path must fit 108-byte limit, got ${Buffer.byteLength(info.homeSock)}: ${info.homeSock}`);

  // Container mount: real --read-only Docker containers on build machines must bind-mount the short root writable.
  assert.equal(dirname(dirname(info.checkout)), '/mnt', 'the child observes the container mount, not its host source');
  const creates = await dockerCreates(hosts.state('box'));
  assert.ok(creates.length >= 1, 'stub build machine created a container for the e2e shard');
  const shardEnv = creates.at(-1)!.find(value => value.startsWith('MAINWORKS_E2E_ROOT='))!;
  assert.equal(shardEnv, 'MAINWORKS_E2E_ROOT=/mnt');
  assert.ok(!/^MAINWORKS_E2E_ROOT=\/(?:tmp|var\/tmp|run|dev)(?:\/|$)/.test(shardEnv), `confinement must retain the shard root: ${shardEnv}`);
  const mounts = creates.at(-1)!.filter((_, index, argv) => argv[index - 1] === '--mount');
  const shardMount = mounts.find(mount => mount.endsWith(',dst=/mnt'));
  assert.ok(shardMount, 'the shard bind is writable');
  assert.ok(shardRoot.startsWith(join(hosts.home('box'), '.mainworks', 'runs') + '/'), 'the shard source belongs to its writable run');
  assert.ok(
    mounts.includes(`type=bind,src=${shardRoot},dst=/mnt`),
    `e2e container must bind-mount its short root writable (${shardRoot}): ${JSON.stringify(mounts)}`,
  );

});

test(`${proof} — fallback without MAINWORKS_E2E_ROOT keeps TMPDIR short through a /tmp link whose neighbours stay on durable storage, leaves HOME untouched, and cleans up`, { timeout: 60_000 }, async () => {
  // Model a real build machine's durable run directory whether /tmp is tmpfs or /var/tmp is read-only (as in a --read-only trial container).
  const isDurableWritable = (dir: string) => {
    try {
      accessSync(dir, constants.W_OK);
      const fsType = Number(statfsSync(dir).type);
      return fsType !== 0x01021994 && fsType !== 0x858458f6;
    } catch { return false; }
  };
  const durableParent = isDurableWritable(tmpdir()) ? undefined : isDurableWritable('/var/tmp') ? '/var/tmp' : dirname(repository);
  const durableRoot = await temporaryDirectory('gy-4685-fallback', durableParent);
  const longRun = join(durableRoot, 'runs', 'trial-long-run-directory-0123456789abcdef', 'repo');
  mkdirSync(longRun, { recursive: true });
  execFileSync('git', ['clone', '-q', repo.root, longRun]);
  const fallbackRecord = join(durableRoot, 'fallback-sockets.json');
  const checkFallback = `
    import { createServer } from 'node:net';
    import { mkdirSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    const onTmpfs = (p) => { const t = Number(statfsSync(p).type); return t === 0x01021994 || t === 0x858458f6; };
    const tmp = process.env.TMPDIR || '';
    const tmpSock = join(tmp, 'gy123456/mainworks-move-skips-mask-abcdef/checkout/live.sock');
    const listenOnce = (p) => new Promise((res, rej) => { mkdirSync(dirname(p), { recursive: true }); const s = createServer(); s.once('error', rej); s.listen(p, () => s.close(() => res())); });
    await listenOnce(tmpSock);
    // tests/helpers/run-tests.ts makes a run's scratch root beside its TMPDIR: it must stay on the host disk too.
    const beside = mkdtempSync(join(dirname(tmp), 'gy'));
    const besideOnTmpfs = onTmpfs(beside);
    rmSync(beside, { recursive: true, force: true });
    writeFileSync(${JSON.stringify(fallbackRecord)}, JSON.stringify({ tmp, home: process.env.HOME, tmpSock, onTmpfs: onTmpfs(tmp), besideOnTmpfs }));
  `;
  writeFileSync(join(longRun, 'scripts', 'check-fallback.mjs'), checkFallback);
  writeFileSync(join(longRun, 'e2e', 'cases', 'fallback-sock.json'), JSON.stringify({
    id: 'fallback-sock', title: 'Fallback TMPDIR socket fits', tags: ['api'], target: 'any', required: false,
    steps: [{ kind: 'command', name: 'listen on TMPDIR socket', run: 'node scripts/check-fallback.mjs', timeoutSeconds: 30 }],
  }));
  execFileSync('git', ['-C', longRun, 'add', '.']);
  execFileSync('git', ['-C', longRun, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'add fallback-sock case']);
  const listFile = join(durableRoot, 'fallback-list.txt'), recordsFile = join(durableRoot, 'fallback-records.jsonl');
  writeFileSync(listFile, 'e2e/cases/fallback-sock.json\n');
  const env = { ...process.env };
  delete env.MAINWORKS_E2E_ROOT;
  execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), join(repository, 'scripts', 'e2e-shard.mjs'), listFile, recordsFile, '60000'], { cwd: longRun, env, stdio: 'pipe' });

  const info = JSON.parse(await readFile(fallbackRecord, 'utf8')) as { tmp: string; home: string; tmpSock: string; onTmpfs: boolean; besideOnTmpfs: boolean };
  assert.equal(info.onTmpfs, false, `fallback TMPDIR must resolve to durable storage (${info.tmp})`);
  assert.equal(info.besideOnTmpfs, false, `a run's scratch root, made beside TMPDIR, must stay on durable storage (${dirname(info.tmp)})`);
  assert.ok(info.tmp.startsWith('/tmp/g-'), `fallback TMPDIR must use short /tmp alias, got ${info.tmp}`);
  assert.ok(info.home.startsWith(dirname(longRun)), `fallback HOME must remain untouched under the durable run directory, got ${info.home}`);
  assert.ok(Buffer.byteLength(info.tmpSock) <= 107, `fallback tmp socket must fit 108-byte limit, got ${Buffer.byteLength(info.tmpSock)}: ${info.tmpSock}`);
  assert.equal(existsSync(info.tmp), false, `fallback /tmp alias ${info.tmp} must be removed after the shard finishes`);
});
