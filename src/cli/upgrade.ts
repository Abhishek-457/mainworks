import { legacyName } from '../../bin/legacy-names.mjs';
// `mainworks upgrade` (GY-1962): one command moves the CLI checkout, the server, the loop and
// executors, and the managed repository's generated files to one dated release, in order.
import { besideWarmImageSend, imageLock, withHostLock } from '../host-lock.js';
import { warmImagesInUse } from '../merge-writer/remote-shards.js';
import { createRequire } from 'node:module';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureBackupRoom, rotateBackups, writeBackupFile } from '../backup.js';
import { Store } from '../store.js';
import { checkoutRelease, compareDateVersions, datedTagGlob, datedVersionPattern, mainworksBaseBranch, mainworksUpstreamUrl, mainworksVerifiedRef, imageRepository, installationRoot, recordCommit, recordedCommit, type Release } from '../release.js';
import { repositoryFromRemote } from '../onboarding.js';
import { installDatabaseUrl } from '../install/database-url.js';
export { installDatabaseUrl } from '../install/database-url.js';
import { installDirectory, readInstallRecord, type InstallRecord } from '../install/secrets.js';
import { installIdFor } from '../install/types.js';
import { loopUnitDirectory, loopUnitOf, refreshLoginHomeService, repointDeployUnit, testSuiteHomeGuard, type LoopSupervisorHost } from '../install/loop-unit.js';
import { redeployArguments } from '../install/index.js';
import { defaultChildRun, type ChildRun } from '../child-runner.js';
import { deployRecordPath, deployRestartTimeoutMs, releaseHandover, watchMain, type DeployWatchPorts, type StoppedPlanePorts } from '../deploy-watch.js';
import { checkServedApp } from '../app-feature-check.js';
import { installCommand, readServeRecord, serveBaselineCheckoutPath, serveCheckoutPath, servedApplication, serveEnvironment, serveRecordPath, watchServe, type ServeDeclaration, type ServePorts } from '../serve-app.js';
import { migrateHerdr } from '../herdr-migration.js';
import { loadMasterConfig } from '../master/config.js';
import { cliReleasePath, activeCliRoot, ensureDeployCheckout, prepareCliRelease, publishCliRelease, writeUserLauncher } from '../install/cli-release.js';
import { knownGoodState, pinKnownGood } from '../master/known-good.js';
import { heavyJobsDirectory, joinHostHeavyBudget, liveSlots, withHeavyJob, type SlotOwner } from '../master/verification-slots.js';
import { readReviewLedger } from '../reviewer.js';
import { readProducerLedger } from '../producer.js';
import { hasRunningWorker } from '../headless-session.js';
import { pullLine, readImagePulls } from '../install/image-pulls.js';
import { setting } from '../setting.js';
import { stateDirectory } from '../install/layout.js';
import { unitLauncherCheckout } from '../loop-code.js';
import { cliCommit } from '../protocol-version.js';
import { processStartTicks } from '../tmp-reclaim.js';
import { gateLimitMs } from '../batch-gate.js';
import { smokeProof } from '../model/proof.js';
import { readConfig } from '../model/repository-policy.js';
import { runMergeTrial, trialFailureReason } from '../merge-writer/executor.js';
import { trialHiddenPaths } from '../merge-writer/trial-environment.js';
import { defaultWorktreeRoot } from '../install/worktree-root.js';
import { pointServeAtSocket } from '../tailnet.js';

export type UpgradeStepId = 'checks' | 'checkout' | 'npm-ci' | 'backup' | 'redeploy' | 'restart' | 'refresh' | 'health';
export interface UpgradeStep { id: UpgradeStepId; title: string; command: string }
export interface UpgradeTarget { version: string; revision: string; schema: number | null }
export interface UpgradeInputs {
  cliRoot: string; repoRoot: string; current: Release; target: UpgradeTarget;
  databaseSchema: number | null;
  install: InstallRecord | null; url: string | null; backupFile: string;
  cliChanges: string[];
  image?: string;
  databaseUrl?: string | null;
  /** The owner's reason to deploy without the build and smoke checks (`--skip-checks REASON`). */
  skipChecks?: string;
  /** The install's serve socket, which the tailnet mapping is pointed at after the health step (GY-5349). */
  serveSocket?: string | null;
}
export interface UpgradePlan {
  from: Release; to: UpgradeTarget; databaseSchema: number | null; steps: UpgradeStep[]; rollback: string; cliChanges: string[];
  rollforward: string | null;
}
export interface UpgradeEffects {
  record(entry: { previous: Release; target: UpgradeTarget; rollback: string }): Promise<void>;
  run(step: UpgradeStep): Promise<void>;
}
export type UpgradeResult = { ok: true; steps: UpgradeStepId[] } | { ok: false; steps: UpgradeStepId[]; failed: UpgradeStepId; error: string; rollback: string };
type GitRun = (...args: string[]) => Promise<string>;
type HealthResponse = Pick<Response, 'ok' | 'status' | 'json'>;

const shellWord = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
const cli = (root: string, ...args: string[]) => ['node', JSON.stringify(join(root, 'bin/mainworks.mjs')), ...args.map(shellWord)].join(' ');
const migratedFrom: UpgradeStepId[] = ['redeploy', 'restart', 'refresh', 'health'];
const serveInstallTimeoutMs = 1_800_000;

// Shared git runners (sync for local reads, async ChildRun for watch/serve ports) and serialized fetch.
const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(run.stderr || run.stdout).trim()}`);
  return run.stdout.trim();
};
const gitRunner = (run: ChildRun, cwd: string, timeoutMs?: number): GitRun =>
  async (...args) => String(await (timeoutMs ? run('git', ['-C', cwd, ...args], { timeoutMs }) : run('git', ['-C', cwd, ...args]))).trim();
let fetching: Promise<unknown> = Promise.resolve();
const oneFetchAtATime = <T>(fetch: () => Promise<T>) => {
  const next = fetching.then(fetch, fetch); fetching = next.catch(() => {}); return next;
};
const fetchBranch = (gitRun: GitRun, branch: string) => async () => {
  await oneFetchAtATime(() => gitRun('fetch', '--quiet', 'origin', branch));
  return gitRun('rev-parse', `refs/remotes/origin/${branch}`);
};

// Shared health fetch and verdict checks for upgrade, deploy watch, and stopped-plane recovery.
const fetchHealth = (url: string, timeoutMs = 10_000, headers?: Record<string, string>) =>
  fetch(url, { ...(headers ? { headers } : {}), signal: AbortSignal.timeout(timeoutMs) });

async function checkHealthOk(response: HealthResponse, strict = false) {
  if (!response.ok) throw new Error(`/healthz answered HTTP ${response.status}`);
  const body = (strict ? await response.json() : await response.json().catch(() => null)) as { ok?: unknown; healthy?: unknown; version?: unknown; commit?: unknown; causes?: unknown } | null;
  if (body?.ok !== true || (strict && body.healthy !== true))
    throw new Error(`/healthz reports the server unhealthy${strict && Array.isArray(body?.causes) && body.causes.length ? `: ${body.causes.join('; ')}` : ''}`);
  return body;
}

async function withStore<T>(databaseUrl: string, fn: (store: Store) => Promise<T>): Promise<T> {
  const store = new Store(databaseUrl);
  try { return await fn(store); } finally { await store.close(); }
}

/** The command that returns to `previous`: the same upgrade towards its release, or its commit when it had none. */
export const rollbackCommand = (previous: Release, cliRoot: string) => previous.released
  ? `mainworks upgrade --to ${shellWord(previous.version)}`
  : `git -C ${JSON.stringify(cliRoot)} checkout --detach ${shellWord(previous.revision)} && npm ci --prefix ${JSON.stringify(cliRoot)}, then redeploy the image the server ran before`;

/** The ordered steps from the current release to the target, acting on nothing. */
export function upgradePlan(inputs: UpgradeInputs): UpgradePlan {
  const { cliRoot, target, databaseSchema } = inputs;
  if (target.schema !== null && databaseSchema !== null && target.schema < databaseSchema)
    throw new Error(`Refusing ${target.version}: its schema generation ${target.schema} is older than the database's (${databaseSchema}); that release would refuse this database. Upgrade to a release at generation ${databaseSchema} or newer`);
  const image = inputs.image ?? (datedVersionPattern.test(target.version) ? `${imageRepository}:${target.version}` : `mainworks-local:${target.revision.slice(0, 12)}`);
  const install = inputs.install && redeployArguments(inputs.install, image, inputs.cliRoot);
  const redeploy = install ? `${cli(cliRoot, 'install', ...install.slice(0, -1), '--plan')} && ${cli(cliRoot, 'install', ...install)}` : `no install record for this repository: redeploy ${shellWord(image)} by hand`;
  const url = inputs.url ? ['--url', inputs.url] : [];
  const steps: UpgradeStep[] = [
    inputs.skipChecks
      ? { id: 'checks', title: `Skipped by the owner: ${inputs.skipChecks}`, command: `--skip-checks ${shellWord(inputs.skipChecks)}` }
      : { id: 'checks', title: `Build ${target.revision.slice(0, 12)} and run ${smokeProof} on it, as the batch gate does, before anything changes`, command: `merge trial of ${target.revision.slice(0, 12)} with ${smokeProof}` },
    { id: 'backup', title: `Back up the database at generation ${databaseSchema ?? 'unknown'} (DATABASE_URL) with the running release, before anything changes`, command: `mainworks db backup ${shellWord(inputs.backupFile)}` },
    { id: 'checkout', title: `Check out ${target.version} (${target.revision.slice(0, 12)}) detached in the CLI checkout`, command: `git -C ${JSON.stringify(cliRoot)} checkout --detach ${shellWord(target.revision)}` },
    { id: 'npm-ci', title: 'Install the dependencies the target\'s lockfile names', command: `npm ci --prefix ${JSON.stringify(cliRoot)}` },
    { id: 'redeploy', title: `Redeploy the server at ${image} through the install adapter`, command: redeploy },
    { id: 'restart', title: 'Restart the master loop on the target code', command: cli(cliRoot, 'master', 'restart') },
    { id: 'refresh', title: 'Refresh the generated workflows and the AGENTS.md managed block', command: `${cli(cliRoot, 'init', '--scan', ...url)} && ${cli(cliRoot, 'init', '--scan', '--apply', ...url)}` },
    { id: 'health', title: `Check that /healthz answers healthy at ${target.version}`, command: `GET ${inputs.url ?? 'MAINWORKS_URL'}/healthz` },
  ];
  const migrates = target.schema !== null && databaseSchema !== null && target.schema > databaseSchema;
  const currentSchema = databaseSchema !== null ? revisionSchema(cliRoot, inputs.current.revision) : null;
  const behind = currentSchema !== null && databaseSchema !== null && databaseSchema < currentSchema;
  const databaseRelease = behind ? releaseAtSchema(cliRoot, inputs.current.revision, databaseSchema) : null;
  const previous = behind && databaseRelease ? databaseRelease : inputs.current;
  const restoreRelease = behind ? (databaseRelease?.version ?? `a release at schema generation ${databaseSchema}`) : inputs.current.version;
  return { from: inputs.current, to: target, databaseSchema, steps, rollback: rollbackCommand(previous, cliRoot), cliChanges: inputs.cliChanges,
    rollforward: migrates ? `the server migrates the database from generation ${databaseSchema} to ${target.schema} when it redeploys, and ${restoreRelease} refuses it after that: fix the failing step and rerun mainworks upgrade --to ${shellWord(target.version)}, or restore ${shellWord(inputs.backupFile)} with mainworks db restore into an empty database migrated by ${restoreRelease} before rolling back` : null };
}

/** Build the target and run the shared smoke case on it through the merge trial the batch gate runs; throws one line naming the failing step. */
export async function checkTarget(cliRoot: string, revision: string, trial: typeof runMergeTrial = runMergeTrial) {
  const run = await trial({ root: cliRoot, base: defaultWorktreeRoot(cliRoot, 'mainworks-upgrade'), mergeSha: revision, changedFiles: [], timeoutMs: gateLimitMs, key: 'upgrade',
    retries: 0, attribute: false, reproduce: false, secretScan: false, hidden: trialHiddenPaths(undefined), remote: { hosts: [] }, proofs: [], e2eProofs: [smokeProof], proofFiles: [] });
  const smoke = run.e2e?.find(entry => entry.proof === smokeProof);
  const reason = trialFailureReason({ run }) ?? (smoke?.executed && !smoke.failed ? null : `${smokeProof} did not run`);
  if (reason) throw new Error(`${reason.split('\n')[0]} on ${revision.slice(0, 12)}`);
}

/** The owner's `--skip-checks REASON`, or undefined without the flag; a flag with no reason is refused. */
export function skipChecksReason(flags: readonly string[]): string | undefined {
  const index = flags.indexOf('--skip-checks');
  if (index < 0) return undefined;
  const reason = flags[index + 1]?.trim();
  if (!reason || reason.startsWith('--')) throw new Error('upgrade --skip-checks needs the owner\'s reason, e.g. --skip-checks "gate runner stuck"; nothing was changed');
  return reason;
}

/** The one-line failure the command prints: nothing to roll back when no step after the checks ran. */
export const upgradeFailure = (result: Extract<UpgradeResult, { ok: false }>) =>
  result.steps.some(id => id !== 'checks') ? `upgrade stopped at ${result.failed}: ${result.error}\nrollback: ${result.rollback}` : `upgrade stopped at ${result.failed}: ${result.error}; nothing was changed`;

/** Run the plan's steps in order, stopping at the first that fails with its name and the rollback command. */
export async function runUpgrade(plan: UpgradePlan, effects: UpgradeEffects): Promise<UpgradeResult> {
  if (plan.databaseSchema === null) throw new Error('Refusing to upgrade: the database\'s schema generation could not be read (set DATABASE_URL or MAINWORKS_URL), so a downgrade across a generation cannot be ruled out');
  if (plan.cliChanges.length) throw new Error(`Refusing to upgrade: the CLI checkout has modified tracked files (${plan.cliChanges.join(', ')}), which checkout would carry into the target release; commit or discard them first. Nothing was changed`);
  await effects.record({ previous: plan.from, target: plan.to, rollback: plan.rollback });
  const done: UpgradeStepId[] = [];
  for (const step of plan.steps) {
    try { await effects.run(step); } catch (error: any) {
      return { ok: false, steps: done, failed: step.id, error: String(error?.message ?? error), rollback: plan.rollforward && migratedFrom.includes(step.id) ? plan.rollforward : plan.rollback };
    }
    done.push(step.id);
  }
  return { ok: true, steps: done };
}

/** Tracked files with uncommitted changes in the CLI checkout. */
export const cliChangesOf = (cliRoot: string) => git(cliRoot, 'diff', '--name-only', 'HEAD').split('\n').filter(Boolean);

/** The schema generation a revision's code expects, read from its lineage source; null when it names none. */
export function schemaAt(source: string): number | null {
  const lineage = /schemaGenerations:[^=]*=\s*\[([\s\S]*?)\];/.exec(source);
  if (lineage) return (lineage[1].match(/null|'sha256:[0-9a-f]+'/g) ?? []).length - 1;
  const fixed = /export const schemaVersion\s*=\s*(\d+)/.exec(source);
  return fixed ? Number(fixed[1]) : null;
}

function revisionSchema(cliRoot: string, revision: string): number | null {
  for (const file of ['src/store/schema-lineage.ts', 'src/release.ts']) {
    try { return schemaAt(git(cliRoot, 'show', `${revision}:${file}`)); } catch { /* older layout may omit file */ }
  }
  return null;
}

function releaseAtSchema(cliRoot: string, fromRevision: string, generation: number): Release | null {
  let commits: string[];
  try { commits = git(cliRoot, 'log', '--first-parent', '--format=%H', fromRevision, '--', 'src/store/schema-lineage.ts', 'src/release.ts').split('\n').filter(Boolean); }
  catch { return null; }
  for (const commit of commits) {
    let parent: string;
    try { parent = git(cliRoot, 'rev-parse', '--verify', '--quiet', `${commit}^`); } catch { continue; }
    if (revisionSchema(cliRoot, parent) !== generation) continue;
    const { version, revision } = releaseOfCommit(cliRoot, parent);
    return { version, revision, released: datedVersionPattern.test(version) };
  }
  return null;
}

/** The dated release `--to` names, or without one Mainworks's fetched origin/main tip, from the CLI checkout's refs. */
export function resolveTarget(cliRoot: string, to?: string): UpgradeTarget {
  if (to !== undefined && !datedVersionPattern.test(to)) throw new Error('Use upgrade --to VERSION (a dated release such as 2026.10.17), or no --to for Mainworks\'s main');
  const ref = to === undefined ? `refs/remotes/origin/${mainworksBaseBranch}` : `refs/tags/${to}`;
  let revision: string;
  try { revision = git(cliRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`); }
  catch { throw new Error(`The CLI checkout has no ${ref}; run git -C ${JSON.stringify(cliRoot)} fetch --tags origin ${mainworksBaseBranch} (upgrade without --plan fetches it)`); }
  return { version: to ?? releaseOfCommit(cliRoot, revision).version, revision, schema: revisionSchema(cliRoot, revision) };
}

async function databaseSchemaOf(url: string | null): Promise<number | null> {
  if (process.env.DATABASE_URL) return withStore(process.env.DATABASE_URL, store => store.schema());
  if (!url) return null;
  try { const body = await (await fetchHealth(`${url}/healthz`, 5_000, { connection: 'close' })).json() as { schema?: unknown }; return typeof body.schema === 'number' ? body.schema : null; }
  catch { return null; }
}

const releaseOfCommit = (cliRoot: string, commit: string): { version: string; revision: string } => {
  let tags = '';
  try { tags = git(cliRoot, 'tag', '-l', datedTagGlob, '--points-at', commit); } catch {}
  const version = tags.split('\n').filter(tag => datedVersionPattern.test(tag)).sort(compareDateVersions).at(-1);
  return { version: version ?? `unreleased ${commit.slice(0, 12)}`, revision: commit };
};

/** The commit of the CLI the install's loop unit ExecStart runs; undefined when no loop unit is installed, null when its commit cannot be determined. */
export async function loopUnitCliCommit(repoRoot: string, host: LoopSupervisorHost = {}): Promise<string | null | undefined> {
  const unitDirectory = loopUnitDirectory(host);
  try { testSuiteHomeGuard(unitDirectory); } catch { return undefined; }
  const home = host.home ?? ((host.env ?? process.env).HOME?.trim() || homedir());
  const unitPath = join(unitDirectory, loopUnitOf(repoRoot, unitDirectory, home));
  let text: string;
  try { text = await readFile(unitPath, 'utf8'); } catch (error: any) { if (error?.code === 'ENOENT') return undefined; throw error; }
  const checkout = unitLauncherCheckout(text, home);
  if (!checkout) return null;
  const active = activeCliRoot(checkout);
  return (cliCommit(active) ?? recordedCommit(active))?.toLowerCase() ?? null;
}

/** The real effect of each step. */
export function liveEffects(inputs: UpgradeInputs, recordFile: string, fetchHealthFn: (url: string) => Promise<HealthResponse> = url => fetchHealth(url), options: { host?: LoopSupervisorHost; trial?: typeof runMergeTrial; statfs?: Parameters<typeof ensureBackupRoom>[2] } = {}): UpgradeEffects {
  const shell = (command: string, cwd: string) => {
    const run = spawnSync(command, { cwd, shell: true, stdio: 'inherit' });
    if (run.status !== 0) throw new Error(`\`${command}\` exited ${run.status ?? run.signal}`);
  };
  return {
    async record(entry) { await mkdir(resolve(recordFile, '..'), { recursive: true }); await writeFile(recordFile, `${JSON.stringify({ at: new Date().toISOString(), ...entry }, null, 2)}\n`); },
    async run(step) {
      if (step.id === 'checks') { if (!inputs.skipChecks) await checkTarget(inputs.cliRoot, inputs.target.revision, options.trial); }
      else if (step.id === 'backup') {
        const databaseUrl = inputs.databaseUrl === undefined ? process.env.DATABASE_URL : inputs.databaseUrl;
        if (!databaseUrl) throw new Error('Set DATABASE_URL to the Mainworks database so the upgrade can back it up before the server migrates it');
        await withStore(databaseUrl, store => ensureBackupRoom(store.pool, inputs.backupFile, options.statfs));
        await mkdir(resolve(inputs.backupFile, '..'), { recursive: true });
        const launcher = join(installationRoot, 'bin', 'mainworks.mjs');
        const argv = existsSync(launcher) && existsSync(join(installationRoot, 'dist', 'cli.mjs'))
          ? [launcher, 'db', 'backup', inputs.backupFile]
          : ['--import', createRequire(join(installationRoot, 'package.json')).resolve('tsx'), join(installationRoot, 'src', 'cli.ts'), 'db', 'backup', inputs.backupFile];
        const run = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(done =>
          execFile(process.execPath, argv, { cwd: installationRoot, encoding: 'utf8', maxBuffer: 64_000_000, env: { ...process.env, DATABASE_URL: databaseUrl } },
            (error, stdout, stderr) => done({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, signal: (error as NodeJS.ErrnoException & { signal?: NodeJS.Signals } | null)?.signal ?? null, stdout: String(stdout), stderr: String(stderr) })));
        if (run.status !== 0) throw new Error((run.stderr || run.stdout).trim().split('\n').at(-1) || `the backup exited ${run.status ?? run.signal}`);
        await rotateBackups(inputs.backupFile);
      } else if (step.id === 'health') {
        if (!inputs.url) throw new Error('Set MAINWORKS_URL so the upgrade can read /healthz');
        await healthVerdict(await fetchHealthFn(`${inputs.url}/healthz?strict`), inputs.target.version, await loopUnitCliCommit(inputs.repoRoot, options.host));
        if (inputs.serveSocket && existsSync(inputs.serveSocket)) {
          const line = await pointServeAtSocket(new URL(inputs.url).port || '80', inputs.serveSocket);
          if (line) console.log(line);
        }
      } else if (step.id === 'redeploy' && !inputs.install) throw new Error(step.command);
      else shell(step.command, step.id === 'checkout' || step.id === 'npm-ci' ? inputs.cliRoot : inputs.repoRoot);
      if (step.id === 'checkout') recordCommit(inputs.cliRoot, git(inputs.cliRoot, 'rev-parse', 'HEAD'));
    },
  };
}

/** The health step passes only on a successful answer whose verdict is healthy at the target version (and matching loop CLI commit when installed). */
export async function healthVerdict(response: HealthResponse, version: string, loopCliCommit?: string | null) {
  const body = await checkHealthOk(response, true);
  if (body.version !== version) throw new Error(`/healthz reports ${String(body.version)}, not ${version}`);
  const serverCommit = typeof body.commit === 'string' && /^[0-9a-f]{40}$/i.test(body.commit) ? body.commit.toLowerCase() : null;
  if (loopCliCommit !== undefined && serverCommit && loopCliCommit !== serverCommit)
    throw new Error(`the loop unit runs CLI commit ${loopCliCommit ? loopCliCommit.slice(0, 12) : 'unknown'}, not the server's ${serverCommit.slice(0, 12)}`);
}

/** The git half of the deploy unit's ports: fetch Mainworks's main, read HEAD, check a commit out detached. */
export function gitWatchPorts(cliRoot: string, run: ChildRun): Pick<DeployWatchPorts, 'fetch' | 'head' | 'checkout' | 'contains'> {
  const gitRun = gitRunner(run, cliRoot);
  return {
    fetch: fetchBranch(gitRun, mainworksBaseBranch),
    head: () => gitRun('rev-parse', 'HEAD'),
    contains: (ancestor, commit) => gitRun('merge-base', '--is-ancestor', ancestor, commit).then(() => true, () => false),
    checkout: async commit => { await gitRun('checkout', '--detach', '--quiet', commit); recordCommit(cliRoot, commit); },
  };
}

/** The latest batch-gate-verified Mainworks commit from canonical upstream, or null when it resolves to no commit. */
export async function fetchVerifiedRef(gitRun: GitRun, url: string = mainworksUpstreamUrl): Promise<string | null> {
  await gitRun('fetch', '--quiet', '--no-tags', '--force', url, `${mainworksVerifiedRef}:${mainworksVerifiedRef}`);
  const sha = (await gitRun('rev-parse', '--verify', mainworksVerifiedRef)).trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** Poll /healthz?strict until it answers healthy at the deployed commit's release stamp, or attempts run out. */
export const deployHealth = (cliRoot: string, url: string, attempts = 36, pauseMs = 5_000) => async (commit: string) => {
  const { version } = releaseOfCommit(cliRoot, commit);
  for (let attempt = 1; ; attempt++) {
    try { return await healthVerdict(await fetchHealth(`${url}/healthz?strict`), version); }
    catch (error) { if (attempt >= attempts) throw error; await new Promise(done => setTimeout(done, pauseMs)); }
  }
};

// Shared serve-lifecycle helpers: process start identity, process-group stop, socket-owner check.
const startedAt = (pid: number): string | null => { const ticks = processStartTicks(pid); return ticks === null ? null : String(ticks); };

async function stopTrackedServe(tracked: { pid?: number | null; started?: string | null }) {
  if (!tracked.pid || (existsSync('/proc') && startedAt(tracked.pid) !== (tracked.started ?? null))) return;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try { process.kill(-tracked.pid, signal); } catch { /* already gone */ }
    for (let wait = 0; wait < 20; wait++) {
      try { process.kill(-tracked.pid, 0); } catch { return; }
      await new Promise(accept => setTimeout(accept, 100));
    }
  }
}

/** Whether `port` is held by the tracked serve's process group (null off Linux or without a tracked pid). */
const answersFromRestart = (port: number, tracked: { pid?: number | null }): boolean | null => {
  if (!tracked.pid || !existsSync('/proc')) return null;
  const inodes = new Set<string>();
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let lines: string[] = [];
    try { lines = readFileSync(table, 'utf8').split('\n'); } catch { continue; }
    for (const line of lines.slice(1)) {
      const field = line.trim().split(/\s+/);
      if (field[3] === '0A' && Number.parseInt(field[1]?.split(':')[1] ?? '', 16) === port && field[9]) inodes.add(field[9]);
    }
  }
  if (!inodes.size) return false;
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string, fds: string[];
    try { stat = readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
    if (stat.slice(stat.lastIndexOf(')') + 1).trim().split(' ')[2] !== String(tracked.pid)) continue;
    try { fds = readdirSync(`/proc/${name}/fd`); } catch { continue; }
    for (const fd of fds) {
      let link: string;
      try { link = readlinkSync(`/proc/${name}/fd/${fd}`); } catch { continue; }
      const socket = link.match(/^socket:\[(\d+)\]$/)?.[1];
      if (socket && inodes.has(socket)) return true;
    }
  }
  return false;
};

/** The ports the deploy unit's serve pass runs against the managed repository's main. */
export function managedServePorts(input: { root: string; baseBranch: string; run: ChildRun }): ServePorts {
  const checkout = serveCheckoutPath(input.root), baselineCheckout = serveBaselineCheckoutPath(input.root);
  const ref = `refs/remotes/origin/${input.baseBranch}`;
  const gitIn = (at: string) => gitRunner(input.run, at, 120_000);
  const rootGit = gitIn(input.root);
  const checkoutWorktree = async (at: string, commit: string) => {
    if (existsSync(join(at, '.git'))) { await gitIn(at)('checkout', '--detach', '--quiet', commit); return; }
    await mkdir(resolve(at, '..'), { recursive: true });
    await rootGit('worktree', 'add', '--detach', '--quiet', at, commit);
  };
  const environment = (at: string) => serveEnvironment(at, async (command, args) => String(await input.run(command, args, { cwd: at, timeoutMs: serveInstallTimeoutMs })));
  const installIn = async (at: string) => {
    const [command, ...args] = installCommand(at) ?? [];
    if (command) await input.run(command, args, { cwd: at, timeoutMs: serveInstallTimeoutMs, env: await environment(at) });
  };
  const buildIn = async (at: string, application: ServeDeclaration) => {
    if (application.build) await input.run('sh', ['-c', application.build], { cwd: join(at, application.directory), timeoutMs: serveInstallTimeoutMs, env: await environment(at) });
  };
  const serveAt = async (at: string, tracked: { pid?: number | null; started?: string | null } | undefined, application: ServeDeclaration, port: number) => {
    await stopTrackedServe(tracked ?? {});
    const child = spawn('sh', ['-c', application.start], { cwd: join(at, application.directory), env: { ...await environment(at), PORT: String(port) }, detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return { pid: child.pid ?? null, started: child.pid ? startedAt(child.pid) : null };
  };
  return {
    fetch: fetchBranch(rootGit, input.baseBranch),
    declaration: async () => { const shown = await readConfig(file => rootGit('show', `${ref}:${file}`)).catch(() => null); return shown === null ? null : servedApplication(shown); },
    checkout: commit => checkoutWorktree(checkout, commit),
    install: () => withHeavyJob('serve install', () => installIn(checkout), { step: 'serve install' }),
    build: application => withHeavyJob('serve build', () => buildIn(checkout, application), { step: 'serve build' }),
    restart: (application, port) => serveAt(checkout, readServeRecord(serveRecordPath(input.root)) ?? undefined, application, port),
    answersFromRestart,
    baseline: async (commit, application, port) => {
      await checkoutWorktree(baselineCheckout, commit);
      await installIn(baselineCheckout);
      await withHeavyJob('serve baseline build', () => buildIn(baselineCheckout, application), { step: 'serve baseline build' });
      return serveAt(baselineCheckout, readServeRecord(serveRecordPath(input.root))?.baseline ?? undefined, application, port);
    },
    check: (url, baselineUrl) => checkServedApp(checkout, url, setting('TOKEN') ?? '', baselineUrl ?? undefined),
  };
}

/** The repository the deploy watch serves (origin's raw owner/name), or null when none. */
export const servedRepository = (cliRoot: string): string | null => {
  try { return repositoryFromRemote(git(cliRoot, 'config', '--get', 'remote.origin.url')); } catch { return null; }
};

/**
 * Removes unused per-commit `mainworks-local:<sha12>` images under the host's image lock. With the repository `root`,
 * GY-5162: also stopped trial containers, leftover warm-check images and warm images of commits older than the served
 * one (`keep[0]`); a running trial's warm image, the served commit's, newer ones and other repositories' stay.
 */
export async function pruneImages(run: ChildRun, keep: string[], log: (line: string) => void = line => console.error(line), root?: string) {
  await pruneLocalImages(run, keep, log);
  if (root && keep[0]) await pruneSupersededWarmImages(run, root, keep[0], log);
}

function pruneSupersededWarmImages(run: ChildRun, root: string, served: string, log: (line: string) => void) {
  // Without `beside`: no warm image send runs while its image may go; a warm build holds this lock, so no warm-check is in flight.
  return withHostLock(imageLock, async () => {
    const failed = (what: string) => (error: unknown) => { log(`[mainworks-deploy] ${what}: ${error instanceof Error ? error.message : String(error)}`); return ''; };
    const lines = async (args: string[]) => String(await Promise.resolve(run('docker', args, { timeoutMs: 60_000 })).catch(failed(`docker ${args.slice(0, 3).join(' ')} failed`))).split('\n').map(line => line.trim()).filter(Boolean);
    for (const name of await lines(['ps', '--all', '--filter', 'name=^mainworks-trial-', '--filter', 'status=exited', '--filter', 'status=dead', '--format', '{{.Names}}'])) {
      await Promise.resolve(run('docker', ['rm', '--volumes', name], { timeoutMs: 60_000 })).catch(failed(`could not remove container ${name}`));
    }
    for (const tag of await lines(['image', 'ls', 'mainworks-warm-check', '--format', '{{.Tag}}'])) {
      if (tag !== '<none>') await Promise.resolve(run('docker', ['image', 'rm', `mainworks-warm-check:${tag}`], { timeoutMs: 60_000 })).catch(failed(`could not remove mainworks-warm-check:${tag}`));
    }
    const inUse = await warmImagesInUse();
    for (const tag of await lines(['image', 'ls', 'mainworks-warm', '--format', '{{.Tag}}'])) {
      const commit = /^[0-9a-f]{12}-(?:[0-9a-f]{12}|none)-([0-9a-f]{12})$/.exec(tag)?.[1];
      if (!commit || served.startsWith(commit) || inUse.has(`mainworks-warm:${tag}`)) continue;
      const older = await Promise.resolve(run('git', ['-C', root, 'merge-base', '--is-ancestor', commit, served], { timeoutMs: 20_000 })).then(() => true, () => false);
      if (older) await Promise.resolve(run('docker', ['image', 'rm', `mainworks-warm:${tag}`], { timeoutMs: 60_000 })).catch(failed(`could not remove mainworks-warm:${tag}`));
    }
  }, { holder: 'the post-deploy warm image cleanup', onWait: holder => log(`[mainworks-deploy] waiting for image lock${holder ? ` (${holder})` : ''}`) });
}

function pruneLocalImages(run: ChildRun, keep: string[], log: (line: string) => void) {
  return withHostLock(imageLock, async () => {
    const kept = new Set(keep.map(sha => sha.slice(0, 12)));
    const failed = (what: string) => (error: unknown) => log(`[mainworks-deploy] ${what}: ${error instanceof Error ? error.message : String(error)}`);
    const tags = await Promise.resolve(run('docker', ['image', 'ls', 'mainworks-local', '--format', '{{.Tag}}'])).then(String, failed('could not list the per-commit images'));
    for (const tag of (tags ?? '').split('\n').map(line => line.trim())) {
      const sha = /^(?:previous-)?([0-9a-f]{12})$/.exec(tag)?.[1];
      if (sha && !kept.has(sha)) await Promise.resolve(run('docker', ['image', 'rm', `mainworks-local:${tag}`])).catch(failed(`could not remove mainworks-local:${tag}`));
    }
  }, { onWait: holder => log(`[mainworks-deploy] waiting for image lock${holder ? ` (${holder})` : ''}`), beside: besideWarmImageSend });
}

/** The compose stack's stopped-plane recovery ports: /healthz probe, `docker compose up -d`, and down+up recreate. */
export function stoppedPlanePorts(url: string, composeDirectory: string, run: ChildRun): StoppedPlanePorts {
  const compose = async (args: string[], timeoutMs = 300_000) => String(await run('docker', ['compose', ...args], { cwd: composeDirectory, timeoutMs }));
  return {
    health: async () => { await checkHealthOk(await fetchHealth(`${url.replace(/\/+$/, '')}/healthz`)); },
    up: async () => (await compose(['up', '-d'])).trim(),
    recreate: async () => `${await compose(['down'])}${await compose(['up', '-d'])}`.trim(),
  };
}

/** What is in flight on this install (review, merge trial, acceptance run, or builder), or null when idle. */
export async function installInFlight(root: string, repository: string, slots: string = heavyJobsDirectory()): Promise<string | null> {
  if ((await readReviewLedger(root)).reviews.some(record => record.state === 'pending')) return 'a review is running';
  const own = (project: string | undefined) => project?.toLowerCase() === repository.toLowerCase();
  if ((await liveSlots(slots)).some(({ owner }) => owner && own(owner.project) && /^(?:merge trial|test merge) /.test(owner.label))) return 'a merge trial is running';
  if ((await readProducerLedger(root)).producers.some(record => record.state === 'pending')) return 'an acceptance run is running';
  if (hasRunningWorker(root)) return 'a builder is running';
  return null;
}

/**
 * Work a restart of the loop or control plane would kill on this install: a review being launched (a product review's build and
 * screenshots), a trial, or a verification. The batch gate resumes its batch after a restart, so it never holds one.
 * GY-5148: a Builder trial check, or a worker's own check (GY-5147), on a test machine (its slot names the host) holds none
 * either: it records no proof, its Builder asks again after a restart, and under steady load one is always running. A check's
 * part on this machine runs in the loop's own process, which the restart ends and nothing adopts, so it still holds one.
 */
export async function restartWouldKill(root: string, repository: string, slots: string = heavyJobsDirectory()): Promise<string | null> {
  if ((await readReviewLedger(root)).reviews.some(record => record.state === 'pending' && record.launching)) return 'a review is being launched';
  const onTestMachine = (owner: SlotOwner) => !!owner.host && /^(?:builder trial check|worker verification) /.test(owner.label);
  const held = (await liveSlots(slots)).find(({ owner }) => owner?.project?.toLowerCase() === repository.toLowerCase() && owner.step !== 'batch gate' && !onTestMachine(owner) && /^(?:merge trial|test merge|worker verification|builder trial check) /.test(owner.label));
  return held ? `${held.owner!.label} is running` : null;
}

/** The deploy watch ports: isolated per-commit CLI artifacts, redeploy, strict health, and launcher handover. */
export async function watchPorts(input: { cliRoot: string; repoRoot: string; repository: string; url: string; run: ChildRun; herdrInstance?: boolean; host?: LoopSupervisorHost }): Promise<DeployWatchPorts | string> {
  const { cliRoot, repoRoot, url } = input, directory = installDirectory(installIdFor(input.repository));
  const recorded = await readInstallRecord(directory).catch(() => null);
  const install = recorded && input.herdrInstance ? { ...recorded, herdrInstance: true } : recorded;
  if (install?.provider !== 'compose' && install?.provider !== 'local') return `the deploy unit needs a compose or local install; ${install ? `this one runs on ${install.provider}` : 'no install record names this repository'}, so releases reach it only through mainworks upgrade`;
  const run = (command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv, extra?: { timeoutMs?: number; signal?: AbortSignal; group?: boolean; onOutput?: (chunk: string) => void }) =>
    Promise.resolve(input.run(command, args, {
      cwd,
      timeoutMs: extra?.timeoutMs ?? 1_800_000,
      ...(env ? { env } : {}),
      ...(extra?.signal ? { signal: extra.signal } : {}),
      ...(extra?.group ? { group: true } : {}),
      ...(extra?.onOutput ? { onStdout: extra.onOutput, onStderr: extra.onOutput } : {}),
    })).then(String);
  const buildFor = (commit: string) => cliReleasePath(directory, commit);
  const gitIn = gitRunner(input.run, cliRoot, 120_000);
  return {
    ...gitWatchPorts(cliRoot, input.run),
    verifiedUpstream: () => oneFetchAtATime(() => fetchVerifiedRef(gitIn)),
    busy: () => installInFlight(repoRoot, input.repository),
    settling: () => restartWouldKill(repoRoot, input.repository),
    hotfix: async (from, to) => /\bhotfix:/i.test(await gitIn('log', '--first-parent', '--format=%s', `${from}..${to}`)),
    build: async commit => { await withHeavyJob(`deploy build ${commit.slice(0, 12)}`, () => prepareCliRelease(directory, cliRoot, commit, input.run), { reserved: 'deploy', step: 'deploy build' }); },
    // GY-4388: install --apply takes imageLock only around image provisioning, never around compose up or health waits.
    managesImageLock: true,
    restart: (commit, options) => withHeavyJob(`deploy restart ${commit.slice(0, 12)}`, async () => {
      const backupFile = join(directory, 'backups', `before-${commit.slice(0, 12)}-${Date.now()}.json.gz`);
      if (process.env.DATABASE_URL) {
        await withStore(process.env.DATABASE_URL, async store => { await mkdir(resolve(backupFile, '..'), { recursive: true }); await writeBackupFile(store.pool, backupFile); });
        await rotateBackups(backupFile);
      }
      if (options?.signal?.aborted) throw new Error('aborted');
      const stamp = releaseOfCommit(cliRoot, commit), build = buildFor(commit);
      const image = install.provider === 'compose' ? `mainworks-local:${commit.slice(0, 12)}` : install.deployment?.image ?? `mainworks-local:${install.installId}`;
      const loader = createRequire(join(build, 'package.json')).resolve('tsx');
      const args = redeployArguments(install, image, build);
      const invoke = (flags: string[]) => run(
        process.execPath,
        ['--import', loader, join(build, 'src', 'cli.ts'), 'install', ...flags],
        repoRoot,
        {
          ...process.env,
          MAINWORKS_VERSION: stamp.version,
          MAINWORKS_BUILD_REVISION: stamp.revision,
          MAINWORKS_BUILD_NO_CACHE: options?.noCache ? '1' : '',
        },
        { timeoutMs: deployRestartTimeoutMs, signal: options?.signal, group: true, onOutput: options?.onOutput },
      );
      await invoke([...args.slice(0, -1), '--plan']);
      if (options?.signal?.aborted) throw new Error('aborted');
      const started = Date.now();
      await invoke(args);
      const pulled = pullLine(readImagePulls(), started);
      if (pulled) console.error(`[mainworks-deploy] ${pulled}`);
    }, { reserved: 'deploy', step: 'deploy restart' }),
    head: async () => git(activeCliRoot(cliRoot), 'rev-parse', 'HEAD'),
    checkout: async commit => {
      await publishCliRelease(directory, cliRoot, commit);
      await refreshLoginHomeService({ installDir: directory, host: input.host }).catch(() => {});
    },
    health: deployHealth(cliRoot, url),
    serves: commit => deployHealth(cliRoot, url, 1)(commit).then(() => true, () => false),
    prune: keep => pruneImages(input.run, keep, undefined, repoRoot),
    pin: async commit => { if (knownGoodState(directory)) await pinKnownGood({ installDir: directory, repository: repoRoot }, commit, input.run); },
    schema: async commit => revisionSchema(cliRoot, commit),
    database: () => databaseSchemaOf(url),
    ...(install.provider === 'compose' ? { stoppedPlane: stoppedPlanePorts(url, join(directory, 'compose'), input.run) } : {}),
    lockFile: join(directory, 'deploy', 'deploy.lock'),
    install: input.repository,
  };
}

export const renderPlan = (plan: UpgradePlan) => [`upgrade ${plan.from.version} -> ${plan.to.version} (schema ${plan.to.schema ?? 'unknown'}; database ${plan.databaseSchema ?? 'unknown'})`,
  ...(plan.cliChanges.length ? [`refused until the CLI checkout is clean: ${plan.cliChanges.join(', ')}`] : []), ...plan.steps.map((step, index) => `${index + 1}. ${step.id.padEnd(8)} ${step.title}\n   ${step.command}`), `rollback: ${plan.rollback}`, ...(plan.rollforward ? [`from the redeploy on: ${plan.rollforward}`] : [])].join('\n');

export { upgradeCommands } from './upgrade-commands.js';

export async function runUpgradeCommand(context: Parameters<import('./registry.js').CliCommand['run']>[0]) {
  const flags = [context.id, ...context.args].filter((arg): arg is string => !!arg);
  const flagValue = (name: string) => { const index = flags.indexOf(name); return index >= 0 ? flags[index + 1] ?? '' : undefined; };
  if (flags.includes('--repair-identity')) {
    const root = resolve(installationRoot), commit = basename(root);
    if (basename(dirname(root)) !== 'cli-releases' || !/^[0-9a-f]{40}$/i.test(commit))
      throw new Error('Identity repair requires an installed cli-releases/<commit> directory; run mainworks upgrade from a readable Mainworks checkout');
    console.log(`Restored CLI release identity: ${recordCommit(root, commit)}`);
    return;
  }
  if (flags.includes('--watch')) {
    const repoRoot = context.repositoryRoot();
    await migrateHerdr(repoRoot);
    const master = await loadMasterConfig(repoRoot);
    const checkoutFlag = flagValue('--checkout'), cliRoot = checkoutFlag !== undefined ? resolve(checkoutFlag) : installationRoot;
    if (cliRoot !== installationRoot) await ensureDeployCheckout(cliRoot, installationRoot, defaultChildRun);
    joinHostHeavyBudget(master.repository);
    const ports = await watchPorts({ cliRoot, repoRoot, repository: master.repository, url: master.url, run: defaultChildRun, herdrInstance: !!master.herdrInstance });
    if (typeof ports === 'string') throw new Error(ports);
    const stopping = new AbortController();
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stopping.abort());
    const runningRoot = fileURLToPath(new URL('../../', import.meta.url));
    const runningCommit = () => { try { return git(runningRoot, 'rev-parse', 'HEAD'); } catch { return recordedCommit(runningRoot) ?? null; } };
    const handover = releaseHandover(runningCommit, () => stopping.abort(), async () => {
      let unit: string | undefined;
      try { unit = new RegExp("^0::\\/.*\\/((?:" + legacyName + "|mainworks)-deploy[^/\\s]*\\.service)(?:\\/.*)?$", "m").exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1]; } catch { /* no cgroup */ }
      return unit ? repointDeployUnit({ unitPath: join(loopUnitDirectory(), unit), installDir: installDirectory(installIdFor(master.repository)) }) : null;
    });
    const intervalMs = master.run.intervalSeconds * 1000, once = flags.includes('--once');
    return Promise.all([
      watchMain(deployRecordPath(repoRoot), ports, { intervalMs, once, signal: stopping.signal, repository: servedRepository(cliRoot), handover, release: runningCommit() }),
      watchServe(serveRecordPath(repoRoot), managedServePorts({ root: repoRoot, baseBranch: master.baseBranch, run: defaultChildRun }), { intervalMs, once, signal: stopping.signal }),
    ]).then(() => undefined);
  }
  const cliRoot = installationRoot, repoRoot = context.repositoryRoot();
  const skipChecks = skipChecksReason(flags);
  if (!flags.includes('--plan')) git(cliRoot, 'fetch', '--tags', '--force', 'origin', mainworksBaseBranch);
  const repository = repositoryFromRemote(git(repoRoot, 'remote', 'get-url', 'origin'));
  const directory = repository ? installDirectory(installIdFor(repository)) : null;
  const url = setting('URL') || context.connection?.url ? context.base : null;
  const target = resolveTarget(cliRoot, flagValue('--to'));
  const install = directory ? await readInstallRecord(directory) : null;
  const inputs: UpgradeInputs = { cliRoot, repoRoot, current: checkoutRelease(cliRoot), target, ...(skipChecks ? { skipChecks } : {}), cliChanges: cliChangesOf(cliRoot), databaseSchema: await databaseSchemaOf(url), url, install,
    serveSocket: directory ? join(directory, 'compose', 'serve', 'serve.sock') : null,
    backupFile: join(directory ?? stateDirectory(repoRoot), 'backups', `before-${target.version}-${Date.now()}.json.gz`) };
  const plan = upgradePlan(inputs);
  console.log(renderPlan(plan));
  if (flags.includes('--plan')) return;
  const databaseUrl = inputs.databaseUrl = await installDatabaseUrl(directory, install);
  if (!databaseUrl) throw new Error('Set DATABASE_URL to the Mainworks database so the upgrade can back it up before the server migrates it; nothing was changed');
  if (!url) throw new Error('Set MAINWORKS_URL so the upgrade can read /healthz after the redeploy; nothing was changed');
  const result = await runUpgrade(plan, liveEffects(inputs, join(stateDirectory(repoRoot), 'upgrade.json')));
  if (result.ok) { await migrateHerdr(repoRoot); await writeUserLauncher().catch(() => {}); console.log(`upgraded to ${target.version}${skipChecks ? ` without build and smoke checks (owner: ${skipChecks})` : ''}`); return; }
  process.exitCode = 1;
  console.error(upgradeFailure(result));
}
