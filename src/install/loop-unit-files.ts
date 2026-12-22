// Concern: the text of the loop's and deploy's systemd units, and repointing a written unit's
// ExecStart onto the install's stable launcher (GY-3756, GY-5380). Split from loop-unit.ts (GY-5409).
import { legacyName } from '../../bin/legacy-names.mjs';
import { controlPlaneWeight, sessionWeight } from '../session-share.js';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { systemdCommandLineWords } from './units.js';
import { knownGoodCli, knownGoodState } from '../master/known-good.js';
import { installDirectory } from './secrets.js';
import { installIdFor } from './types.js';
import { installLauncherPath, releaseOfPath, resolvedLauncher, unitLauncherFault, writeInstallLauncher } from './cli-release.js';
import { canonical, underTestRunner } from '../runtime-environment.js';
import { launchdSystemctl } from './launchd.js';
import { mainHerdrSocket, resolveHerdrBinary } from '../master/herdr.js';
import { setting } from '../setting.js';
import type { LoopSupervisorHost, LoopUnitInput } from './loop-unit.js';
export const detail = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 200);

/** Long enough for the cycle's own bounded external calls to return before SIGKILL. */
export const loopStopTimeoutSeconds = 120;
export const loopRestartSeconds = 10;
/**
 * The keep-alive window. A cycle that hangs leaves the process alive and the pipeline silent,
 * which no `Restart=` setting notices, so the loop pings systemd after every cycle that ends with
 * nothing left running, a failed one included (GY-5882). The window must stay well past two cycle
 * intervals or a healthy loop would be restarted mid-cycle —
 * the bound `watchdogPlan` refuses by name — and past the 90s bound on every call into the agent
 * runtime. It is shorter than the 600s a worker launch may take on a large repository: a launch
 * that slow outlasts the window and the loop is restarted mid-launch, which its persisted cursors
 * make a resumption rather than a repeat. That is the packaged unit's trade, kept here.
 */
export const loopWatchdogSeconds = (intervalSeconds: number) => Math.max(180, Math.ceil(intervalSeconds * 6));

// macOS: systemctl is answered by launchd (install/launchd.ts); lingering is launchd's own (LaunchAgents load at login).
export const supervisorRun = (host: LoopSupervisorHost) => host.run
  ?? ((command: string, args: string[]) => (host.platform ?? process.platform) === 'darwin' && command === 'systemctl' ? launchdSystemctl(args, host.env ?? process.env)
    : (host.platform ?? process.platform) === 'darwin' && command === 'loginctl' ? ''
    : String(execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 })));

export const within = (path: string, parent: string) => path === parent || path.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);

/** A unit setting that cannot smuggle a second directive or a broken quotation into the file. */
export function unitValue(value: string, field: string) {
  if (/[\r\n\0"\\]/.test(value)) throw new Error(`The loop's ${field} cannot be written as a systemd setting because it contains a newline, quote, or backslash: ${value}`);
  return /\s/.test(value) ? `"${value}"` : value;
}
/** `WorkingDirectory=` is taken literally by systemd, quotes included, so a path with whitespace has no spelling. */
function unitDirectoryValue(value: string, field: string) {
  if (/\s/.test(value)) throw new Error(`The loop's ${field} cannot be written as a systemd WorkingDirectory because it contains whitespace: ${value}`);
  return unitValue(value, field);
}

/** The install directory a loop unit input belongs to: the one named, or this repository's own. */
export const inputInstallDir = (input: Pick<LoopUnitInput, 'repository' | 'installDir'>): string | null =>
  input.installDir ?? (() => { try { return installDirectory(installIdFor(input.repository)); } catch { return null; } })();

/** The launcher both units start: the install's stable one, else the known-good pin, else the configured CLI (GY-3337, GY-3756). */
export function unitCliPath(input: Pick<LoopUnitInput, 'cliPath' | 'repository' | 'installDir'>) {
  const installDir = inputInstallDir(input);
  if (installDir && existsSync(installLauncherPath(installDir))) return installLauncherPath(installDir);
  return installDir && knownGoodState(installDir) ? knownGoodCli(installDir) : input.cliPath;
}

/**
 * GY-5087: the Herdr binary and socket environment the loop unit carries from an interactive login
 * so `herdr` resolves under systemd's bare PATH and reaches the host's Herdr server socket.
 */
export function loopUnitHerdrEnvironment(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME?.trim() || homedir()): Record<string, string> {
  const result: Record<string, string> = {};
  const binary = resolveHerdrBinary(env, home);
  if (binary) result.MAINWORKS_HERDR_BIN = binary;
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir) result.XDG_RUNTIME_DIR = runtimeDir;
  const socketPath = env.HERDR_SOCKET_PATH?.trim();
  if (socketPath && (!setting('HERDR_CONFIG_HOME', env) || mainHerdrSocket(socketPath))) result.HERDR_SOCKET_PATH = socketPath;
  const configHome = env.XDG_CONFIG_HOME?.trim();
  if (configHome && !setting('HERDR_CONFIG_HOME', env)) result.XDG_CONFIG_HOME = configHome;
  return result;
}

/**
 * The unit, derived from this installation rather than copied from the packaged example: its own
 * checkout, CLI launcher and cycle interval. `Restart=always` with no start limit brings the loop
 * back after a crash however often it crashes, and `WantedBy=default.target` with user lingering
 * brings it back after a reboot; `NotifyAccess=all` admits the keep-alive the loop sends through a
 * short-lived `systemd-notify` child, which is what turns a hung cycle into a restart. `LimitCORE=0`
 * keeps that restart from leaving a core the size of the loop's memory in the checkout (GY-5882).
 */
export function loopUnitText(input: LoopUnitInput) {
  const execPath = input.execPath ?? process.execPath;
  // GY-3337: the unit names the install's one stable launcher, which starts the release the install
  // serves at every start — so an upgrade moves what it runs and never leaves it naming a release
  // path that has gone stale. Before any release is published (or once `up` lifted the launcher
  // onto this CLI), the known-good pin (GY-1529) and then the configured CLI stand in, as before.
  const cliPath = unitCliPath(input);
  const env = input.env ?? process.env;
  const home = input.home ?? (env.HOME?.trim() || homedir());
  const environmentLines = Object.entries(loopUnitHerdrEnvironment(env, home))
    .map(([key, value]) => `Environment=${unitValue(`${key}=${value}`, `environment ${key}`)}\n`)
    .join('');
  return `# Generated by mainworks master init, run by an operator from the coordinator checkout below; the loop
# running under this unit and mainworks master recover rewrite it the same way, and edits are replaced;
# a unit that runs another checkout or launcher is replaced only with master init --replace-supervisor.
#
# The loop authenticates with the coordinator credential stored outside the repository. Never add a
# worker, producer, or operator credential here: the coordinator must not be able to claim work,
# publish evidence, or revise requirements.
[Unit]
Description=Mainworks master coordination loop (${input.repository.replace(/[\r\n\0]/g, ' ')})
After=network-online.target
Wants=network-online.target
# Never give up restarting it. Under the default start limit a loop that crashed five times inside
# ten seconds would be left dead, and a dead coordinator makes no decision at all until a person
# notices - exactly what this unit exists to prevent.
StartLimitIntervalSec=0

[Service]
Type=simple
WorkingDirectory=${unitDirectoryValue(input.root, 'checkout')}
${environmentLines}ExecStart=${unitValue(execPath, 'Node executable')} ${unitValue(cliPath, 'CLI path')} master run
# The loop persists its cursor before and after every action, so a restart resumes rather than
# repeating. Give it time to finish the action in flight before SIGKILL.
Restart=always
RestartSec=${loopRestartSeconds}
# A hung cycle leaves the process alive and the pipeline silent, which no Restart= setting notices.
# The loop sends a keep-alive after every cycle that ends with nothing left running, failed ones
# included, so systemd restarts it only when a cycle stops settling, never one that is only failing.
WatchdogSec=${loopWatchdogSeconds(input.intervalSeconds)}
NotifyAccess=all
TimeoutStopSec=${loopStopTimeoutSeconds}
# GY-5027: signal only the loop's main process so detached watch supervisors and headless runs survive restarts and are adopted.
KillMode=process
KillSignal=SIGTERM
StandardOutput=journal
StandardError=journal
NoNewPrivileges=yes
# GY-5882: the watchdog's signal is SIGABRT and the loop runs in the checkout, so every hung cycle
# restarted left a core the size of the loop's memory there. The journal keeps the diagnosis; no core is written.
LimitCORE=0
# GY-3438: the loop outweighs every agent session (CPUWeight ${sessionWeight}), so it keeps deciding under full load.
CPUWeight=${controlPlaneWeight}
# No PrivateTmp: producer sessions run in Herdr, outside this unit, and create their detached proof
# worktrees under the shared /tmp. A private /tmp would hide every one of them from the loop.
PrivateTmp=no

[Install]
WantedBy=default.target
`;
}

/** The checkout an install's deploy unit builds and deploys from (GY-2942): its own, under the install directory, never one another install or a person moves. */
export const deployCheckoutOf = (installDir: string) => join(installDir, 'deploy', 'src');

/** The deploy unit beside the loop's (GY-2877): `upgrade --watch` from the same launcher, in the install's own checkout, restarted whenever it stops. GY-3756: the launcher is the install's stable one, so every start runs the served release. GY-5882: `LimitCORE=0`, as the loop's unit has it, so a crash leaves no core in the checkout. */
export function deployUnitText(input: Pick<LoopUnitInput, 'root' | 'cliPath' | 'repository' | 'execPath' | 'installDir'>) {
  const installDir = input.installDir ?? installDirectory(installIdFor(input.repository));
  return `# Generated by mainworks master init beside the master loop's unit; edits are replaced.
# Deploy implementation: immutable CLI releases (GY-3057).
[Unit]
Description=Mainworks continuous deploy (${input.repository.replace(/[\r\n\0]/g, ' ')})
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
WorkingDirectory=${unitDirectoryValue(input.root, 'checkout')}
ExecStart=${unitValue(input.execPath ?? process.execPath, 'Node executable')} ${unitValue(unitCliPath(input), 'CLI path')} upgrade --watch --checkout ${unitValue(deployCheckoutOf(installDir), 'deploy checkout')}
Restart=always
RestartSec=${loopRestartSeconds}
# GY-5882: the deploy watch runs Node in the same checkout; a crash leaves no full core there.
LimitCORE=0
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`;
}

/** Whether a word of a unit's ExecStart is a CLI launcher: the mainworks command, or the former one a unit written before GY-5025's rename still invokes. */
const launcherWord = (word: string) => new RegExp(`bin/(?:${legacyName}|mainworks)\\.mjs$`).test(word);

/** Read the CLI launcher path from a systemd unit file's ExecStart, or null when absent or unreadable. */
export async function readUnitLauncher(unitPath: string): Promise<string | null> {
  let text: string;
  try { text = await readFile(unitPath, 'utf8'); } catch { return null; }
  const line = /^ExecStart=(.*)$/m.exec(text);
  return line ? systemdCommandLineWords(line[1]!).find(word => launcherWord(word)) ?? null : null;
}

/**
 * GY-5380: rewrite a loop unit's ExecStart onto the install's stable launcher when it names a
 * versioned release, another install's launcher, or a path that no longer resolves to the served
 * release, then reload systemd so the next restart loads the served commit.
 */
export async function repointLoopUnit(input: { unitPath: string; installDir: string; run?: (command: string, args: string[]) => unknown }): Promise<{ changed: boolean; refused: string | null }> {
  if (underTestRunner() && !within(canonical(dirname(input.unitPath)), canonical(tmpdir()))) return { changed: false, refused: null };
  const unit = basename(input.unitPath);
  let text: string;
  try { text = await readFile(input.unitPath, 'utf8'); }
  catch (error: any) { return { changed: false, refused: error?.code === 'ENOENT' ? null : `${unit} could not be read: ${detail(error)}` }; }
  const line = /^ExecStart=(.*)$/m.exec(text);
  const words = line ? systemdCommandLineWords(line[1]!) : [];
  const index = words.findIndex(word => launcherWord(word));
  if (!line || index < 0) return { changed: false, refused: null };
  const old = words[index]!;
  const fault = unitLauncherFault({ unit, launcher: old, installDir: input.installDir });
  try {
    const launcher = await writeInstallLauncher(input.installDir);
    if (!launcher) return { changed: false, refused: fault ? `${unit} still starts ${old}: this install has published no release to point it at` : null };
    if (resolve(old) === resolve(launcher)) return { changed: false, refused: null };
    const resolvedOld = resolvedLauncher(old);
    const resolvedStable = resolvedLauncher(launcher);
    const pinnedVersion = releaseOfPath(old) !== null;
    const staleTarget = resolvedStable !== null && (resolvedOld === null || canonical(resolvedOld) !== canonical(resolvedStable));
    if (!fault && !pinnedVersion && !staleTarget) return { changed: false, refused: null };
    const nextWords = words.map((word, at) => unitValue(at === index ? launcher : word, at === index ? 'CLI path' : 'ExecStart argument'));
    const temporary = `${input.unitPath}.${randomUUID()}.tmp`;
    await writeFile(temporary, text.replace(line[0], `ExecStart=${nextWords.join(' ')}`), { mode: 0o644, flag: 'wx' });
    await rename(temporary, input.unitPath);
    (input.run ?? supervisorRun({}))('systemctl', ['--user', 'daemon-reload']);
    return { changed: true, refused: null };
  } catch (error) { return { changed: false, refused: `${unit} still starts ${old}: ${detail(error)}` }; }
}

/**
 * GY-3756: a deploy unit whose ExecStart names an old release or another install's launcher is
 * rewritten onto the install's stable launcher and systemd reloaded, so its next start runs the
 * served release. Null when the unit starts the served release (now or already); else why not.
 * Under the test runner a unit outside the temporary directory is never touched.
 */
export async function repointDeployUnit(input: { unitPath: string; installDir: string; run?: (command: string, args: string[]) => unknown }): Promise<string | null> {
  if (underTestRunner() && !within(canonical(dirname(input.unitPath)), canonical(tmpdir()))) return null;
  const unit = basename(input.unitPath);
  let text: string;
  try { text = await readFile(input.unitPath, 'utf8'); }
  catch (error: any) { return error?.code === 'ENOENT' ? null : `${unit} could not be read: ${detail(error)}`; }
  const line = /^ExecStart=(.*)$/m.exec(text);
  const old = line ? systemdCommandLineWords(line[1]!).find(word => new RegExp("bin\\/(?:" + legacyName + "|mainworks)\\.mjs$", "").test(word)) : undefined;
  if (!line || !old || !unitLauncherFault({ unit, launcher: old, installDir: input.installDir })) return null;
  try {
    const launcher = await writeInstallLauncher(input.installDir);
    if (!launcher) return `${unit} still starts ${old}: this install has published no release to point it at`;
    const temporary = `${input.unitPath}.${randomUUID()}.tmp`;
    await writeFile(temporary, text.replace(line[0], `ExecStart=${line[1]!.replace(old, unitValue(launcher, 'CLI path'))}`), { mode: 0o644, flag: 'wx' });
    await rename(temporary, input.unitPath);
    (input.run ?? supervisorRun({}))('systemctl', ['--user', 'daemon-reload']);
    return null;
  } catch (error) { return `${unit} still starts ${old}: ${detail(error)}`; }
}
