// GY-5299: the old-name migration runs only once the new build serves. The deploy watch restarts a
// commit by running that build's CLI `install`, and rolls back by running the previous build's; neither
// moves the install home or the checkout's state directory, so a rolled-back build finds both where it
// expects them, with no links its sandboxed Builders cannot follow. Once the new build serves, the watch
// hands itself over and the new build's `upgrade --watch` start migrates as GY-5239 does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstatSync, readlinkSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { legacyName, legacyPrefix } from '../bin/legacy-names.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deployRecordPath, readDeployRecord, watchMain } from '../src/deploy-watch.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';

const exec = promisify(execFile);
const repository = fileURLToPath(new URL('..', import.meta.url));
const loader = createRequire(join(repository, 'package.json')).resolve('tsx');
const previous = 'a'.repeat(40), tip = 'b'.repeat(40);

/** An install laid out under the old names, and the environment the deploy unit runs the CLI in. */
async function oldLayout(name: string) {
  const home = await temporaryDirectory(`${name}-home`), root = await temporaryDirectory(`${name}-checkout`), bin = await temporaryDirectory(`${name}-bin`);
  const { git } = await gitRepo({ root, files: { 'README.md': 'Fixture.\n' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const config = join(home, '.config', legacyName), state = join(root, `.${legacyName}`);
  await mkdir(join(config, 'owner-project', 'credentials'), { recursive: true, mode: 0o700 });
  await writeFile(join(config, 'owner-project', 'credentials', 'token'), 'secret', { mode: 0o600 });
  await mkdir(state, { recursive: true });
  await mkdir(join(home, '.config', 'systemd', 'user'), { recursive: true });
  // Docker's daemon down and sudo needing a password: the host-wide steps change nothing.
  for (const tool of ['docker', 'sudo']) await writeFile(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !new RegExp(`^(${legacyPrefix}|MAINWORKS)_`).test(key) && key !== 'XDG_CONFIG_HOME')),
    HOME: home, PATH: `${bin}:${process.env.PATH}`, MAINWORKS_APPARMOR_DIRECTORY: join(home, 'apparmor.d') };
  /** The build's CLI, run from the checkout as the deploy unit runs it; resolves with its exit code. */
  const cli = (...args: string[]) => exec(process.execPath, ['--import', loader, join(repository, 'src', 'cli.ts'), ...args], { cwd: root, env, timeout: 120_000 })
    .then(() => 0, (error: { code?: number }) => error.code ?? 1);
  const links = async () => (await exec('find', [home, root, '-type', 'l', '-not', '-path', '*/.git/*'])).stdout.trim();
  return { home, root, config, state, cli, links };
}

/** Each restart runs the build's own `install`, which fails: the restart the deploy watch runs, failing. */
const failingRestart = (cli: (...args: string[]) => Promise<number>) => async () => {
  const code = await cli('install', '--provider', 'compose');
  if (code !== 0) throw new Error(`install exited ${code}`);
};

test('integration:upgrade-rollback-keeps-old-homes — a deploy whose restart and health check fail rolls back with the install home and state directory under their old names and no links added', { timeout: 300_000 }, async () => {
  const { root, config, state, cli, links } = await oldLayout('rollback-keeps');
  const handovers: string[] = [];
  const ports = deployPorts(tip, previous, {
    restart: failingRestart(cli),
    // The new build never answers healthy; the previous one still does.
    health: async commit => { if (commit !== previous) throw new Error('/healthz does not answer'); },
  });
  await watchMain(deployRecordPath(root), ports, { intervalMs: 10, once: true, log: () => {}, handover: async served => { handovers.push(served); } });

  const record = readDeployRecord(deployRecordPath(root));
  assert.deepEqual([record?.tip, record?.failed], [previous, tip], 'the deploy rolled back to the previous commit');
  assert.deepEqual(handovers, [], 'a rolled-back deploy hands over to nothing');
  assert.ok(lstatSync(config).isDirectory() && !lstatSync(config).isSymbolicLink(), 'the install home keeps its old name');
  assert.ok(lstatSync(state).isDirectory() && !lstatSync(state).isSymbolicLink(), 'the state directory keeps its old name');
  assert.equal(deployRecordPath(root), join(state, 'deploy.json'));
  assert.equal(await readFile(join(config, 'owner-project', 'credentials', 'token'), 'utf8'), 'secret');
  assert.equal(await links(), '', 'no link was added');
});

test('integration:upgrade-rollback-keeps-old-homes — a deploy whose restart fails but whose new build serves healthy migrates on its handover', { timeout: 300_000 }, async () => {
  const { home, root, config, state, cli, links } = await oldLayout('serve-migrates');
  const ports = deployPorts(tip, previous, { restart: failingRestart(cli) });
  let before = '';
  // The handover restarts the deploy unit on the served build, whose `upgrade --watch` start migrates.
  await watchMain(deployRecordPath(root), ports, { intervalMs: 10, once: true, log: () => {}, handover: async () => { before = await links(); await cli('upgrade', '--watch', '--once'); } });

  assert.equal(readDeployRecord(join(root, '.mainworks', 'deploy.json'))?.tip, tip, 'the new build serves');
  assert.equal(before, '', 'nothing moved before the new build served');
  assert.equal(readlinkSync(config), 'mainworks');
  assert.equal(readlinkSync(state), '.mainworks');
  assert.equal(await readFile(join(home, '.config', 'mainworks', 'owner-project', 'credentials', 'token'), 'utf8'), 'secret');
});
