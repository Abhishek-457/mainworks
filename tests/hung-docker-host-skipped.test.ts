import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defaultChildRun } from '../src/child-runner.js';
import { readHostReadings } from '../src/hosts.js';
import { readShardHosts, readyHost } from '../src/merge-writer/remote-shards.js';
import { readMachines, writeMachines } from '../src/master/verification-slots.js';
import { machineLine } from '../src/model/machine-load.js';
import { encodeLoopHosts, loopHosts } from '../src/model/loop-presence.js';
import { remoteSessionHost } from '../src/remote-session.js';
import WorkersPage from '../web/pages/workers.js';
import { shardHosts, sshdHost, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

// GY-4884: a build machine whose Docker hangs costs one detection, not a 30-minute trial each time. Every
// Docker call the real mainworks-host-shim makes runs under a timeout; one that times out makes the probe say
// "Docker not answering", so no shard or builder goes there until a later probe answers. A helper whose ssh
// session ends exits with everything it started. Only Docker is a stand-in; `hang` in its state makes every
// call but `info` sleep, `hang-all` makes `info` sleep too.

const proof = 'integration:hung-docker-host-skipped';
const box = 'gy-compute@box', ok = 'gy-compute@ok';
const checkReceive = `receive-image mainworks-trial:hung sha256:${'ab'.repeat(32)} check`;
let hosts: ShardHostsFixture;

before(async () => {
  hosts = await shardHosts('hung-docker-host-skipped', ['box', 'ok']);
  process.env.PATH = `${hosts.bin}:${process.env.PATH}`;
  process.env.MAINWORKS_PROBE_SAMPLE_SECONDS = '0';
  const bin = join(hosts.root, 'hosts', 'box', 'bin'), state = hosts.state('box');
  await rename(join(bin, 'docker'), join(bin, 'docker-real'));
  await writeFile(join(bin, 'docker'), `#!/bin/sh
for word; do case "$word" in --host|unix:*) ;; *) cmd="$word"; break ;; esac; done
if [ -e ${state}/hang-all ] || { [ -e ${state}/hang ] && [ "$cmd" != info ]; }; then exec sleep 600; fi
exec ${join(bin, 'docker-real')} "$@"
`);
  await chmod(join(bin, 'docker'), 0o755);
  await mkdir(state, { recursive: true });
});

const hang = (mode: 'hang' | 'hang-all' | null) => Promise.all([
  mode === 'hang' ? writeFile(join(hosts.state('box'), 'hang'), '') : rm(join(hosts.state('box'), 'hang'), { force: true }),
  mode === 'hang-all' ? writeFile(join(hosts.state('box'), 'hang-all'), '') : rm(join(hosts.state('box'), 'hang-all'), { force: true }),
]);
const readings = async () => {
  const at = Date.now(), read = await readShardHosts([box, ok], defaultChildRun, 2);
  return { box: read.find(entry => entry.name === box)!, ok: read.find(entry => entry.name === ok)!, ms: Date.now() - at };
};
const hungMarker = () => join(hosts.home('box'), '.mainworks', 'docker-hung');

test(`${proof} — a timed-out helper Docker call marks the host; the probe reports it down within the timeout, no shard or builder goes there, status says so in one line, and a later answering probe readmits it`, { timeout: 90_000 }, async () => {
  assert.equal((await readings()).box.away, false, 'the build machine starts ready');

  await hang('hang');
  const at = Date.now();
  const call = spawnSync('ssh', [box, checkReceive], { encoding: 'utf8', env: { ...process.env, MAINWORKS_DOCKER_SECONDS: '2' }, timeout: 60_000 });
  assert.ok(Date.now() - at < 20_000, `the helper's hung Docker calls ended within their timeout (took ${Date.now() - at} ms)`);
  assert.equal(call.stdout.trim(), 'need-image', call.stderr);
  assert.equal(existsSync(hungMarker()), true, 'the timed-out call left the not-answering mark');

  const down = await readings();
  assert.ok(down.ms < 15_000, `the probe answered within its timeout (took ${down.ms} ms)`);
  assert.equal(down.box.away, true, 'the probe reports the host down');
  assert.match(down.box.reason ?? '', /^gy-compute@box: Docker not answering; restart it there: sudo systemctl --user -M gy-compute@ restart docker$/);
  assert.equal(readyHost(down.box), false, 'no shard is placed on it');
  assert.equal(readyHost(down.ok), true, 'the other build machine still takes shards');

  const dir = await temporaryDirectory('hung-docker-hosts'), file = join(dir, 'hosts.json');
  await writeFile(file, JSON.stringify([{ target: box, sessions: 2, addedAt: new Date().toISOString() }]));
  assert.equal(await remoteSessionHost('codex', () => [], defaultChildRun, file), null, 'no builder session is placed on it');

  const listed = await readHostReadings([], { file, run: defaultChildRun, local: 'here' });
  const reading = listed.find(entry => entry.host === box)!;
  assert.equal(reading.away, true);
  writeMachines(dir, listed.map(entry => ({ name: entry.host, local: entry.local, away: entry.away, ...(entry.reason ? { reason: entry.reason } : {}), cores: entry.cores, busy: entry.busy ?? null, celsius: entry.celsius })));
  const lines = (readMachines(dir) ?? []).map(machineLine);
  assert.deepEqual(lines.filter(line => line.startsWith('box')), ['box: Docker not answering'], 'status shows one line naming the machine and its Docker');
  const page = renderToStaticMarkup(createElement(WorkersPage, { work: [], observedAt: Date.now(), setSelected: () => {}, setView: () => {}, token: 'fixture', status: { hosts: loopHosts(encodeLoopHosts(listed)) } } as never));
  assert.match(page, /Away: Docker not answering, tried again each cycle/);

  await hang(null);
  const back = await readings();
  assert.equal(back.box.away, false, `a later probe that gets an answer readmits the host: ${back.box.reason}`);
  assert.equal(existsSync(hungMarker()), false, 'the answering probe clears the mark');
});

test(`${proof} — a probe whose Docker does not answer at all reports the host down within the timeout`, { timeout: 60_000 }, async () => {
  await hang('hang-all');
  try {
    const down = await readings();
    assert.ok(down.ms < 15_000, `the probe answered within its timeout (took ${down.ms} ms)`);
    assert.equal(down.box.away, true);
    assert.match(down.box.reason ?? '', /Docker not answering/);
    assert.equal(down.ok.away, false);
  } finally { await hang(null); }
});

test(`${proof} — a Docker that answers info but hangs on ps is reported down by the probe itself, before any helper call times out or a shard is placed`, { timeout: 60_000 }, async () => {
  await rm(hungMarker(), { force: true });
  await hang('hang');
  try {
    const down = await readings();
    assert.ok(down.ms < 15_000, `the probe answered within its timeout (took ${down.ms} ms)`);
    assert.equal(down.box.away, true, 'the probe itself reports the host down');
    assert.match(down.box.reason ?? '', /^gy-compute@box: Docker not answering; restart it there: sudo systemctl --user -M gy-compute@ restart docker$/);
    assert.equal(readyHost(down.box), false, 'no shard is placed on it');
    assert.equal(down.ok.away, false, 'the other build machine still takes shards');
    assert.equal(existsSync(hungMarker()), false, 'no helper call ran, so nothing left the mark');
  } finally { await hang(null); }
  const back = await readings();
  assert.equal(back.box.away, false, `a later probe that gets an answer readmits the host: ${back.box.reason}`);
});

const fixtureProcesses = (tag: string) => readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).filter(pid => {
  try { return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`HUNG_DOCKER_FIXTURE=${tag}`); } catch { return false; }
});
const procCmdline = (pid: string) => {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { return ''; }
};

test(`${proof} — a helper process exits when its ssh session ends, leaving no helper or Docker process behind`, { timeout: 60_000, skip: spawnSync('sh', ['-c', 'command -v sshd || test -x /usr/sbin/sshd']).status !== 0 && 'no sshd here' }, async () => {
  const tag = `t${process.pid}`, bin = join(hosts.root, 'sshd-bin');
  await mkdir(bin, { recursive: true });
  const path = process.env.PATH;
  process.env.PATH = path!.replace(`${hosts.bin}:`, '');
  const server = await sshdHost(join(hosts.root, 'session'), hosts.shim, hosts.home('box'), join(hosts.root, 'hosts', 'box', 'bin'), bin, { MAINWORKS_DOCKER_SECONDS: '600', HUNG_DOCKER_FIXTURE: tag });
  process.env.PATH = path;
  await hang('hang');
  try {
    const client = spawn(join(bin, 'ssh'), ['-o', 'BatchMode=yes', `${server.user}@127.0.0.1`, checkReceive], { stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    client.stdout.on('data', chunk => { said += chunk; }); client.stderr.on('data', chunk => { said += chunk; });
    await until(() => fixtureProcesses(tag).some(pid => procCmdline(pid).startsWith('sleep')) || (said && assert.fail(said)), 'the helper waits on a hung Docker call', 20_000);
    assert.ok(fixtureProcesses(tag).length >= 2, 'the helper and its Docker call are running');
    client.kill('SIGKILL');
    await until(() => fixtureProcesses(tag).length === 0, 'no helper process remains after its session closed', 15_000);
  } finally {
    await hang(null);
    server.kill();
  }
});
