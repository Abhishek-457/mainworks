import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { main } from '../src/cli/index.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { writeDaemonState } from '../src/daemon/state.js';
import { diagnosticsLines, diagnosticsPath, writeHostDiagnostics, type DiagnosticsSnapshot } from '../src/daemon/host-diagnostics.js';
import { hostShimDigest } from '../src/host-shim.js';
import { readHostReadings } from '../src/hosts.js';
import { launchTrialRun, stopTrialRun, trialRunsDirectory, type TrialRunSpec } from '../src/merge-writer/trial-run.js';
import { readRunMeta, runAlive } from '../src/runner/pi.js';
import { gitRepo } from './helpers/git-repo.js';
import { freePort } from './helpers/http-server.js';
import { plannerCycleFixture, plannerMasterConfig } from './helpers/planner-fixture.js';
import { shardHosts } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-4833: the loop writes a host diagnostics snapshot each cycle, so the confined Lead reads with
// `lead diagnose` what it used to ask the owner to paste: load, e2e port listeners, trial and test
// processes with their trial run, trial hosts, revisions and faults.

const proof = 'integration:lead-diagnose';
const repository = 'owner/lead-diagnose';
const coordinatorToken = `lead-diagnose-coordinator-${'c'.repeat(32)}`;
let serverUrl = '';
useTestStore('lead-diagnose', {
  repository,
  principals: [{ id: 'lead-coordinator', role: 'coordinator' }],
  credentials: [{ id: 'lead-coordinator', role: 'coordinator', token: coordinatorToken }],
}, ctx => { serverUrl = ctx.url; });

const started: ChildProcess[] = [];
after(() => { for (const child of started) try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } });
const short = (sha: string) => sha.slice(0, 12);
const until = async (what: string, ready: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) if (await ready()) return;
  assert.fail(`timed out waiting for ${what}`);
};
const listening = (port: number) => new Promise<boolean>(done => { const socket = connect(port, '127.0.0.1'); socket.on('connect', () => { socket.destroy(); done(true); }); socket.on('error', () => done(false)); });

async function runCliIn(root: string, argv: string[]) {
  const prevCwd = process.cwd(), lines: string[] = [], origLog = console.log;
  process.chdir(root);
  console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
  try { await main(argv); } finally { console.log = origLog; process.chdir(prevCwd); }
  return lines.join('\n');
}

/** A Lead's checkout whose main moved past the loop's commit, with an e2e serve port and the loop's cycle writing the snapshot. */
async function install() {
  const port = await freePort();
  const repo = await gitRepo({ label: 'lead-diagnose', origin: true, files: { 'README.md': 'loop code\n' } });
  const loopCommit = repo.head;
  writeFileSync(join(repo.root, 'mainworks.json'), JSON.stringify({ e2e: { serve: { command: 'node scripts/e2e-serve.mjs', url: `http://127.0.0.1:${port}/healthz?ready`, readySeconds: 30 } } }));
  repo.git('add', '-A'); repo.git('commit', '-qm', 'main moves on'); repo.git('push', '-q', 'origin', 'main');
  const mainTip = repo.git('rev-parse', 'HEAD');
  const credentialFile = join(await temporaryDirectory('lead-diagnose-credential'), 'coordinator.token');
  writeFileSync(credentialFile, coordinatorToken); chmodSync(credentialFile, 0o600);
  const config = plannerMasterConfig(repo.root, { url: serverUrl, repository, credentialFile, cliPath: resolve('bin/mainworks.mjs'), run: { planner: { enabled: false, by: 'test', at: new Date().toISOString() } } });
  mkdirSync(join(repo.root, '.mainworks'), { recursive: true });
  writeFileSync(join(repo.root, '.mainworks', 'master.json'), JSON.stringify(config, null, 2)); chmodSync(join(repo.root, '.mainworks', 'master.json'), 0o600);
  const f = await plannerCycleFixture({ directory: repo.root, config, start: Date.now() });
  // The release the running loop recorded loading at its start, as its cursor keeps it.
  f.state.release = { commit: loopCommit, dirty: false };
  f.effects.diagnostics = state => writeHostDiagnostics(repo.root, config, state);
  f.effects.persist = state => writeDaemonState(config, state);
  const snapshot = () => JSON.parse(readFileSync(diagnosticsPath(credentialFile), 'utf8')) as DiagnosticsSnapshot;
  return { root: repo.root, port, loopCommit, mainTip, config, f, snapshot };
}

/** A detached merge trial launched by the real launcher; its process is a stand-in that runs a test (and, asked, an e2e serve) under it. */
async function trial(root: string, key: string, serve: number | null, ignoresTerm = false) {
  const standIn = join(root, '..', `trial-stand-in-${key}.mjs`);
  writeFileSync(standIn, `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)', '--', '--test'], { stdio: 'ignore' });
${serve ? `spawn(process.execPath, ['-e', "require('node:http').createServer((q, r) => r.end('ok')).listen(${serve}, '127.0.0.1')", 'scripts/e2e-serve.mjs'], { stdio: 'ignore' });` : ''}
${ignoresTerm ? "process.on('SIGTERM', () => {});" : ''}
writeFileSync(process.argv[2] + '/stand-in-ready', '');
setInterval(() => {}, 1e6);
`);
  const spec: TrialRunSpec = { version: 1, key, head: 'a'.repeat(40), mergeSha: 'b'.repeat(40), baseTip: null, changedFiles: [], proofs: [], e2eProofs: [], timeoutMs: 600_000, reproduce: false, cores: null, root, base: 'c'.repeat(40), hidden: [], startedAt: new Date().toISOString() };
  const handle = launchTrialRun({ runsRoot: trialRunsDirectory(root), spec, spawn: ((file: string, args: string[], options: any) => {
    const child = spawn(file, args.map(arg => arg.endsWith('trial-main.ts') ? standIn : arg), options);
    started.push(child);
    return child;
  }) as any });
  handle.detach();
  const meta = readRunMeta(handle.directory)!;
  await until(`${key}'s process and its children`, () => !!meta.pid && runAlive(meta) && existsSync(join(handle.directory, 'stand-in-ready')));
  return { id: handle.directory.split('/').pop()!, pid: meta.pid!, directory: handle.directory };
}

test(`${proof} — the loop's snapshot names load, e2e port listeners, trial, e2e and test processes with their trial run, revisions, and an orphan listener and a dead trial as faults`, async () => {
  const { root, port, loopCommit, mainTip, config, f, snapshot } = await install();
  // An orphan e2e server from an earlier trial still holds the serve port.
  const orphan = spawn(process.execPath, ['-e', `require('node:http').createServer((q, r) => r.end('ok')).listen(${port}, '127.0.0.1')`, 'scripts/e2e-serve.mjs'], { detached: true, stdio: 'ignore' });
  started.push(orphan);
  await until('the orphan listener', () => listening(port));
  const running = await trial(root, 'GY-1', null);
  const dead = await trial(root, 'GY-2', null);
  process.kill(-dead.pid, 'SIGKILL');
  await until('the dead trial to be gone', () => !runAlive(readRunMeta(dead.directory)!));

  await f.cycle();
  const out = await runCliIn(root, ['lead', 'diagnose']);
  const written = snapshot();
  assert.doesNotMatch(out, /older than two loop cycles/, out);
  assert.match(out, /^Load [\d.]+ [\d.]+ [\d.]+ on \d+ cores$/m, out);
  assert.match(out, new RegExp(`^Port ${port}: pid ${orphan.pid} \\S+ no trial — .*e2e-serve`, 'm'), out);
  assert.match(out, new RegExp(`^Fault: Port ${port} is held by pid ${orphan.pid} .*which no in-flight trial owns$`, 'm'), out);
  assert.match(out, new RegExp(`^Fault: Trial run ${dead.id} \\(GY-2 at aaaaaaaaaaaa\\) is in flight but its process ${dead.pid} no longer exists$`, 'm'), out);
  assert.match(out, new RegExp(`^Trial ${running.id}: GY-1 at aaaaaaaaaaaa, pid ${running.pid} running, \\d+s$`, 'm'), out);
  assert.match(out, new RegExp(`^trial pid ${running.pid} \\d+s trial ${running.id} — `, 'm'), out);
  assert.match(out, new RegExp(`^test pid \\d+ \\d+s trial ${running.id} — .*--test`, 'm'), out);
  assert.match(out, new RegExp(`^e2e pid ${orphan.pid} \\d+s — `, 'm'), out);
  assert.equal(written.faults.length, 2, out);
  // AC-2: the revisions beside main's tip, and why the loop runs behind it.
  const health = await (await fetch(`${serverUrl}/healthz`)).json() as { commit?: string | null };
  assert.equal(written.revisions.server, health.commit ?? null);
  assert.match(out, new RegExp(`^Revisions: main ${short(mainTip)} · loop ${short(loopCommit)} · server ${health.commit ? short(health.commit) : 'none'} · host shim ${short(hostShimDigest)}$`, 'm'), out);
  const behind = `The loop runs ${short(loopCommit)}, behind main ${short(mainTip)}: the batch gate has not verified main's tip (last verified none)`;
  assert.match(out, new RegExp(`^${behind.replace(/[()]/g, '\\$&')}$`, 'm'), out);
  const status = await masterStatusReport(root, config, async () => ({ work: [], now: new Date().toISOString() }), (command, args, options) => command === 'git' ? defaultChildRun(command, args, options) : '');
  const lines = (status.attention as { subject: string; text: string }[]).filter(entry => entry.subject === 'the loop');
  assert.deepEqual(lines.map(entry => entry.text), [behind], 'lead status names the loop behind main in one line');
  // A snapshot older than two loop cycles says so.
  assert.match(diagnosticsLines(written, Date.parse(written.at) + (2 * config.run.intervalSeconds + 1) * 1000)[0]!, /older than two loop cycles/);

  // The orphan goes; a live trial's own e2e serve on the port is no fault.
  process.kill(-orphan.pid!, 'SIGKILL');
  await until('the orphan to stop listening', async () => !await listening(port));
  const serving = await trial(root, 'GY-3', port);
  await until('the trial serve', () => listening(port));
  await f.cycle();
  const later = await runCliIn(root, ['lead', 'diagnose']);
  assert.match(later, new RegExp(`^Port ${port}: pid \\d+ \\S+ trial ${serving.id} — .*e2e-serve`, 'm'), later);
  assert.match(later, new RegExp(`^e2e pid \\d+ \\d+s trial ${serving.id} — .*e2e-serve`, 'm'), later);
  assert.doesNotMatch(later, /Fault: Port/, later);
  assert.deepEqual(snapshot().faults.map(fault => fault.split(' ').slice(0, 3).join(' ')), [`Trial run ${dead.id}`], later);
});

test(`${proof} — each trial host's load and running trial containers with age come through the host shim's probe`, async () => {
  const fixture = await shardHosts('lead-diagnose-hosts', ['build1']);
  writeFileSync(join(fixture.root, 'loadavg'), '3.25 2.00 1.00 1/100 1\n');
  // build1's Docker runs one trial container, started five minutes ago.
  const createdAt = new Date(Date.now() - 5 * 60_000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +0000 UTC');
  const docker = join(fixture.root, 'hosts', 'build1', 'bin', 'docker');
  await writeFile(`${docker}-stand-in`, readFileSync(docker));
  await chmod(`${docker}-stand-in`, 0o755);
  await writeFile(docker, `#!/bin/sh\nif [ "$1" = ps ] && [ "$4" = --format ]; then echo "container mainworks-trial-gy4833-0 ${createdAt}"; exit 0; fi\nexec "${docker}-stand-in" "$@"\n`);
  await chmod(docker, 0o755);
  const hostsFile = join(await temporaryDirectory('lead-diagnose-hosts-file'), 'hosts.json');
  await writeFile(hostsFile, JSON.stringify([{ target: 'gy-compute@build1', addedAt: '2026-12-04T00:00:00.000Z' }]));
  const run: ChildRun = (command, args, options) => defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${fixture.bin}:${process.env.PATH}`, MAINWORKS_PROBE_SAMPLE_SECONDS: '0' } });

  const { root, f } = await install();
  f.effects.hostReadings = previous => readHostReadings(previous, { file: hostsFile, run, local: 'coordinator' });
  await f.cycle();
  const out = await runCliIn(root, ['lead', 'diagnose']);
  assert.match(out, new RegExp(`^Host gy-compute@build1: load 3.25 on \\d+ cores, shim ${short(hostShimDigest)}, 1 trial container mainworks-trial-gy4833-0 (?:4|5|6)m$`, 'm'), out);
});

test('unit:lead-diagnose-skips-stopped-trials — a cancelled trial whose process has exited is neither listed in flight nor reported as a fault', async () => {
  const { root, f, snapshot } = await install();
  // A trial that outlives SIGTERM is SIGKILLed with its shell, so the cancel leaves stopped.json and no exit.
  const cancelled = await trial(root, 'GY-4', null, true);
  await stopTrialRun({ directory: cancelled.directory }, []);
  await until('the cancelled trial process to exit', () => !runAlive(readRunMeta(cancelled.directory)!), 20_000);
  assert.ok(existsSync(join(cancelled.directory, 'stopped.json')), 'the cancel recorded stopped.json');
  assert.ok(!existsSync(join(cancelled.directory, 'result.json')) && !existsSync(join(cancelled.directory, 'exit')), 'the cancelled run wrote no result or exit');

  await f.cycle();
  const out = await runCliIn(root, ['lead', 'diagnose']);
  assert.doesNotMatch(out, new RegExp(cancelled.id), out);
  assert.deepEqual(snapshot().trials, [], out);
  assert.deepEqual(snapshot().faults.filter(fault => fault.startsWith('Trial run')), [], out);
});
