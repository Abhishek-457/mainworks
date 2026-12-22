import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { chmod, cp, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main } from '../src/cli/index.js';
import type { Principal } from '../src/model.js';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { cliCheckout } from './helpers/cli-checkout.js';
import { gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';
import { loadMasterConfig } from '../src/master/config.js';
import { legacyName, legacyPrefix } from '../bin/legacy-names.mjs';
import { readInstallUnits } from '../src/install/units.js';
import { installDirectory } from '../src/install/secrets.js';
import { stateDirectory } from '../src/install/layout.js';
import { ensureTrialImage } from '../src/install/trial-image.js';
import { trialContainerImage } from '../src/merge-writer/trial-container.js';
import { trialAppArmorProfileText } from '../src/merge-writer/trial-apparmor.js';
import { migrateOldNames } from '../src/install/old-name-migration.js';

// GY-5239: an install laid out under the old name upgrades to the Mainworks names with no owner
// action. The fixture is written by the old release's own writers (master setup, the units record,
// the Compose bundle), run from a pinned checkout, and as older installs wrote it elsewhere (the
// loop unit with the old variables, ~/.local/bin/<old name>, a loaded old trial AppArmor profile and
// an old trial image holding /etc/<old name>-trial). Docker, systemd, sudo and apparmor_parser
// are stand-ins that keep their state in files; the control plane, the CLI and the migration are real.
const exec = promisify(execFile);
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const token = `${coordinator.id}-token-${'x'.repeat(32)}`;
const repository = fileURLToPath(new URL('..', import.meta.url));
let url: string;
/** Managed worktrees need durable storage, which the system temporary directory may not be. */
const durable = async () => { const dir = join(process.cwd(), '.mainworks'); await mkdir(dir, { recursive: true }); return dir; };

useTestStore('old-name-install-migrates', { storeOptions: { migrated: true }, credentials: [{ ...coordinator, token }] }, ctx => { url = ctx.url; });

/** The stand-in commands: each a Node script reading and writing STATE (JSON) and appending its argv to LOG. */
async function standIns(bin: string, state: string, log: string, root: string) {
  const script = (body: string) => `#!${process.execPath}
import fs from 'node:fs';
import { basename } from 'node:path';
const args = process.argv.slice(2), state = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(log)}, basename(process.argv[1]) + ' ' + args.join(' ') + '\\n');
const save = () => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(state));
const stdin = () => { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } };
${body}`;
  const files: Record<string, string> = {
    docker: script(`
const old = ${JSON.stringify(legacyName)}, images = state.images, image = args.find(a => a in images);
if (args[0] === 'image' && args[1] === 'ls') { console.log(Object.keys(images).join('\\n')); process.exit(0); }
if (args[0] === 'image' && args[1] === 'inspect') { if (image && args.includes('--format')) console.log(state.users[image] ?? ''); process.exit(image ? 0 : 1); }
if (args[0] === 'tag') { if (!(args[1] in images)) process.exit(1); images[args[2]] = images[args[1]]; state.users[args[2]] = state.users[args[1]]; save(); process.exit(0); }
if (args[0] === 'run') {
  if (!image) process.exit(125);
  const probe = /test -e (\\S+) && test ! -e (\\S+)/.exec(args.at(-1));
  process.exit(probe ? (images[image].includes(probe[1]) && !images[image].includes(probe[2]) ? 0 : 1) : 0);
}
if (args[0] === 'build') {
  // Each RUN runs as the current USER: one that is not root cannot write under /etc or /opt.
  const lines = stdin().trim().split('\\n'), from = /^FROM (\\S+)$/.exec(lines[0])[1], paths = images[from];
  if (!paths) process.exit(1);
  let user = state.users[from] ?? '', made = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith('USER ')) user = line.slice(5);
    else if (line.startsWith('RUN ')) {
      if (user && user !== 'root') { if (!/; true$/.test(line)) process.exit(1); continue; }
      made = paths.filter(p => p.includes('/' + old + '-')).map(p => p.replace('/' + old + '-', '/mainworks-'));
    }
  }
  const tag = args[args.indexOf('--tag') + 1];
  images[tag] = [...paths, ...made]; state.users[tag] = user;
  save(); process.exit(0);
}
process.exit(1);`),
    systemctl: script(`
// The migrating process runs in state.self: once that unit's stop is queued it is ended, so a call
// it makes after that never happens and is only recorded in state.afterEnd.
if (state.ended) { state.afterEnd.push(args.slice(1).join(' ')); save(); process.exit(0); }
const [verb, ...rest] = args.slice(1), names = rest.filter(a => !a.startsWith('--'));
const unit = name => state.units[name] ??= { enabled: false, active: false };
if (verb === 'is-enabled') { const u = unit(names[0]); console.log(u.enabled ? 'enabled' : 'disabled'); process.exit(u.enabled ? 0 : 1); }
if (verb === 'is-active') { const u = unit(names[0]); console.log(u.active ? 'active' : 'inactive'); process.exit(u.active ? 0 : 3); }
for (const name of names) {
  if (verb === 'enable') unit(name).enabled = true;
  if (verb === 'disable') unit(name).enabled = false;
  if (verb === 'start') unit(name).active = true;
  if (verb === 'stop') {
    unit(name).active = false;
    // What the install reads at the moment the old unit (which may be running this) is stopped.
    const read = file => { try { return JSON.parse(fs.readFileSync(${JSON.stringify(root)} + '/.mainworks/' + file, 'utf8')); } catch { return null; } };
    state.atStop[name] = { master: read('units.json')?.master ?? null, cliPath: read('master.json')?.cliPath ?? null, loaded: [...state.loaded] };
  }
}
if (verb === 'stop' && names.includes(state.self)) state.ended = true;
save();`),
    sudo: script(`
const [command, ...rest] = args.slice(1);
if (command === 'true') process.exit(0);
if (command === 'tee') { fs.writeFileSync(rest[0], stdin()); process.exit(0); }
if (command === 'apparmor_parser') { state.loaded.push(/^profile (\\S+)/m.exec(fs.readFileSync(rest.at(-1), 'utf8'))[1]); save(); process.exit(0); }
process.exit(1);`),
  };
  for (const [name, text] of Object.entries(files)) { await writeFile(join(bin, name), text); await chmod(join(bin, name), 0o755); }
}

test('unit:old-name-install-migrates — an install under the old names moves to the Mainworks names on its next start, keeps credentials 0600, then starts its loop, runs a trial and serves its dashboard; a second run changes nothing', async () => {
  const home = await temporaryDirectory('old-name-home'), root = await temporaryDirectory('old-name-checkout');
  const bin = await temporaryDirectory('old-name-bin', await durable()), state = join(home, 'stand-in-state.json'), log = join(home, 'stand-in.log');
  const apparmor = join(home, 'apparmor.d'), units = join(home, '.config', 'systemd', 'user');
  await Promise.all([bin, apparmor, units, join(home, '.local', 'bin')].map(dir => mkdir(dir, { recursive: true })));
  await standIns(bin, state, log, root);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !new RegExp(`^(${legacyPrefix}|MAINWORKS)_`).test(name)));
  // The control plane serves from the small fixture checkout, not this repository, whose git reads its status answer would wait on.
  const env = { HOME: home, XDG_CONFIG_HOME: undefined, PATH: `${bin}:${process.env.PATH}`, MAINWORKS_APPARMOR_DIRECTORY: apparmor, MAINWORKS_REPOSITORY_ROOT: root, [`${legacyPrefix}_REPOSITORY_ROOT`]: undefined, [`${legacyPrefix}_CONFIG_HOME`]: undefined, MAINWORKS_CONFIG_HOME: undefined, MAINWORKS_TRIAL_IMAGE: undefined };
  await withEnv(env, async () => {
    // The old release's own writers lay the fixture out, from a pinned checkout of this repository.
    const pinned = await cliCheckout('670c7bb0ad77addce63be41931b639ee2aaf6e79', 'old-name-writers');
    const at = (path: string) => import(pathToFileURL(join(pinned.root, path)).href);
    const previous = { config: await at('src/master/config.ts'), units: await at('src/install/units.ts'), adapters: await at('src/install/adapters.ts'), layout: await at('src/install/layout.ts') };
    // The checkout the upgrade lands in: it holds the old release's launcher, and the source, dependencies and
    // manifest the new one runs from. On a checkout under the old release that launcher was the repository's own.
    const release = await temporaryDirectory('old-name-release');
    await mkdir(join(release, 'bin'), { recursive: true });
    await cp(join(pinned.root, 'package.json'), join(release, 'package.json'));
    await symlink(join(repository, 'src'), join(release, 'src'));
    await symlink(join(repository, 'node_modules'), join(release, 'node_modules'));
    const oldLauncher = join(release, 'bin', `${legacyName}.mjs`), launcher = join(release, 'bin', 'mainworks.mjs');
    await cp(join(pinned.root, 'bin', `${legacyName}.mjs`), oldLauncher);
    // --- The old layout ---
    const { git } = await gitRepo({ root, files: { 'README.md': 'Fixture.\n' } });
    git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
    const oldConfig = join(home, '.config', legacyName), oldInstall = join(oldConfig, 'owner-project');
    const credentials = join(oldInstall, 'credentials');
    await mkdir(credentials, { recursive: true, mode: 0o700 });
    await previous.config.setupMaster(root, { url, token, cliPath: oldLauncher, credentialDirectory: credentials, run: { worktreeRoot: await temporaryDirectory('old-name-checkouts', await durable()) } });
    await previous.units.recordInstallUnits(root, previous.units.perInstallUnits('owner/project'));
    git('add', '-A'); git('-c', 'user.name=o', '-c', 'user.email=o@example.invalid', 'commit', '-qm', 'onboarding');
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(previous.layout.stateDirectory(root), join(root, `.${legacyName}`), 'the old release keeps its state under the old name');
    assert.equal(stateDirectory(root), join(root, `.${legacyName}`), 'the new release reads an existing state directory where it is until the move');
    await writeFile(join(oldInstall, 'install.json'), JSON.stringify({ version: 1, installId: 'owner-project', repository: 'owner/project', provider: 'compose', baseBranch: 'main', url }), { mode: 0o600 });
    await writeFile(join(oldInstall, 'cli-path'), `${oldLauncher}\n`, { mode: 0o600 });
    const compose = join(oldInstall, 'compose');
    await mkdir(compose, { recursive: true });
    const bundle = previous.adapters.composeBundle({ installId: 'owner-project', workdir: compose, image: `${legacyName}-local:owner-project`, port: 4310, databasePassword: 'p'.repeat(24) }, [{ name: `${legacyPrefix}_URL`, value: url }]);
    for (const file of bundle) { await mkdir(dirname(file.path), { recursive: true }); await writeFile(file.path, file.content, { mode: file.mode }); }
    const loop = `${legacyName}-master-owner-project.service`, deploy = `${legacyName}-deploy-owner-project.service`;
    await writeFile(join(units, loop), `[Service]\nWorkingDirectory=${root}\nEnvironment=${legacyPrefix}_CONFIG_HOME=${oldConfig}\nExecStart=${process.execPath} ${oldLauncher} master run\nRestart=always\n`);
    await writeFile(join(units, deploy), `[Service]\nWorkingDirectory=${root}\nExecStart=${process.execPath} ${oldLauncher} master deploy watch\n`);
    await writeFile(join(units, `${legacyName}-herdr.service`), `[Service]\nExecStart=/usr/bin/herdr server\n`);
    await writeFile(join(home, '.local', 'bin', legacyName), `#!/bin/sh\nexec ${process.execPath} ${oldLauncher} "$@"\n`, { mode: 0o755 });
    await writeFile(join(apparmor, `${legacyName}-trial`), trialAppArmorProfileText);
    await writeFile(state, JSON.stringify({
      images: { [`${legacyName}-trial:local`]: [`/etc/${legacyName}-trial`, `/opt/${legacyName}-browsers`, `/opt/${legacyName}-hard-math-oracle`], [`${legacyName}-local:owner-project`]: [] },
      users: { [`${legacyName}-trial:local`]: 'node' },
      atStop: {},
      // The upgrade runs as upgrade --watch in the deploy unit, the first of the two in directory order.
      self: deploy, ended: false, afterEnd: [],
      units: { [loop]: { enabled: true, active: true }, [deploy]: { enabled: true, active: true }, [`${legacyName}-herdr.service`]: { enabled: true, active: true } },
      loaded: [`${legacyName}-trial`],
    }));
    const tokenFile = (await previous.config.loadMasterConfig(root)).credentialFile;
    assert.ok(tokenFile.startsWith(credentials), 'the coordinator credential lives in the old config directory');
    assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);

    // --- The upgrade: the new release's files land in the checkout; its next CLI start moves the install, with no owner step ---
    for (const name of await readdir(join(repository, 'bin'))) await cp(join(repository, 'bin', name), join(release, 'bin', name), { recursive: true });
    await cp(join(repository, 'package.json'), join(release, 'package.json'));
    const cwd = process.cwd();
    process.chdir(root);
    try { await main(['lead', 'guide']); } finally { process.chdir(cwd); }

    // Config and credentials directory, state directory: moved, the old names left as links.
    const newConfig = join(home, '.config', 'mainworks');
    assert.equal(readlinkSync(oldConfig), 'mainworks');
    assert.equal(readlinkSync(join(root, `.${legacyName}`)), '.mainworks');
    assert.equal(installDirectory('owner-project'), join(newConfig, 'owner-project'));
    assert.equal(stateDirectory(root), join(root, '.mainworks'));
    const config = await loadMasterConfig(root);
    assert.equal(config.credentialFile, tokenFile.replace(oldConfig, newConfig), 'master.json names the moved credential');
    assert.equal(config.cliPath, launcher, 'master.json invokes the mainworks command');
    assert.equal((await stat(config.credentialFile)).mode & 0o777, 0o600, 'credentials stay 0600');
    assert.equal((await stat(join(newConfig, 'owner-project', 'compose', 'server.env'))).mode & 0o777, 0o600);
    assert.equal((await readFile(join(newConfig, 'owner-project', 'cli-path'), 'utf8')).trim(), launcher);
    assert.equal(git('status', '--porcelain'), '', 'the moved state directory and its link stay out of Git');

    // Units: the loop and deploy units run under the new names, rewritten; the old ones are stopped.
    const stand = JSON.parse(await readFile(state, 'utf8'));
    assert.ok(!existsSync(join(units, loop)) && !existsSync(join(units, deploy)));
    assert.deepEqual(readInstallUnits(root, units, home).master, 'mainworks-master-owner-project.service');
    const loopUnit = await readFile(join(units, 'mainworks-master-owner-project.service'), 'utf8');
    assert.match(loopUnit, new RegExp(`^Environment=MAINWORKS_CONFIG_HOME=${newConfig}$`, 'm'));
    assert.match(loopUnit, new RegExp(`^ExecStart=\\S+ ${launcher} master run$`, 'm'));
    assert.doesNotMatch(loopUnit, new RegExp(`${legacyPrefix}_|\\.config/${legacyName}|${legacyName}\\.mjs`), 'no old variable, directory or command is left (the fixture paths themselves say the old name)');
    assert.deepEqual(stand.units['mainworks-master-owner-project.service'], { enabled: true, active: true });
    assert.deepEqual(stand.units['mainworks-deploy-owner-project.service'], { enabled: true, active: true });
    assert.deepEqual(stand.units[loop], { enabled: false, active: false });
    assert.deepEqual(stand.units[deploy], { enabled: false, active: false });
    // Stopping the deploy unit this upgrade runs in ends it: every unit was handed over before that.
    assert.deepEqual(stand.afterEnd.filter((call: string) => !call.startsWith('daemon-reload')), []);
    // The old loop unit is stopped only once every file the install reads names the new layout.
    assert.deepEqual(stand.atStop[loop], { master: 'mainworks-master-owner-project.service', cliPath: launcher, loaded: [`${legacyName}-trial`, 'mainworks-trial'] });
    assert.ok(existsSync(join(units, `${legacyName}-herdr.service`)), 'a unit whose name the code still derives keeps it');
    // Shim: the old command's shim became the mainworks launcher, the old name a link to it.
    assert.equal(readlinkSync(join(home, '.local', 'bin', legacyName)), 'mainworks');
    assert.match(await readFile(join(home, '.local', 'bin', 'mainworks'), 'utf8'), /bin\/mainworks\.mjs "\$@"/);
    // AppArmor: the trial profile is loaded under the new name too; the old stays for running containers.
    assert.match(await readFile(join(apparmor, 'mainworks-trial'), 'utf8'), /^profile mainworks-trial flags=\(unconfined\) \{$/m);
    assert.deepEqual(stand.loaded, [`${legacyName}-trial`, 'mainworks-trial']);
    // Images: tagged under the new names; the trial image holds the new trial paths.
    assert.deepEqual(stand.images['mainworks-local:owner-project'], []);
    assert.deepEqual(stand.images['mainworks-trial:local'], [`/etc/${legacyName}-trial`, `/opt/${legacyName}-browsers`, `/opt/${legacyName}-hard-math-oracle`, '/etc/mainworks-trial', '/opt/mainworks-browsers', '/opt/mainworks-hard-math-oracle']);
    assert.equal(stand.users['mainworks-trial:local'], 'node', 'the trial image still runs as its unprivileged user');
    // Compose project, volume and database: kept, and recorded for the rename.
    assert.deepEqual(JSON.parse(await readFile(join(newConfig, 'owner-project', 'reused-names.json'), 'utf8')),
      { composeProject: `${legacyName}-owner-project`, dataVolume: `${legacyName}-owner-project_${legacyName}-data`, database: legacyName });

    // --- The install then starts, runs a trial and serves its dashboard ---
    // Starts: the loop unit's own command line, with its own environment, reaches the control plane as the coordinator.
    const [execPath, cli] = /^ExecStart=(\S+) (\S+)/m.exec(loopUnit)!.slice(1);
    const unitEnv = Object.fromEntries([...loopUnit.matchAll(/^Environment=([A-Z_]+)=(.*)$/gm)].map(match => [match[1], match[2]]));
    const status = await exec(execPath!, [cli!, 'lead', 'status', '--json'], { cwd: root, env: { ...clean, ...unitEnv, HOME: home, PATH: env.PATH } });
    assert.match(status.stdout, /"/, 'lead status answers');
    // Runs a trial: the trial image is found under its new name; nothing is built or pulled.
    const before = (await readFile(log, 'utf8')).length;
    await ensureTrialImage(root);
    assert.equal(trialContainerImage, 'mainworks-trial:local');
    assert.doesNotMatch((await readFile(log, 'utf8')).slice(before), /build|pull/);
    // Serves its dashboard: the moved connection names the control plane, which answers with the dashboard.
    const dashboard = await fetch(`${config.url}/`);
    assert.equal(dashboard.status, 200);
    assert.match(dashboard.headers.get('content-type') ?? '', /text\/html/);

    // A second run changes nothing.
    const snapshot = async () => JSON.stringify([await readFile(state, 'utf8'), (await exec('find', [home, root, '-not', '-path', '*/.git/*', '-printf', '%p %m %s\\n'])).stdout]);
    const was = await snapshot();
    assert.deepEqual(await migrateOldNames({ home, root, appArmorDirectory: apparmor }), []);
    assert.equal(await snapshot(), was);
    assert.ok(lstatSync(oldConfig).isSymbolicLink());
  });
});

test('unit:old-name-install-migrates — a home with nothing under the old names is left untouched', async () => {
  const home = await temporaryDirectory('old-name-empty-home');
  await withEnv({ PATH: '/nonexistent' }, async () => {
    assert.deepEqual(await migrateOldNames({ home, root: null, appArmorDirectory: join(home, 'apparmor.d') }), []);
  });
  assert.deepEqual((await exec('find', [home, '-mindepth', '1'])).stdout, '');
});

test('unit:old-name-install-migrates — a home holding entries under both names moves every other entry and links it at its old path; Docker not answering and sudo refused report nothing', async () => {
  const home = await temporaryDirectory('old-name-both-homes'), bin = await temporaryDirectory('old-name-both-bin');
  const old = join(home, '.config', legacyName), current = join(home, '.config', 'mainworks');
  await mkdir(join(old, 'masters'), { recursive: true });
  await mkdir(join(current, 'masters'), { recursive: true });
  await writeFile(join(old, 'masters', 'a.json'), 'old-a');
  await writeFile(join(current, 'masters', 'a.json'), 'new-a');
  await writeFile(join(old, 'masters', 'b.json'), 'old-b');
  await mkdir(join(old, 'owner-project', 'credentials'), { recursive: true, mode: 0o700 });
  await writeFile(join(old, 'owner-project', 'credentials', 'token'), 'secret', { mode: 0o600 });
  const apparmor = join(home, 'apparmor.d');
  await mkdir(apparmor);
  await writeFile(join(apparmor, `${legacyName}-trial`), trialAppArmorProfileText);
  // A Docker CLI whose daemon is down, and a sudo that needs a password.
  await writeFile(join(bin, 'docker'), '#!/bin/sh\necho "Cannot connect to the Docker daemon" >&2\nexit 1\n', { mode: 0o755 });
  await writeFile(join(bin, 'sudo'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n', { mode: 0o755 });
  await withEnv({ PATH: `${bin}:/usr/bin:/bin` }, async () => {
    const changes = await migrateOldNames({ home, root: null, appArmorDirectory: apparmor });
    assert.deepEqual(changes.sort(), [`moved ${join(old, 'masters', 'b.json')} to ${join(current, 'masters', 'b.json')}`, `moved ${join(old, 'owner-project')} to ${join(current, 'owner-project')}`]);
    // Every recorded old path still resolves; the file held under both names keeps both.
    assert.equal(await readFile(join(old, 'owner-project', 'credentials', 'token'), 'utf8'), 'secret');
    assert.equal((await stat(join(current, 'owner-project', 'credentials', 'token'))).mode & 0o777, 0o600);
    assert.equal(await readFile(join(old, 'masters', 'b.json'), 'utf8'), 'old-b');
    assert.equal(await readFile(join(current, 'masters', 'a.json'), 'utf8'), 'new-a');
    assert.equal(await readFile(join(old, 'masters', 'a.json'), 'utf8'), 'old-a');
    assert.ok(!existsSync(join(apparmor, 'mainworks-trial')));
    assert.deepEqual(await migrateOldNames({ home, root: null, appArmorDirectory: apparmor }), []);
  });
});
