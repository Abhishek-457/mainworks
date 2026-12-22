import { legacyPrefix } from '../../bin/legacy-names.mjs';
// Concern: the Herdr runtime adapter — the instance every herdr call targets, workspace health, agent inventory, panes and tabs.
import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { type ChildRun, type ChildRunOptions, defaultChildRun } from '../child-runner.js';
import type { MasterConfig } from './profiles.js';
import { herdrConnectCommands } from '../herdr-connect.js';
import { setting } from '../setting.js';

/** A legacy private server retained only while its existing panes drain. */
export interface HerdrInstance { configHome: string; session: string }
/**
 * GY-3237: the Herdr socket and config directories the install's master session reaches — the
 * host's main Herdr (its socket and config live under `~/.config/herdr`), and a recorded private
 * instance's own tree while its panes drain. After a GY-3212 migration the master session's
 * commands (`herdr agent list`, `master review GY-N`) speak to the main server, so its
 * confinement grants exactly these; anything that does not exist yet is simply absent.
 */
export function herdrSessionPaths(config: Pick<MasterConfig, 'herdrInstance'>, home: string = homedir()): string[] {
  return [...new Set([join(home, '.config', 'herdr'), ...(config.herdrInstance ? [join(config.herdrInstance.configHome, 'herdr')] : [])])];
}
/** The environment that names the instance to a process the install starts (a pane's supervisor inherits it from the instance's server). */
export const herdrInstanceEnv = { configHome: 'MAINWORKS_HERDR_CONFIG_HOME', session: 'MAINWORKS_HERDR_SESSION' } as const;
let processInstance: HerdrInstance | null = null;
export function targetHerdr(instance: HerdrInstance | null | undefined) { processInstance = instance ?? null; }
export const herdrTarget = () => processInstance;
const isExecutable = (path: string) => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } };
/** Absolute path to the herdr binary: MAINWORKS_HERDR_BIN, on PATH, else standard user install locations, or null if absent. */
export function resolveHerdrBinary(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME?.trim() || homedir()): string | null {
  const configured = setting('HERDR_BIN', env)?.trim();
  if (configured && isExecutable(configured)) return configured;
  for (const directory of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(directory, 'herdr');
    if (isExecutable(candidate)) return candidate;
  }
  for (const candidate of [join(home, '.local', 'bin', 'herdr'), join(home, '.cargo', 'bin', 'herdr'), '/opt/homebrew/bin/herdr', '/usr/local/bin/herdr']) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}
/** The herdr binary: configured MAINWORKS_HERDR_BIN, on PATH, else standard user install locations. */
function herdrBinary(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME?.trim() || homedir()) {
  const configured = setting('HERDR_BIN', env)?.trim();
  if (configured && isExecutable(configured)) return configured;
  if ((env.PATH ?? '').split(delimiter).some(directory => directory && existsSync(join(directory, 'herdr')))) return 'herdr';
  return resolveHerdrBinary(env, home) ?? 'herdr';
}
export const isHerdrCommand = (command: string) => command === 'herdr' || command.endsWith('/herdr');
/** A herdr call's own arguments, without the `--session NAME` herdrInvocation puts before them. */
export const herdrSubcommand = (args: string[]) => args[0] === '--session' ? args.slice(2) : args;
/**
 * The one way Mainworks spells a herdr command (GY-1511): for an install with its own instance, its
 * XDG_CONFIG_HOME and `--session` (which outranks a pane's HERDR_SOCKET_PATH); for the default
 * instance, the arguments unchanged. Every herdr spawn in src/ goes through here or herdrCall.
 */
/** Whether `socket` is the host's main Herdr server socket (`~/.config/herdr/herdr.sock`), not a private instance's or an old pane's. */
export const mainHerdrSocket = (socket: string) => basename(socket) === 'herdr.sock' && basename(dirname(socket)) === 'herdr';
export function herdrInvocation(args: string[], instance: HerdrInstance | null = processInstance, command?: string, baseEnv: NodeJS.ProcessEnv = process.env): { command: string; args: string[]; env?: NodeJS.ProcessEnv } {
  const bin = command ?? herdrBinary(baseEnv);
  if (!instance) {
    // A caller inside an old pane can retain its socket after the install has moved to the main server.
    // The main server's own socket is kept (GY-3237): the confined master session's HOME is a scratch
    // home, so a herdr client without it would look for the main server where none listens.
    if (!setting('HERDR_CONFIG_HOME', baseEnv) && (!baseEnv.HERDR_SOCKET_PATH || mainHerdrSocket(baseEnv.HERDR_SOCKET_PATH))) return { command: bin, args };
    const { HERDR_SOCKET_PATH: _socket, [`${legacyPrefix}_HERDR_CONFIG_HOME`]: _home, [`${legacyPrefix}_HERDR_SESSION`]: _session, MAINWORKS_HERDR_CONFIG_HOME: _newHome, MAINWORKS_HERDR_SESSION: _newSession, ...env } = baseEnv;
    return { command: bin, args, env: { ...env, ...(setting('HERDR_CONFIG_HOME', baseEnv) ? { XDG_CONFIG_HOME: join(baseEnv.HOME?.trim() || homedir(), '.config') } : {}) } };
  }
  const { HERDR_SOCKET_PATH: _socket, MAINWORKS_HERDR_CONFIG_HOME: _newHome, MAINWORKS_HERDR_SESSION: _newSession, ...env } = baseEnv;
  return { command: bin, args: ['--session', instance.session, ...args], env: { ...env, XDG_CONFIG_HOME: instance.configHome, [herdrInstanceEnv.configHome]: instance.configHome, [herdrInstanceEnv.session]: instance.session } };
}
/** Runs herdr ARGS through RUN (a ChildRun, or a synchronous stub) against INSTANCE. */
export function herdrCall<R>(run: (command: string, args: string[], options?: ChildRunOptions) => R, args: string[], options?: ChildRunOptions, instance: HerdrInstance | null = processInstance): R {
  const call = herdrInvocation(args, instance, undefined, options?.env ?? process.env);
  if (!call.env) return options ? run(call.command, call.args, options) : run(call.command, call.args);
  return run(call.command, call.args, { ...options, env: { ...call.env, ...options?.env, XDG_CONFIG_HOME: call.env.XDG_CONFIG_HOME } });
}
/**
 * The same call for a runner that takes no environment (an install transport, another host's
 * account): `env` sets the instance's variables. BINARY names herdr where that runner finds it.
 */
export function herdrViaEnv(args: string[], instance: HerdrInstance | null = processInstance, binary: string = herdrBinary()): { command: string; args: string[] } {
  const call = herdrInvocation(args, instance, binary);
  if (!instance) return { command: call.command, args: call.args };
  return { command: 'env', args: ['-u', 'HERDR_SOCKET_PATH', `XDG_CONFIG_HOME=${instance.configHome}`, `${herdrInstanceEnv.configHome}=${instance.configHome}`, `${herdrInstanceEnv.session}=${instance.session}`, call.command, ...call.args] };
}
/** The one command an operator runs on this host to watch the install's agents (GY-1511). */
export const herdrAttachCommand = (instance: HerdrInstance | null = processInstance) => herdrConnectCommands({ configHome: instance?.configHome ?? null, session: instance?.session ?? null, host: null }).local;
/** Whether this process last reached its Herdr server: true after an inventory read answered, false after one failed, null before any. */
let serverSeen: boolean | null = null;
export const herdrServerSeen = () => serverSeen;

const listHerdrWorkspaces = async (run?: ChildRun): Promise<string[]> => {
  const result = await herdrJson(['workspace', 'list'], run);
  return (Array.isArray(result?.workspaces) ? result.workspaces : []).map((entry: any) => entry?.workspace_id).filter((id: unknown): id is string => typeof id === 'string' && !!id);
};

/** Set when a herdr call refused with workspace_not_found (GY-2600): the loop's next config reload re-resolves the workspace. */
let workspaceRefused = false;
export const herdrWorkspaceRefused = () => workspaceRefused;
/**
 * Recover a missing workspace by this install's label. Never adopt another install's workspace.
 */
export async function liveHerdrWorkspace(config: Pick<MasterConfig, 'herdrWorkspace' | 'masterAgentName'> & { repository?: string; root?: string }, run?: ChildRun): Promise<{ from: string; to: string; reason: string } | null> {
  const from = config.herdrWorkspace;
  const listed = from ? await listHerdrWorkspaces(run).catch(() => null) : null;
  workspaceRefused = false;
  if (!from || !listed || listed.includes(from)) return null;
  if (config.repository) {
    const label = `mainworks-${config.repository.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}`;
    const inventory = await herdrJson(['workspace', 'list'], run);
    const found = inventory.workspaces?.find((entry: any) => entry.label === label)?.workspace_id;
    const created = found ? null : await herdrJson(['workspace', 'create', '--cwd', config.root ?? process.cwd(), '--label', label, '--no-focus'], run);
    const to = found ?? created?.workspace?.workspace_id ?? created?.workspace_id;
    if (!to) throw new Error('Herdr returned no installation workspace');
    return { from, to, reason: `Recovered ${label} after workspace ${from} disappeared` };
  }
  return null;
}

export type HerdrAgent = { name?: string; pane_id?: string; workspace_id?: string; agent?: string | null; agent_status?: string; cwd?: string; foreground_cwd?: string; tokens?: Record<string, string> };

/**
 * The Herdr scope of this process (GY-1441): the one workspace its installation owns, set from the
 * master configuration whenever it is loaded. Several installations may share one Herdr server on a
 * host, and every sweep — idle-pane close, reclaim, liveness, tab cleanup — reads the inventories
 * below, so a pane another install's workspace holds is never listed, closed or pasted into here,
 * however its name or worktree path matches. A pane that names no workspace (a headless run, an
 * older Herdr) is never attributed elsewhere, and no configured workspace leaves the host unscoped.
 */
let processScope: string | null = null;
export function scopeHerdr(workspace: string | null | undefined) { processScope = workspace?.trim() || null; }
/** The workspace a Herdr entry positively names: its workspace_id, else the `W:` prefix of its pane or tab id. */
export function herdrWorkspaceOf(entry: { workspace_id?: string; pane_id?: string; tab_id?: string } | string): string | null {
  if (typeof entry === 'string') return /^([^:\s]+):[^:\s]+$/.exec(entry)?.[1] ?? null;
  if (typeof entry.workspace_id === 'string' && entry.workspace_id) return entry.workspace_id;
  return herdrWorkspaceOf(entry.pane_id ?? entry.tab_id ?? '');
}
/** Whether ENTRY is this install's to act on: within SCOPE, or attributed to no workspace at all. */
function inHerdrScope(entry: Parameters<typeof herdrWorkspaceOf>[0], scope: string | null = processScope) {
  if (!scope) return true;
  const workspace = herdrWorkspaceOf(entry);
  return workspace === null || workspace === scope;
}
/** Refuses, by name, a pane or tab another install's workspace holds. */
function assertHerdrScope(target: string, scope: string | null = processScope) {
  if (!inHerdrScope(target, scope)) throw new Error(`Herdr ${target} belongs to workspace ${herdrWorkspaceOf(target)}, not this installation's workspace ${scope}; Mainworks never closes, pastes into or reclaims another install's pane`);
}
/**
 * Every Herdr call the coordinator makes. `run` is the asynchronous runner (child-runner.ts) —
 * or a test's stub — and is always awaited: a session start that takes its whole thirty-second
 * bound, or the start bound's 120-second ceiling (awaitRuntimeStart), delays only the launch
 * that asked for it, never the cycle's reads beside it (GY-125).
 *
 * Every call is also bounded (GY-114): a runtime that accepts a call and never answers must fail
 * that step rather than hold it, so the cycle records the failure, moves past it, and the process
 * still answers the SIGTERM its supervisor sends. The bound is the same 90s the runner applies to
 * every child, and it sits above every inner wait Herdr is asked for (a 30s `agent start`, three
 * 20s prompt deliveries), so it can only fire on a runtime that has stopped answering.
 */
const oneLineText = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
/**
 * GY-5087: format a failed herdr child invocation on one line with its exit code (or signal / spawn
 * cause) and stderr, never a bare `Command failed: herdr …`, while preserving stdout/stderr/status
 * fields for callers that inspect them.
 */
export function formatHerdrError(args: string[], error: unknown): Error {
  const err = error as { message?: string; status?: number | null; signal?: string | null; stdout?: string; stderr?: string; timedOut?: boolean; cause?: unknown } | null;
  if (err?.timedOut) return error instanceof Error ? error : new Error(String(error));
  const invocation = `herdr ${args.join(' ')}`.trim();
  let formatted: string | null = null;
  if (typeof err?.status === 'number') {
    const detail = oneLineText(err.stderr) || oneLineText(err.stdout) || 'no stderr';
    formatted = `${invocation} exited ${err.status}: ${detail}`;
  } else if (typeof err?.signal === 'string' && err.signal) {
    const detail = oneLineText(err.stderr) || oneLineText(err.stdout);
    formatted = `${invocation} killed by ${err.signal}${detail ? `: ${detail}` : ''}`;
  } else if (err?.cause !== undefined) {
    const reason = err.cause instanceof Error ? err.cause.message : String(err.cause);
    formatted = `${invocation} could not be started: ${oneLineText(reason)}`;
  }
  if (!formatted) return error instanceof Error ? error : new Error(String(error));
  return Object.assign(new Error(formatted), {
    ...(err?.stdout !== undefined ? { stdout: err.stdout } : {}),
    ...(err?.stderr !== undefined ? { stderr: err.stderr } : {}),
    ...(err?.status !== undefined ? { status: err.status } : {}),
    ...(err?.signal !== undefined ? { signal: err.signal } : {}),
    ...(err?.cause !== undefined ? { cause: err.cause } : {}),
  });
}

/** GY-5087: classify a Herdr failure's missing environment piece and its one-line fix, or null. */
export function herdrEnvironmentCause(text: string): { key: string; missing: string; fix: string } | null {
  if (/spawn\s+\S*herdr\s+ENOENT|herdr: command not found|command not found: herdr/.test(text)) {
    return {
      key: 'missing tool herdr',
      missing: 'herdr binary',
      fix: 'Install herdr on the host (or set MAINWORKS_HERDR_BIN in the loop unit) and restart the loop unit',
    };
  }
  const envVar = /\b(HERDR_SOCKET_PATH|XDG_RUNTIME_DIR)\b/.exec(text)?.[1];
  if (envVar) {
    return {
      key: `missing ${envVar}`,
      missing: envVar,
      fix: `Provide ${envVar} in the loop unit environment and restart the loop unit`,
    };
  }
  if (/herdr\.sock|cannot connect to herdr|socket.*(?:ENOENT|ECONNREFUSED|not found|No such file|missing|unset)|(?:ENOENT|ECONNREFUSED|No such file).*socket/i.test(text)) {
    return {
      key: 'herdr socket unavailable',
      missing: 'Herdr socket',
      fix: 'Start the Herdr server and ensure HERDR_SOCKET_PATH or XDG_RUNTIME_DIR is set in the loop unit, then restart the loop unit',
    };
  }
  return null;
}

export async function herdrJson(args: string[], run: ChildRun = defaultChildRun) {
  // A refusal arrives as the JSON body or, from a call that exits non-zero, inside the failure's text.
  const output = await Promise.resolve().then(() => herdrCall(run, args)).catch(error => {
    if (/"code"\s*:\s*"workspace_not_found"/.test([error?.message, error?.stdout, error?.stderr].join('\n'))) workspaceRefused = true;
    throw formatHerdrError(args, error);
  });
  const parsed = JSON.parse(output);
  if (parsed.error) {
    if (parsed.error.code === 'workspace_not_found') workspaceRefused = true;
    throw Object.assign(new Error(`Herdr refused the operation: ${parsed.error.message ?? parsed.error}`), { herdrCode: typeof parsed.error.code === 'string' ? parsed.error.code : undefined });
  }
  return parsed.result ?? parsed;
}
/** GY-5625: Herdr refused a name because another pane already holds it — from the JSON answer or a non-zero exit's text. */
export const herdrNameTaken = (error: unknown) => (error as { herdrCode?: unknown })?.herdrCode === 'agent_name_taken'
  || /\bagent_name_taken\b/.test([(error as any)?.message, (error as any)?.stdout, (error as any)?.stderr].join('\n'));
export async function herdrRun(args: string[], run: ChildRun = defaultChildRun) {
  await Promise.resolve().then(() => herdrCall(run, args)).catch(error => { throw formatHerdrError(args, error); });
}
// Only the Herdr source; session-inventory.ts composes it with headless observations.
export async function listHerdrAgents(run?: ChildRun, scope: string | null = processScope): Promise<HerdrAgent[]> {
  let listed: any;
  try { listed = await herdrJson(['agent', 'list'], run); serverSeen = true; } catch (error) { serverSeen = false; throw error; }
  return (listed.agents ?? []).filter((agent: HerdrAgent) => inHerdrScope(agent, scope));
}
export async function observeHerdrAgents(run?: ChildRun, scope: string | null = processScope) {
  try { return { agents: await listHerdrAgents(run, scope), available: true, reason: null }; }
  catch { return { agents: [] as HerdrAgent[], available: false, reason: 'Herdr session health is unavailable; Mainworks work state remains authoritative' }; }
}

export async function closeHerdrPane(pane: string, run?: ChildRun, timeoutMs = 5_000, scope: string | null = processScope) {
  assertHerdrScope(pane, scope);
  const deadline = Date.now() + timeoutMs;
  const bounded: ChildRun = (command, args, options) => (run ?? defaultChildRun)(command, args, { ...options, timeoutMs: Math.max(1, deadline - Date.now()) });
  await herdrJson(['pane', 'close', pane], bounded);
  while (Date.now() < deadline) {
    const result = await herdrJson(['pane', 'list'], bounded);
    if (!Array.isArray(result.panes)) throw new Error('Herdr did not return a pane inventory after close');
    if (!result.panes.some((candidate: any) => candidate.pane_id === pane)) return;
    await sleep(100);
  }
  throw new Error(`Herdr still reports pane ${pane} after close`);
}

export function createdHerdrTab(result: any) {
  const pane = result?.root_pane?.pane_id ?? result?.pane_id ?? result?.pane?.id ?? result?.tab?.pane_id;
  const tab = result?.tab?.tab_id ?? result?.tab_id ?? result?.root_pane?.tab_id;
  if (typeof pane !== 'string' || !pane.trim()) throw Object.assign(new Error('Herdr did not return a valid new pane'), { herdrTab: typeof tab === 'string' && tab.trim() ? tab : undefined });
  return { pane, tab: typeof tab === 'string' && tab.trim() ? tab : undefined };
}

export async function stopCreatedHerdrTab(pane: string | undefined, tab: string | undefined, run?: ChildRun, timeoutMs = 5_000) {
  if (pane) return closeHerdrPane(pane, run);
  if (!tab) throw new Error('Herdr did not identify the created tab, so cleanup cannot be confirmed');
  assertHerdrScope(tab);
  await herdrJson(['tab', 'close', tab], run);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await herdrJson(['tab', 'list'], run);
    if (!Array.isArray(result.tabs)) throw new Error('Herdr did not return a tab inventory after close');
    if (!result.tabs.some((candidate: any) => candidate.tab_id === tab)) return;
    await sleep(100);
  }
  throw new Error(`Herdr still reports tab ${tab} after close`);
}
/**
 * The herdr arguments of a pane's terminal stream: `takeover` controls the pane even when another stream
 * does, `control` only when none does, `observe` watches. Only a controlling stream sizes the pane: an
 * observer is shown the pane at the width Herdr laid it out at (GY-3313).
 */
export const herdrTerminalArgs = (mode: 'takeover' | 'control' | 'observe', pane: string, cols: string, rows: string) =>
  ['terminal', 'session', mode === 'observe' ? 'observe' : 'control', pane, ...(mode === 'takeover' ? ['--takeover'] : []), '--cols', cols, '--rows', rows];
