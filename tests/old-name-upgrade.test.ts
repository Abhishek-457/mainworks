import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readlink, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Engine } from '../src/engine.js';
import type { Work } from '../src/model.js';
import type { Transport } from '../src/install/transport.js';
import { checkoutRepositoryPolicy, repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { defaultChildRun } from '../src/child-runner.js';
import { mergeOne } from '../src/merge-writer/executor.js';
import { mergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { cliReleasePath, publishCliRelease } from '../src/install/cli-release.js';
import { migrateOldNames } from '../src/install/old-name-migration.js';
import { chooseInstallLayout } from '../src/install/layout.js';
import { legacyName, legacyPrefix } from '../bin/legacy-names.mjs';
import { api, apiOk } from './helpers/api.js';
import { passTrialCheck } from './helpers/builder-check.js';
import { cliCheckout } from './helpers/cli-checkout.js';
import { until } from './helpers/until.js';
import { freePort } from './helpers/http-server.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5025: what the rename still owes an install created under the old name, beside the move GY-5239's
// module makes. Each fixture is laid out by the old release's own writers, run from a pinned checkout
// of this repository; the control plane, the CLI, the migration and the merge writer are the current ones.
const pinnedRelease = '670c7bb0ad77addce63be41931b639ee2aaf6e79';
const repository = new URL('..', import.meta.url).pathname;
const at = async (root: string, path: string) => import(pathToFileURL(join(root, path)).href);
/** A checkout of the current release as the install's publisher materializes one: its bin and manifest, with source and dependencies linked. */
const materialize = async (target: string, source: string) => {
  await mkdir(target, { recursive: true });
  await cp(join(source, 'bin'), join(target, 'bin'), { recursive: true });
  await cp(join(source, 'package.json'), join(target, 'package.json'));
  await symlink(join(source, 'src'), join(target, 'src'));
  await symlink(join(repository, 'node_modules'), join(target, 'node_modules'));
};
const owner = { id: 'owner', role: 'admin' as const }, worker = { id: 'builder', role: 'worker' as const };
const ownerToken = 'a'.repeat(40), workerToken = 'w'.repeat(40), loopToken = 'l'.repeat(40);
let engine: Engine, url: string;
useTestStore('old-name-upgrade', { repository: 'owner/project', credentials: [
  { ...owner, token: ownerToken }, { ...worker, token: workerToken }, { id: 'loop', role: 'coordinator', token: loopToken },
] }, ctx => { engine = ctx.engine; url = ctx.url; });

// This fixture runs the pinned publisher and setup writers, then the current publisher used by
// upgrade --watch. Work enters through the installed CLI and lands through the production merge
// writer; no work item, observation or delivery row is inserted by the test.
test('unit:old-name-install-migrates — a pinned install upgrades its recorded commands and creates and lands work', { timeout: 300_000 }, async () => {
  const scratch = await temporaryDirectory('pinned-name-upgrade');
  const home = join(scratch, 'home'), install = join(home, '.config', legacyName, 'owner-project');
  const project = join(scratch, 'project');
  await gitRepo({ root: project, files: { 'README.md': '# Fixture\n' } });
  const origin = join(scratch, 'origin.git');
  git(project, 'init', '--bare', '-q', origin);
  git(project, 'remote', 'add', 'origin', origin);
  git(project, 'push', '-qu', 'origin', 'main');
  git(project, 'remote', 'set-url', 'origin', 'https://github.com/owner/project.git');
  engine.gitRunner = gitRunnerFor(project);
  const pinned = await cliCheckout(pinnedRelease, 'pinned-installed-source');
  const previous = await at(pinned.root, 'src/install/cli-release.ts');
  const previousSetup = await at(pinned.root, 'src/master/config.ts');
  const previousUnits = await at(pinned.root, 'src/install/loop-unit.ts');
  const old = previous.cliReleasePath(install, 'a'.repeat(40));
  await materialize(old, pinned.root);
  await previous.publishCliRelease(install, project, 'a'.repeat(40));
  const oldLauncher = join(install, 'bin', `${legacyName}.mjs`);
  const setup = await previousSetup.setupMaster(project, { url, token: loopToken, cliPath: join(old, 'bin', `${legacyName}.mjs`), credentialDirectory: join(install, 'tokens') });
  const units = await previousUnits.installLoopSupervisor({ root: project, cliPath: oldLauncher, repository: 'owner/project', intervalSeconds: 20, execPath: process.execPath, installDir: install }, { home, temporaryDirectories: [join(home, 'volatile')], run: () => '' });
  assert.equal(units.refused, null);
  const masterFile = join(project, `.${legacyName}`, 'master.json');
  const before = JSON.parse(await readFile(masterFile, 'utf8'));
  const credentials = await readFile(before.credentialFile, 'utf8');
  assert.equal((await stat(before.credentialFile)).mode & 0o777, 0o600);
  assert.ok(setup);

  const next = cliReleasePath(install, 'b'.repeat(40));
  await materialize(next, repository);
  await publishCliRelease(install, project, 'b'.repeat(40));
  // The move GY-5239's module makes on the install's next start. This host has no systemd, Docker or
  // sudo that answers (a compute container): each is asked, and the recorded commands still move.
  // No host binary is reached: git answers the one path the move ignores the state directory in, and systemd, Docker and sudo stand in.
  const transport: Transport = {
    description: 'stand-ins only',
    exec: async program => ({ code: program === 'git' ? 0 : 1, stdout: program === 'git' ? `${join(project, '.git', 'info', 'exclude')}\n` : '', stderr: '' }),
    putFile: async () => {},
  };
  const appArmorDirectory = join(scratch, 'apparmor.d');
  await mkdir(appArmorDirectory, { recursive: true });
  // install --apply runs on the new build before its health check, ahead of the move (upgrade --watch): the
  // old-named state directory is left as it is, so the move that follows is a move and not a merge through it.
  chooseInstallLayout(project, home);
  assert.equal(existsSync(join(project, '.mainworks')), false, 'the install step writes nothing under the new name into the checkout before the move');
  await migrateOldNames({ home, root: project, appArmorDirectory, transport });
  assert.equal(await readlink(join(project, `.${legacyName}`)), '.mainworks', 'the state directory moved once: a directory under the new name, its old name a link to it');
  assert.ok((await stat(join(project, '.mainworks'))).isDirectory(), 'the new state directory is a directory of its own');
  const after = JSON.parse(await readFile(join(project, '.mainworks', 'master.json'), 'utf8'));
  assert.match(after.cliPath, /\/bin\/mainworks\.mjs$/, 'the recorded command is the mainworks command');
  assert.ok(existsSync(after.cliPath), 'the recorded command exists');
  assert.equal(await readFile(before.credentialFile, 'utf8'), credentials);
  assert.equal((await stat(before.credentialFile)).mode & 0o777, 0o600);
  const unitDirectory = join(home, '.config', 'systemd', 'user');
  assert.ok(!existsSync(join(unitDirectory, `${legacyName}-master-owner-project.service`)), 'the old loop unit is gone');
  const unit = await readFile(join(unitDirectory, 'mainworks-master-owner-project.service'), 'utf8');
  const launcherPath = join(home, '.config', 'mainworks', 'owner-project', 'bin', 'mainworks.mjs');
  assert.ok(unit.includes(launcherPath), 'the installed service now invokes the current command');
  assert.ok(existsSync(launcherPath), 'the launcher the service names exists');
  assert.ok(!unit.includes(`/bin/${legacyName}.mjs`));
  // Repeating the migration neither regenerates credentials nor changes the installed pointer.
  const pointer = await readlink(join(install, 'bin', 'mainworks.mjs'));
  assert.deepEqual(await migrateOldNames({ home, root: project, appArmorDirectory, transport }), []);
  assert.equal(await readlink(join(install, 'bin', 'mainworks.mjs')), pointer);
  assert.equal(await readFile(before.credentialFile, 'utf8'), credentials);

  const exec = promisify(execFile), launcher = join(install, 'bin', 'mainworks.mjs');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MAINWORKS_') && !name.startsWith(`${legacyPrefix}_`)));
  const cli = async (token: string, cwd: string, ...args: string[]) => JSON.parse((await exec(process.execPath, [launcher, ...args], { cwd, env: { ...clean, HOME: home, MAINWORKS_URL: url, MAINWORKS_TOKEN: token } })).stdout);
  const input = join(scratch, 'work.json');
  await writeFile(input, JSON.stringify({ type: 'chore', title: 'Work after upgrading', why: 'Keep an existing installation working.', simplest: 'Write one version file.', criteria: [{ id: 'AC-1', text: 'Version file exists', proofs: ['unit:version', 'e2e:migrated-install'] }] }));
  const created = await cli(ownerToken, project, 'create', input) as Work;
  const refusal = await api(url, workerToken, `work/${created.id}/ready`, { body: {} });
  assert.equal(refusal.status, 403, 'upgrading preserves principal enforcement');
  await apiOk(url, ownerToken, `work/${created.id}/ready`, { body: {} });
  const claimed = await cli(workerToken, project, 'claim', created.key) as Work;
  const workspace = await temporaryDirectory('upgraded-work', scratch), branch = `mainworks/${created.key.toLowerCase()}-${claimed.epoch}`;
  await engine.execute(worker, 'workspace', created.id, { epoch: claimed.epoch, host: 'test-host', path: workspace, branch }, randomUUID());
  git(project, 'worktree', 'add', '-qb', branch, workspace, 'origin/main');
  await writeFile(join(workspace, 'version.txt'), 'v1\n');
  await mkdir(join(workspace, 'e2e/cases'), { recursive: true });
  await writeFile(join(workspace, 'e2e/cases/migrated-install.json'), JSON.stringify({ id: 'migrated-install', title: 'Upgraded install', target: 'any', steps: [{ kind: 'command', name: 'version exists', run: 'test -s version.txt' }] }));
  git(workspace, 'add', '.'); git(workspace, 'commit', '-qm', 'work after upgrading\n\nAC-1 — met: version.txt is committed and the e2e case checks it exists.');
  const head = git(workspace, 'rev-parse', 'HEAD');
  await passTrialCheck(engine, created.id, head);
  await cli(workerToken, workspace, 'complete', created.key, String(claimed.epoch), '--head', head);
  const policy = repositoryPolicy();
  setRepositoryPolicy({ ...policy, e2e: { ...policy.e2e, pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  try {
    const { config } = await loopConfigWithToken('upgraded-merge', { url, repository: 'owner/project', hostId: 'test-host', run: { mergeWriter: { deployKeyFile: join(scratch, 'unused-local-key') } } });
    git(project, 'config', `url.${origin}.insteadOf`, 'https://github.com/owner/project.git');
    const writer = mergeWriterReads(config, project, defaultChildRun, { base: scratch, record: (work, event) => apiOk(url, loopToken, `work/${work.id}/merge-record`, { body: event }) });
    assert.equal((await mergeOne(writer, (await engine.store.workItem(created.id))!)).outcome, 'merged');
    const delivered = (await engine.store.workItem(created.id))!;
    assert.equal(git(project, '--git-dir', origin, 'rev-parse', 'main'), delivered.delivery!.mergeSha);
    assert.equal(git(project, '--git-dir', origin, 'show', 'main:version.txt'), 'v1');
    git(project, 'config', '--unset', `url.${origin}.insteadOf`);
    assert.equal((await cli(ownerToken, project, 'status', created.key)).key, created.key);
  } finally { setRepositoryPolicy(policy); }
});

test('unit:old-name-install-migrates — the pinned upgrader can invoke its old path after the new release install hook, without publishing that command', async () => {
  const pinned = await cliCheckout(pinnedRelease, 'pinned-upgrade-driver');
  const current = new URL('..', import.meta.url).pathname;
  const { root } = await gitRepo({ label: 'upgrade-handover' });
  await cp(join(current, 'bin'), join(root, 'bin'), { recursive: true });
  await cp(join(current, 'package.json'), join(root, 'package.json'));
  await symlink(join(current, 'src'), join(root, 'src'));
  await symlink(join(current, 'node_modules'), join(root, 'node_modules'));
  const run = promisify(execFile);
  const legacyEntry = join(root, 'bin', `${legacyName}.mjs`);
  await run('npm', ['run', 'postinstall'], { cwd: root });
  assert.equal(existsSync(legacyEntry), false, 'ordinary installs never create the retired entry');
  const { liveEffects } = await at(pinned.root, 'src/cli/upgrade.ts');
  // The real pinned upgrader records its next release before checkout and npm ci.
  await liveEffects({}, join(root, `.${legacyName}`, 'upgrade.json')).record({ previous: { version: 'old' }, target: { revision: 'b'.repeat(40) }, rollback: 'restore the preceding release' });
  await run('npm', ['run', 'postinstall'], { cwd: root });
  const help = await run(process.execPath, [legacyEntry, '--help'], { cwd: root });
  assert.match(help.stdout, /^Mainworks /);
  assert.match(help.stdout, /Usage: mainworks COMMAND/);
  assert.equal(git(root, 'check-ignore', `bin/${legacyName}.mjs`), `bin/${legacyName}.mjs`, 'the temporary handover is generated state, not source');
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.bin), ['mainworks']);
  const once = await readFile(legacyEntry, 'utf8');
  await run('npm', ['run', 'postinstall'], { cwd: root });
  assert.equal(await readFile(legacyEntry, 'utf8'), once, 'retrying npm ci keeps the same handover');
});

test('unit:old-name-install-migrates — the pinned local installer keeps its database and authenticated writes across upgrade', { timeout: 240_000 }, async () => {
  const pinned = await cliCheckout(pinnedRelease, 'pinned-local-installer');
  const previous = await at(pinned.root, 'src/install/index.ts');
  const previousHarness = await at(pinned.root, 'tests/install-harness.ts');
  const fixture = await previousHarness.harness({ provider: 'local' });
  await writeFile(join(fixture.root, `${legacyName}.json`), JSON.stringify({ e2e: { serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } }));
  const unitDirectory = await temporaryDirectory('migration-local-units');
  const port = await freePort();
  const supervisor = { systemd: { unitDirectory }, reason: null, systemctl: async () => 'inactive\n', detach: async () => { throw new Error('systemd expected'); }, kill: async () => {} };
  let child: ChildProcess | undefined;
  let output = '';
  const stop = async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
    }
    child = undefined;
  };
  const directory = join(fixture.configHome, 'owner-project');
  const url = `http://127.0.0.1:${port}`;
  const start = async (source: string) => {
    source = await realpath(source);
    output = '';
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('MAINWORKS_') || key.startsWith(`${legacyPrefix}_`)) delete env[key];
    child = spawn(process.execPath, ['--import', 'tsx', join(source, 'src/install/local-runtime.ts'), directory], { cwd: source, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
    await until(async () => {
      if (child!.exitCode !== null) throw new Error(`runtime exited ${child!.exitCode}: ${output}`);
      return fetch(`${url}/healthz`).then(r => r.ok, () => false);
    }, 'the installed runtime serves its existing database', 60_000, 250);
  };
  try {
    const session = await previous.prepareInstall(fixture.root, { repository: 'owner/project', provider: 'local', port }, { ...fixture.deps, localSupervisor: supervisor }, 'apply');
    assert.equal(checkoutRepositoryPolicy(fixture.root).e2e.serve?.command, 'true', 'the new reader preserves the managed repository’s old policy');
    await previous.materializeInstall(session);
    await session.adapter.provision(session.context, await session.adapter.observe(session.context));
    await session.adapter.setEnv(session.context, previous.coreEnv(session));
    await session.adapter.deploy(session.context);
    const file = join(directory, 'local-server.json');
    const environment = JSON.parse(await readFile(file, 'utf8'));
    const admin = JSON.parse(environment[`${legacyPrefix}_PRINCIPALS`]).find((p: any) => p.role === 'admin');
    assert.equal(new URL(environment.DATABASE_URL).pathname, `/${legacyName}`);
    await start(pinned.root);
    const created = await until(async () => {
      const response = await api(url, admin.token, 'work', { body: { type: 'chore', title: 'Survives the name migration', why: 'Keep installed data', simplest: 'Upgrade the runtime', criteria: [{ id: 'AC-1', text: 'Retained', proofs: ['unit:retained', 'e2e:create-work-item'] }] } });
      return response.status === 503 ? null : response;
    }, 'the pinned runtime accepts a real write', 30_000, 250);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await stop();
    await start(new URL('..', import.meta.url).pathname);
    const work = await apiOk(url, admin.token, `work/${created.body.key}`);
    assert.equal(work.title, 'Survives the name migration');
    const refused = await api(url, 'invalid-token', 'work', { body: { title: 'Unauthorized' } });
    assert.equal(refused.status, 401);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).DATABASE_URL, environment.DATABASE_URL);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await stop();
    await start(new URL('..', import.meta.url).pathname);
    assert.equal((await apiOk(url, admin.token, `work/${created.body.key}`)).title, work.title);
    await stop();
    await assert.rejects(start(pinned.root), /newer than this release supports/, 'a rollback cannot silently reapply the older schema');
  } finally { await stop(); await fixture.cleanup(); }
});
