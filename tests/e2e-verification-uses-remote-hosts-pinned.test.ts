import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostMemoryFloor, memoryRecoveryMarginBytes } from '../src/master/host-memory.js';
import { bytesPerSuiteFile } from '../src/master/verification-slots.js';
import { refreshedDurationsPath } from '../src/merge-writer/trial-log.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { hostShimScript } from '../src/host-shim.js';
import { parseHostProbe } from '../src/hosts.js';
import { gateShardRunner, shardRepository } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { bootstrapGate, runGate } from '../src/batch-gate.js';
import type { CaseFile } from '../src/e2e/case.js';
import { runCases } from '../src/e2e/runner.js';
import { neverRanStep } from '../src/merge-writer/e2e-trial.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5007: e2e:verification-uses-remote-hosts failed on a82c7c5d908d (GY-4884) and d69d49305619.
// 1. host-shim's `probe)` ran `timeout 4 docker compose version --short` BEFORE `hostProbeScript`
//    (`dockerProbeLine` / `docker ps`), stacking two sequential Docker timeouts (4s + 5s = 9s on
//    hung `info`, 4s + 4s = 8s on hung `ps`, plus 2s temp sampling) toward the 15s SSH probe timeout
//    and tests/hung-docker-host-skipped.test.ts's `< 15_000` assertion.
// 2. tests/hung-docker-host-skipped.test.ts read `/proc/${pid}/cmdline` inside `until()` without
//    catching ENOENT when a short-lived helper subprocess exited between scanning `/proc/*/environ`
//    and reading its `cmdline`.

const proof = 'unit:e2e-verification-uses-remote-hosts-pinned';

async function runProbeWithInjectedHang(hangOn: 'info' | 'ps' | 'ps-marked' | null) {
  const dir = await temporaryDirectory('probe-hang-order');
  const bin = join(dir, 'bin'), home = join(dir, 'home'), shim = join(dir, 'shim'), log = join(dir, 'calls.log');
  await mkdir(bin, { recursive: true });
  await mkdir(join(home, '.mainworks'), { recursive: true });
  if (hangOn === 'ps-marked') await writeFile(join(home, '.mainworks', 'docker-hung'), '');
  await writeFile(shim, hostShimScript, { mode: 0o755 });
  // Test seam: fake `timeout` injects exit 124 immediately for the chosen Docker subcommand, with zero wall-clock wait.
  await writeFile(join(bin, 'timeout'), `#!/bin/sh
shift
cmd="$1"; sub="$2"
if [ "$cmd" = docker ]; then
  printf '%s\\n' "$sub" >> ${JSON.stringify(log)}
  if [ ${JSON.stringify(hangOn ?? '')} = info ] && [ "$sub" = info ]; then exit 124; fi
  if [ ${JSON.stringify(hangOn ?? '')} = ps ] && [ "$sub" = ps ]; then exit 124; fi
  if [ ${JSON.stringify(hangOn ?? '')} = ps-marked ] && [ "$sub" = ps ]; then exit 124; fi
  if [ "$sub" = compose ]; then echo "2.29.0"; exit 0; fi
  if [ "$sub" = info ]; then echo "fixture-id"; exit 0; fi
  exit 0
fi
exec "$@"
`, { mode: 0o755 });
  await chmod(join(bin, 'timeout'), 0o755);
  const result = spawnSync('sh', [shim], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      SSH_ORIGINAL_COMMAND: 'probe',
      MAINWORKS_PROBE_SAMPLE_SECONDS: '0',
    },
    timeout: 10_000,
  });
  const calls = (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
  await rm(dir, { recursive: true, force: true });
  return { result, calls };
}

test(`${proof} — host-shim probe checks Docker health before running docker compose, so a hung Docker never stacks a compose timeout`, async () => {
  for (const mode of ['info', 'ps', 'ps-marked'] as const) {
    const { result, calls } = await runProbeWithInjectedHang(mode);
    assert.equal(result.status, 0, `${mode}: ${result.stderr}`);
    assert.match(result.stdout, /^docker-hung$/m, `${mode}: probe reports docker-hung`);
    assert.equal(parseHostProbe(result.stdout), null, `${mode}: parseHostProbe treats hung host as no-docker`);
    assert.equal(calls.includes('compose'), false, `${mode}: docker compose must not run before Docker health check (calls: ${JSON.stringify(calls)})`);
  }

  // Healthy Docker still reports compose availability.
  const healthy = await runProbeWithInjectedHang(null);
  assert.equal(healthy.result.status, 0, healthy.result.stderr);
  assert.ok(healthy.calls.includes('compose'), `healthy probe still checks compose: ${JSON.stringify(healthy.calls)}`);
  assert.equal(parseHostProbe(healthy.result.stdout)?.compose, true, 'healthy probe reports compose: true');
});

test(`${proof} — hung-docker-host-skipped tolerates a short-lived process disappearing between /proc environ and cmdline reads`, async () => {
  const source = await readFile(join(process.cwd(), 'tests/hung-docker-host-skipped.test.ts'), 'utf8');
  assert.doesNotMatch(
    source,
    /fixtureProcesses\(tag\)\.some\(pid => readFileSync\(`\/proc\/\$\{pid\}\/cmdline`/,
    'reading /proc/<pid>/cmdline inside until() must catch ENOENT when a short-lived child exits mid-poll',
  );
});

// GY-5050: e2e:verification-uses-remote-hosts failed its 20-shard gate step (tests/gate-shards-stay-off-lead-machine.test.ts)
// on the whole-remote run: the fixture's runner recorded 1 ms for every file, so the gate's first passing trial saved those
// durations over the committed ones (GY-3542: a trial plans from what passing trials measured), the 90 s file no longer
// weighed most, and the whole-remote trial started its shards in index order. The runner records how long each file took;
// the proof runs it through a real trial on this machine, where no host fixture is needed.
const gateFiles = Array.from({ length: 20 }, (_, index) => `tests/t-${String(index).padStart(2, '0')}.test.ts`);
const gateLongest = 'tests/t-13.test.ts';
const gateDurations = Object.fromEntries(gateFiles.map(file => [file, file === gateLongest ? 90_000 : 1_000]));

test(`${proof} — the gate proof's runner records how long each file took, so a passing trial's saved durations keep the longest file longest and the next trial starts it first`, { timeout: 120_000 }, async () => {
  const answers = join(await temporaryDirectory('gate-durations'), 'answers.jsonl');
  const { root, sha } = await shardRepository('gate-durations-repo', gateFiles, { 'scripts/tests.mjs': gateShardRunner(answers, gateDurations),
    'scripts/select.mjs': `console.log(${JSON.stringify(gateFiles.join('\n'))});\n`, 'durations.json': JSON.stringify({ files: gateDurations }),
    'mainworks.json': JSON.stringify({ delivery: { mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'node scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$', durations: 'durations.json' } }] } } }) });
  const run: ChildRun = async (command, args, options) => command === 'npm' ? '' : command === 'node' && args[0] === 'scripts/select.mjs' ? gateFiles.join('\n')
    : command === 'node' && args[0] === 'scripts/tests.mjs' ? defaultChildRun(command, args, { ...options, wrapper: undefined }) : defaultChildRun(command, args, options);
  const answered = async () => (await readFile(answers, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string });
  // Room for one file at a time, so the start order is exact.
  const memory = async () => ({ totalBytes: 2 ** 34, availableBytes: hostMemoryFloor(2 ** 34) + memoryRecoveryMarginBytes + bytesPerSuiteFile });
  const trial = async () => {
    const verdict = await runTrial({ root, base: await temporaryDirectory('gate-durations-base'), key: gateTrialKey, mergeSha: sha, changedFiles: gateFiles, timeoutMs: 120_000, cores: 8, run, retries: 0, groupSize: 1, remote: { hosts: [] }, memory, environment: { PATH: process.env.PATH! } });
    assert.equal(verdict.build, 'pass', verdict.logTail);
    assert.deepEqual({ passed: verdict.tests.passed, failed: verdict.tests.failed }, { passed: 20, failed: [] }, verdict.logTail);
  };
  await trial();
  const saved = (JSON.parse(await readFile(refreshedDurationsPath(root, 'durations.json'), 'utf8')) as { files: Record<string, number> }).files;
  assert.equal(saved[gateLongest], 90_000, `a passing trial saves what its runner recorded, so the longest file stays longest: ${JSON.stringify(saved)}`);
  await trial();
  assert.equal((await answered())[20]!.file, gateLongest, 'the next trial starts the longest recorded shard first');
});

// GY-5301: the batch gate on eb5b18730118 ran out of E2E budget before e2e:verification-uses-remote-hosts started: the runner
// marked it unrun ('the run stopped at required case cancelled'), its re-run passed, and the gate filed it as a flaky check
// though it never ran. The seam injects that one condition: the runner's abort signal has fired before the case starts.
test(`${proof} — a case the batch gate's run never started, then passed on its re-run, is no flaky check; a case that failed and then passed still is`, async () => {
  const { batchGatePorts } = await import('../src/daemon/cycle-batch-gate.js');
  const unrun = 'e2e:verification-uses-remote-hosts', flaky = 'e2e:create-work-item';
  const definition = { id: unrun.slice(4), title: 'verification', required: true, steps: [] };
  const report = await runCases([{ file: `e2e/cases/${definition.id}.json`, definition } as unknown as CaseFile],
    { url: 'http://127.0.0.1:9', token: 't', signal: AbortSignal.abort(), fetcher: async () => new Response('', { status: 404 }) });
  const stopped = report.cases[0]!;
  assert.equal(stopped.verdict, 'unrun', 'the aborted run never starts the case');
  const filed: string[] = [];
  let calls = 0;
  const reads = mergeWriterReadsFixture({
    git: async () => '',
    trial: async (_commit, _files, trialItem) => {
      const first = calls++ === 0;
      return mergeTrialRunFixture({ e2e: trialItem.criteria.flatMap(criterion => criterion.proofs).map(proof => !first ? { proof, case: proof.slice(4), executed: 1, failed: 0 }
        : proof === unrun ? { proof, case: proof.slice(4), executed: 0, failed: 1, failingStep: neverRanStep(stopped.stoppedBy) }
          : { proof, case: proof.slice(4), executed: 1, failed: 1, failingStep: 'step 2 create the item: expected 201, received 500' }) } as unknown as MergeTrialRun);
    },
    createWork: async (_input, key) => { filed.push(key); return { key: `GY-${9000 + filed.length}` }; } });
  const tip = '2'.repeat(40);
  const ports = { ...batchGatePorts(reads, []), now: () => 0, fetch: async () => tip, landings: async () => [], files: async () => [], core: async () => [flaky.slice(4), unrun.slice(4)] };
  assert.equal((await runGate(ports, bootstrapGate('owner/project', '1'.repeat(40)))).outcome, 'verified', 'both cases pass their re-run');
  assert.deepEqual(filed, [`flake:${flaky}`], 'only the case that failed and then passed is filed as flaky');
});

// GY-5689: e2e:verification-uses-remote-hosts failed on 9d442be80c38 with KeyError: 'MAINWORKS_SHIM' in
// tests/lead-adds-and-updates-hosts-without-owner.test.ts. Every shipped helper, before and after the rename, names its own
// copy MAINWORKS_SHIM (src/host-shim-script.ts); GY-5025 respelled only the export line of the test's stand-in launchers as
// the old prefix, so a pre-GY-3879 launcher exported a variable its own update code never read. A stand-in launcher exports
// the variable its helper reads.
test(`${proof} — every stand-in helper launcher and sshd names MAINWORKS_SHIM and MAINWORKS_SIGNERS, the names shipped helpers read`, async () => {
  const { legacyPrefix } = await import('../bin/legacy-names.mjs');
  const { readdir } = await import('node:fs/promises');
  assert.match(hostShimScript, /export MAINWORKS_SHIM=/, 'the shipped helper names its own copy MAINWORKS_SHIM');
  const offenders: string[] = [];
  for (const name of (await readdir('tests')).filter(file => file.endsWith('.test.ts') && !file.startsWith('e2e-verification-uses-remote-hosts-pinned'))) {
    const source = await readFile(join('tests', name), 'utf8');
    if (/legacyPrefix\s*\}?\s*\+?\s*['"`]?_(SHIM|SIGNERS)\b/.test(source) || new RegExp(`${legacyPrefix}_(SHIM|SIGNERS)\\b`).test(source)) offenders.push(name);
  }
  assert.deepEqual(offenders, [], 'stand-ins name an old-prefix helper variable no shipped helper reads');
});
