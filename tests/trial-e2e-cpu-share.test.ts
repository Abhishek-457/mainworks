import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimScript } from '../src/host-shim.js';
import { catalogHosts, type HostReading } from '../src/merge-writer/remote-shards.js';
import { e2eTrialLoad, trialHarness } from '../src/merge-writer/trial-container.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { e2eCpuShares, gateCpuShares, minimumTrialContainers, trialCpuShares, type TrialLoad } from '../src/merge-writer/trial-load.js';
import { mergeRecordBodySchema } from '../src/server/merge-record.js';
import { fixtureShim, shardRepository } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4929:
// - AC-2: A trial's e2e and browser steps run with at least 4 cores available to them and do not
//   share those cores with the trial's own test shards.
// - AC-3: Each trial records the load and core count its e2e step saw, so a starved step is
//   visible in the trial result.

const proof = 'integration:trial-e2e-cpu-share';
const repository = join(import.meta.dirname, '..');
const reading = (name: string, cores: number, busy = 0): HostReading => ({ name, cores, busy, steal: 0, celsius: 60, limit: 92, away: false });

const flagValue = (argv: readonly string[], flag: string): string | null => {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
    if (arg === flag && argv[i + 1]) return argv[i + 1]!;
  }
  return null;
};

test(`${proof} — the host shim starts an e2e container at e2eCpuShares with a ceiling of 4 CPUs, so it keeps at least 4 cores even at the host's container cap`, { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('gy-4929-shim');
  const home = join(dir, 'home'), bin = join(dir, 'bin'), log = join(dir, 'docker-creates.jsonl');
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });

  // Stub docker records every `docker create` invocation and succeeds for inspect/start/rm/info.
  await writeFile(join(bin, 'docker'), `#!/usr/bin/python3 -S
import json, sys
args = sys.argv[1:]
if len(args) >= 2 and args[0] == '--host':
    args = args[2:]
if args and args[0] == 'create':
    open(${JSON.stringify(log)}, 'a').write(json.dumps(args) + '\\n')
elif args[:2] == ['image', 'inspect']:
    print('sha256:${'4929'.repeat(16)}')
elif args and args[0] == 'info':
    print('[]')
sys.exit(0)
`);
  await chmod(join(bin, 'docker'), 0o755);

  const shimPath = join(dir, 'mainworks-host-shim');
  await writeFile(shimPath, fixtureShim(hostShimScript, dir));
  await chmod(shimPath, 0o755);

  // Prepare a real trial run directory in the shim's home.
  const runDir = join(home, '.mainworks', 'runs', 'trial-gy492901');
  await mkdir(join(runDir, 'repo'), { recursive: true });
  await writeFile(join(runDir, 'image'), 'mainworks-trial:local');

  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    MAINWORKS_SHIM: shimPath,
    MAINWORKS_HOST_FLOOR_GB: '0',
    XDG_RUNTIME_DIR: dir,
  };

  // Invoke the real host shim: run-e2e asking for 2 CPUs, then run-shard asking for every core of a 32-core host.
  const deadline = Date.now() + 60_000;
  await defaultChildRun(shimPath, [], {
    env: { ...env, SSH_ORIGINAL_COMMAND: 'run-e2e trial-gy492901 1' },
    input: JSON.stringify({ files: ['e2e/cases/alpha.json'], argv: ['true'], cpus: 2, deadline }),
    timeoutMs: 30_000,
  });
  await defaultChildRun(shimPath, [], {
    env: { ...env, SSH_ORIGINAL_COMMAND: 'run-shard trial-gy492901 2' },
    input: JSON.stringify({ files: ['tests/a.test.ts'], argv: ['true'], cpus: 32, deadline }),
    timeoutMs: 30_000,
  });

  const creates = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  const e2eCreate = creates.find(argv => flagValue(argv, '--network') === 'bridge');
  const shardCreate = creates.find(argv => flagValue(argv, '--network') === 'none');
  assert.ok(e2eCreate, `expected bridge-network run-e2e create: ${JSON.stringify(creates)}`);
  assert.ok(shardCreate, `expected none-network run-shard create: ${JSON.stringify(creates)}`);

  const hostCores = availableParallelism(), e2eCpus = Number(flagValue(e2eCreate, '--cpus'));
  const e2eShares = Number(flagValue(e2eCreate, '--cpu-shares')), shardShares = Number(flagValue(shardCreate, '--cpu-shares'));
  assert.equal(e2eShares, e2eCpuShares, `run-e2e must weigh e2eCpuShares (${e2eCpuShares}), got --cpu-shares ${e2eShares}`);
  assert.equal(shardShares, trialCpuShares, `run-shard keeps trialCpuShares (${trialCpuShares}), got --cpu-shares ${shardShares}`);
  assert.ok(e2eShares > shardShares && e2eShares < 1024, `the e2e weight (${e2eShares}) exceeds a shard's (${shardShares}) and stays below Docker's default 1024`);
  assert.ok(e2eCpus >= Math.min(4, hostCores), `run-e2e asked for 2 CPUs and must still get a ceiling of 4 on a ${hostCores}-core host, got --cpus=${e2eCpus}`);

  // The shim's container cap without a shares file: with every other slot holding a shard at trialCpuShares, the one e2e
  // container's fair share of the host is still 4 cores or more (on fewer than 8 cores a host caps at 6 containers and cannot).
  if (hostCores >= 8) {
    const cap = Math.max(2, Math.max(minimumTrialContainers, Math.floor(hostCores / 2)));
    const fairShare = hostCores * e2eShares / (e2eShares + (cap - 1) * shardShares);
    assert.ok(fairShare >= 4, `${cap - 1} shards at ${shardShares} beside one e2e container at ${e2eShares} on ${hostCores} cores leave it ${fairShare.toFixed(1)} cores`);
  }
});

test(`${proof} — catalogHosts requests at least 4 CPUs for run-e2e and forwards the e2e container's load and cores to the trial log`, { timeout: 60_000 }, async () => {
  const requests: { verb: string; cpus: number }[] = [], logs: string[] = [];
  const run: ChildRun = async (command, args) => {
    if (command === 'ssh' && args.includes('-G')) return 'hostname box\nuser gy-compute\n';
    if (command === 'ssh' && (args.includes('-fNM') || args.includes('-O'))) return '';
    if (command === 'docker' && args[0] === 'image' && args[1] === 'inspect') return `sha256:${'a'.repeat(64)}`;
    if (command === 'docker' && args[0] === 'images') return '';
    if (command === 'git') return 'a'.repeat(40);
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run ')) return 'run trial-cat00001';
    if (command === 'ssh' && args.at(-1)?.startsWith('clean ')) return '';
    if (command === 'sh' && args[0] === '-c') {
      const script = args[1] ?? '';
      const payloadMatch = /printf '%s' '([^']+)'/.exec(script);
      const verbMatch = /'(run-e2e [^']+)'/.exec(script);
      if (payloadMatch && verbMatch) {
        const body = JSON.parse(payloadMatch[1]!) as { cpus: number; nonce?: string };
        requests.push({ verb: verbMatch[1]!, cpus: body.cpus });
        const record = JSON.stringify({ proof: 'e2e:alpha', case: 'alpha', executed: 1, failed: 0 });
        return `[cpu] e2e: load 1.5 / 8 cores (alpha)\n${body.nonce ? `mainworks-verdict:${body.nonce} ${JSON.stringify({ status: 0, records: `${record}\n` })}\n` : ''}`;
      }
    }
    return '';
  };
  const catalog = await catalogHosts({
    root: repository,
    commit: 'a'.repeat(40),
    image: 'mainworks-trial:local',
    hosts: ['gy-compute@box'],
    deadline: Date.now() + 30_000,
    run,
    read: async () => [reading('local', 2, 0), reading('gy-compute@box', 2, 0)],
    onLog: line => logs.push(line),
  });
  try {
    const cases = await catalog.run('gy-compute@box', 1, ['e2e:alpha']);
    assert.equal(requests.length, 1);
    assert.ok(requests[0]!.cpus >= 4, `catalogHosts must request at least 4 CPUs for run-e2e, got ${requests[0]!.cpus}`);
    assert.equal(cases[0]?.executed, 1);
    assert.ok(logs.some(line => line === '[cpu] [gy-compute@box] e2e: load 1.5 / 8 cores (alpha)'),
      `catalogHosts must forward the remote e2e container's [cpu] load and cores line to onLog: ${JSON.stringify(logs)}`);
  } finally {
    await catalog.close();
  }
});

test(`${proof} — a trial's e2e container weighs e2eCpuShares, ends before its first test shard starts, and its load and cores reach the trial result on pass and failure`, { timeout: 120_000 }, async () => {
  const tests = ['tests/unit.test.ts'];
  const { root, sha } = await shardRepository('gy-4929-e2e-result', tests, {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module', scripts: { build: 'true' } }),
    'mainworks.json': JSON.stringify({
      delivery: {
        mode: 'local',
        applications: [{ id: 'app', kind: 'static', directory: 'public', build: null }],
        mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'node scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } }] },
      },
    }),
    'public/index.html': 'ok\n',
    'scripts/select.mjs': `console.log(${JSON.stringify(tests.join('\n'))});\n`,
    'e2e/cases/pass-case.json': JSON.stringify({ id: 'pass-case', title: 'Passing e2e case', tags: ['api'], target: 'any', required: false, steps: [{ kind: 'command', name: 'pass', run: 'true', timeoutSeconds: 30 }] }),
    'e2e/cases/fail-case.json': JSON.stringify({ id: 'fail-case', title: 'Failing e2e case', tags: ['api'], target: 'any', required: false, steps: [{ kind: 'command', name: 'fail', run: 'exit 3', timeoutSeconds: 30 }] }),
  });

  // The e2e load is e2eCpuShares for a merge trial, and never lowers a heavier load of its own (the batch gate's).
  const merge: TrialLoad = { slots: '/slots', cap: 6, order: 1, cpuShares: trialCpuShares, hotCelsius: 85, floorBytes: 1, hwmon: '/sys/class/hwmon', pressureBoundSeconds: 600 };
  assert.equal(e2eTrialLoad(merge).cpuShares, e2eCpuShares);
  assert.equal(e2eTrialLoad({ ...merge, cpuShares: gateCpuShares }).cpuShares, gateCpuShares);
  assert.deepEqual({ ...e2eTrialLoad(merge), cpuShares: trialCpuShares }, merge, 'the e2e load changes the weight alone');

  const containers: { step: 'e2e' | 'shard'; startedAt: number; endedAt: number; cpuShares: number | null }[] = [];
  // The Docker launcher's words end in their spec; inside a trial container the words are bubblewrap's, which carry none.
  const shares = (wrapper: readonly string[] | undefined) => wrapper?.[0] === '/usr/bin/python3' ? (JSON.parse(wrapper.at(-1)!) as { load?: { cpuShares?: number } }).load?.cpuShares ?? null : null;
  const timed = async <T>(step: 'e2e' | 'shard', wrapper: readonly string[] | undefined, ran: () => Promise<T>) => {
    const entry = { step, startedAt: Date.now(), endedAt: 0, cpuShares: shares(wrapper) };
    containers.push(entry);
    try { return await ran(); } finally { entry.endedAt = Date.now(); }
  };
  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    const script = args.at(-1) ?? '';
    if (command === 'node' && script.endsWith('run.mjs')) {
      await writeFile(script, (await readFile(script, 'utf8')).replaceAll(trialHarness, repository));
      return timed('e2e', options?.wrapper, () => defaultChildRun(command, ['--import', 'tsx', script], { ...options, cwd: repository, wrapper: undefined }));
    }
    if (command === 'node' && args[0] === 'scripts/select.mjs') return tests.join('\n');
    if (command === 'node' && args[0] === 'scripts/tests.mjs') return timed('shard', options?.wrapper, () => defaultChildRun(command, args, { ...options, wrapper: undefined }));
    return defaultChildRun(command, args, options);
  };

  // 1. Passing e2e step: placement and weight of the trial's own containers, the recorded load and cores, and a verdict merge-record accepts.
  const passed = await runTrial({
    root, base: await temporaryDirectory('gy-4929-pass-base'), mergeSha: sha, changedFiles: tests,
    timeoutMs: 90_000, cores: 2, run, retries: 0, secretScan: false,
    e2eProofs: ['e2e:pass-case'], remote: { hosts: [] },
  });
  assert.equal(passed.build, 'pass', passed.logTail);
  const e2e = containers.filter(entry => entry.step === 'e2e'), shards = containers.filter(entry => entry.step === 'shard');
  assert.equal(e2e.length, 1, `the trial started one e2e container: ${JSON.stringify(containers)}`);
  assert.ok(shards.length >= 1, `the trial started its test shards: ${JSON.stringify(containers)}`);
  // Placement: the trial's e2e step is over before any of its own test shards starts, so the two never share a core.
  assert.ok(shards.every(shard => shard.startedAt >= e2e[0]!.endedAt),
    `a test shard started before the e2e step ended: ${JSON.stringify({ e2e, shards })}`);
  // Weight: wherever the launcher's words are visible, the e2e container weighs e2eCpuShares beside shards at trialCpuShares.
  if (e2e[0]!.cpuShares !== null) {
    assert.equal(e2e[0]!.cpuShares, e2eCpuShares, `the trial's e2e container weighs e2eCpuShares: ${JSON.stringify(e2e)}`);
    assert.ok(shards.every(shard => shard.cpuShares === trialCpuShares), `its test shards keep trialCpuShares: ${JSON.stringify(shards)}`);
  }
  const passEntry = passed.e2e?.find(entry => entry.case === 'pass-case');
  const { target: _target, durationMs: _durationMs, steps: _steps, ...passVerdict } = passEntry ?? {};
  assert.deepEqual(passVerdict, { proof: 'e2e:pass-case', case: 'pass-case', executed: 1, failed: 0 });
  const passCpuLine = (passed.cpu ?? []).find(line => /^\[cpu\] e2e: load \d+\.\d+ \/ \d+ cores \([^)]*\bpass-case\b/.test(line));
  assert.ok(passCpuLine, `trial cpu lines must record pass-case's load and cores: ${JSON.stringify(passed.cpu)}`);
  assert.equal(Number(/\/ (\d+) cores/.exec(passCpuLine!)![1]), availableParallelism(), `the e2e cpu line records the cores its container saw (${availableParallelism()}), not the trial's share of 2`);

  const parsed = mergeRecordBodySchema.parse({
    kind: 'trial', head: sha, baseTip: sha, mergeSha: sha, outcome: 'verdict', build: 'pass',
    tests: passed.tests, files: [], proofs: { 'e2e:pass-case': { executed: 1, failed: 0 } },
    durationMs: passed.durationMs, attempts: [],
    e2e: passed.e2e!.map(({ output: _o, screenshot: _s, ...rest }) => rest),
    cpu: passed.cpu,
  });
  assert.equal(parsed.kind, 'trial');

  // 2. Failing e2e step: the trial result still carries the load and cores its e2e step saw, so a starved step is visible.
  containers.length = 0;
  const failed = await runTrial({
    root, base: await temporaryDirectory('gy-4929-fail-base'), mergeSha: sha, changedFiles: tests,
    timeoutMs: 90_000, cores: 2, run, retries: 0, secretScan: false,
    e2eProofs: ['e2e:fail-case'], remote: { hosts: [] },
  });
  const failEntry = failed.e2e?.find(entry => entry.case === 'fail-case');
  assert.ok(failEntry, `expected fail-case in trial.e2e: ${JSON.stringify(failed.e2e)}`);
  assert.equal(failEntry.failed, 1);
  assert.ok((failed.cpu ?? []).some(line => /^\[cpu\] e2e: load \d+\.\d+ \/ \d+ cores \([^)]*\bfail-case\b/.test(line)),
    `failing trial cpu lines must include fail-case load and cores: ${JSON.stringify(failed.cpu)}`);
});
