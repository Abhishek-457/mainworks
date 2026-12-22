// GY-5239: the one migration module that moves an install laid out under the old name to the new
// one (mainworks). It runs before every command that starts a serving build (cli/index.ts), so an
// upgrade needs no owner action, and never before the new build has passed its health check (GY-5299).
// Each resource is found by its old name and moved or reused once; where nothing old exists it does nothing, so a second run changes nothing.
//
// - Config and credentials directory ~/.config/<old name> and each checkout's .<old name> state
//   directory: renamed (modes kept, so credentials stay 0600), with the old name left as a symlink
//   so an absolute path recorded before the move still resolves.
// - Systemd user units the install wrote (<old name>-master*, -deploy*, -local-*):
//   renamed and, after every other file is rewritten, enabled and started under the new name, the old one stopped; every unit's text is
//   rewritten to the new paths, the mainworks command and MAINWORKS_ variables. units.json follows.
// - Shims and scripts that invoke the old command (~/.local/bin/<old name>, cli-path, the cliPath of
//   connection.json and master.json): rewritten to the mainworks command; the old shim becomes a link to it.
// - Images: each <old name>-* image is tagged mainworks-*; the trial image also gets the new trial
//   paths (/etc/mainworks-trial, /opt/mainworks-*) as links to the old ones it holds.
// - The loaded AppArmor trial profile: written and loaded under the new name beside the old one.
// - Compose project, data volume and database: kept as they are (renaming a Postgres volume loses
//   nothing only if nothing moves), recorded in the install's reused-names.json for the rename.
// - Env vars: units' Environment lines take MAINWORKS_; the install's env files and the owner's shell
//   keep the old variables, which setting() reads as the MAINWORKS_ ones.
import { constants } from 'node:fs';
import { access, chmod, lstat, readdir, readFile, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { foreignUnitText, userUnitDirectory } from './units.js';
import { localTransport, type CommandResult, type Transport } from './transport.js';
import { setting } from '../setting.js';
import { canonical, temporaryDirectories, underTestRunner } from '../runtime-environment.js';
// GY-5025: the old name is spelled in one module alone (bin/legacy-names.mjs); the values here are what they were.
import { legacyName as OLD, legacyPrefix } from '../../bin/legacy-names.mjs';

const NEW = 'mainworks';
const trialImage = { old: `${OLD}-trial:local`, new: `${NEW}-trial:local` };

export interface OldNameMigrationOptions {
  home?: string;
  /** The install's coordinator checkout, whose old-named state directory and loop units move. */
  root?: string | null;
  env?: NodeJS.ProcessEnv;
  transport?: Transport;
  /** Where the host keeps AppArmor profiles it loads at boot (MAINWORKS_APPARMOR_DIRECTORY stands in for /etc/apparmor.d). */
  appArmorDirectory?: string;
}

const present = (path: string) => lstat(path).then(() => true, () => false);
const isDirectory = (path: string) => lstat(path).then(s => s.isDirectory() && !s.isSymbolicLink(), () => false);

/** Renames FROM to TO and leaves FROM as a link to TO. Where TO exists, each entry moves on its own (directories held under both names merge the same way) and is linked at its old path, so every recorded path still resolves. */
async function moveDirectory(from: string, to: string, changes: string[]) {
  if (!await isDirectory(from)) return;
  if (!await present(to)) {
    await rename(from, to);
    await symlink(relative(dirname(from), to), from);
    changes.push(`moved ${from} to ${to}`);
    return;
  }
  if (!await isDirectory(to)) return;
  for (const entry of await readdir(from)) {
    const a = join(from, entry), b = join(to, entry);
    if (await isDirectory(a) && await isDirectory(b)) await moveDirectory(a, b, changes);
    else if (!await present(b)) {
      await rename(a, b);
      await symlink(relative(from, b), a);
      changes.push(`moved ${a} to ${b}`);
    }
    // A file held under both names: the new one is read under the new name, the old one stays at its path.
  }
}

/** Every absolute path in TEXT naming the old layout or command, rewritten to the new one where that exists. */
async function rewritePaths(text: string) {
  let result = text;
  for (const path of new Set(text.match(new RegExp(`/[^\\s"'=:;,]*${OLD}[^\\s"'=:;,]*`, 'g')) ?? [])) {
    // Segment by segment, each old name takes its new one only where that exists: a checkout itself under the old name keeps it.
    let renamed = '';
    for (const part of path.split('/').slice(1)) {
      const next = part === `.${OLD}` ? `.${NEW}` : part === OLD ? NEW : part === `${OLD}.mjs` ? `${NEW}.mjs` : part;
      renamed += `/${next !== part && await present(`${renamed}/${next}`) ? next : part}`;
    }
    if (renamed !== path) result = result.split(path).join(renamed);
  }
  return result;
}

/** A unit's text under the new names: its paths and command, and the old variables on Environment lines. */
async function rewriteUnit(text: string) {
  return (await rewritePaths(text)).replace(/^Environment=.*$/gm, line => line.replace(new RegExp(`\\b${legacyPrefix}_(?=[A-Z0-9_]*=)`, 'g'), 'MAINWORKS_'));
}

async function rewriteFile(path: string, rewrite: (text: string) => Promise<string>, changes: string[]) {
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) return;
  const next = await rewrite(text);
  if (next === text) return;
  await writeFile(path, next);
  changes.push(`rewrote ${path}`);
}

type MovedUnit = { old: string; new: string; enabled: boolean; active: boolean };
const userSystemctl = (transport: Transport) => (...args: string[]) => transport.exec('systemctl', ['--user', ...args], { allowFailure: true });

/** Moves the install's units to their new names and records the new loop unit; starting them is left to switchUnits, after every other rewrite. */
async function moveUnits(root: string | null, home: string, unitDirectory: string, transport: Transport, changes: string[]) {
  const names = await readdir(unitDirectory).catch(() => [] as string[]);
  const systemctl = userSystemctl(transport);
  const moved: MovedUnit[] = [];
  for (const name of names.filter(n => n.startsWith(`${OLD}-`) && /\.(service|timer|socket|path)$/.test(n))) {
    const path = join(unitDirectory, name);
    if (!(await lstat(path)).isFile()) continue;
    const text = await readFile(path, 'utf8');
    const renamed = name.replace(`${OLD}-`, `${NEW}-`);
    // Only the units whose new name the code derives: this checkout's loop and deploy units, and the
    // local control plane (named from the config home, which moves host-wide). Others keep their names.
    const ours = name.startsWith(`${OLD}-local-`) || (new RegExp(`^${OLD}-(master|deploy)`).test(name) && root !== null && foreignUnitText(text, root, home) === null);
    if (!ours) { await rewriteFile(path, rewriteUnit, changes); continue; }
    const enabled = (await systemctl('is-enabled', name)).stdout.trim() === 'enabled';
    const active = (await systemctl('is-active', name)).stdout.trim() === 'active';
    // A new unit already beside the old one is a move a stopped run began: it is switched as written.
    if (!await present(join(unitDirectory, renamed))) await writeFile(join(unitDirectory, renamed), await rewriteUnit(text), { mode: (await stat(path)).mode & 0o777 });
    moved.push({ old: name, new: renamed, enabled, active });
    changes.push(`moved unit ${name} to ${renamed}`);
  }
  if (root) {
    const record = join(root, `.${NEW}`, 'units.json');
    const units = JSON.parse(await readFile(record, 'utf8').catch(() => 'null'));
    // Read from the unit files, not from this run, so a run stopped after a move still fixes the record.
    const master = typeof units?.master === 'string' && units.master.startsWith(`${OLD}-`) ? units.master.replace(`${OLD}-`, `${NEW}-`) : null;
    if (master && await present(join(unitDirectory, master))) {
      await writeFile(record, `${JSON.stringify({ ...units, master }, null, 2)}\n`, { mode: 0o600 });
      changes.push(`rewrote ${record}`);
    } else if (!units) {
      // An install from before units.json ran the alias <old name>-master.service: record its new name.
      const legacy = moved.find(unit => unit.old === `${OLD}-master.service`);
      if (legacy) { await writeFile(record, JSON.stringify({ version: 1, slug: null, master: legacy.new, alias: true }, null, 2), { mode: 0o600 }); changes.push(`wrote ${record}`); }
    }
  }
  return moved;
}

/**
 * Hands each moved unit over: every new unit enabled and started, then every old one disabled and
 * stopped in one systemctl call, then the old files removed. The process running this is usually one
 * of the old units, which that stop ends, so nothing it must still do comes after it; a removal it
 * did not reach is done by the next start, which finds the new unit already written.
 */
async function switchUnits(moved: MovedUnit[], unitDirectory: string, transport: Transport) {
  if (!moved.length) return;
  const systemctl = userSystemctl(transport);
  await systemctl('daemon-reload');
  const enabled = moved.filter(unit => unit.enabled), active = moved.filter(unit => unit.active);
  if (enabled.length) await systemctl('enable', ...enabled.map(unit => unit.new));
  if (active.length) await systemctl('start', ...active.map(unit => unit.new));
  if (enabled.length) await systemctl('disable', ...enabled.map(unit => unit.old));
  if (active.length) await systemctl('stop', '--no-block', ...active.map(unit => unit.old));
  for (const unit of moved) await unlink(join(unitDirectory, unit.old));
  await systemctl('daemon-reload');
}

/** Ignores the moved state directory and the link left at its old name in the checkout's own exclude file, never a tracked file. */
async function ignoreStateDirectory(root: string, transport: Transport, changes: string[]) {
  const result = await transport.exec('git', ['-C', root, 'rev-parse', '--git-path', 'info/exclude'], { allowFailure: true });
  if (result.code !== 0) return;
  const file = resolve(root, result.stdout.trim());
  const text = await readFile(file, 'utf8').catch(() => '');
  const missing = [`/.${NEW}/`, `/.${OLD}`].filter(line => !text.split('\n').includes(line));
  if (!missing.length) return;
  await writeFile(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
  changes.push(`ignored ${missing.join(' and ')} in ${file}`);
}

async function migrateImages(transport: Transport, changes: string[]) {
  const docker = (args: string[], input?: string) => transport.exec('docker', args, { allowFailure: true, timeout: 600_000, ...(input === undefined ? {} : { input }) });
  // No Docker on the host means no old images; a Docker that does not answer is asked again, quietly, on the next start.
  if ((await transport.exec('sh', ['-c', 'command -v docker'], { allowFailure: true })).code !== 0) return true;
  const listed = await docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']);
  if (listed.code !== 0) return false;
  const images = new Set(listed.stdout.split('\n').map(line => line.trim()).filter(line => line && !line.endsWith(':<none>')));
  for (const image of images) {
    if (!image.startsWith(`${OLD}-`) || image === trialImage.old) continue;
    const renamed = image.replace(`${OLD}-`, `${NEW}-`);
    if (images.has(renamed)) continue;
    if ((await docker(['tag', image, renamed])).code === 0) changes.push(`tagged ${image} as ${renamed}`);
  }
  return migrateTrialImage(transport, changes, listed);
}

/**
 * GY-5025: the trial image as the renamed release runs it, for the install's image provisioning as well:
 * the new tag, holding the trial paths under their new names too. False when Docker has not answered.
 */
export async function migrateTrialImage(transport: Transport, changes: string[], listing?: CommandResult | Promise<CommandResult>): Promise<boolean> {
  const docker = (args: string[], input?: string) => transport.exec('docker', args, { allowFailure: true, timeout: 600_000, ...(input === undefined ? {} : { input }) });
  const listed = await (listing ?? transport.exec('docker', ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}'], { allowFailure: true, timeout: 600_000 }));
  if (listed.code !== 0) return false;
  const images = new Set(listed.stdout.split('\n').map(line => line.trim()).filter(line => line && !line.endsWith(':<none>')));
  // The trial image: the new tag, holding the trial paths under their new names too.
  const base = images.has(trialImage.new) ? trialImage.new : images.has(trialImage.old) ? trialImage.old : null;
  if (!base) return true;
  const stale = await docker(['run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh', base, '-c', `test -e /etc/${OLD}-trial && test ! -e /etc/${NEW}-trial`]);
  if (stale.code !== 0) {
    if (base === trialImage.old && (await docker(['tag', base, trialImage.new])).code === 0) changes.push(`tagged ${base} as ${trialImage.new}`);
    return true;
  }
  // The trial image runs as an unprivileged user, so the links are made as root and its user restored after.
  const user = (await docker(['image', 'inspect', '--format', '{{.Config.User}}', base])).stdout.trim();
  const dockerfile = `FROM ${base}\nUSER root\nRUN set -e; for old in /etc/${OLD}-* /opt/${OLD}-*; do if [ -e "$old" ]; then ln -s "$old" "$(dirname "$old")/${NEW}-\${old##*/${OLD}-}"; fi; done\n${user ? `USER ${user}\n` : ''}`;
  const built = await docker(['build', '--pull=false', '--tag', trialImage.new, '-'], dockerfile);
  if (built.code !== 0) throw new Error(`Could not give the trial image its new paths (docker build exited ${built.code}: ${built.stderr.trim().split('\n').at(-1)}); rerun the command to retry`);
  changes.push(`built ${trialImage.new} from ${base} with /etc/${NEW}-trial and /opt/${NEW}-* paths`);
  return true;
}

async function migrateAppArmor(directory: string, transport: Transport, changes: string[]) {
  const from = join(directory, `${OLD}-trial`), to = join(directory, `${NEW}-trial`);
  const text = await readFile(from, 'utf8').catch(() => null);
  if (text === null || await present(to)) return;
  // The old profile stays loaded: containers started before the rename still run under it, and trials
  // still name it. Without root (sudo -n refused) there is nothing this install can do; the rename's
  // own install step (provisionTrialAppArmor) then says the one command to run, as for a new host.
  // Asked first with nothing on stdin: a sudo that needs a password exits before reading any input.
  if ((await transport.exec('sudo', ['-n', 'true'], { allowFailure: true })).code !== 0) return;
  try {
    await transport.exec('sudo', ['-n', 'tee', to], { input: text.replace(new RegExp(`\\bprofile ${OLD}-trial\\b`, 'g'), `profile ${NEW}-trial`) });
    await transport.exec('sudo', ['-n', 'apparmor_parser', '-r', '-W', to]);
  } catch { return; }
  changes.push(`loaded the AppArmor profile ${NEW}-trial from ${from}`);
}

/** The install's compose project, data volume and database keep their old names; recorded once for the rename. */
async function recordReusedNames(installDir: string, changes: string[]) {
  const record = join(installDir, 'reused-names.json');
  if (await present(record)) return;
  const compose = await readFile(join(installDir, 'compose', 'compose.yaml'), 'utf8').catch(() => '');
  const project = new RegExp(`^name: (${OLD}-\\S+)$`, 'm').exec(compose)?.[1] ?? null;
  const database = /^POSTGRES_DB=(\S+)$/m.exec(await readFile(join(installDir, 'compose', 'db.env'), 'utf8').catch(() => ''))?.[1]
    ?? (await isDirectory(join(installDir, 'postgres')) ? OLD : null);
  if (!project && !database) return;
  const reused = { composeProject: project, dataVolume: project && new RegExp(`^\\s+${OLD}-data:`, 'm').test(compose) ? `${project}_${OLD}-data` : null, database };
  await writeFile(record, `${JSON.stringify(reused, null, 2)}\n`, { mode: 0o600 });
  changes.push(`kept ${[project && `compose project ${project}`, database && `database ${database}`].filter(Boolean).join(' and ')} (${record})`);
}

/** Moves an install laid out under the old name to the new names; returns one line per change, none when nothing old exists. */
export async function migrateOldNames(options: OldNameMigrationOptions = {}): Promise<string[]> {
  // A given home is the whole install: its units live under it, never under this process's XDG_CONFIG_HOME.
  const env = options.env ?? (options.home ? { HOME: options.home } : process.env), home = options.home ?? (env.HOME?.trim() || homedir());
  const transport = options.transport ?? localTransport(), root = options.root ? resolve(options.root) : null;
  const changes: string[] = [];
  const configHome = join(home, '.config', NEW);
  await moveDirectory(join(home, '.config', OLD), configHome, changes);
  const installs = (await readdir(configHome, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => join(configHome, entry.name));
  const checkouts = [...(root ? [root] : []), ...installs.map(install => join(install, 'deploy', 'build'))];
  for (const checkout of checkouts) {
    const before = changes.length;
    await moveDirectory(join(checkout, `.${OLD}`), join(checkout, `.${NEW}`), changes);
    if (changes.length > before && checkout === root) await ignoreStateDirectory(checkout, transport, changes);
  }
  const shim = join(home, '.local', 'bin', OLD), launcher = join(home, '.local', 'bin', NEW);
  if ((await lstat(shim).catch(() => null))?.isFile()) {
    if (await present(launcher)) await unlink(shim);
    else { await rename(shim, launcher); await access(launcher, constants.X_OK).catch(() => chmod(launcher, 0o755)); }
    // The old command stays a link to the new launcher, so a script or habit that types it still works.
    await symlink(NEW, shim);
    changes.push(`moved ${shim} to ${launcher}`);
  }
  const unitDirectory = userUnitDirectory({ ...env, HOME: home });
  const moved = await moveUnits(root, home, unitDirectory, transport, changes);
  const scripts = [launcher, ...installs.map(install => join(install, 'cli-path')), ...checkouts.flatMap(checkout => ['connection.json', 'master.json'].map(file => join(checkout, `.${NEW}`, file)))];
  for (const script of scripts) if ((await lstat(script).catch(() => null))?.isFile()) await rewriteFile(script, rewritePaths, changes);
  for (const install of installs) await recordReusedNames(install, changes);
  try {
    // The host-wide steps ask Docker and sudo, so they run until Docker has answered once; a refused sudo is an answer.
    const done = join(configHome, 'old-names-migrated');
    if (await present(done)) return changes;
    const settled = await migrateImages(transport, changes);
    await migrateAppArmor(options.appArmorDirectory ?? '/etc/apparmor.d', transport, changes);
    if (settled && await isDirectory(configHome)) await writeFile(done, `${new Date().toISOString()}\n`, { mode: 0o600 });
    return changes;
  } finally {
    // The units switch only once every file they and the CLI read names the new layout.
    await switchUnits(moved, unitDirectory, transport);
  }
}

/**
 * The commands that start a serving build, before which the migration runs (GY-5299). Not `install`, nor
 * `upgrade` without --watch: an upgrade or deploy runs those on a build before its health check, and its
 * rollback runs them too, so a rolled-back build would find its homes moved. Once the new build serves,
 * the deploy watch hands over and its `upgrade --watch` start migrates.
 */
export const migratingCommands = new Set(['up', 'upgrade --watch', 'lead', 'master']);

/**
 * Runs the migration before a command that starts a serving build, from the checkout in the
 * working directory. A failure is reported in one line and the command goes on: every step is
 * retried on the next start. Under the test runner only a home in a temporary directory is touched.
 */
export async function migrateBeforeCommand(argv: readonly string[], cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
  const command = argv[0] === 'upgrade' && argv.includes('--watch') ? 'upgrade --watch' : argv[0];
  if (!command || !migratingCommands.has(command)) return;
  const home = env.HOME?.trim() || homedir(), appArmorDirectory = setting('APPARMOR_DIRECTORY', env);
  // Under the test runner it runs only for a test standing in for the whole host: home, units and AppArmor all temporary.
  const temporary = (path: string) => temporaryDirectories().some(directory => `${canonical(path)}/`.startsWith(`${directory}/`));
  if (underTestRunner() && !(temporary(home) && temporary(userUnitDirectory(env)) && appArmorDirectory && temporary(appArmorDirectory))) return;
  const top = await localTransport().exec('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { allowFailure: true });
  try {
    for (const line of await migrateOldNames({ home, env, root: top.code === 0 ? top.stdout.trim() : null, appArmorDirectory })) console.error(`[mainworks] ${line}`);
  } catch (error) {
    console.error(`[mainworks] Moving this install to the Mainworks names stopped (${error instanceof Error ? error.message : String(error)}); it resumes on the next start.`);
  }
}
