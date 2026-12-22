import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { heavyTrial } from '../src/daemon/cycle-merge-writer.js';
import { slotHolders, slotsDirectoryVariable, testMergeLabel, tryTakeHostTrialSlot, writeMachines, type Machine } from '../src/master/verification-slots.js';
import { readShardHosts, warmImageTag, warmLockHash } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { commitFile, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { gitRepo } from './helpers/git-repo.js';
import { trialOptionsFixture } from './helpers/merge-writer-cycle.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4947: at 04:08Z on 2026-12-05 the Lead machine (build-host) ran at load 65 on 24 cores while worker-east-compute had
// 13 of its 32 cores busy. Its five whole-trial slots (one per six cores) were held, mostly by trials whose
// local parts ran on the Lead machine, so GY-4771's whole trial was placed on the Lead machine, a builder trial check
// waited, and GY-4763's base reproduction ran on the Lead machine though its trial was placed on the build machine.

const omarchy = 'gy-compute@worker-east-compute';
const machines = (leadBusy: number): Machine[] => [
  { name: 'build-host', local: true, away: false, cores: 24, busy: leadBusy, celsius: 70 },
  { name: omarchy, away: false, cores: 32, busy: 13, celsius: 72 },
];

let slots: string;
let restore: () => void;
const held: { release: () => void }[] = [];

before(async () => {
  slots = join(await temporaryDirectory('heavy-jobs-prefer-free-build-machine'), 'heavy-jobs');
  mkdirSync(slots, { recursive: true });
  restore = patchEnv({ [slotsDirectoryVariable]: slots, MAINWORKS_VERIFICATION_POLL_MS: '15' });
  writeMachines(slots, machines(65));
  // The 04:08Z holders on worker-east-compute: GY-4652, GY-4763 and GY-4789 merge trials and two builder trial checks.
  for (const label of [testMergeLabel('GY-4652'), testMergeLabel('GY-4763'), testMergeLabel('GY-4789'), 'builder trial check GY-4945', 'builder trial check GY-4944']) {
    const trial = await tryTakeHostTrialSlot(slots, label);
    assert.equal(trial?.host, omarchy, `${label} holds a trial slot on worker-east-compute`);
    held.push(trial!);
  }
});

after(() => { for (const slot of held) slot.release(); restore(); });

const placed = (key: string, gate = false) => heavyTrial(key, undefined, undefined, async host => host ?? 'this machine', undefined, gate);

test('integration:heavy-jobs-prefer-free-build-machine — with the Lead machine over its cores, a new merge trial runs whole on the build machine that has free cores', async () => {
  assert.equal(await placed('GY-4771'), omarchy, 'the trial runs on worker-east-compute, not on the Lead machine at load 65 of 24');
  assert.ok(slotHolders(slots).every(holder => holder.label !== testMergeLabel('GY-4771')), 'its slot is released after the trial');
});

test('integration:heavy-jobs-prefer-free-build-machine — with the Lead machine over its cores, a builder trial check takes the build machine at once', async () => {
  let host: string | undefined;
  const lines: string[] = [];
  const repo = await gitRepo({ label: 'heavy-jobs-builder-check', files: { 'a.txt': 'a\n' } });
  const result = await runBuilderTrial({
    root: repo.root, base: repo.root, baseBranch: 'main', head: repo.head, slots, pollMs: 15,
    work: { key: 'GY-4946', criteria: [] },
    // GY-4969: the check says where it runs; any waiting line means it did not take the build machine at once.
    onWait: line => { if (/^waiting/.test(line)) throw new Error(`the builder trial check waited: ${line}`); lines.push(line); },
    trial: async input => { host = input.trialHost; return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, logTail: '', e2e: [] } as unknown as MergeTrialRun; },
  });
  assert.equal(host, omarchy, 'the check runs on worker-east-compute');
  assert.equal(result.host, omarchy);
  // GY-4983: a check that takes the machine at once reports nothing; "running on" follows a wait or a retake only.
  assert.deepEqual(lines, []);
});

test('integration:heavy-jobs-prefer-free-build-machine — steps that must run locally still do: the batch gate keeps its Lead slot, and a Lead machine under its cores keeps trials while the build machine is full', async () => {
  assert.equal(await placed('batch-gate', true), 'this machine', 'the batch gate holds the reserved deploy-path slot on the Lead machine');
  try {
    writeMachines(slots, machines(10));
    assert.equal(await placed('GY-4800'), 'this machine', 'a Lead machine with free cores runs the trial when the build machine has no free trial slot');
  } finally { writeMachines(slots, machines(65)); }
  try {
    writeMachines(slots, [machines(65)[0]!, { ...machines(65)[1]!, busy: 31 }]);
    assert.equal(await placed('GY-4801'), 'this machine', 'a build machine with every core busy takes no extra trial');
  } finally { writeMachines(slots, machines(65)); }
});

// The base reproduction: the trial is placed on a build machine (host-a); the head edits its proof test, so the
// base tip runs with the head's version of that file. It runs on the build machine; a local-only test stays here.
const image = 'mainworks-trial:heavy-jobs-prefer-free-build-machine';
const imageDigest = `sha256:${'4947'.repeat(16)}`;
const lockText = JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} });
const whereShell = `case "$PWD" in */hosts/*/home/*) where="\${PWD#*/hosts/}"; where="\${where%%/home/*}" ;; *) where="here" ;; esac`;

async function seedHost(fixture: ShardHostsFixture, name: string, images: Record<string, string>) {
  const docker = join(fixture.root, 'hosts', name, 'docker');
  await mkdir(docker, { recursive: true });
  await writeFile(join(docker, 'state.json'), JSON.stringify({ images, containers: {} }));
  await writeFile(join(docker, 'images.tsv'), Object.entries(images).map(([k, v]) => `${k}\t${v}\n`).join(''));
  await writeFile(join(docker, 'image_ids.txt'), [...new Set(Object.values(images))].map(v => `${v}\n`).join(''));
  for (const [file, body] of [['gitleaks', '#!/bin/sh\nexit 0\n'], ['npm', '#!/bin/sh\nexit 0\n'], ['npx', '#!/bin/sh\nexit 0\n']] as const) {
    const bin = join(fixture.root, 'hosts', name, 'bin', file);
    await writeFile(bin, body, { mode: 0o755 });
    await chmod(bin, 0o755);
  }
}

test('integration:heavy-jobs-prefer-free-build-machine — a base reproduction of a trial placed on a build machine runs there with the head\'s proof test, and a local-only test stays on the Lead machine', { timeout: 300_000 }, async () => {
  const images = { [image]: imageDigest, [warmImageTag(imageDigest, warmLockHash(lockText), '0'.repeat(40))]: `sha256:${'5947'.repeat(16)}` };
  const fixture = await shardHosts('heavy-jobs-reproduce', ['host-a'], images);
  await seedHost(fixture, 'host-a', images);
  const events = join(fixture.root, 'events.jsonl'), reproduceSlots = join(fixture.root, 'heavy-jobs');
  mkdirSync(reproduceSlots, { recursive: true });
  writeMachines(reproduceSlots, [{ name: 'lead-box', local: true, away: false, cores: 6, busy: 12, celsius: 50 }, { name: 'gy-compute@host-a', away: false, cores: 6, busy: 0, celsius: 50 }]);
  const files = ['tests/a.test.ts', 'tests/local-docker.test.ts'];
  const repo = await shardRepository('heavy-jobs-reproduce', [], {
    'mainworks.json': JSON.stringify({ delivery: { mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'sh scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'sh scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } }] } } }),
    'scripts/select.mjs': `printf ${JSON.stringify(`${files.join('\\n')}\\n`)}\n`,
    'scripts/tests.mjs': `#!/bin/sh
files_from=; durations=
while [ $# -gt 0 ]; do
  case "$1" in
    --files-from) files_from="$2"; shift 2 ;;
    --durations) durations="$2"; shift 2 ;;
    *) shift ;;
  esac
done
${whereShell}
while IFS= read -r file; do
  [ -n "$file" ] || continue
  version=$(head -n 1 "$file" | tr -dc 'a-z')
  printf '{"file":"%s","where":"%s","version":"%s"}\\n' "$file" "$where" "$version" >> ${JSON.stringify(events)}
  printf '{"file":"%s","passed":true,"durationMs":1}\\n' "$file" >> "$durations"
done < "$files_from"
`,
    'tests/a.test.ts': '// base\ntest("a", () => equal(1, 1));\n',
    'tests/local-docker.test.ts': '// docker: matches localOnlyTestPattern\ntest("local", () => equal(1, 1));\n',
  });
  const head = await commitFile(repo.root, 'tests/a.test.ts', '// head\ntest("a", () => equal(2, 2));\n');
  const run: ChildRun = async (command, args, options) => {
    const env = { ...process.env, ...options?.env, PATH: `${fixture.bin}:${process.env.PATH}`, ...(command === 'sh' ? { MAINWORKS_PROBE_SAMPLE_SECONDS: '0' } : {}) };
    if (command === 'npm') return '';
    if ((command === 'node' || command === 'sh') && args[0] === 'scripts/select.mjs') return files.join('\n');
    if ((command === 'node' || command === 'sh') && args[0] === 'scripts/tests.mjs') return defaultChildRun('sh', args, { ...options, env, wrapper: undefined });
    return defaultChildRun(command, args, { ...options, env });
  };
  const read = async (named: readonly string[]) => (await readShardHosts(['gy-compute@host-a', ...named.filter(name => name !== 'gy-compute@host-a')], run, 6))
    .map(reading => ({ ...reading, cores: 6, busy: 0, steal: 0, celsius: 50, away: false }));
  const base = await temporaryDirectory('heavy-jobs-reproduce-base');
  const restoreImage = patchEnv({ MAINWORKS_TRIAL_IMAGE: image });
  try {
    const verdict = await runTrial(trialOptionsFixture({
      root: repo.root, base, mergeSha: repo.sha, key: 'GY-4763', run, cores: 6, secretScan: false, rerun: true,
      files, changedFiles: files, e2eFrom: head, candidateProofFiles: ['tests/a.test.ts'],
      trialHost: 'gy-compute@host-a', slotsDirectory: reproduceSlots, remote: { hosts: ['gy-compute@host-a'], read },
    }));
    assert.equal(verdict.build, 'pass', verdict.logTail);
    assert.equal(verdict.tests.failed.length, 0, verdict.logTail);
  } finally { restoreImage(); }
  assert.ok(existsSync(events), 'the tests ran');
  const ran = (await readFile(events, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string; where: string; version: string });
  assert.deepEqual(ran.filter(entry => entry.file === 'tests/a.test.ts'), [{ file: 'tests/a.test.ts', where: 'host-a', version: 'head' }],
    'the base reproduction runs the head\'s proof test on the build machine, not on the Lead machine');
  assert.deepEqual(ran.filter(entry => entry.file === 'tests/local-docker.test.ts').map(entry => entry.where), ['here'], 'the local-only test still runs on the Lead machine');
  assert.deepEqual(slotHolders(reproduceSlots), [], 'every slot is released');
});
