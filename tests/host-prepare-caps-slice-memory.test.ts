// GY-5613: host prepare caps the compute user's slice memory (MemoryHigh 70%, MemoryMax 85% of the
// host's RAM) beside its CPU weight, so builder and trial load on a shared build machine slows down
// instead of freezing the owner's desktop and the services on it. The host probe reports a missing
// cap as it reports the CPU weight: one attention line naming host add --prepare, none once capped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fakeHosts } from './helpers/fake-hosts.js';

const proof = 'unit:host-prepare-caps-slice-memory';
const gib = 2 ** 30;

test(`${proof} — preparation writes MemoryHigh and MemoryMax at 70% and 85% of RAM beside CPUWeight on 16, 32 and 64 GB hosts`, async () => {
  for (const memoryGib of [16, 32, 64]) {
    const hosts = await fakeHosts(`slice-memory-${memoryGib}`, [{ name: 'box', memoryGib }]);
    const high = Math.floor(memoryGib * gib * 70 / 100), max = Math.floor(memoryGib * gib * 85 / 100);
    const dropin = join(hosts.host('box'), 'etc/systemd/system/user-1001.slice.d/50-mainworks-compute.conf');
    assert.equal(await readFile(dropin, 'utf8'), `[Slice]\nCPUWeight=20\nMemoryHigh=${high}\nMemoryMax=${max}\n`, `${memoryGib} GB host`);
    assert.match(await readFile(join(hosts.host('box'), 'log'), 'utf8'), new RegExp(`systemctl set-property --runtime user-1001.slice CPUWeight=20 MemoryHigh=${high} MemoryMax=${max}`));
    const slice = join(hosts.host('box'), 'sys/fs/cgroup/user.slice/user-1001.slice');
    assert.equal((await readFile(join(slice, 'memory.high'), 'utf8')).trim(), String(high));
    assert.equal((await readFile(join(slice, 'memory.max'), 'utf8')).trim(), String(max));
  }
});

test(`${proof} — a slice missing either memory cap shows one attention line naming host add --prepare; the real CLI repair clears it`, async t => {
  const { defaultChildRun } = await import('../src/child-runner.js');
  const { addHost, probeHost, readHostReadings } = await import('../src/hosts.js');
  const { patchEnv } = await import('./helpers/env.js');
  const { main } = await import('../src/cli/index.js');
  const { masterStatusReport } = await import('../src/cli/master-status.js');
  const { emptyDaemonState, writeDaemonState } = await import('../src/daemon/state.js');
  const { loopConfig } = await import('./helpers/loop-fixture.js');
  const { gitRepo } = await import('./helpers/git-repo.js');
  const hosts = await fakeHosts('slice-memory-probe', [{ name: 'box', owner: true, memoryGib: 16 }]);
  await hosts.prepare('box');
  const home = join(hosts.root, 'operator');
  await mkdir(join(home, '.ssh'), { recursive: true });
  await writeFile(join(home, '.ssh/id_ed25519.pub'), hosts.publicKey);
  patchEnv({ HOME: home, PATH: `${hosts.bin}:${process.env.PATH}`, MAINWORKS_CONFIG_HOME: join(hosts.root, 'config'), MAINWORKS_PROBE_SAMPLE_SECONDS: '0' }, t);
  const file = join(hosts.root, 'config/hosts.json'), run = defaultChildRun;
  await addHost('gy-compute@box', { file, run });
  const probe = await probeHost('gy-compute@box', run);
  assert.equal(probe.ok && probe.sliceMemoryCapped, true, 'a prepared host reports its slice capped');

  const { root } = await gitRepo({ root: join(hosts.root, 'repo') });
  const config = loopConfig({ credentialFile: join(hosts.root, 'coordinator.token') });
  const state = emptyDaemonState(config);
  const memoryLines = async () => {
    state.hosts = await readHostReadings(state.hosts, { file, run, local: 'box' });
    await writeDaemonState(config, state);
    const report = await masterStatusReport(root, config, async () => ({ work: [], now: new Date().toISOString() }), async () => '') as { attention: { text: string }[] };
    return report.attention.filter(line => /box:.*memory/.test(line.text));
  };
  assert.deepEqual(await memoryLines(), [], 'a capped host shows no attention line');
  const slice = join(hosts.host('box'), 'sys/fs/cgroup/user.slice/user-1001.slice');
  // The kernel's default for an uncapped slice is "max": a host prepared before GY-5613.
  for (const missing of ['memory.high', 'memory.max']) {
    await writeFile(join(slice, missing), 'max\n');
    const lines = await memoryLines();
    assert.equal(lines.length, 1, `missing ${missing}: one attention line`);
    assert.match(lines[0]!.text, /^box: .*memory cap.*mainworks host add .*@box --prepare$/);
    assert.equal(state.hosts.find(reading => !reading.local)?.away, false, 'a missing cap never removes compute capacity');
    // The real CLI entrypoint reapplies preparation.
    await main(['host', 'add', 'operator@box', '--prepare']);
    assert.deepEqual(await memoryLines(), [], `repair clears missing ${missing}`);
  }
});
