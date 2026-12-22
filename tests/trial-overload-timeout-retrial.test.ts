import { readTrialCpu,trialCpuMonitor,usableTrialCores } from '../src/merge-writer/trial-cpu.js';
import { trialContainerCap } from '../src/merge-writer/trial-load.js';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname,join } from 'node:path';
import { defaultChildRun,type ChildRun } from '../src/child-runner.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { trialFixtureRepo } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git } from './helpers/git-repo.js';

const proof = 'e2e:trial-overload-timeout-retrial';
const write = async (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content); }
};


// /proc/stat counters move only while the stubbed step runs. Prior load must not excuse
// a timeout during a healthy step, and idle time before a slow step must not hide its steal.
function cpuFixture(steal: number) {
  let total = 0, stolen = 0, idle = 0;
  return {
    read: () => readTrialCpu(() => `cpu  ${total - stolen - idle} 0 0 ${idle} 0 0 0 ${stolen} 0 0\n`, 0, total),
    step: () => { total += 1000; stolen += steal * 1000; idle += (1 - steal) * 900; },
  };
}


for (const steal of [0.7, 0]) test(`${proof} — eight cores with ${steal * 100}% steal run in ${steal ? 2 : 8} lanes`, async () => {
  const root = await temporaryDirectory('trial-overload-lanes');
  const { head } = await trialFixtureRepo('trial-overload-repo', { 'build.mjs': 'console.log("changed");\n' }, { root });
  git(root, 'checkout', '-q', '--detach', head);
  const policy = JSON.parse(await readFile(new URL('../mainworks.json', import.meta.url), 'utf8'));
  policy.delivery.mergeGate.preMerge = policy.delivery.mergeGate.preMerge.filter((check: { check: string }) => check.check === 'test');
  await write(root, { 'mainworks.json': JSON.stringify(policy) });
  git(root, 'add', 'mainworks.json'); git(root, 'commit', '-q', '-m', 'selected test shards');
  const mergeSha = git(root, 'rev-parse', 'HEAD');
  const cpu = cpuFixture(steal), timings: string[] = [];
  const files = Array.from({ length: 8 }, (_, n) => `tests/t${n}.test.ts`);
  const expectedLanes = steal ? 2 : 8;
  let running = 0, maximum = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>(resolve => { releaseBarrier = resolve; });
  const seen: string[] = [];
  const run: ChildRun = async (command, args, { wrapper: _wrapper, ...options } = {}) => {
    if (command === 'npm') { cpu.step(); return ''; }
    if (args.includes('scripts/ci-tests.mjs')) { cpu.step(); return files.join('\n'); }
    if (args.includes('--files-from')) {
      running++; maximum = Math.max(maximum, running);
      if (running >= expectedLanes) releaseBarrier();
      const shard = (await readFile(args[args.indexOf('--files-from') + 1]!, 'utf8')).trim().split('\n');
      seen.push(...shard);
      await barrier;
      await writeFile(args[args.indexOf('--durations') + 1]!, shard.map(file => JSON.stringify({ file, passed: true, durationMs: 1 })).join('\n'));
      cpu.step(); running--;
      return shard.map(file => `ok - ${file}`).join('\n');
    }
    return defaultChildRun(command, args, options);
  };
  const verdict = await runTrial({ root, base: await temporaryDirectory('trial-overload-lanes-root'), mergeSha, changedFiles: files,
    timeoutMs: 60_000, cores: 8, cpu: cpu.read, memory: async () => null, run, environment: { PATH: process.env.PATH! }, onTiming: step => timings.push(step) });
  assert.deepEqual(verdict.tests, { passed: 8, failed: [], files: 8 });
  assert.equal(maximum, steal ? 2 : 8, 'actual concurrent runner children');
  assert.deepEqual(seen.sort(), files, 'every test still runs exactly once');
  assert.ok(timings.some(line => line.startsWith(`tests: ${steal ? 2 : 8} lanes`)));
  assert.equal(trialContainerCap(8, usableTrialCores(8, steal)), steal ? 2 : 6, 'the machine-wide cap scales too');
});

test(`${proof} — CPU attribution uses the timed-out step, and sizing forgets samples older than a minute`, () => {
  let at = 0, total = 0, stolen = 0, load = 0, idle = 0;
  const read = () => readTrialCpu(() => `cpu ${total - stolen - idle} 0 0 ${idle} 0 0 0 ${stolen}`, load, at);
  const monitor = trialCpuMonitor(read, 8);
  try {
    total = 1000; stolen = 700; at = 1000;
    assert.ok(Math.abs(monitor.cores() - 2.4) < 0.001);
    const healthy = monitor.sample();
    total += 1000; idle += 900; at += 1000;
    assert.doesNotThrow(() => monitor.finish('healthy step', healthy, true, () => {}));
    const busy = monitor.sample();
    total += 1000; stolen += 700; at += 1000;
    assert.throws(() => monitor.finish('test', busy, true, () => {}), /70% CPU steal/);
    const loaded = monitor.sample();
    total += 1000; load = 20; at += 1000;
    assert.throws(() => monitor.finish('test', loaded, true, () => {}), /load 20.0 on 8 cores/);
    total += 1000; idle += 900; at += 61_000; monitor.sample();
    total += 1000; idle += 900; at += 1000;
    assert.equal(monitor.cores(), 8, 'old steal ages out');
  } finally { monitor.close(); }
});
