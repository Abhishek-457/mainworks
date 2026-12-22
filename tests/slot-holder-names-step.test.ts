import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { heavyTrial } from '../src/daemon/cycle-merge-writer.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import {
  acquireVerificationSlot,
  slotHolders,
  slotsDirectoryVariable,
  writeMachines,
  type Machine,
} from '../src/master/verification-slots.js';
import { readShardHosts, warmImageTag, warmLockHash } from '../src/merge-writer/remote-shards.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { patchEnv } from './helpers/env.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

// GY-4640: Each heavy-job slot holder records the step it is held for and when that step started,
// and master status heavyJobs.holders prints it beside the label and host.

const image = 'mainworks-trial:slot-holder-step';
const imageDigest = `sha256:${'4640'.repeat(16)}`;
const defaultLockText = JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} });
const preseededWarmImages = (): Record<string, string> => {
  const tag = warmImageTag(imageDigest, warmLockHash(defaultLockText), '0'.repeat(40));
  return { [image]: imageDigest, [tag]: `sha256:${'5640'.repeat(16)}` };
};

async function seedHostBins(fixture: ShardHostsFixture, names: readonly string[], images: Record<string, string>) {
  const imagesTsv = Object.entries(images).map(([k, v]) => `${k}\t${v}\n`).join('');
  const imageIds = [...new Set(Object.values(images))].map(v => `${v}\n`).join('');
  for (const name of names) {
    const dockerDir = join(fixture.root, 'hosts', name, 'docker');
    await mkdir(dockerDir, { recursive: true });
    await writeFile(join(dockerDir, 'state.json'), JSON.stringify({ images, containers: {} }));
    await writeFile(join(dockerDir, 'images.tsv'), imagesTsv);
    await writeFile(join(dockerDir, 'image_ids.txt'), imageIds);
    const npmBin = join(fixture.root, 'hosts', name, 'bin', 'npm');
    await writeFile(npmBin, '#!/bin/sh\nif [ "$1" = "run" ] && [ "$2" = "build" ]; then exec sh scripts/build.mjs; fi\nexit 0\n', { mode: 0o755 });
    await chmod(npmBin, 0o755);
  }
}

const makeRun = (selectedFiles: string[], fixture: ShardHostsFixture): ChildRun => async (command, args, options) => {
  const env = { ...process.env, ...options?.env, PATH: `${fixture.bin}:${process.env.PATH}`, ...(command === 'sh' ? { MAINWORKS_PROBE_SAMPLE_SECONDS: '0' } : {}) };
  if (command === 'npm' && args[0] === 'run' && args[1] === 'build') {
    return defaultChildRun('sh', ['scripts/build.mjs'], { ...options, env, wrapper: undefined });
  }
  if (command === 'npm') return '';
  if ((command === 'node' || command === 'sh') && args[0] === 'scripts/select.mjs') return selectedFiles.join('\n');
  if ((command === 'node' || command === 'sh') && args[0] === 'scripts/tests.mjs') {
    return defaultChildRun('sh', args, { ...options, env, wrapper: undefined });
  }
  return defaultChildRun(command, args, { ...options, env });
};

const machinesWithHost = (away = false): Machine[] => [
  { name: 'lead-box', local: true, away: false, cores: 6, busy: 0, celsius: 50 },
  { name: 'gy-compute@host-a', away, cores: 6, busy: 0, celsius: 50 },
];

const shellConfigJson = mergeGateConfigFixture([{ check: 'test', command: 'sh scripts/tests.mjs', selection: { command: 'sh scripts/select.mjs' } }]);

for (const proof of ['integration:local-only-tests-slot-wait', 'integration:slot-holder-names-step']) test(`${proof} — local fallback slot inside a remote trial records its step and start time in master status heavyJobs.holders`, { timeout: 120_000 }, async () => {
  const images = preseededWarmImages();
  const hosts = await shardHosts('slot-holder-names-step', ['host-a'], images);
  await seedHostBins(hosts, ['host-a'], images);
  const slots = join(hosts.root, 'heavy-jobs');
  const eventsFile = join(hosts.root, 'events.jsonl');
  const localGate = join(hosts.root, 'release-local');
  mkdirSync(slots, { recursive: true });
  writeMachines(slots, machinesWithHost());

  const files = ['tests/remote.test.ts', 'tests/local-docker.test.ts'];
  const repo = await shardRepository('slot-holder-step-repo', [], {
    'package.json': JSON.stringify({
      name: 'slot-holder-step-repo',
      type: 'module',
      scripts: { build: 'sh scripts/build.mjs', test: 'sh scripts/tests.mjs' },
    }),
    'package-lock.json': defaultLockText,
    'mainworks.json': shellConfigJson,
    'scripts/select.mjs': `printf "${files.join('\\n')}\\n"\n`,
    'scripts/build.mjs': '#!/bin/sh\nprintf "built\\n" > built.marker\n',
    'scripts/tests.mjs': `#!/bin/sh
files_from=; durations=
while [ $# -gt 0 ]; do
  case "$1" in
    --files-from) files_from="$2"; shift 2 ;;
    --durations) durations="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$PWD" in */hosts/*/home/*) where="\${PWD#*/hosts/}"; where="\${where%%/home/*}" ;; *) where="here" ;; esac
if [ "$where" = "here" ]; then
  printf '{"step":"local-in-flight","where":"%s"}\\n' "$where" >> ${JSON.stringify(eventsFile)}
  while [ ! -e ${JSON.stringify(localGate)} ]; do sleep 0.015; done
fi
while IFS= read -r file; do
  [ -n "$file" ] || continue
  printf '{"step":"test","file":"%s","where":"%s"}\\n' "$file" "$where" >> ${JSON.stringify(eventsFile)}
  printf '{"file":"%s","passed":true,"durationMs":1}\\n' "$file" >> "$durations"
done < "$files_from"
`,
    'tests/remote.test.ts': 'test("remote", () => equal(1 + 1, 2));\n',
    'tests/local-docker.test.ts': '// docker: matches localOnlyTestPattern\ntest("local", () => equal(2 + 2, 4));\n',
  });

  const base = await temporaryDirectory('slot-holder-step-base');
  const run = makeRun(files, hosts);
  const read = async (named: readonly string[]) => {
    const readings = await readShardHosts(named, run, 6);
    return readings.map(reading => ({ ...reading, cores: 6, busy: 0, steal: 0, celsius: 50, away: false }));
  };
  const master = loopConfig({
    cliPath: process.execPath,
    repository: 'acme/app',
    hostId: 'lead-box',
    masterAgentName: 'mainworks-master-app',
    credentialFile: join(hosts.root, 'cred.json'),
    run: { intervalSeconds: 20, worktreeRoot: base },
  });

  const restore = patchEnv({
    [slotsDirectoryVariable]: slots,
    MAINWORKS_TRIAL_IMAGE: image,
    MAINWORKS_VERIFICATION_POLL_MS: '15',
  });
  const blocker = await acquireVerificationSlot({ directory: slots, slots: 1, label: 'test merge GY-OLD' });
  const steps: string[] = [];
  try {
    const trialPromise = heavyTrial('GY-4640', undefined, undefined, async trialHost => {
      assert.equal(trialHost, 'gy-compute@host-a', 'trial is placed on the stub build machine');
      return runTrial({
        root: repo.root,
        base,
        mergeSha: repo.sha,
        changedFiles: ['src/index.ts'],
        timeoutMs: 120_000,
        key: 'GY-4640',
        run,
        cores: 6,
        secretScan: false,
        onStep: step => steps.push(step),
        trialHost,
        slotsDirectory: slots,
        remote: { hosts: ['gy-compute@host-a'], read },
      });
    });

    try {
      await Promise.race([
        until(() => steps.some(step => step.startsWith('waiting for a host heavy-job slot')), 'local slot wait is visible', 30_000, 20),
        trialPromise.then(verdict => { throw new Error(`trial ended before its slot wait: ${verdict.logTail}; steps: ${steps.join(', ')}`); }),
      ]);
      assert.match(steps.at(-1)!, /GY-OLD/);
      assert.ok(!steps.includes('local-only tests on this machine'), 'tests are not announced before admission');
      blocker.release();
      await until(async () => {
        if (!existsSync(eventsFile)) return false;
        const lines = (await readFile(eventsFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { step: string; where: string });
        return lines.some(line => line.step === 'local-in-flight' && line.where === 'here');
      }, 'local-only test is paused inside this machine slot', 60_000, 20);

      assert.ok(steps.includes('local-only tests on this machine'));
      const status = await masterStatusReport(repo.root, master, async () => ({ work: [], now: new Date().toISOString() }), async () => '');
      const holders = status.heavyJobs.holders as Array<{ label: string; host: string; step?: string | null; stepSince?: string | null; since: string | null }>;
      const localHolder = holders.find(holder => holder.label === 'test merge GY-4640' && holder.host === 'this machine');
      const remoteHolder = holders.find(holder => holder.label === 'test merge GY-4640' && holder.host === 'host-a');

      assert.ok(localHolder, `master status heavyJobs.holders includes the local fallback holder: ${JSON.stringify(holders)}`);
      assert.equal(localHolder.step, 'local-only tests', `local holder names the local-only step: ${JSON.stringify(localHolder)}`);
      assert.ok(typeof localHolder.stepSince === 'string' && !Number.isNaN(Date.parse(localHolder.stepSince)), `local holder records when the step started: ${JSON.stringify(localHolder)}`);

      assert.ok(remoteHolder, `master status heavyJobs.holders still includes the build-machine trial holder: ${JSON.stringify(holders)}`);
      assert.equal(remoteHolder.step, 'merge trial', `remote trial holder names its step: ${JSON.stringify(remoteHolder)}`);
      assert.ok(typeof remoteHolder.stepSince === 'string' && !Number.isNaN(Date.parse(remoteHolder.stepSince)), `remote holder records when the step started: ${JSON.stringify(remoteHolder)}`);
    } finally {
      blocker.release();
      await writeFile(localGate, '');
      await trialPromise.catch(() => {});
    }

    const verdict = await trialPromise;
    assert.equal(verdict.build, 'pass', verdict.logTail);
    assert.equal(verdict.tests.failed.length, 0, verdict.logTail);
    assert.equal(verdict.tests.passed, 2);
    assert.deepEqual(slotHolders(slots), [], 'both remote and local slots are released once the trial finishes');

    // Batch gate holder records step 'batch gate' and releases cleanly.
    await heavyTrial('batch-gate', undefined, undefined, async () => {
      const status = await masterStatusReport(repo.root, master, async () => ({ work: [], now: new Date().toISOString() }), async () => '');
      const holders = status.heavyJobs.holders as Array<{ label: string; host: string; step?: string | null; stepSince?: string | null }>;
      const gateHolder = holders.find(holder => holder.label === 'test merge batch-gate' && holder.host === 'this machine');
      assert.ok(gateHolder, `batch gate holder appears in heavyJobs.holders: ${JSON.stringify(holders)}`);
      assert.equal(gateHolder.step, 'batch gate');
      assert.ok(typeof gateHolder.stepSince === 'string' && !Number.isNaN(Date.parse(gateHolder.stepSince)));
    }, undefined, true);
    assert.deepEqual(slotHolders(slots), [], 'batch gate slot is released');

    // GY-4658: every slot holder names its step and stepSince, even when taken without an explicit step option.
    const unstepped = await acquireVerificationSlot({ directory: slots, label: 'legacy job' });
    try {
      const holders = slotHolders(slots) as Array<{ label: string; step?: string | null; stepSince?: string | null }>;
      assert.equal(holders[0]?.label, 'legacy job');
      assert.equal(holders[0]?.step, 'legacy job');
      assert.ok(typeof holders[0]?.stepSince === 'string' && !Number.isNaN(Date.parse(holders[0].stepSince)));
    } finally {
      unstepped.release();
    }
    assert.deepEqual(slotHolders(slots), [], 'unstepped slot is released');
  } finally {
    restore();
    await rm(localGate, { force: true }).catch(() => {});
  }
});
