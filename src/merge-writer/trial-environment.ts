// Concern: a merge trial's environment — the credential-free child environment and confinement, temporary and checkout roots, the kept base build, and the repository's declared checks.
import { legacyPrefix } from '../../bin/legacy-names.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statfsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readlink, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative, isAbsolute } from 'node:path';
import { removeTree, verifyWorktreeRoot, volatileFilesystem, type FilesystemProbe } from '../install/worktree-root.js';
import { isolatedTestEnvironment } from '../cli/test-isolation.js';
import { readTempOwner, tempOwnerGone, tempOwnerMarker, writeTempOwner } from '../tmp-reclaim.js';
import { keptBuildPlacePrefix, keptPlaceEntry, reclaimTrialCheckouts } from './trial-checkouts.js';
import { bwrapOnPath, credentialMaskWords, hostFilesystemWords, hostProcessLaunchTargets, processLaunchMaskWords } from '../master/confinement.js';
import { socketConfinementWords } from '../master/socket-confinement.js';
import { configHome } from '../install/secrets.js';
import { diskFloorBytes } from './trial-load.js';
import { setting } from '../setting.js';
import { stateDirectory } from '../install/layout.js';
import { mergeGateSchema } from '../model-boundary/delivery-policy.js';
import { configFile, configPath } from '../model/repository-policy.js';
import type { GateCheck } from '../model/delivery-policy.js';

const dropOwned = async (directory: string) => { await rm(directory, { recursive: true, force: true }).catch(() => {}); await rm(tempOwnerMarker(directory), { force: true }).catch(() => {}); };

/**
 * The variables a trial child never sees by name, besides every MAINWORKS_* (or earlier-prefix) and HERDR_* one and
 * every credential-bearing name (`credentialTrialVariable`): the gh/ssh helpers, and the host's
 * temporary-directory overrides (GY-1549: the loop's systemd unit inherits TMPDIR=/var/tmp from
 * environment.d). runTrial sets its own in their place (`trialTemporaryRoot`).
 */
export const withheldTrialVariables = ['GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'GIT_SSH_COMMAND', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'TMPDIR', 'TMP', 'TEMP'] as const;
/**
 * Whether a variable name is credential-bearing and must not reach the trial child (GY-1548): the
 * named helpers above, plus any name carrying a token, secret, password, private key, API key,
 * access key or credential (so AWS_SECRET_ACCESS_KEY, NPM_TOKEN and the like never ride into the
 * child or its diagnostic record when a runner echoes its environment).
 */
export const credentialTrialVariable = (name: string) =>
  (withheldTrialVariables as readonly string[]).includes(name)
  || /(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)/i.test(name);
/**
 * The trial child's environment: the isolated test one, with every credential and Mainworks control removed and git's global configuration off.
 */
export function trialEnvironment(environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const kept = Object.fromEntries(Object.entries(isolatedTestEnvironment(environment)).filter(([name]) => !new RegExp(`^(${legacyPrefix}_|MAINWORKS_|HERDR_|LC_)`).test(name) && name !== 'LANG' && !credentialTrialVariable(name)));
  // Use the running Node installation before host version-manager shims: the trial's empty
  // home intentionally cannot supply the host's mise trust/configuration to those shims.
  // The private image supplies C.UTF-8, not the service manager's host locales.
  // Normalize every inherited category before builds, tests and E2E start.
  return { ...kept, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', PATH: [dirname(process.execPath), kept.PATH].filter(Boolean).join(delimiter), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
}

/**
 * GY-2997: the trial child's home and caches belong to its allocation. The
 * installed Chromium lives in the read-only image, while its profiles use scratch. Preserve
 * explicit host mise resolution for launcher tooling; candidate commands use the
 * private container's toolchain without mounting the host home.
 */
export function trialHomeVariables(home: string, host: NodeJS.ProcessEnv = process.env, installedBrowsers = existsSync('/etc/mainworks-trial')): Record<string, string> {
  const shared: Record<string, string> = {};
  for (const [kind, base, fallback] of [
    ['CONFIG', 'XDG_CONFIG_HOME', '.config'], ['CACHE', 'XDG_CACHE_HOME', '.cache'],
    ['DATA', 'XDG_DATA_HOME', '.local/share'], ['STATE', 'XDG_STATE_HOME', '.local/state'],
  ] as const) {
    const name = `MISE_${kind}_DIR`;
    const directory = host[base] ?? (host.HOME ? join(host.HOME, fallback) : undefined);
    if (host[name] !== undefined) shared[name] = host[name];
    else if (directory) shared[name] = join(directory, 'mise');
  }
  return { ...shared, npm_config_cache: join(home, '.npm'), PLAYWRIGHT_BROWSERS_PATH: installedBrowsers ? '/opt/mainworks-browsers' : join(home, '.cache', 'ms-playwright'), HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state') };
}
/** GY-3269: the operator's gh config directory (GH_CONFIG_DIR, else XDG_CONFIG_HOME/gh, else ~/.config/gh) — the gh login that, under --push-auth gh, is itself the merge writer's credential, and is no trial's to read even when a deploy key is. */
export const ghConfigDirectory = (environment: NodeJS.ProcessEnv = process.env) =>
  environment.GH_CONFIG_DIR || join(environment.XDG_CONFIG_HOME || join(environment.HOME ?? homedir(), '.config'), 'gh');
/** GY-2997: what a trial child must not read by its absolute path: the operator config home (coordinator credentials, the deploy key's default place), the operator's gh config directory (the gh login), the deploy key wherever it is configured, and the loop's runtime directory (its session bus and sockets). */
export const trialHiddenPaths = (credentialFile: string | undefined, environment: NodeJS.ProcessEnv = process.env, uid = process.getuid?.()): string[] =>
  [...new Set([configHome(setting('CONFIG_HOME', environment)), ghConfigDirectory(environment), credentialFile, environment.XDG_RUNTIME_DIR, uid === undefined ? undefined : `/run/user/${uid}`].filter((path): path is string => !!path && isAbsolute(path)))];
/**
 * The bubblewrap words every trial child runs under: a read-only host, private devices and
 * scratch, host launch sockets hidden, credential masks, then only the trial's allocated
 * directories bound writable. The child sees only
 * its own processes and dies with the runner, so a killed trial leaves nothing behind.
 */
export function trialConfinement(hidden: readonly string[], reexposed: readonly (string | null)[], bwrap = bwrapOnPath() ?? 'bwrap', readable: readonly string[] = [], environment: NodeJS.ProcessEnv = process.env): string[] {
  const masks = credentialMaskWords({ configHome: '', extraPaths: hidden, own: [], cli: [] }, []);
  const binds = [...new Set(reexposed.filter((path): path is string => !!path && existsSync(path)).map(path => realpathSync(path)))];
  // Its own PID namespace and a fresh /proc, so no host process's /proc/<pid>/root leads back past the masks.
  const scratch = binds.at(-1);
  if (!scratch) throw new Error('A trial sandbox requires an allocated writable directory');
  // Keep the short allocated temporary path in the child: nested trials and cleanup
  // must refer to their own allocation, including through the namespace aliases.
  return [bwrap, '--die-with-parent', ...hostFilesystemWords(scratch, environment, binds),
    ...masks, ...readable.filter(existsSync).map(path => realpathSync(path)).flatMap(path => ['--ro-bind', path, path]),
    ...binds.flatMap(path => ['--bind', path, path]),
    ...processLaunchMaskWords({ ...hostProcessLaunchTargets(undefined, environment), secretsBus: null }, []), '--',
    ...socketConfinementWords(binds)];
}

export const trialLookupEntries = ['node_modules', '.git', 'package.json'] as const;
export const durableTemporaryRoot = (home = homedir()) => join(home, '.gy', 'tmp');
export const trialTemporaryRoots = (own = tmpdir(), home = homedir()): string[] => [...new Set(['/tmp', own, durableTemporaryRoot(home)])];
export function lookupPoisoned(directory: string, exists: (path: string) => boolean = existsSync): boolean {
  for (let at = directory; ; at = dirname(at)) {
    if (trialLookupEntries.some(entry => exists(join(at, entry)))) return true;
    if (dirname(at) === at) return false;
  }
}
export const trialTemporaryRoot = (sessionDirectory: string, roots: readonly string[] = trialTemporaryRoots(), exists: (path: string) => boolean = existsSync,
  volatile: (path: string) => string | null = volatileFilesystem) =>
  roots.find(root => exists(root) && !volatile(root) && !lookupPoisoned(root, exists)) ?? sessionDirectory;
export function trialTemporaryRootReport(root: string, { roots = trialTemporaryRoots(), exists = existsSync, volatile = volatileFilesystem,
  size = path => { try { const info = statfsSync(path); return Number(info.blocks) * Number(info.bsize); } catch { return null; } } }: {
  roots?: readonly string[]; exists?: (path: string) => boolean; volatile?: (path: string) => string | null; size?: (path: string) => number | null } = {}) {
  const floor = diskFloorBytes({ run: (() => { try { return JSON.parse(readFileSync(join(stateDirectory(root), 'master.json'), 'utf8')).run ?? {}; } catch { return {}; } })() });
  const chosen = trialTemporaryRoot('the trial session directory', roots, exists, volatile);
  const skipped = roots.filter(path => exists(path) && volatile(path)).map(path => `${path} is a ${volatile(path)}, so trials do not use it`);
  const bytes = exists(chosen) ? size(chosen) : null;
  const fits = bytes === null || bytes >= floor;
  return { path: chosen, skipped, status: fits ? 'pass' as const : 'fail' as const,
    ...(fits ? {} : { fix: `${chosen} holds ${(bytes! / 1e9).toFixed(1)} GB in all, under the ${(floor / 1e9).toFixed(1)} GB disk floor, so trials there would wait forever: move ${durableTemporaryRoot()} to a larger durable volume, or lower run.diskFloorGb in .mainworks/master.json` }) };
}
export const trialCheckoutRoots = (home = homedir()): string[] => [join(home, '.gy', 'trials')];
export const trialExcludedRoots = (own = tmpdir(), home = homedir()): string[] => [...new Set(['/tmp', '/var/tmp', own, durableTemporaryRoot(home)])];
const within = (path: string, root: string) => { const to = relative(root, path); return to === '' || !to.startsWith('..') && !isAbsolute(to); };
export async function trialCheckoutRoot(roots: readonly string[], minFreeBytes: number, probe?: FilesystemProbe, excluded: readonly string[] = trialExcludedRoots(),
  reclaim: (root: string) => Promise<string[]> = reclaimTrialCheckouts): Promise<string | null> {
  for (const root of roots) {
    if (excluded.some(temporary => within(root, temporary))) continue;
    try {
      const taking = reclaim(root);
      const choose = async (): Promise<string | null> => {
        await verifyWorktreeRoot(root, { minFreeBytes, ...(probe ? { probe } : {}) });
        await mkdir(root, { recursive: true });
        return lookupPoisoned(root) ? null : root;
      };
      const first = await choose().catch(() => null);
      if (first) return first;
      await taking.catch(() => []);
      const retried = await choose().catch(() => null);
      if (retried) return retried;
    } catch { /* the next root */ }
  }
  return null;
}
export const trialTemporaryPrefix = 'gy-t';
/** GY-3589/GY-3640: commit-keyed kept built tree under the trial worktree root, reused across passes. */
const keptBaseBuildPrefix = 'mainworks-base-build-';
export const keptBuildLimit = 4;
export const keptBaseBuild = (base: string, sha: string) => join(base, `${keptBaseBuildPrefix}${sha.toLowerCase()}`);
export const keptBaseBuildMarker = (directory: string) => `${directory}.built`;
export const keptBaseBuildSha = (name: string): string | null =>
  new RegExp(`^${keptBaseBuildPrefix}([0-9a-f]{40})(?:\\.built|(?:\\.lock|\\.use-[0-9a-f-]+)(?:\\.owner)?)?$`).exec(name)?.[1] ?? null;
const ownerLive = async (directory: string) => { const owner = await readTempOwner(directory).catch(() => null); return !owner || !tempOwnerGone(owner); };
const lockLive = async (entry: string) => existsSync(`${entry}.lock`) && await ownerLive(`${entry}.lock`);
const claimKeptUse = async (entry: string) => {
  const use = `${entry}.use-${randomUUID()}`;
  try { await mkdir(use, { recursive: true }); await writeTempOwner(use); } catch (error) { await dropOwned(use); throw error; }
  return { use, release: () => dropOwned(use) };
};
const takeKeptLock = async (entry: string): Promise<string | null> => {
  const lock = `${entry}.lock`;
  try { await mkdir(lock); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || await ownerLive(lock)) return null;
    await dropOwned(lock);
    try { await mkdir(lock); } catch { return null; }
  }
  await writeTempOwner(lock).catch(() => {});
  return lock;
};
async function keptBuildUses(entry: string, own: string | null = null): Promise<string[]> {
  const live: string[] = [];
  for (const name of await readdir(dirname(entry)).catch(() => [] as string[])) {
    const use = join(dirname(entry), name);
    if (!name.startsWith(`${basename(entry)}.use-`) || name.endsWith('.owner') || use === own) continue;
    if (await ownerLive(use)) live.push(use);
    else await dropOwned(use);
  }
  return live;
}
/** GY-3679: hold commit `sha`'s kept built tree for a preview, or null if not built and idle. */
export async function useKeptBaseBuild(base: string, sha: string): Promise<{ tree: string; release(): Promise<void> } | null> {
  const entry = keptBaseBuild(base, sha);
  if (!existsSync(keptBaseBuildMarker(entry))) return null;
  const held = await claimKeptUse(entry);
  if (!existsSync(keptBaseBuildMarker(entry)) || await lockLive(entry)) { await held.release(); return null; }
  return { tree: await realpath(entry), release: held.release };
}
const keptLockWaiters = new Map<string, Set<() => void>>();
const notifyKeptLock = (entry: string) => { const set = keptLockWaiters.get(entry); if (!set) return; keptLockWaiters.delete(entry); for (const wake of set) wake(); };
const waitKeptLock = (entry: string, signal?: AbortSignal) => new Promise<void>(resolve => {
  const set = keptLockWaiters.get(entry) ?? keptLockWaiters.set(entry, new Set()).get(entry)!, done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); set.delete(done); if (!set.size) keptLockWaiters.delete(entry); resolve(); };
  set.add(done); const timer = setTimeout(done, 500); signal?.addEventListener('abort', done, { once: true });
});
export async function acquireKeptBaseBuild(options: {
  base: string; sha: string; entry: string; needsExclusive: boolean; deadline: number; now: () => number; signal?: AbortSignal;
  nearRoot: () => Promise<string | null>; gitAt: (cwd: string, args: string[], signal?: AbortSignal) => Promise<string>; gitRoot: (args: string[], signal?: AbortSignal) => Promise<string>;
  onTimeout: (detail: string) => Error; onWait?: () => void;
}): Promise<{ tree: string; reused: boolean; releaseLock(): Promise<void>; releaseUse(): Promise<void> } | null> {
  const { base, sha, entry, needsExclusive, deadline, now, signal, nearRoot, gitAt, gitRoot, onTimeout, onWait } = options;
  const takeBack = async (target: string) => {
    await rm(keptBaseBuildMarker(target), { force: true }).catch(() => {});
    const tree = await readlink(target).catch(() => target);
    try { await gitRoot(['worktree', 'remove', '--force', tree]); } catch { /* not registered or gone */ }
    await removeTree(tree === target ? tree : dirname(tree)).catch(() => {});
    if (tree !== target) await rm(keptPlaceEntry(dirname(tree)), { force: true }).catch(() => {});
    await rm(target, { recursive: true, force: true }).catch(() => {});
  };
  const shas = new Set((await readdir(base).catch(() => [] as string[])).flatMap(name => { const found = keptBaseBuildSha(name); return found && found !== sha ? [found] : []; }));
  const idle: { entry: string; usedAt: number }[] = [];
  for (const other of shas) {
    const target = keptBaseBuild(base, other);
    if (await lockLive(target) || (await keptBuildUses(target)).length) continue;
    idle.push({ entry: target, usedAt: await stat(keptBaseBuildMarker(target)).then(found => found.mtimeMs, () => 0) });
  }
  for (const { entry: target } of [...idle.filter(tree => tree.usedAt).sort((a, b) => b.usedAt - a.usedAt).slice(keptBuildLimit), ...idle.filter(tree => !tree.usedAt)]) {
    await takeBack(target);
    await dropOwned(`${target}.lock`);
  }
  let lock: string | null = null, heldUse: { use: string; release: () => Promise<void> } | null = null, reused = false;
  const releaseLock = async () => { if (!lock) return; const held = lock; lock = null; await dropOwned(held); notifyKeptLock(entry); };
  const releaseUse = async () => { if (heldUse) await heldUse.release(); heldUse = null; };
  const ready = async () => {
    if (!existsSync(keptBaseBuildMarker(entry)) || (lock === null && await lockLive(entry))) return false;
    try { return (await gitAt(entry, ['rev-parse', 'HEAD'])).trim().toLowerCase() === sha && (await gitAt(entry, ['status', '--porcelain'])).trim() === ''; }
    catch { return false; }
  };
  try {
    for (;;) {
      if (!needsExclusive && existsSync(keptBaseBuildMarker(entry)) && !await lockLive(entry)) {
        heldUse = await claimKeptUse(entry);
        if (await ready()) { reused = true; break; }
        await releaseUse();
      }
      if ((lock = await takeKeptLock(entry))) {
        if (!needsExclusive && await ready()) { heldUse = await claimKeptUse(entry); await releaseLock(); reused = true; break; }
        if ((await keptBuildUses(entry)).length) { await releaseLock(); return null; }
        heldUse = await claimKeptUse(entry);
        if (await ready()) { if (!needsExclusive) await releaseLock(); reused = true; break; }
        await takeBack(entry);
        const near = await nearRoot();
        if (near) await symlink(join(await mkdtemp(join(near, keptBuildPlacePrefix)), 'checkout'), entry);
        await gitRoot(['worktree', 'add', '--detach', near ? await readlink(entry) : entry, sha], signal);
        break;
      }
      if (now() >= deadline) throw onTimeout(`waited for another pass to build ${sha.slice(0, 12)}`);
      signal?.throwIfAborted();
      onWait?.(); await waitKeptLock(entry, signal);
    }
    const tree = await realpath(entry);
    if (basename(dirname(tree)).startsWith(keptBuildPlacePrefix)) await writeFile(keptPlaceEntry(dirname(tree)), entry).catch(() => {});
    if (reused) { const at = new Date(); await utimes(keptBaseBuildMarker(entry), at, at).catch(() => {}); }
    return { tree, reused, releaseLock, releaseUse };
  } catch (error) { await releaseLock(); await releaseUse(); throw error; }
}
export const trialTemporaryMode = 0o1700;
export const trialTemporaryVariables = (directory: string) => ({ TMPDIR: directory, TMP: directory, TEMP: directory, TURBO_CACHE_DIR: join(directory, 'turbo') });

export const noTestCheckConfigured = 'no test check configured';
export type TrialCheckDeclaration = Pick<GateCheck, 'check' | 'command' | 'paths' | 'selection' | 'services'>;
export type RepositoryTrialCheck = { check: string; argv: string[]; paths?: string[]; selection?: GateCheck['selection']; services?: GateCheck['services'] };
export const checkCommandArgv = (command: string): string[] | null => {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  return parts.length ? parts : null;
};
export function declaredPreMerge(text: string, file: string = configFile): { preMerge: TrialCheckDeclaration[] | null } | { refusal: string } {
  let config: { delivery?: { mergeGate?: { preMerge?: unknown } } };
  try { config = JSON.parse(text); } catch (error) { return { refusal: `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }; }
  const declared = config?.delivery?.mergeGate?.preMerge;
  if (declared === undefined || declared === null) return { preMerge: null };
  const parsed = mergeGateSchema.shape.preMerge.safeParse(declared);
  if (!parsed.success) return { refusal: `${file} delivery.mergeGate.preMerge is invalid: ${parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}` };
  for (const entry of parsed.data) {
    if (!entry.selection) continue;
    if (!checkCommandArgv(entry.selection.command)) return { refusal: `${file} check ${entry.check} declares an empty selection command` };
    try { new RegExp(entry.selection.pattern); } catch { return { refusal: `${file} check ${entry.check} declares selection pattern ${JSON.stringify(entry.selection.pattern)}, which is no regular expression` }; }
  }
  return { preMerge: parsed.data };
}
export function repositoryTrialChecks(input: { preMerge?: readonly TrialCheckDeclaration[] | null; scripts?: Record<string, unknown> | null; manager?: { test: string[]; run: string[] } }): RepositoryTrialCheck[] {
  const fromPolicy = (input.preMerge ?? [])
    .filter(entry => entry.command && !/^(?:build|compile)$/i.test(entry.check))
    .flatMap(entry => {
      const argv = checkCommandArgv(entry.command!);
      return argv ? [{ check: entry.check, argv, ...(entry.paths ? { paths: entry.paths } : {}), ...(entry.selection ? { selection: entry.selection } : {}), ...(entry.services ? { services: entry.services } : {}) }] : [];
    });
  if (fromPolicy.length) return fromPolicy;
  const scripts = input.scripts ?? {}, fallback: RepositoryTrialCheck[] = [];
  const { test, run } = input.manager ?? { test: ['npm', 'test'], run: ['npm', 'run'] };
  if (typeof scripts.test === 'string') fallback.push({ check: 'test', argv: test });
  if (typeof scripts.typecheck === 'string') fallback.push({ check: 'typecheck', argv: [...run, 'typecheck'] });
  if (typeof scripts['test:browser'] === 'string') fallback.push({ check: 'test:browser', argv: [...run, 'test:browser'] });
  return fallback;
}
export function trialTestGateStatus(root: string): { configured: true; via: 'checks'; checks: string[] } | { configured: false; detail: typeof noTestCheckConfigured } {
  let preMerge: TrialCheckDeclaration[] | null = null, scripts: Record<string, unknown> | null = null;
  try { preMerge = (JSON.parse(readFileSync(configPath({ existsSync }, { join }, root), 'utf8')) as { delivery?: { mergeGate?: { preMerge?: TrialCheckDeclaration[] } } }).delivery?.mergeGate?.preMerge ?? null; } catch { /* absent */ }
  try { scripts = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts ?? null; } catch { /* absent */ }
  const checks = repositoryTrialChecks({ preMerge, scripts });
  return checks.length ? { configured: true, via: 'checks', checks: checks.map(entry => entry.check) } : { configured: false, detail: noTestCheckConfigured };
}
