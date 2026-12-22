import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { installLauncherPath, publishCliRelease, resolvedLauncher, stableCliPath } from '../src/install/cli-release.js';
import { repointLoopUnit } from '../src/install/loop-unit.js';
import { systemdCommandLineWords } from '../src/install/units.js';
import { daemonSummary, runDaemon } from '../src/daemon/run.js';
import { loopRestartRequestPath, readDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { restartMasterLoop } from '../src/master/loop-restart.js';
import { cliCommit } from '../src/protocol-version.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { loopFixture } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { legacyName } from '../bin/legacy-names.mjs';

const repository = 'hello-huck/huck';
const unitName = 'mainworks-master-hello-huck-huck.service';

async function releaseTree(installDir: string, commitLabel: string) {
  const staging = await gitRepo({
    label: `release-${commitLabel}`,
    files: {
      [`bin/${legacyName}.mjs`]: `#!/usr/bin/env node\n// ${commitLabel}\nimport "./mainworks.mjs";\n`,
      'bin/mainworks.mjs': `#!/usr/bin/env node\n// ${commitLabel}\n`,
    },
  });
  const target = join(installDir, 'deploy', 'build', '.mainworks', 'cli-releases', staging.head);
  await mkdir(dirname(target), { recursive: true });
  const { cp } = await import('node:fs/promises');
  await cp(staging.root, target, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  return { root: target, sha: staging.head, mainworks: join(target, 'bin', 'mainworks.mjs'), legacyBin: join(target, 'bin', `${legacyName}.mjs`) };
}

/** Read the commit a systemd unit's ExecStart launcher will actually load on restart. */
async function unitResolvedCommit(unitPath: string): Promise<string | null> {
  const text = await readFile(unitPath, 'utf8');
  const line = /^ExecStart=(.*)$/m.exec(text);
  if (!line) return null;
  const launcher = systemdCommandLineWords(line[1]!).find(word => new RegExp(`/bin/(?:${legacyName}|mainworks)\\.mjs$`).test(word));
  if (!launcher) return null;
  const resolved = resolvedLauncher(launcher);
  return resolved ? cliCommit(dirname(dirname(resolved))) : null;
}

async function setupInstall() {
  const home = await temporaryDirectory('loop-restart-pinned-home');
  const { root } = await gitRepo({ label: 'loop-restart-pinned-checkout' });
  const installDir = join(home, '.config', 'mainworks', 'hello-huck-huck');
  const unitDir = join(home, '.config', 'systemd', 'user');
  const unitPath = join(unitDir, unitName);
  const credentials = await temporaryDirectory('loop-restart-pinned-creds');
  await mkdir(join(root, '.mainworks'), { recursive: true });
  await mkdir(unitDir, { recursive: true });
  await writeFile(join(root, '.mainworks', 'units.json'), JSON.stringify({ version: 1, slug: 'hello-huck-huck', master: unitName, alias: false }));

  const source = join(home, 'watch-source');
  for (const dir of [source, join(installDir, 'deploy', 'build')]) {
    await mkdir(join(dir, 'bin'), { recursive: true });
    await writeFile(join(dir, 'bin', `${legacyName}.mjs`), '#!/usr/bin/env node\nimport "./mainworks.mjs";\n');
    await writeFile(join(dir, 'bin', 'mainworks.mjs'), '#!/usr/bin/env node\n');
  }

  const oldRel = await releaseTree(installDir, 'old');
  const newRel = await releaseTree(installDir, 'new');
  await publishCliRelease(installDir, source, oldRel.sha);
  await publishCliRelease(installDir, source, newRel.sha);
  await writeFile(join(root, '.mainworks', 'deploy.json'), JSON.stringify({ tip: newRel.sha, failed: null, reason: null, at: new Date().toISOString() }));

  const writePinnedUnit = (launcher: string) => writeFile(
    unitPath,
    `[Unit]\nDescription=Mainworks master\n\n[Service]\nWorkingDirectory=${root}\nExecStart=/usr/bin/node ${launcher} master run\nRestart=always\n`,
  );

  const { config, effects } = loopFixture({
    config: {
      repository,
      cliPath: newRel.mainworks,
      credentialFile: join(credentials, 'coordinator.token'),
      run: { handoverMinutes: 0 },
    },
  });

  return { home, root, installDir, unitDir, unitPath, source, oldRel, newRel, writePinnedUnit, config, effects };
}

test('unit:loop-restart-clears-pinned-cli — deploy restart and confined lead restart repoint a pinned unit onto the stable wrapper and load the new commit without stranding in releaseRestart.pinned', async () => {
  const { root, installDir, unitPath, oldRel, newRel, writePinnedUnit, config, effects } = await setupInstall();
  const stableLauncher = installLauncherPath(installDir);

  // Pin the systemd unit directly to the old release's bin/mainworks.mjs (no cli-current inside oldRel).
  const { rm } = await import('node:fs/promises');
  await rm(join(oldRel.root, '.mainworks', 'cli-current'), { force: true });
  await rm(join(oldRel.root, `.${legacyName}`, 'cli-current'), { force: true });
  await writePinnedUnit(oldRel.mainworks);
  assert.equal(await unitResolvedCommit(unitPath), oldRel.sha, 'precondition: pinned unit starts old commit');

  const daemonReloads: string[][] = [];
  let loadedCommit = oldRel.sha;
  let restarts = 0;

  const runOnceAndRestart = async (maxCycles = 1) => {
    const state = await readDaemonState(root, config);
    const host = new EventEmitter() as unknown as NodeJS.Process;
    let cycles = 0;
    await runDaemon(
      config,
      state,
      { ...effects, loadedRelease: { commit: loadedCommit, dirty: false }, persist: value => writeDaemonState(config, value) },
      {
        intervalMs: 20_000,
        identity: { pid: process.pid, host: 'machine-a' },
        process: host,
        signals: ['SIGUSR2'],
        delay: async () => { if (++cycles >= maxCycles) host.emit('SIGUSR2'); },
        root,
        log: () => {},
        deployUnit: () => null,
        repointLoop: () => repointLoopUnit({
          unitPath,
          installDir,
          run: (command, args) => { daemonReloads.push([command, ...args]); return ''; },
        }),
        loopUnitPath: unitPath,
        restartLoop: async () => {
          restarts++;
          // Simulate systemd starting whatever commit the unit file's ExecStart now resolves to.
          loadedCommit = (await unitResolvedCommit(unitPath)) ?? loadedCommit;
          host.emit('SIGUSR2');
        },
      },
    );
    return readDaemonState(root, config);
  };

  // 1. Deploy-triggered restart repoints the unit to the stable launcher and adopts newRel.sha.
  await runOnceAndRestart();
  assert.equal(restarts, 1, 'deploy triggered one restart');
  assert.ok(daemonReloads.some(args => args.join(' ') === 'systemctl --user daemon-reload'), 'systemd daemon-reload ran after rewriting unit');
  const rewrittenText = await readFile(unitPath, 'utf8');
  assert.ok(rewrittenText.includes(`ExecStart=/usr/bin/node ${stableLauncher} master run`), `unit ExecStart uses stable wrapper: ${rewrittenText}`);
  assert.equal(loadedCommit, newRel.sha, 'restarted loop loaded the new release commit');

  // Next start on newRel.sha clears releaseRestart completely.
  const afterDeploy = await runOnceAndRestart();
  assert.equal(afterDeploy.releaseRestart, null, 'releaseRestart cleared after adopting new commit');
  assert.equal(daemonSummary(afterDeploy, Date.now(), 20_000).pinnedCli, null, 'pinnedCli is null');

  // 2. Confined `lead restart` (loopRestartRequestPath) also repoints a pinned unit.
  await writePinnedUnit(oldRel.mainworks);
  loadedCommit = oldRel.sha;
  daemonReloads.length = 0;
  await writeFile(loopRestartRequestPath(config), JSON.stringify({ requestedAt: new Date().toISOString(), requestedBy: 'master', reason: 'lead restart' }));
  await runOnceAndRestart();
  assert.equal(restarts, 2, 'confined lead restart ran');
  assert.ok(daemonReloads.some(args => args.join(' ') === 'systemctl --user daemon-reload'), 'daemon-reload ran on confined lead restart');
  assert.equal(loadedCommit, newRel.sha, 'confined lead restart loaded new commit through stable wrapper');
  const afterConfined = await runOnceAndRestart();
  assert.equal(afterConfined.releaseRestart, null);
  assert.equal(daemonSummary(afterConfined, Date.now(), 20_000).pinnedCli, null);
});

test('unit:loop-restart-clears-pinned-cli — stale releaseRestart.pinned clears automatically once the launch path resolves the expected commit, and refuses infinite restarts when it still cannot', async () => {
  const { root, installDir, unitPath, oldRel, newRel, writePinnedUnit, config, effects } = await setupInstall();
  const stableLauncher = installLauncherPath(installDir);
  const { rm } = await import('node:fs/promises');
  await rm(join(oldRel.root, '.mainworks', 'cli-current'), { force: true });
  await rm(join(oldRel.root, `.${legacyName}`, 'cli-current'), { force: true });

  // Subcase A: stale releaseRestart.pinned = true exists on disk while unit is still pinned to oldRel.
  await writePinnedUnit(oldRel.mainworks);
  const seeded = await readDaemonState(root, config);
  seeded.releaseRestart = { loaded: oldRel.sha, expected: newRel.sha, cliPath: config.cliPath, pinned: true };
  await writeDaemonState(config, seeded);

  let loadedCommit = oldRel.sha;
  let restarts = 0;
  const runLoop = async (simulateStuck = false) => {
    const state = await readDaemonState(root, config);
    const host = new EventEmitter() as unknown as NodeJS.Process;
    let cycles = 0;
    await runDaemon(
      config,
      state,
      { ...effects, loadedRelease: { commit: loadedCommit, dirty: false }, persist: value => writeDaemonState(config, value) },
      {
        intervalMs: 20_000,
        identity: { pid: process.pid, host: 'machine-a' },
        process: host,
        signals: ['SIGUSR2'],
        delay: async () => { if (++cycles >= 2) host.emit('SIGUSR2'); },
        root,
        log: () => {},
        deployUnit: () => null,
        repointLoop: () => repointLoopUnit({ unitPath, installDir, run: () => '' }),
        loopUnitPath: unitPath,
        restartLoop: async () => {
          restarts++;
          if (!simulateStuck) loadedCommit = (await unitResolvedCommit(unitPath)) ?? loadedCommit;
          host.emit('SIGUSR2');
        },
      },
    );
    return readDaemonState(root, config);
  };

  await runLoop();
  assert.equal(restarts, 1, 'stale pinned state cleared and restarted once unit was repointed');
  assert.equal(loadedCommit, newRel.sha, 'loaded new commit after clearing stale pinned state');
  const recoveredA = await runLoop();
  assert.equal(recoveredA.releaseRestart, null, 'releaseRestart is null after recovery');
  assert.equal(daemonSummary(recoveredA, Date.now(), 20_000).pinnedCli, null);

  // Subcase B: stale releaseRestart.pinned = true exists while unit ALREADY points at stableLauncher (resolving newRel.sha).
  loadedCommit = oldRel.sha;
  await writePinnedUnit(stableLauncher);
  const staleB = await readDaemonState(root, config);
  staleB.releaseRestart = { loaded: oldRel.sha, expected: newRel.sha, cliPath: config.cliPath, pinned: true };
  await writeDaemonState(config, staleB);

  await runLoop();
  assert.equal(restarts, 2, 'stale pinned state with already-fixed launch path clears and restarts once');
  assert.equal(loadedCommit, newRel.sha);
  const recoveredB = await runLoop();
  assert.equal(recoveredB.releaseRestart, null);

  // Subcase C (inverse / failure guard): if supervisor STILL loads oldRel.sha even with stableLauncher, it pins after one attempt and does not infinite-loop.
  loadedCommit = oldRel.sha;
  await writePinnedUnit(stableLauncher);
  const beforeStuck = restarts;
  await runLoop(true);
  assert.equal(restarts, beforeStuck + 1, 'attempts restart once');
  const stuck = await runLoop(true);
  assert.equal(restarts, beforeStuck + 1, 'does not infinite-loop when restart still loads old commit on same unit launcher');
  assert.equal(stuck.releaseRestart?.pinned, true, 'records pinned=true when same launcher still fails to adopt commit');
});

test('unit:loop-restart-clears-pinned-cli — unconfined lead restart (restartMasterLoop) upgrades a pinned versioned ExecStart onto the stable wrapper', async () => {
  const { home, root, installDir, unitPath, oldRel, newRel, writePinnedUnit } = await setupInstall();
  const stableLauncher = installLauncherPath(installDir);
  await writePinnedUnit(oldRel.mainworks);

  const config = {
    hostId: 'this-host',
    cliPath: oldRel.mainworks,
    repository,
    installDir,
    run: { intervalSeconds: 20 },
  } as unknown as MasterConfig;

  const calls: string[][] = [];
  let mainPid = 4242;
  const systemctl = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'restart') { mainPid = 5151; return ''; }
    if (args[0] !== 'show') return '';
    const text = await readFile(unitPath, 'utf8');
    const execStart = /^ExecStart=(.*)$/m.exec(text)![1]!;
    return `LoadState=loaded\nActiveState=active\nMainPID=${mainPid}\nWorkingDirectory=${root}\nExecStart={ path=/usr/bin/node ; argv[]=${execStart} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }\n`;
  };

  // Unconfined restart without explicit targetCli still upgrades ExecStart to the stable wrapper.
  const restarted = await restartMasterLoop(root, config, null, { systemctl, host: { home }, platform: 'linux' });
  assert.equal(restarted.supervisor, unitName);
  assert.equal(restarted.mismatch, null);
  assert.ok(calls.some(args => args[0] === 'daemon-reload'), 'daemon-reload ran');
  assert.ok(calls.some(args => args.join(' ') === `restart ${unitName}`), 'unit restarted');
  const written = await readFile(unitPath, 'utf8');
  assert.ok(written.includes(`ExecStart=/usr/bin/node ${stableLauncher} master run`), `unit rewritten to stable wrapper: ${written}`);
  assert.equal(await unitResolvedCommit(unitPath), newRel.sha, 'unit now resolves to newRel.sha');
  assert.equal(stableCliPath(newRel.legacyBin), stableLauncher, 'stableCliPath resolves versioned release launcher to install stable wrapper');
});
