import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopUnitText } from '../src/install/loop-unit-files.js';
import { cancelWorkerRun, startHeadlessWorker, spawnHeadless } from '../src/headless-session.js';
import { clearRuns, liveRun } from '../src/runner/registry.js';
import { readRunMeta, runAlive } from '../src/runner/pi.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const workerScript = `
import { existsSync, writeFileSync } from 'node:fs';
const [startedFile, releaseFile, sigtermFile] = process.argv.slice(2);
writeFileSync(startedFile, JSON.stringify({ pid: process.pid }));
process.on('SIGTERM', () => {
  writeFileSync(sigtermFile, 'SIGTERM');
  process.exit(143);
});
while (!existsSync(releaseFile)) {
  await new Promise(resolve => setTimeout(resolve, 40));
}
process.exit(0);
`;

const killChild = async (child: ChildProcess | undefined) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  await exited;
  clearTimeout(timer);
};

test('unit:builder-survives-loop-restart — loop unit keeps detached Builder sessions alive across restarts for adoption, and cancelWorkerRun signals only the targeted run', { timeout: 60_000 }, async () => {
  // 1. The loop unit must use KillMode=process so systemd stops only the loop's main process.
  const unit = loopUnitText({
    root: '/srv/mainworks',
    cliPath: '/srv/mainworks/bin/mainworks.mjs',
    repository: 'owner/repo',
    intervalSeconds: 20,
    installDir: '/srv/install',
  });
  const killMode = /^KillMode=(.+)$/m.exec(unit)?.[1]?.trim() ?? 'control-group';
  const killSignal = (/^KillSignal=(.+)$/m.exec(unit)?.[1]?.trim() ?? 'SIGTERM') as NodeJS.Signals;

  const root = await temporaryDirectory('builder-survives-loop-restart');
  const worktree = join(root, 'worktree');
  await mkdir(worktree, { recursive: true });
  const scriptPath = join(root, 'live-builder.mjs');
  await writeFile(scriptPath, workerScript);

  const startedFile = join(root, 'builder-started.json');
  const releaseFile = join(root, 'builder-release');
  const sigtermFile = join(root, 'builder-sigterm');
  const loop1ReadyFile = join(root, 'loop1-ready.json');
  const loop2DoneFile = join(root, 'loop2-done.json');

  const loopScript = join(root, 'loop-process.mts');
  await writeFile(loopScript, `
import { writeFileSync } from 'node:fs';
import { adoptHeadlessWorkers, spawnHeadless, startHeadlessWorker } from ${JSON.stringify(fileURLToPath(new URL('../src/headless-session.ts', import.meta.url)))};
import { detachRuns, liveRun } from ${JSON.stringify(fileURLToPath(new URL('../src/runner/registry.ts', import.meta.url)))};

const mode = process.argv[2];
const payload = JSON.parse(process.argv[3]);

if (mode === 'launch') {
  const started = await startHeadlessWorker({
    name: 'worker-alpha',
    work: 'GY-5027',
    subject: 'GY-5027 live builder',
    epoch: 1,
    principal: 'worker-alpha',
    account: null,
    kind: 'claude',
    args: ['--permission-mode', 'bypassPermissions'],
    environment: {},
    directory: payload.worktree,
    supervisor: [process.execPath, payload.scriptPath, payload.startedFile, payload.releaseFile, payload.sigtermFile, '--'],
    prompt: 'implement',
    root: payload.root,
    exec: spawnHeadless,
    timeoutMs: 120_000,
    startupMs: 250,
    contract: { args: ['--permission-mode', 'bypassPermissions'], headlessArgs: ['{request}'] },
  });
  writeFileSync(payload.readyFile, JSON.stringify({ id: started.id, ended: started.ended }));
  const keepAlive = setInterval(() => {}, 60_000);
  process.once('SIGTERM', () => {
    clearInterval(keepAlive);
    detachRuns();
    process.exit(0);
  });
} else if (mode === 'adopt') {
  const adopted = adoptHeadlessWorkers(payload.root);
  const liveBeforeRelease = !!liveRun('worker-alpha');
  writeFileSync(payload.releaseFile, 'done');
  await Promise.all(adopted.map(entry => entry.settled));
  writeFileSync(payload.doneFile, JSON.stringify({
    adopted: adopted.map(entry => ({ name: entry.name, work: entry.work, live: entry.live })),
    liveBeforeRelease,
    liveAfterSettle: !!liveRun('worker-alpha'),
  }));
  process.exit(0);
}
`);

  let loop1: ChildProcess | undefined, loop2: ChildProcess | undefined;
  let loop1Err = '', loop2Err = '';
  let builderPid: number | null = null;

  try {
    // Launch Loop 1, which starts a detached Builder session.
    loop1 = spawn(process.execPath, ['--import', 'tsx', loopScript, 'launch', JSON.stringify({
      root, worktree, scriptPath, startedFile, releaseFile, sigtermFile, readyFile: loop1ReadyFile,
    })], { stdio: ['ignore', 'ignore', 'pipe'] });
    loop1.stderr!.on('data', chunk => { loop1Err += chunk; });

    await until(() => (existsSync(loop1ReadyFile) && existsSync(startedFile)) || loop1!.exitCode !== null, 'Loop 1 to launch Builder', 30_000, 40);
    assert.equal(loop1.exitCode, null, `Loop 1 exited unexpectedly: ${loop1Err}`);
    const ready = JSON.parse(readFileSync(loop1ReadyFile, 'utf8')) as { id: string; ended: unknown };
    assert.equal(ready.ended, null, 'Builder must still be running after startup');
    builderPid = (JSON.parse(readFileSync(startedFile, 'utf8')) as { pid: number }).pid;

    // Simulate systemd stopping the loop unit according to its configured KillMode:
    // - KillMode=process signals only Loop 1;
    // - default KillMode=control-group signals every process in the unit's cgroup (Loop 1 and its Builder).
    const loop1Exited = once(loop1, 'exit');
    loop1.kill(killSignal);
    if (killMode !== 'process') {
      try { process.kill(builderPid, killSignal); } catch { /* already gone */ }
    }
    await loop1Exited;

    // Give any stray signal time to be observed by the Builder process.
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(killMode, 'process', 'loopUnitText must set KillMode=process so restarts signal only the loop');
    assert.equal(existsSync(sigtermFile), false, 'live Builder must not receive SIGTERM during loop restart');
    const meta = readRunMeta(join(root, '.mainworks', 'worker-runs', ready.id));
    assert.ok(meta && runAlive(meta), 'Builder run must still be alive after Loop 1 stops');

    // Launch Loop 2 and verify it adopts the live Builder and settles cleanly once released.
    loop2 = spawn(process.execPath, ['--import', 'tsx', loopScript, 'adopt', JSON.stringify({
      root, releaseFile, doneFile: loop2DoneFile,
    })], { stdio: ['ignore', 'ignore', 'pipe'] });
    loop2.stderr!.on('data', chunk => { loop2Err += chunk; });

    const loop2Exited = once(loop2, 'exit');
    await until(() => existsSync(loop2DoneFile) || loop2!.exitCode !== null, 'Loop 2 to adopt and settle Builder', 30_000, 40);
    if (loop2.exitCode === null) await loop2Exited;
    assert.equal(loop2.exitCode, 0, `Loop 2 failed: ${loop2Err}`);
    const done = JSON.parse(readFileSync(loop2DoneFile, 'utf8')) as {
      adopted: { name: string; work: string; live: boolean }[];
      liveBeforeRelease: boolean;
      liveAfterSettle: boolean;
    };
    assert.deepEqual(done.adopted, [{ name: 'worker-alpha', work: 'GY-5027', live: true }]);
    assert.equal(done.liveBeforeRelease, true, 'adopted Builder is registered live before settling');
    assert.equal(done.liveAfterSettle, false, 'adopted Builder clears from live runs after settling');
    assert.equal(existsSync(sigtermFile), false, 'adopted Builder finished cleanly without receiving SIGTERM');

    // 2. cancelWorkerRun must signal ONLY the specific run id it targets — never a live run sharing agentName when id is null or belongs to another run.
    const startedA = join(root, 'a-started.json'), releaseA = join(root, 'a-release'), sigtermA = join(root, 'a-sigterm');
    const startedB = join(root, 'b-started.json'), releaseB = join(root, 'b-release'), sigtermB = join(root, 'b-sigterm');
    const runA = await startHeadlessWorker({
      name: 'shared-worker',
      work: 'GY-5027',
      subject: 'GY-5027 run A',
      epoch: 2,
      principal: 'shared-worker',
      account: null,
      kind: 'claude',
      args: ['--permission-mode', 'bypassPermissions'],
      environment: {},
      directory: worktree,
      supervisor: [process.execPath, scriptPath, startedA, releaseA, sigtermA, '--'],
      prompt: 'run A',
      root,
      exec: spawnHeadless,
      timeoutMs: 120_000,
      startupMs: 250,
      contract: { args: ['--permission-mode', 'bypassPermissions'], headlessArgs: ['{request}'] },
    });
    const runB = await startHeadlessWorker({
      name: 'other-worker',
      work: 'GY-5028',
      subject: 'GY-5028 run B',
      epoch: 1,
      principal: 'other-worker',
      account: null,
      kind: 'claude',
      args: ['--permission-mode', 'bypassPermissions'],
      environment: {},
      directory: worktree,
      supervisor: [process.execPath, scriptPath, startedB, releaseB, sigtermB, '--'],
      prompt: 'run B',
      root,
      exec: spawnHeadless,
      timeoutMs: 120_000,
      startupMs: 250,
      contract: { args: ['--permission-mode', 'bypassPermissions'], headlessArgs: ['{request}'] },
    });
    assert.equal(runA.ended, null, 'run A stays running after startup');
    assert.equal(runB.ended, null, 'run B stays running after startup');
    await until(() => existsSync(startedA) && existsSync(startedB), 'runs A and B started', 10_000, 40);

    // Null id must never cancel the live run registered under shared-worker.
    cancelWorkerRun(root, null, 'shared-worker', 'stale session with no run id');
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(existsSync(sigtermA), false, 'cancelWorkerRun with null id must not signal live run A');
    assert.ok(liveRun('shared-worker'), 'run A remains live after null-id cancel');

    // Targeting runB's id with shared-worker's name must signal ONLY run B, leaving run A untouched.
    cancelWorkerRun(root, runB.id, 'shared-worker', 'stop run B only');
    await until(() => existsSync(sigtermB), 'run B receives SIGTERM', 10_000, 40);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(existsSync(sigtermA), false, 'cancelling run B must not signal run A');
    assert.ok(liveRun('shared-worker'), 'run A remains live after cancelling run B');

    // Cleanly release run A and confirm it exits without SIGTERM.
    writeFileSync(releaseA, 'done');
    await until(() => !liveRun('shared-worker'), 'run A finishes cleanly', 10_000, 40);
    assert.equal(existsSync(sigtermA), false, 'run A exited cleanly without SIGTERM');
  } finally {
    await killChild(loop1);
    await killChild(loop2);
    if (builderPid) try { process.kill(builderPid, 'SIGKILL'); } catch { /* already gone */ }
    clearRuns();
  }
});
