import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostBench } from '../src/hosts.js';
import { readShardHosts, warmImageTag, warmLockHash } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { heldSlots, slotsDirectoryVariable, testMergeLabel, tryTakeHostTrialSlot, withTrialHeavyJob, writeMachines, type Machine } from '../src/master/verification-slots.js';
import { patchEnv } from './helpers/env.js';
import { dockerCreates, shardHosts, shardRepository } from './helpers/shard-hosts.js';

const image = 'mainworks-trial:remote-selection-bounded';
const imageDigest = `sha256:${'4963'.repeat(16)}`;
const lockText = JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} });
const warmTag = warmImageTag(imageDigest, warmLockHash(lockText), '0'.repeat(40));
const preseededImages: Record<string, string> = { [image]: imageDigest, [warmTag]: `sha256:${'5963'.repeat(16)}` };

test('integration:remote-selection-bounded — a hung remote selection step falls back to local selection within its bound, runs the same tests on the host, and leaves the host ready with free slots', { timeout: 60_000 }, async () => {
  const hosts = await shardHosts('remote-selection-bounded', ['host-a'], preseededImages);
  const slots = join(hosts.root, 'heavy-jobs');
  const base = join(hosts.root, 'base');
  const eventsFile = join(hosts.root, 'events.jsonl');
  await mkdir(slots, { recursive: true });
  await mkdir(base, { recursive: true });

  const hostsFile = join(hosts.root, 'hosts.json');
  const restoreEnv = patchEnv({
    [slotsDirectoryVariable]: slots,
    MAINWORKS_TRIAL_IMAGE: image,
    MAINWORKS_HOSTS_FILE: hostsFile,
    MAINWORKS_VERIFICATION_POLL_MS: '15',
  });
  after(() => restoreEnv());

  const hostHome = join(hosts.root, 'hosts', 'host-a', 'home');
  const hostDockerDir = join(hosts.root, 'hosts', 'host-a', 'docker');
  await mkdir(hostDockerDir, { recursive: true });
  const imagesTsv = Object.entries(preseededImages).map(([k, v]) => `${k}\t${v}\n`).join('');
  const imageIds = [...new Set(Object.values(preseededImages))].map(v => `${v}\n`).join('');
  await writeFile(join(hostDockerDir, 'state.json'), JSON.stringify({ images: preseededImages, containers: {} }));
  await writeFile(join(hostDockerDir, 'images.tsv'), imagesTsv);
  await writeFile(join(hostDockerDir, 'image_ids.txt'), imageIds);
  const fakeNpm = '#!/bin/sh\nexit 0\n';
  await writeFile(join(hosts.bin, 'npm'), fakeNpm, { mode: 0o755 });
  await writeFile(join(hosts.root, 'hosts', 'host-a', 'bin', 'npm'), fakeNpm, { mode: 0o755 });

  const selectScript = `
import { appendFileSync } from 'node:fs';
const cwd = process.cwd();
const onRemoteHost = cwd.startsWith(${JSON.stringify(hostHome)});
appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ step: 'select', where: onRemoteHost ? 'host-a' : 'local', args: process.argv.slice(2) }) + '\\n');
if (onRemoteHost) {
  process.stderr.write('remote selection hanging on host-a\\n');
  setInterval(() => {}, 60_000);
} else {
  process.stdout.write('tests/alpha.test.ts\\ntests/gamma.test.ts\\n');
}
`;
  const repo = await shardRepository('remote-selection-bounded-repo', ['tests/alpha.test.ts', 'tests/beta.test.ts', 'tests/gamma.test.ts'], {
    'scripts/select.mjs': selectScript,
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true' } }),
    'package-lock.json': lockText,
  });

  const target = 'gy-compute@host-a';
  const env = { ...process.env, PATH: `${hosts.bin}:${process.env.PATH}` };
  const run: ChildRun = async (command, args, options) => {
    const childEnv = { ...env, ...options?.env, ...(command === 'sh' ? { MAINWORKS_PROBE_SAMPLE_SECONDS: '0' } : {}) };
    if (command === 'npm') return '';
    if (command === 'node' && (args[0] === 'scripts/select.mjs' || args[0] === 'scripts/tests.mjs')) {
      return defaultChildRun(command, args, { ...options, env: childEnv, wrapper: undefined });
    }
    return defaultChildRun(command, args, { ...options, env: childEnv });
  };
  const read = (targets: readonly string[], transport: Parameters<typeof readShardHosts>[3]) => readShardHosts(targets, run, 4, transport, hostsFile);

  // 1. Reference local run: what tests local selection picks.
  const localVerdict = await runTrial({
    root: repo.root, base, mergeSha: repo.sha, key: 'GY-4963-LOCAL', changedFiles: ['src/example.ts'],
    run, environment: env, cores: 2, caches: false, retries: 0, secretScan: false, timeoutMs: 30_000,
    remote: { hosts: [] },
  });
  assert.equal(localVerdict.build, 'pass', localVerdict.logTail);
  assert.deepEqual(localVerdict.tests.failed, []);
  const localSelected = (localVerdict.groups ?? []).flatMap(g => g.files).sort();
  assert.deepEqual(localSelected, ['tests/alpha.test.ts', 'tests/gamma.test.ts']);

  // 2. Whole-remote trial on host-a whose selection step never returns.
  const machines: Machine[] = [
    { name: 'lead-box', local: true, away: false, cores: 6, busy: 0, celsius: 50 },
    { name: target, away: false, cores: 8, busy: 0, celsius: 50 },
  ];
  writeMachines(slots, machines);
  const logs: string[] = [];
  const startedAt = Date.now();
  const remoteVerdict = await withTrialHeavyJob(testMergeLabel('GY-4963'), async trialHost => {
    assert.equal(trialHost, target, 'trial should be placed on the stand-in build host');
    return runTrial({
      root: repo.root, base, mergeSha: repo.sha, key: 'GY-4963', changedFiles: ['src/example.ts'],
      run, environment: env, cores: 2, caches: false, retries: 0, secretScan: false,
      trialHost, slotsDirectory: slots, timeoutMs: 12_000,
      onLog: line => logs.push(line),
      remote: { hostsFile, read, selectionTimeoutMs: 1_500 },
    });
  }, { directory: slots });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(remoteVerdict.build, 'pass', remoteVerdict.logTail);
  assert.deepEqual(remoteVerdict.tests.failed, []);
  assert.ok(elapsedMs < 11_000, `trial should continue within the selection step bound instead of waiting out the trial timeout (took ${elapsedMs}ms)`);
  assert.equal(remoteVerdict.host, 'host-a', 'trial should continue running on the build host after local selection fallback');

  // Same tests selected as the local run, and executed on host-a.
  const remoteSelected = (remoteVerdict.groups ?? []).flatMap(g => g.files).sort();
  assert.deepEqual(remoteSelected, localSelected, 'local selection fallback should select the same tests as a local run');
  const hostCreates = await dockerCreates(hostDockerDir);
  assert.ok(hostCreates.some(argv => argv.some(arg => arg.includes('scripts/tests.mjs'))), 'selected tests should continue running on the build host');

  // Verify selection ran on host-a first, timed out with its last output logged, and then ran locally.
  const events = (await readFile(eventsFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { step: string; where: string });
  const selectWheres = events.filter(e => e.step === 'select').map(e => e.where);
  assert.deepEqual(selectWheres, ['local', 'host-a', 'local'], 'expected local reference run, hung remote selection on host-a, then local selection fallback');
  assert.ok(logs.some(line => line.includes('selection on host-a') && line.includes('local selection') && line.includes('remote selection hanging on host-a')),
    `expected timeout fallback log with host last output, got:\n${logs.join('\n')}`);

  // Host is still marked ready (not benched) and its slots are free afterwards.
  assert.equal(await hostBench(target, hostsFile), null, 'host must not be benched after a hung selection');
  const afterProbe = await readShardHosts([target], run, 4, undefined, hostsFile);
  assert.equal(afterProbe[1]?.away, false, 'host must still be marked ready afterwards');
  assert.equal(heldSlots(slots).length, 0, 'all heavy-job slots must be free after the trial');
  const retake = await tryTakeHostTrialSlot(slots, testMergeLabel('GY-4963-AFTER'), undefined, hostsFile);
  assert.equal(retake?.host, target, 'build host slot must be immediately available afterwards');
  retake?.release();
});
