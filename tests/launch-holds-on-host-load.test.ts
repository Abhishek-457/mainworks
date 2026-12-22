import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
import { defaultChildRun } from '../src/child-runner.js';
import { cpuDispatchHarness, pressureText, statText } from './helpers/dispatch-fixture.js';
import { runCycle } from '../src/daemon/cycle.js';
import { mergeWriterIdle } from '../src/daemon/cycle-merge-writer.js';
import { overviewBottleneck } from '../src/model/overview-bottleneck.js';
import { sessionLaunch } from '../src/runner/pi.js';
import { systemdContainment } from '../src/session-watch.js';
import { trialContainerLaunch } from '../src/merge-writer/trial-container.js';
import { runInvestigator } from '../src/investigator.js';
import { api, apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

// GY-5698: the lead host stays responsive under bursts of new work. One condition beside the heat
// check at launch time reads the 5-minute load average and swap use from /proc: over twice the
// host's cores, or swap grown in the last 5 minutes, and the loop starts no new Builder or reviewer
// session, leaves the running ones alone, names the hold in lead status and the Overview banner,
// and records the hold and its clearing once each in the journal. Every session and process the
// loop starts on the lead host runs at CPU nice 10 and idle I/O, so the control plane keeps the
// CPU and its API answers under load.

const proof = 'e2e:launch-holds-on-host-load';
const harness = cpuDispatchHarness({ label: 'launch-holds-on-host-load', proof, e2eProof: proof, repository: 'owner/host-load' });
const swapText = (usedMb: number) => `MemTotal: 16384000 kB\nMemAvailable: 1048576 kB\nSwapTotal: 8388608 kB\nSwapFree: ${8388608 - usedMb * 1024} kB\n`;
const loadText = (load5: number) => `0.20 ${load5.toFixed(2)} 0.30 1/100 1\n`;
const t0 = Date.parse('2026-12-10T12:00:00Z');

test(`${proof} — a 5-minute load above twice the cores holds new sessions and names the load, leaves the running session alone, resumes when it clears, and records the hold and clearing once each`, async () => {
  const { config, state } = await harness.reset('host-load-credentials');
  const { readyItem, runningItem } = await harness.seedWork(config);
  let clock = t0;
  let reading: any = { pressure: pressureText(20), stat: statText(1000, 20), celsius: 60, loadavg: loadText(24.8), cores: 8, meminfo: swapText(0) };
  const { daemon, seen } = harness.effects({ agents: [] }, async () => reading);
  const log: string[] = [];
  const cycle = async () => { clock += 60_000; await runCycle(config, state, daemon, () => clock, undefined, line => log.push(line)); await mergeWriterIdle(state); };

  await cycle();
  assert.deepEqual(seen.dispatched, [], 'a load above twice the cores launches no Builder on the lead host');
  assert.deepEqual(seen.ticks, [undefined], 'GY-5749: the hold stops only launches on the lead host, so the dispatcher itself is not held');
  assert.equal(seen.closed.length, 0, 'the session already running is untouched');
  const running = (await harness.reload(runningItem.id)).sessions ?? [];
  assert.equal(running.at(-1)?.state, 'running', 'the session already running stays running');
  let report = await harness.status(config, state);
  assert.equal(report.cpuPressure?.waiting, 'New sessions held: load 24.8 on 8 cores', 'lead status names the load and the cores');
  assert.equal(overviewBottleneck({ cpu: { hold: report.cpuPressure?.waiting } } as any, [], clock)?.title, 'New sessions held: load 24.8 on 8 cores', 'the Overview banner names the load and the cores');
  assert.equal(log.filter(line => line.includes('New sessions held: load 24.8 on 8 cores')).length, 1, 'the hold is recorded once');

  // Still over the limit on the next pass: still held, still one journal line.
  await cycle();
  assert.deepEqual(seen.dispatched, [], 'the hold stands on the next pass');
  assert.equal(log.filter(line => line.includes('New sessions held: load 24.8 on 8 cores')).length, 1, 'a standing hold is not recorded again');

  // Below twice the cores: the next pass launches and the clearing is one journal line.
  reading = { pressure: pressureText(20), stat: statText(1060, 20), celsius: 60, loadavg: loadText(1.0), cores: 8, meminfo: swapText(0) };
  await cycle();
  assert.deepEqual(seen.dispatched, [readyItem.key], 'launches resume on the next pass');
  assert.equal(log.filter(line => line.includes('launches resume')).length, 1, 'the clearing is recorded once');
  assert.equal((await harness.reload(runningItem.id)).sessions?.at(-1)?.state, 'running', 'the running session is untouched by the hold or its clearing');
  report = await harness.status(config, state);
  assert.equal(report.cpuPressure?.waiting, null, 'lead status no longer names a hold');
  assert.equal(overviewBottleneck({ cpu: { hold: report.cpuPressure?.waiting } } as any, [], clock), null, 'the Overview banner no longer names a hold');
});

test(`${proof} — swap use grown in the last 5 minutes holds new sessions and says 'swap growing', and clears once the growth leaves the window`, async () => {
  const { config, state } = await harness.reset('host-load-swap');
  let clock = t0;
  let usedMb = 0;
  const reading = () => ({ pressure: pressureText(20), stat: statText(1000, 20), celsius: 60, loadavg: loadText(1.0), cores: 8, meminfo: swapText(usedMb) });
  const { daemon, seen } = harness.effects({ agents: [] }, async () => reading());
  const log: string[] = [];
  const cycle = async () => { clock += 60_000; await runCycle(config, state, daemon, () => clock, undefined, line => log.push(line)); await mergeWriterIdle(state); };

  // One reading at 0 MB establishes the window; no ready item yet.
  await cycle();
  const readyItem = await harness.fileReady('Swap');
  // Swap grows 100 MB within the window: the next pass holds the ready item's Builder.
  usedMb = 100;
  await cycle();
  assert.deepEqual(seen.dispatched, [], 'growing swap launches no Builder');
  assert.deepEqual(seen.ticks, [undefined, undefined], 'GY-5749: the hold stops only launches on the lead host, so the dispatcher itself is not held');
  let report = await harness.status(config, state);
  assert.equal(report.cpuPressure?.waiting, 'New sessions held: swap growing', 'lead status says swap growing');
  assert.equal(overviewBottleneck({ cpu: { hold: report.cpuPressure?.waiting } } as any, [], clock)?.title, 'New sessions held: swap growing', 'the Overview banner says swap growing');
  assert.equal(log.filter(line => line.includes('New sessions held: swap growing')).length, 1, 'the hold is recorded once');

  // Still within 5 minutes of the growth: still held.
  await cycle();
  assert.deepEqual(seen.dispatched, [], 'swap growth in the window still holds');

  // Past 5 minutes the earliest sample is the grown one, so the growth has left the window and launches resume.
  clock += 240_000;
  await cycle();
  assert.deepEqual(seen.dispatched, [readyItem.key], 'launches resume once the swap growth leaves the window');
  assert.equal(log.filter(line => line.includes('launches resume')).length, 1, 'the clearing is recorded once');
  report = await harness.status(config, state);
  assert.equal(report.cpuPressure?.waiting, null, 'lead status no longer says swap growing');
});

test(`${proof} — a session the loop starts runs at nice 10 and idle I/O, its reviewer/investigator and trial processes run the same, and the control plane APIs answer under a second at three times the cores`, async () => {
  // A real session launch: the shell reports its own nice value and I/O class from /proc.
  const directory = await temporaryDirectory('host-load-session');
  const runDirectory = join(directory, 'run');
  await mkdir(runDirectory, { recursive: true });
  const launch = sessionLaunch(runDirectory, 'load-priority', '/bin/sh', ['-c', `awk '{print $19}' /proc/self/stat; ionice -p $$`], 'setsid');
  await defaultChildRun(launch.file, launch.args, { cwd: directory, timeoutMs: 15_000 });
  const [nice, io] = (await readFile(join(runDirectory, 'stdout.jsonl'), 'utf8')).trim().split('\n');
  assert.ok(Number(nice) >= 10, `the session process runs at CPU nice 10 or lower (got ${nice})`);
  assert.match(io ?? '', /idle/, 'the session process runs at idle I/O priority');
  const watched = systemdContainment('codex', ['exec'], (() => '') as unknown as typeof execFileSync);
  assert.match(watched.args.slice(watched.args.indexOf('--')).join(' '), /ionice -c 3 nice -n 10/, 'the watched session scope runs at nice 10 and idle I/O');

  // A trial container: the tests, builds, browsers and test Postgres inside it inherit the same priority.
  const trialDirectory = await temporaryDirectory('host-load-trial', process.cwd());
  const bin = join(trialDirectory, 'bin'), creates = join(trialDirectory, 'creates.jsonl');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'docker'), `#!/usr/bin/python3 -S\nimport json, sys\nargs = sys.argv[1:]\nif args[:2] == ['--host', 'unix:///var/run/docker.sock']: args = args[2:]\nif args and args[0] == 'create': open(${JSON.stringify(creates)}, 'a').write(json.dumps(args) + '\\n')\nsys.exit(0)\n`);
  await chmod(join(bin, 'docker'), 0o755);
  const trial = trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [[trialDirectory, trialDirectory, false]], network: 'none' });
  await defaultChildRun(trial[0]!, [...trial.slice(1), 'true'], { cwd: trialDirectory, env: { PATH: `${bin}:/usr/bin:/bin` }, timeoutMs: 15_000 });
  const create = JSON.parse((await readFile(creates, 'utf8')).trim().split('\n').at(-1)!) as string[];
  const afterImage = create.slice(create.indexOf('mainworks-trial:local') + 1);
  assert.deepEqual(afterImage.slice(0, 7), ['nice', '-n', '10', 'ionice', '-c', '3', 'true'], 'a trial container starts its work at nice 10 and idle I/O');

  // An investigator is a process the loop starts too.
  const repo = await gitRepo({ label: 'host-load-investigator', files: { 'a.ts': 'export const a = 1;\n' } });
  const probe = join(trialDirectory, 'investigator-probe');
  await writeFile(join(bin, 'claude'), `#!/bin/sh\nprintf '%s %s\\n' "$(awk '{print $19}' /proc/self/stat)" "$(ionice -p $$)" > "$PROBE"\ncat >/dev/null\nprintf '%s\\n' '{"summary":"ok","evidence":["a.ts:1"]}'\n`);
  await chmod(join(bin, 'claude'), 0o755);
  const answer = await runInvestigator({ work: { key: 'GY-1', title: 'Investigate' }, head: repo.head, question: 'Where?',
    candidates: [{ account: null, runtime: 'claude', kind: 'claude', home: null, homeVariable: null, environment: { PROBE: probe } }],
    repoDir: repo.root, baseEnv: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.deepEqual(answer, { summary: 'ok', evidence: ['a.ts:1'] });
  const [investigatorNice, investigatorIo] = (await readFile(probe, 'utf8')).trim().split(' ');
  assert.ok(Number(investigatorNice) >= 10, `the investigator runs at CPU nice 10 or lower (got ${investigatorNice})`);
  assert.match(investigatorIo ?? '', /idle/, 'the investigator runs at idle I/O priority');

  // The control plane keeps its own priority: three times the cores of niced 10, idle-I/O load, and the APIs still answer under a second.
  const admin = harness.token('human-operator'), url = harness.url();
  await apiOk(url, admin, 'status');
  await apiOk(url, admin, 'work-snapshot');
  // GY-5721: the trial runs this case in a container with a hard CPU quota (docker --cpus), which Node's
  // availableParallelism() does not see. Spread over every host CPU, three times the host's cores of niced load
  // spent the whole quota and the container, control plane included, was throttled; no nice outranks a quota.
  // The load and the control plane share as many CPUs as the quota grants, where nice decides who runs.
  // The quota is the process's own cgroup's cpu.max; a root cgroup or a cgroup v1 host has none, so no quota.
  const cpuMax = join('/sys/fs/cgroup', readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(\S*)/m)?.[1] ?? '/', 'cpu.max');
  const [quota, period] = existsSync(cpuMax) ? readFileSync(cpuMax, 'utf8').trim().split(' ') : ['max'];
  const allowed = readFileSync('/proc/self/status', 'utf8').match(/Cpus_allowed_list:\s*(\S+)/)![1]!;
  const cpus = allowed.split(',').flatMap(range => { const [a, b = a] = range.split('-').map(Number); return Array.from({ length: b! - a! + 1 }, (_, i) => a! + i); });
  const cores = quota === 'max' ? Math.min(cpus.length, availableParallelism()) : Math.max(1, Math.min(cpus.length, Math.floor(Number(quota) / Number(period))));
  const shared = cpus.slice(0, cores).join(',');
  execFileSync('taskset', ['-a', '-p', '-c', shared, String(process.pid)], { stdio: 'ignore' });
  const burners = cores * 3, burnMs = 20_000;
  const script = `
    const { Worker } = require('node:worker_threads');
    const end = Date.now() + Number(process.env.BURN_MS);
    let started = 0;
    const body = 'const { parentPort } = require("node:worker_threads"); parentPort.postMessage("started"); let x = 0; const end = ' + end + '; while (Date.now() < end) x = (x + 1) | 0;';
    for (let i = 0; i < Number(process.env.BURNERS); i++) {
      const worker = new Worker(body, { eval: true });
      worker.on('message', () => { if (++started === Number(process.env.BURNERS)) process.stdout.write('ready\\n'); });
    }
  `;
  const child = spawn('taskset', ['-c', shared, 'ionice', '-c', '3', 'nice', '-n', '10', process.execPath, '-e', script], {
    env: { ...process.env, BURNERS: String(burners), BURN_MS: String(burnMs) }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let said = '';
  child.stdout!.on('data', chunk => { said += String(chunk); });
  try {
    await until(() => said.includes('ready'), 'the low-priority load starts', 15_000, 50);
    const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8'), fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
    assert.ok(Number(fields[16]) >= 10, `the load the API answers under runs at CPU nice 10 or lower (got ${fields[16]})`);
    assert.match(execFileSync('ionice', ['-p', String(child.pid)], { encoding: 'utf8' }), /idle/, 'the load runs at idle I/O priority');
    const timed = async (path: string) => {
      const start = performance.now();
      const response = await api(url, admin, path, { signal: AbortSignal.timeout(5_000) });
      const ms = performance.now() - start;
      assert.equal(response.status, 200, `${path} answers under load`);
      return ms;
    };
    const statusMs = await timed('status'), snapshotMs = await timed('work-snapshot');
    assert.ok(statusMs < 1_000, `/api/status answered in ${Math.round(statusMs)} ms under ${burners} niced threads`);
    assert.ok(snapshotMs < 1_000, `/api/work-snapshot answered in ${Math.round(snapshotMs)} ms under ${burners} niced threads`);
    assert.equal(child.exitCode, null, 'the load still runs after the last read');
  } finally {
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
    execFileSync('taskset', ['-a', '-p', '-c', allowed, String(process.pid)], { stdio: 'ignore' });
  }
});
