import { legacyPrefix } from '../bin/legacy-names.mjs';
import { deployUnitOf, legacyInstallUnits, legacyLoopUnit } from '../src/install/units.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';
import { cliReleasePath, installLauncherPath, publishCliRelease, stableCliPath } from '../src/install/cli-release.js';
import { alignLoopUnit } from '../src/install/loop-unit.js';
import { deployUnitText, loopUnitText } from '../src/install/loop-unit-files.js';
import { defaultLoginHomeDirs, defaultLoginHomeTokenFile, loginHomeUnitContent, loginHomeUnitName } from '../src/login-home.js';
import { restartMasterLoop } from '../src/master/loop-restart.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { watchPorts } from '../src/cli/upgrade.js';
import { installDirectory } from '../src/install/secrets.js';
import { installIdFor } from '../src/install/types.js';

const execFileAsync = promisify(execFile);
const proof = 'unit:login-home-unit-stable-launcher';
const repoCli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const repoDistCli = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));

async function seedRelease(installDir: string, sha: string) {
  const dir = cliReleasePath(installDir, sha);
  await mkdir(join(dir, 'bin'), { recursive: true });
  await mkdir(join(dir, 'dist'), { recursive: true });
  await writeFile(join(dir, 'bin', 'mainworks.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await writeFile(join(dir, 'bin', 'mainworks.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await writeFile(join(dir, 'dist', 'cli.mjs'), '// built cli\n', { mode: 0o644 });
  return {
    dir,
    bin: join(dir, 'bin', 'mainworks.mjs'),
    distCli: join(dir, 'dist', 'cli.mjs'),
  };
}

test(`${proof} — loginHomeUnitContent never writes a pinned cli-releases/<sha> path`, async () => {
  const dir = await temporaryDirectory('gy-5424-unit-content');
  const installDir = join(dir, 'install');
  const source = join(dir, 'source');
  await mkdir(join(source, 'bin'), { recursive: true });
  await writeFile(join(source, 'bin', 'mainworks.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });

  const sha = '02b06ae011111111111111111111111111111111';
  const rel = await seedRelease(installDir, sha);
  await publishCliRelease(installDir, source, sha);
  const stable = installLauncherPath(installDir);
  assert.equal(existsSync(stable), true);

  const unit = loginHomeUnitContent({
    execPath: '/usr/bin/node',
    cliPath: rel.distCli,
    host: 'build-host',
    tokenFile: join(dir, 'login-home.token'),
    homes: [join(dir, '.claude')],
    bind: '100.64.0.1',
    port: 4395,
  });

  assert.doesNotMatch(unit, /\/cli-releases\/[0-9a-f]+/, 'unit ExecStart must never pin a cli-releases/<sha> path');
  assert.ok(unit.includes(`ExecStart=/usr/bin/node ${stable} host login-home serve`), `expected stable launcher ${stable} in:\n${unit}`);
  assert.equal(stableCliPath(join(installDir, 'deploy', 'build', 'dist', 'cli.mjs')), stable, 'stableCliPath resolves deploy/build/dist/cli.mjs to the install launcher');
});

test(`${proof} — deployWatch checkout rewrites stale cli-releases/<sha> ExecStart and restarts mainworks-login-home.service when active`, async () => {
  const dir = await temporaryDirectory('gy-5424-deploy-watch');
  const fakeHome = join(dir, 'home');
  const unitDir = join(fakeHome, '.config', 'systemd', 'user');
  await mkdir(unitDir, { recursive: true, mode: 0o700 });

  const repository = 'owner/gy-5424-fixture';
  await withEnv({ MAINWORKS_CONFIG_HOME: join(fakeHome, '.config', 'mainworks'), [`${legacyPrefix}_CONFIG_HOME`]: undefined }, async () => {
    const installDir = installDirectory(installIdFor(repository));
    await mkdir(installDir, { recursive: true });
    await writeFile(join(installDir, 'install.json'), JSON.stringify({
      version: 1,
      installId: installIdFor(repository),
      repository,
      provider: 'compose',
      baseBranch: 'main',
      url: 'http://127.0.0.1:1',
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    }));

    const source = join(dir, 'source');
    await mkdir(join(source, 'bin'), { recursive: true });
    await writeFile(join(source, 'bin', 'mainworks.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });

    const shaA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const shaB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const shaC = 'cccccccccccccccccccccccccccccccccccccccc';
    const relA = await seedRelease(installDir, shaA);
    await seedRelease(installDir, shaB);
    await seedRelease(installDir, shaC);
    await publishCliRelease(installDir, source, shaA);
    const stable = installLauncherPath(installDir);

    // Pre-existing pinned unit (exact failure mode from build-host, with custom tailnet bind).
    const lhPath = join(unitDir, loginHomeUnitName);
    const pinnedUnit = `[Unit]\nDescription=Mainworks login-home service (build-host)\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=/usr/bin/node ${relA.distCli} host login-home serve --host build-host --token-file ${defaultLoginHomeTokenFile(fakeHome)} --home ${join(fakeHome, '.claude')} --bind 100.64.0.1 --port 4395\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
    await writeFile(lhPath, pinnedUnit, { mode: 0o644 });

    let activeState = 'active';
    const calls: string[][] = [];
    const fakeRun = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (cmd === 'systemctl' && args.includes('is-active')) return `${activeState}\n`;
      return '';
    };

    const ports = await watchPorts({
      cliRoot: source,
      repoRoot: source,
      repository,
      url: 'http://127.0.0.1:1',
      run: async () => '',
      host: { home: fakeHome, platform: 'linux', run: fakeRun },
    });
    assert.equal(typeof ports, 'object', 'watchPorts returns DeployWatchPorts');
    if (typeof ports === 'string') throw new Error(ports);

    // First deploy: rewrites pinned unit onto stable launcher, reloads daemon, and restarts active unit.
    await ports.checkout(shaB);
    const updated = await readFile(lhPath, 'utf8');
    assert.doesNotMatch(updated, /\/cli-releases\/[0-9a-f]+/, 'stale cli-releases/<sha> ExecStart must be rewritten');
    assert.ok(updated.includes(`ExecStart=/usr/bin/node ${stable} host login-home serve`), `ExecStart must point to ${stable}:\n${updated}`);
    assert.ok(updated.includes('--bind 100.64.0.1 --port 4395'), 'custom flags must be preserved');
    assert.ok(calls.some(c => c.join(' ') === 'systemctl --user daemon-reload'), 'daemon-reload ran after rewriting unit');
    assert.ok(calls.some(c => c.join(' ') === `systemctl --user restart ${loginHomeUnitName}`), 'active login-home service restarted on deploy');

    // Second deploy (unit already stable, still active): restarts without rewriting or daemon-reload.
    calls.length = 0;
    await ports.checkout(shaC);
    assert.equal(calls.some(c => c.join(' ') === 'systemctl --user daemon-reload'), false, 'no daemon-reload when unit is already stable');
    assert.ok(calls.some(c => c.join(' ') === `systemctl --user restart ${loginHomeUnitName}`), 'active login-home service still restarts on subsequent deploy');

    // Inverse: when login-home is inactive, deploy does NOT restart it.
    calls.length = 0;
    activeState = 'inactive';
    await ports.checkout(shaB);
    assert.equal(calls.some(c => c.join(' ') === `systemctl --user restart ${loginHomeUnitName}`), false, 'inactive login-home service is not restarted');
  });
});

test(`${proof} — restartMasterLoop (mainworks upgrade) and alignLoopUnit rewrite pinned login-home unit and restart when active`, async () => {
  const dir = await temporaryDirectory('gy-5424-upgrade-restart');
  const fakeHome = join(dir, 'home');
  const unitDir = join(fakeHome, '.config', 'systemd', 'user');
  await mkdir(unitDir, { recursive: true, mode: 0o700 });

  const installDir = join(dir, 'install');
  const source = join(dir, 'source');
  await mkdir(join(source, 'bin'), { recursive: true });
  await writeFile(join(source, 'bin', 'mainworks.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });

  const shaA = '1111111111111111111111111111111111111111';
  const shaB = '2222222222222222222222222222222222222222';
  const relA = await seedRelease(installDir, shaA);
  await seedRelease(installDir, shaB);
  await publishCliRelease(installDir, source, shaB);
  const stable = installLauncherPath(installDir);

  const repo = await gitRepo({ label: 'gy-5424-repo', files: { 'README.md': 'ok\n' } });
  await mkdir(join(repo.root, '.mainworks'), { recursive: true, mode: 0o700 });
  const repository = 'owner/gy-5424-upgrade';
  await writeFile(join(repo.root, '.mainworks', 'master.json'), JSON.stringify({
    version: 1, url: 'http://127.0.0.1:1', hostId: 'this-host', masterAgentName: 'master-a',
    repository, baseBranch: 'main', credentialFile: join(dir, 'master.token'),
    cliPath: stable, workers: [], reviewers: [], producers: [], run: { intervalSeconds: 20, producerTimeoutMinutes: 120 },
  }), { mode: 0o600 });

  const loopInput = { root: repo.root, cliPath: stable, repository, installDir, intervalSeconds: 20 };
  const loopUnitPath = join(unitDir, legacyLoopUnit);
  await writeFile(loopUnitPath, loopUnitText(loopInput), { mode: 0o644 });
  await writeFile(join(unitDir, deployUnitOf(legacyInstallUnits)), deployUnitText(loopInput), { mode: 0o644 });

  const lhPath = join(unitDir, loginHomeUnitName);
  const writePinnedLh = () => writeFile(
    lhPath,
    `[Unit]\nDescription=Mainworks login-home service (build-host)\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=/usr/bin/node ${relA.distCli} host login-home serve --host build-host --token-file ${defaultLoginHomeTokenFile(fakeHome)} --home ${join(fakeHome, '.claude')} --bind 100.64.0.2 --port 4395\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`,
    { mode: 0o644 },
  );

  // 1. restartMasterLoop rewrites pinned login-home unit and restarts it when active.
  await writePinnedLh();
  let lhActive = 'active';
  const restartCalls: string[][] = [];
  const config = { hostId: 'this-host', cliPath: stable, repository, installDir, run: { intervalSeconds: 20 } } as unknown as MasterConfig;
  const systemctl = async (args: string[]) => {
    restartCalls.push(args);
    if (args[0] === 'is-active' && args[1] === loginHomeUnitName) return `${lhActive}\n`;
    if (args[0] !== 'show') return '';
    const text = await readFile(loopUnitPath, 'utf8');
    const execStart = /^ExecStart=(.*)$/m.exec(text)![1]!;
    return `LoadState=loaded\nActiveState=active\nMainPID=4242\nWorkingDirectory=${repo.root}\nExecStart={ path=/usr/bin/node ; argv[]=${execStart} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }\n`;
  };
  await restartMasterLoop(repo.root, config, null, { systemctl, host: { home: fakeHome }, platform: 'linux' });
  const afterRestart = await readFile(lhPath, 'utf8');
  assert.doesNotMatch(afterRestart, /\/cli-releases\/[0-9a-f]+/, 'restartMasterLoop rewrites pinned cli-releases path');
  assert.ok(afterRestart.includes(`ExecStart=/usr/bin/node ${stable} host login-home serve`), `restartMasterLoop writes ${stable}`);
  assert.ok(afterRestart.includes('--bind 100.64.0.2 --port 4395'), 'restartMasterLoop preserves custom flags');
  assert.ok(restartCalls.some(args => args.join(' ') === `restart ${loginHomeUnitName}`), 'restartMasterLoop restarts active login-home service');

  // Inverse: inactive login-home service is not restarted by restartMasterLoop.
  restartCalls.length = 0;
  lhActive = 'inactive';
  await restartMasterLoop(repo.root, config, null, { systemctl, host: { home: fakeHome }, platform: 'linux' });
  assert.equal(restartCalls.some(args => args.join(' ') === `restart ${loginHomeUnitName}`), false, 'restartMasterLoop does not restart inactive login-home service');

  // 2. alignLoopUnit detects a pinned login-home unit as stale, rewrites it, and restarts it when active.
  await writePinnedLh();
  const alignCalls: string[][] = [];
  const aligned = await alignLoopUnit(loopInput, {
    home: fakeHome,
    platform: 'linux',
    temporaryDirectories: [],
    run: (cmd, args) => {
      if (cmd === 'systemctl') {
        alignCalls.push(args);
        if (args.includes('is-enabled')) return 'enabled\n';
        if (args.includes('is-active')) return 'active\n';
      }
      return '';
    },
  });
  assert.equal(aligned.wrote, 'updated', 'alignLoopUnit reports updated when repointing pinned login-home unit');
  const afterAlign = await readFile(lhPath, 'utf8');
  assert.doesNotMatch(afterAlign, /\/cli-releases\/[0-9a-f]+/, 'alignLoopUnit removes pinned cli-releases path');
  assert.ok(afterAlign.includes(`ExecStart=/usr/bin/node ${stable} host login-home serve`), 'alignLoopUnit writes stable launcher');
  assert.ok(afterAlign.includes('--bind 100.64.0.2 --port 4395'), 'alignLoopUnit preserves custom flags');
  assert.ok(alignCalls.some(args => args.join(' ') === `--user restart ${loginHomeUnitName}`), 'alignLoopUnit restarts active login-home service after repointing');
});

test(`${proof} — host login-home serve --install CLI entrypoint writes stable launcher when invoked from a cli-releases/<sha> path`, async () => {
  if (!existsSync(repoDistCli)) return; // requires built dist/cli.mjs
  const dir = await temporaryDirectory('gy-5424-cli-install');
  const fakeHome = join(dir, 'home');
  const binDir = join(dir, 'bin');
  const installDir = join(dir, 'install');
  await mkdir(fakeHome, { recursive: true, mode: 0o700 });
  await mkdir(binDir, { recursive: true });

  const sha = '3333333333333333333333333333333333333333';
  const relDir = cliReleasePath(installDir, sha);
  await mkdir(join(relDir, 'bin'), { recursive: true });
  await mkdir(join(relDir, 'dist'), { recursive: true });
  await writeFile(join(relDir, 'bin', 'mainworks.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
  // Real entry that imports the built CLI from this checkout while process.argv[1] is inside cli-releases/<sha>/dist/cli.mjs.
  const entry = join(relDir, 'dist', 'cli.mjs');
  await writeFile(entry, `import ${JSON.stringify(repoDistCli)};\n`, { mode: 0o644 });
  await publishCliRelease(installDir, relDir, sha);
  const stable = installLauncherPath(installDir);

  const logFile = join(dir, 'systemctl.log');
  const fakeSystemctl = join(binDir, 'systemctl');
  await writeFile(fakeSystemctl, `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(logFile)}, process.argv.slice(2).join(' ') + '\\n');\n`, { mode: 0o755 });

  await execFileAsync(process.execPath, [entry, 'host', 'login-home', 'serve', '--install', '--host', 'build-host', '--bind', '100.64.0.9', '--port', '4395', '--home', join(fakeHome, '.claude')], {
    env: { ...process.env, HOME: fakeHome, PATH: `${binDir}:${process.env.PATH ?? ''}` },
  });

  const written = await readFile(join(fakeHome, '.config', 'systemd', 'user', loginHomeUnitName), 'utf8');
  assert.doesNotMatch(written, /\/cli-releases\/[0-9a-f]+/, 'CLI --install must never write a pinned cli-releases/<sha> path');
  assert.ok(written.includes(`ExecStart=${process.execPath} ${stable} host login-home serve`), `CLI --install must write stable launcher ${stable}:\n${written}`);
  assert.ok(written.includes('--bind 100.64.0.9 --port 4395'));
  // Sanity: repoCli is defined and used in this file
  assert.ok(existsSync(repoCli));
  assert.ok(defaultLoginHomeDirs(fakeHome).length > 0);
});
