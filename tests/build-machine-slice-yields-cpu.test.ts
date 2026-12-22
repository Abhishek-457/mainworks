import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fakeHosts } from './helpers/fake-hosts.js';

const proof = 'integration:build-machine-slice-yields-cpu';
/** The fixture host's 32 GiB of RAM: GY-5613's memory caps sit at 70% and 85% of it. */
const dropinText = `[Slice]\nCPUWeight=20\nMemoryHigh=${Math.floor(32 * 2 ** 30 * 70 / 100)}\nMemoryMax=${Math.floor(32 * 2 ** 30 * 85 / 100)}\n`;

test(`${proof} — preparation persists the build user's slice weight, repairs its removal, and fails if systemd refuses it`, async () => {
  const hosts = await fakeHosts('build-slice', [{ name: 'box' }]);
  const dropin = join(hosts.host('box'), 'etc/systemd/system/user-1001.slice.d/50-mainworks-compute.conf');
  assert.equal(await readFile(dropin, 'utf8'), dropinText);
  assert.match(await readFile(join(hosts.host('box'), 'log'), 'utf8'), /systemctl daemon-reload/);
  assert.match(await readFile(join(hosts.host('box'), 'log'), 'utf8'), /systemctl set-property --runtime user-1001.slice CPUWeight=20/);
  await rm(dropin);
  await hosts.prepare('box');
  assert.equal(await readFile(dropin, 'utf8'), dropinText);
  await writeFile(join(hosts.host('box'), 'systemctl-refuse'), 'systemd refused write');
  await assert.rejects(hosts.prepare('box'), /systemd refused write/);
});

test(`${proof} — the installed probe, recorded readings and status report the slice; old helpers keep working and the repair command reapplies preparation`, async t => {
  const { defaultChildRun } = await import('../src/child-runner.js');
  const { addHost, probeHost, readHostReadings } = await import('../src/hosts.js');
  const { hostShimVerbs, missingTrialVerbs } = await import('../src/host-shim.js');
  const { outdatedShimAttention } = await import('../src/merge-writer/remote-shards.js');
  const { encodeLoopHosts, loopHosts } = await import('../src/model/loop-presence.js');
  const { patchEnv } = await import('./helpers/env.js');
  const { main } = await import('../src/cli/index.js');
  const hosts = await fakeHosts('slice-probe', [{ name: 'box', owner: true }]);
  await hosts.prepare('box');
  const home = join(hosts.root, 'operator');
  await mkdir(join(home, '.ssh'), { recursive: true });
  await writeFile(join(home, '.ssh/id_ed25519.pub'), hosts.publicKey);
  patchEnv({ HOME: home, PATH: `${hosts.bin}:${process.env.PATH}`, MAINWORKS_CONFIG_HOME: join(hosts.root, 'config'), MAINWORKS_PROBE_SAMPLE_SECONDS: '0' }, t);
  const file = join(hosts.root, 'config/hosts.json');
  const run = defaultChildRun;
  await addHost('gy-compute@box', { file, run });
  const probe = await probeHost('gy-compute@box', run);
  assert.equal(probe.ok && probe.sliceCpuWeight, 20);
  const weight = join(hosts.host('box'), 'sys/fs/cgroup/user.slice/user-1001.slice/cpu.weight');
  // Restoring the default kernel weight models an existing host not yet prepared with this release.
  await writeFile(weight, '100\n');
  let readings = await readHostReadings([], { file, run, local: 'box' });
  let remote = readings.filter(reading => !reading.local);
  assert.equal(remote[0]?.away, false, 'missing weight never removes compute capacity');
  let attention = outdatedShimAttention(loopHosts(encodeLoopHosts(remote))!);
  assert.equal(attention.length, 1);
  assert.match(attention[0]!.text, /box:.*CPU.*mainworks host add .*@box --prepare/);
  // Real CLI entrypoint, not a call to the preparation helper alone.
  await main(['host', 'add', 'operator@box', '--prepare']);
  const repaired = await probeHost('gy-compute@box', run);
  assert.equal(repaired.ok && repaired.sliceCpuWeight, 20);
  readings = await readHostReadings(readings, { file, run });
  remote = readings.filter(reading => !reading.local);
  attention = outdatedShimAttention(loopHosts(encodeLoopHosts(remote))!);
  assert.equal(attention.some(line => /CPU slice/.test(line.text)), false, 'repair clears the notice');
  // The real status entrypoint consumes the daemon's measured readings.
  const { masterStatusReport } = await import('../src/cli/master-status.js');
  const { emptyDaemonState, writeDaemonState } = await import('../src/daemon/state.js');
  const { loopConfig } = await import('./helpers/loop-fixture.js');
  const { gitRepo } = await import('./helpers/git-repo.js');
  const { root } = await gitRepo({ root: join(hosts.root, 'repo') });
  const config = loopConfig({ credentialFile: join(hosts.root, 'coordinator.token') });
  const state = emptyDaemonState(config);
  const status = async () => {
    state.hosts = await readHostReadings(state.hosts, { file, run, local: 'box' });
    await writeDaemonState(config, state);
    return masterStatusReport(root, config, async () => ({ work: [], now: new Date().toISOString() }), async () => '') as Promise<{ attention: { text: string }[] }>;
  };
  await writeFile(weight, '100\n');
  assert.equal((await status()).attention.filter(line => /box:.*CPU slice/.test(line.text)).length, 1);
  await hosts.prepare('box');
  assert.equal((await status()).attention.filter(line => /box:.*CPU slice/.test(line.text)).length, 0);
  const oldVerbs = hostShimVerbs.filter(verb => verb !== 'probe:3');
  assert.deepEqual(missingTrialVerbs({ shim: null, verbs: oldVerbs }), []);
  const older = await probeHost('gy-compute@box', async (command, args, options) => String(await run(command, args, options)).replace(/ probe:3/g, '').replace(/^slice-cpu-weight .*\n/gm, ''));
  assert.equal(older.ok, true, 'older helper still answers and is ready');
  assert.equal(older.sliceCpuWeight, undefined, 'absent measurement is not invented');
});
