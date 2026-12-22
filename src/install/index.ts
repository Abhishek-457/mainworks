import { installedComposeNames } from "../../bin/legacy-names.mjs";
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { link, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collectScanInput, detectDeploy, detectStack, discover, proposeDelivery } from '../onboarding.js';
import { parseRepositoryConfig } from '../model-boundary/documentation.js';
import { configName, configPath } from '../model/repository-policy.js';
import { type DeliveryPolicy } from '../model/delivery-policy.js';
import { adapterFor, databaseBoundFromHeadroom, databaseVolumeFreeBytes, installedDatabaseUsedBytes, publishedPort, readRemote, type AdapterContext, type DatabaseBound, type ProviderAdapter } from './adapters.js';
import { githubCli, type GitHubCli } from './github.js';
import { DEPLOY_KEY_FILE, ensureDeployKey } from './deploy-key.js';
import { MERGE_TOKEN_FILE, writeMergeToken } from './merge-token.js';
import { detectHerdr, detectRuntimes, masterRuntime, workerProfiles, type DetectedRuntime, type HerdrState, type ReviewerProfileDraft, type WorkerProfileDraft } from './runtimes.js';
import { generatedFilesAssignment, type GeneratedFilesAssignment } from './generated-files.js';
import { repositoryPolicyAssignment } from '../model-boundary/repository-policy.js';
import { applicationProblems, caseIdsOf } from '../project-applications.js';
import { assertOutsideRepository, ensureTokens, fingerprint, installDirectory, installRecordSchema, plannedPrincipals, prepareInstallDirectory, principalOfRole, principalRecords, readInstallRecord, reconcileRoster, recordedRoster, tokenFile, workerPrincipals, writeInstallRecord, Vault, type InstallRecord, type RosterPrincipal } from './secrets.js';
import { sshOrigin } from '../merger-mode.js';
import { localTransport, type Transport } from './transport.js';
import { localSettings, type LocalSupervisor } from './local.js';
import { localPaths } from './local-runtime.js';
import { recordInstallCliPath, writeUserLauncher } from './cli-release.js';
import { coreEnv, existingDeployKeyRegistered, gitIn, httpsOrigin, OBSERVE_ONLY_HELD, planValue, samlRefusedFetch, scrubClean, usesDeployKeySsh } from './plan.js';
import { installIdFor, providers, SERVER_PORT, type EnvValue, type InstallInputs, type InstallPlan, type PlanDrift, type PlanValue, type Provider } from './types.js';

export * from './types.js';
export { type ProviderAdapter } from './adapters.js';
export { OBSERVE_ONLY_HELD, coreEnv, GITHUB_CLI_SCOPES, githubCliPreflight, httpsOrigin, samlRefusal, samlRefusedFetch, repositoryOriginPreflight, buildPlan } from './plan.js';

export interface ProfileRegistration {
  repository: { connected: boolean; herdr: boolean; detail: string };
  master: { configured: boolean; kind: string | null; detail: string };
  workers: { name: string; principal: string; kind: string }[];
  reviewers: ReviewerProfileDraft[];
}

export interface InstallDependencies {
  transport?: Transport;
  fetch?: typeof fetch;
  configHome?: string;
  home?: string;
  sourceRoot?: string;
  cliPath?: string;
  hostId?: string;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  detectRuntimes?: (transport: Transport) => Promise<DetectedRuntime[]>;
  detectHerdr?: (transport: Transport) => Promise<HerdrState>;
  mergeToken?: string;
  ensureDeployKey?: (installDir: string, repository: string, gh: GitHubCli) => Promise<string>;
  registerProfiles?: (request: ProfileRequest) => Promise<ProfileRegistration>;
  runHerdr?: (args: string[]) => string;
  adapter?: ProviderAdapter;
  localSupervisor?: LocalSupervisor;
}

export interface ProfileRequest {
  root: string; url: string; cliPath: string; hostId: string; installDirectory: string;
  coordinatorToken: string; workerTokens: { principal: string; token: string }[];
  runtimes: DetectedRuntime[]; herdr: HerdrState;
  workers: WorkerProfileDraft[]; reviewers: ReviewerProfileDraft[]; masterKind: string | null;
  runHerdr?: (args: string[]) => string;
  pushAuth?: 'gh';
}

export interface HerdrChoice { herdr?: 'skip' }
export interface ObserveOnlyChoice { observeOnly?: boolean }
export type InstallRequest = InstallInputs & HerdrChoice;

const isoNow = (now: () => number) => new Date(now()).toISOString();
const defaultWait = (ms: number) => new Promise<void>(accept => setTimeout(accept, ms));
const defaultCliPath = () => fileURLToPath(new URL('../../bin/mainworks.mjs', import.meta.url));
const isMaterialized = (tokens: Map<string, string>, principals: RosterPrincipal[], databasePassword: string) => tokens.size === principals.length && !!databasePassword;
const adminTokenFile = (session: InstallSession) => tokenFile(session.directory, principalOfRole(session.principals, 'admin').id);

/** Parses `install` CLI flags; paired with `resumeCommand` (GY-1413). */
export function installRequestFromArgs(args: string[]) {
  const { values } = parseArgs({ args, options: {
    provider: { type: 'string' }, repo: { type: 'string' }, plan: { type: 'boolean' }, apply: { type: 'boolean' },
    domain: { type: 'string' }, workers: { type: 'string' }, image: { type: 'string' },
    'producer-proof': { type: 'string', multiple: true }, 'base-branch': { type: 'string' }, 'review-policy': { type: 'string' },
    'server-name': { type: 'string' }, 'source-root': { type: 'string' }, port: { type: 'string' }, local: { type: 'boolean' },
    'no-herdr': { type: 'boolean' }, 'observe-only': { type: 'boolean' }, 'merge-token-stdin': { type: 'boolean' },
    'push-auth': { type: 'string' },
    // GY-3232: retired by GY-3212 and ignored so pre-GY-3212 deploy watches can restart onto this release.
    'herdr-instance': { type: 'boolean' }, 'herdr-rebind': { type: 'boolean' },
  }, allowPositionals: false });
  if (!values.repo) throw new Error('Use --repo OWNER/NAME');
  const provider = values.provider;
  if (!provider || !providers.includes(provider as any)) throw new Error(`Use --provider ${providers.join('|')}`);
  if (values['observe-only']) {
    const changes = observeOnlyConflicts(values, provider);
    if (changes.length) throw new Error(`--observe-only changes nothing the repository owns, so it cannot be combined with ${changes.join(', ')}`);
  }
  if (values.plan && values.apply) throw new Error('Choose either --plan or --apply');
  const pushAuth = values['push-auth'];
  if (pushAuth !== undefined && pushAuth !== 'gh') throw new Error('Use --push-auth gh');
  if (pushAuth && values['merge-token-stdin']) throw new Error('Choose one merge-writer credential: --push-auth gh (the gh login) or --merge-token-stdin (a fine-grained token)');
  const reviewPolicy = values['review-policy'];
  if (reviewPolicy && reviewPolicy !== 'agent') throw new Error('Use --review-policy agent');
  const count = (flag: string, value: string) => { const parsed = Number(value); if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`--${flag} takes a whole number`); return parsed; };
  const request: InstallRequest & ObserveOnlyChoice = { repository: values.repo,
    ...(values['no-herdr'] ? { herdr: 'skip' as const } : {}), provider: provider as InstallRequest['provider'],
    ...(values['base-branch'] ? { baseBranch: values['base-branch'] } : {}),
    ...(values.domain ? { domain: values.domain } : {}), ...(values.workers ? { workers: count('workers', values.workers) } : {}),
    ...(values.port ? { port: count('port', values.port) } : {}),
    ...(values.image ? { image: values.image } : {}),
    ...(values['producer-proof']?.length ? { producerProofs: values['producer-proof'] } : {}),
    ...(reviewPolicy ? { reviewPolicy: reviewPolicy as 'agent' } : {}),
    ...(values['server-name'] ? { serverName: values['server-name'] } : {}),
    ...(values['merge-token-stdin'] ? { mergeToken: true } : {}),
    ...(pushAuth ? { pushAuth: 'gh' as const } : {}),
    ...(values['observe-only'] ? { observeOnly: true, herdr: 'skip' as const } : {}) };
  return { values, request };
}

/** `install` flags that redeploy a recorded installation at `image` and optional `sourceRoot` (GY-1962, GY-2168). */
export function redeployArguments(record: InstallRecord, image: string, sourceRoot: string | null = null) {
  const installer = record.principals.filter(principal => principal.source !== 'principal');
  const workers = installer.filter(principal => principal.role === 'worker' && principal.id.startsWith(`${record.installId}-worker-`)).length;
  const proofs = installer.find(principal => principal.role === 'producer' && principal.id === `${record.installId}-ci`)?.proofs ?? [];
  const mode = !workers && !record.herdrInstance ? ['--observe-only'] : ['--workers', String(workers), ...proofs.flatMap(proof => ['--producer-proof', proof])];
  return ['--repo', record.repository, '--provider', record.provider,
    '--base-branch', record.baseBranch, ...(record.service ? ['--server-name', record.service] : []), ...(record.domain ? ['--domain', record.domain] : []),
    ...(record.deployment?.port ? ['--port', String(record.deployment.port)] : []), '--review-policy', 'agent', ...mode, '--image', image,
    ...(record.pushAuth ? ['--push-auth', 'gh'] : []), ...(sourceRoot ? ['--source-root', sourceRoot] : []), '--apply'];
}

function observeOnlyConflicts(values: Record<string, string | boolean | string[] | undefined>, provider: string) {
  const given = (name: string) => Array.isArray(values[name]) ? (values[name] as string[]).length > 0 : !!values[name];
  return [...['workers', 'producer-proof'].filter(given).map(name => `--${name}`),
    ...(provider === 'local' ? ['--provider local'] : [])];
}


export interface InstallSession {
  root: string; inputs: Required<Pick<InstallInputs, 'repository' | 'provider' | 'baseBranch'>> & InstallRequest & ObserveOnlyChoice;
  installId: string; directory: string; adapter: ProviderAdapter; context: AdapterContext;
  principals: RosterPrincipal[]; tokens: Map<string, string>; vault: Vault;
  record: InstallRecord | null;
  mode: 'plan' | 'apply';
  materialized: boolean;
  deps: Required<Pick<InstallDependencies, 'fetch' | 'now' | 'wait' | 'log'>> & InstallDependencies;
  reviewPolicy: 'agent';
  generatedFiles: { assignment: GeneratedFilesAssignment | null; error: string | null };
  repositoryPolicy?: { assignment: ReturnType<typeof repositoryPolicyAssignment> | null; error: string | null };
  delivery: { policy: DeliveryPolicy; committed: boolean; merger?: InstallRecord['merger'] };
  /** GY-4491: the database bound measured from the database volume's free space once per session, so the plan and the apply write the same one; null when the volume could not be read. */
  databaseBound: DatabaseBound | null;
}

/** Merger an install proposes delivery under (GY-1833, GY-1901): control-plane for new installs, existing record kept, null for observe-only. */
export const installMerger = (record: InstallRecord | null, observeOnly: boolean): InstallRecord['merger'] => observeOnly ? null : record ? record.merger : 'control-plane';

/** Committed delivery policy, or what `init --scan` proposes for this checkout under `merger` (GY-1901). */
export async function repositoryDelivery(root: string, merger: string | null = null): Promise<{ policy: DeliveryPolicy; committed: boolean }> {
  let text: string | null = null;
  try { text = await readFile(configPath({ existsSync }, { join }, root), 'utf8'); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  let committed: DeliveryPolicy | undefined;
  try { committed = text === null ? undefined : parseRepositoryConfig(text).delivery; }
  catch (error: any) { throw new Error(Array.isArray(error?.issues) ? error.issues.map((issue: any) => `${issue.path.join('.')}: ${issue.message}`).join('; ') : error.message); }
  const input = await collectScanInput(root);
  const unknownCases = committed ? applicationProblems(committed, caseIdsOf(input.files)) : [];
  if (unknownCases.length) throw new Error(unknownCases.join('; '));
  if (committed) return { policy: committed, committed: true };
  const stack = detectStack(input);
  return { policy: proposeDelivery(input, detectDeploy(input, stack), stack, { merger }), committed: false };
}

export function repositoryRoot(cwd: string) {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { throw new Error('Run mainworks install from the checkout of the repository being managed'); }
}

/** Base branch without `--base-branch`: `master` when `origin/master` exists without `origin/main`, else null (`main`). */
export function detectedBaseBranch(remoteBranches: string): 'master' | null {
  const names = new Set(remoteBranches.split('\n').flatMap(line => line.trim().split(/\s+->\s+/)).map(name => name.trim()).filter(Boolean));
  return !names.has('origin/main') && names.has('origin/master') ? 'master' : null;
}

/** Checkout mount(s) for a compose server's `/repo` (GY-1675, GY-2054): resolves linked worktrees to their main checkout. */
export function composeCheckoutMounts(root: string): { repoCheckout: string | null; repoGitDir: string | null } {
  const dotGit = resolve(root, '.git');
  if (!existsSync(dotGit)) return { repoCheckout: null, repoGitDir: null };
  if (statSync(dotGit).isDirectory()) return { repoCheckout: root, repoGitDir: null };
  let common: string;
  try { common = resolve(execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); }
  catch (error: any) { throw new Error(`${root} is a linked worktree whose main repository could not be read (${error?.message ?? 'git rev-parse failed'}); run the compose install from a checkout whose Git directory is reachable`); }
  const main = resolve(common, '..');
  if (resolve(main, '.git') === common && existsSync(common) && statSync(common).isDirectory()) return { repoCheckout: main, repoGitDir: null };
  return { repoCheckout: root, repoGitDir: common };
}

export async function prepareInstall(cwd: string, rawInputs: InstallRequest & ObserveOnlyChoice, dependencies: InstallDependencies = {}, mode: 'plan' | 'apply' = 'apply'): Promise<InstallSession> {
  const provider = rawInputs.provider;
  if (!provider) throw new Error('Use --provider compose|local');
  if (rawInputs.observeOnly) {
    if (provider === 'local') throw new Error('--observe-only deploys only the control plane and installs no supervisor unit: it cannot install the local provider\'s systemd unit');
    rawInputs = { ...rawInputs, herdr: 'skip' };
  }
  const installId = installIdFor(rawInputs.repository);
  const root = repositoryRoot(cwd);
  const detected = await discover(root);
  if (detected.repository && detected.repository.toLowerCase() !== rawInputs.repository.toLowerCase()) throw new Error(`This checkout is ${detected.repository}; rerun from ${rawInputs.repository} or correct --repo`);
  const vault = new Vault();
  const directory = installDirectory(installId, dependencies.configHome);
  assertOutsideRepository(directory, root);
  const record = await readInstallRecord(directory);
  const principals = reconcileRoster(plannedPrincipals(installId, { workers: rawInputs.workers, producerProofs: rawInputs.producerProofs })
    .filter(principal => !rawInputs.observeOnly || (principal.role !== 'worker' && principal.role !== 'producer')), recordedRoster(record), { observeOnly: !!rawInputs.observeOnly });
  const tokens = await ensureTokens(directory, principals, vault, false);
  let generatedFiles: InstallSession['generatedFiles'];
  try { generatedFiles = { assignment: generatedFilesAssignment(root), error: null }; }
  catch (error: any) { generatedFiles = { assignment: null, error: error.message }; }
  const declarationFile = configName({ existsSync }, { join }, root);
  let repositoryPolicy: InstallSession['repositoryPolicy'];
  try {
    const text = await readFile(join(root, declarationFile), 'utf8').catch((error: any) => { if (error.code === 'ENOENT') return null; throw error; });
    repositoryPolicy = { assignment: repositoryPolicyAssignment(text === null ? null : JSON.parse(text)), error: null };
  } catch (error: any) { repositoryPolicy = { assignment: null, error: `${declarationFile}'s risk, review and e2e policy does not parse: ${error.message}` }; }
  const reviewPolicy = 'agent' as const;
  const merger = installMerger(record, !!rawInputs.observeOnly);
  const delivery = await repositoryDelivery(root, merger).catch((error: any) => { throw new Error(`${declarationFile}'s delivery policy cannot be installed: ${error.message}. Correct it, then rerun`); });
  let detectedBase = rawInputs.baseBranch ?? record?.baseBranch;
  if (!detectedBase && existsSync(resolve(root, '.git'))) detectedBase = detectedBaseBranch(gitIn(root, 'branch', '-r')) ?? undefined;
  const pushAuth = rawInputs.pushAuth ?? (rawInputs.mergeToken ? undefined : record?.pushAuth);
  const inputs = { ...rawInputs, provider, baseBranch: detectedBase ?? 'main', ...(pushAuth ? { pushAuth } : {}) };
  const { repoCheckout, repoGitDir } = provider === 'compose' ? composeCheckoutMounts(root) : { repoCheckout: null, repoGitDir: null };
  const transport = dependencies.transport ?? localTransport();
  const wait = dependencies.wait ?? defaultWait;
  const passwordFile = provider === 'local' ? localPaths(directory).passwordFile : undefined;
  const databasePassword = vault.add(await stableDatabasePassword(directory, false, passwordFile));
  const context: AdapterContext = {
    provider, repository: inputs.repository, installId,
    service: inputs.serverName ?? `mainworks-${installId}`,
    domain: inputs.domain ?? null,
    image: inputs.image ?? `mainworks-local:${installId}`,
    workdir: provider === 'compose' ? `${directory}/compose` : directory,
    sourceRoot: dependencies.sourceRoot ?? fileURLToPath(new URL('../..', import.meta.url)),
    repoCheckout, repoGitDir,
    databasePassword, port: inputs.port ?? record?.deployment?.port ?? SERVER_PORT, portExplicit: inputs.port !== undefined,
    local: provider === 'local' ? await localSettings(directory, installId, dependencies.localSupervisor) : null,
    observeOnly: !!inputs.observeOnly,
    wait, transport, fetch: dependencies.fetch ?? fetch, vault,
    log: line => (dependencies.log ?? (() => {}))(vault.scrub(line)),
  };
  if (provider === 'compose') {
    const previous = record ? await transport.exec('cat', [`${context.workdir}/compose.yaml`], { allowFailure: true }) : null;
    context.composeNames = installedComposeNames(previous?.code === 0 ? previous.stdout : '', installId);
  }
  return {
    root, inputs, installId, directory, adapter: dependencies.adapter ?? adapterFor(provider), context, principals, tokens, vault, record,
    mode, materialized: isMaterialized(tokens, principals, context.databasePassword), generatedFiles, repositoryPolicy,
    delivery: { ...delivery, merger }, reviewPolicy,
    databaseBound: databaseBoundFromHeadroom(await databaseVolumeFreeBytes(context), await installedDatabaseUsedBytes(context, record?.url)),
    deps: { fetch: dependencies.fetch ?? fetch, now: dependencies.now ?? Date.now, wait, log: dependencies.log ?? (() => {}), ...dependencies },
  };
}

/** Creates the install directory, principal tokens, and database password after preflight passes. Idempotent. */
export async function materializeInstall(session: InstallSession): Promise<InstallSession> {
  if (session.mode !== 'apply') throw new Error('Apply requires a session prepared in apply mode; --plan sessions create nothing');
  if (session.materialized) return session;
  await prepareInstallDirectory(session.directory, session.root);
  for (const [principal, token] of await ensureTokens(session.directory, session.principals, session.vault, true)) session.tokens.set(principal, token);
  session.context.databasePassword = session.vault.add(await stableDatabasePassword(session.directory, true, session.context.local?.paths.passwordFile));
  session.materialized = isMaterialized(session.tokens, session.principals, session.context.databasePassword);
  if (!session.materialized) throw new Error(`Could not generate one credential per principal under ${session.directory}`);
  return session;
}

/** Generated once and reused so re-apply never rotates a running database's password. */
async function stableDatabasePassword(directory: string, create: boolean, file = `${directory}/database.password`) {
  try { const value = (await readFile(file, 'utf8')).trim(); if (value.length >= 32) return value; }
  catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  if (!create) return '';
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const password = randomBytes(24).toString('base64url');
  await writeFile(file, `${password}\n`, { mode: 0o600 });
  return password;
}

const LEGACY_APP_VARIABLE = /^(GITHUB_(APP_ID|INSTALLATION_ID|PRIVATE_KEY(_FILE)?|WEBHOOK_SECRET|CI_APP_IDS)|MAINWORKS_REVERT_APPROVER_\w+)$/;

/** Reads the running Compose `server.env` so a partial env update keeps every other deployed value (dropping pre-GY-2010 App variables). */
async function deployedBundle(session: InstallSession): Promise<EnvValue[]> {
  const { context } = session;
  const text = await readRemote(context.transport, `${context.workdir}/server.env`);
  if (text === null) throw new Error(`${context.workdir}/server.env could not be read; the roster is not edited blind. Rerun mainworks install --apply`);
  const values: EnvValue[] = [];
  for (const line of text.split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0 || line.startsWith('#')) continue;
    const name = line.slice(0, index).trim(), value = line.slice(index + 1);
    if (!LEGACY_APP_VARIABLE.test(name)) values.push({ name, value, secret: true });
  }
  return values;
}

/** Shared env-write path for full deploys (`replace`) and partial updates (`merge`, e.g. roster edits). */
async function writeDeploymentEnv(session: InstallSession, values: EnvValue[], mode: 'replace' | 'merge'): Promise<{ rewritten: boolean }> {
  const { adapter, context } = session;
  if (mode === 'merge') {
    if (context.provider === 'compose') context.port = publishedPort(await readRemote(context.transport, `${context.workdir}/compose.yaml`)) ?? context.port;
    if (typeof adapter.applyVariables === 'function') {
      await adapter.applyVariables(context, values);
      return { rewritten: false };
    }
    const names = new Set(values.map(value => value.name));
    values = [...(await deployedBundle(session)).filter(value => !names.has(value.name)), ...values];
  }
  await adapter.setEnv(context, values);
  await adapter.deploy(context);
  return { rewritten: true };
}

export interface DerivedVariable extends EnvValue { source: string }
export interface SelfProvisionAudit { at: string; variable: string; secret: boolean; fingerprint: string; source: string; provider: Provider; service: string }
export interface SelfProvisionReport {
  provider: Provider; service: string; mode: 'plan' | 'apply';
  observed: boolean; canApply: boolean;
  missing: (PlanValue & { source: string })[];
  set: string[]; redeployed: string[]; pendingRedeploy: string[];
  audit: SelfProvisionAudit[]; next: string | null;
}
export interface PendingSetup { redeploy: string[]; audit: SelfProvisionAudit[] }
export interface PendingRedeploy { read(): Promise<PendingSetup>; write(staged: PendingSetup): Promise<void> }
export const derivedFrom = (values: EnvValue[], source: string): DerivedVariable[] => values.map(value => ({ ...value, source }));

export const derivedVariables = async (session: InstallSession): Promise<DerivedVariable[]> =>
  session.materialized ? derivedFrom(coreEnv(session), `the install plan's credentials under ${session.directory}`) : [];

const presentOn = (variables: Record<string, string>, name: string) => variables[name] !== undefined || variables[`${name}_FILE`] !== undefined;

export async function selfProvision(target: { adapter: ProviderAdapter; context: AdapterContext }, derived: DerivedVariable[],
  options: { apply: boolean; audit?: (entry: SelfProvisionAudit) => Promise<void>; now?: () => number; pending?: PendingRedeploy }): Promise<SelfProvisionReport> {
  const { adapter, context } = target, vault = context.vault;
  for (const value of derived) if (value.secret) vault.add(value.value);
  const observation = await adapter.observe(context);
  const observed = observation.app && observation.variablesObserved === true;
  const canApply = typeof adapter.applyVariables === 'function';
  const first = derived.filter((value, index) => derived.findIndex(other => other.name === value.name) === index);
  const missing = !observed ? [] : first.filter(value => value.value !== '' && !presentOn(observation.variables, value.name));
  const staged = canApply && observed ? await options.pending?.read() ?? { redeploy: [], audit: [] } : { redeploy: [], audit: [] };
  const pending = staged.redeploy;
  const report: SelfProvisionReport = {
    provider: context.provider, service: context.service, mode: options.apply ? 'apply' : 'plan', observed, canApply,
    missing: missing.map(value => ({ ...planValue(value, true), source: value.source })), set: [], redeployed: [], pendingRedeploy: pending, audit: [],
    next: !observation.app ? `The ${context.service} service was not observed on ${context.provider}; run mainworks install --provider ${context.provider} --repo ${context.repository} --apply, then rerun`
      : !observed ? `The ${context.service} service's variables could not be read on ${context.provider}; nothing is applied from an unread listing. Rerun once the provider CLI lists them`
      : !missing.length && !pending.length && !staged.audit.length ? null
      : !canApply ? `The ${context.provider} adapter rewrites the whole environment: mainworks install --provider ${context.provider} --repo ${context.repository} --apply sets these with the rest`
      : options.apply ? null : 'mainworks master setup --apply',
  };
  if (options.apply && canApply && (missing.length || pending.length || staged.audit.length)) {
    const at = isoNow(options.now ?? Date.now);
    const entries = missing.map((value): SelfProvisionAudit => ({ at, variable: value.name, secret: value.secret, fingerprint: fingerprint(value.value), source: value.source, provider: context.provider, service: context.service }));
    const audits = [...staged.audit, ...entries], redeploy = [...new Set([...pending, ...missing.map(value => value.name)])];
    if (redeploy.length) {
      await options.pending?.write({ redeploy, audit: audits });
      await adapter.applyVariables!(context, missing.map(({ name, value, secret }) => ({ name, value, secret })));
      await options.pending?.write({ redeploy: [], audit: audits });
    }
    report.redeployed = pending; report.pendingRedeploy = [];
    for (const [index, entry] of audits.entries()) {
      await options.audit?.(entry);
      await options.pending?.write({ redeploy: [], audit: audits.slice(index + 1) });
      report.audit.push(entry);
    }
    report.set = missing.map(value => value.name);
  }
  return scrubClean(vault, report, 'the setup report');
}

export interface InstallSummary {
  repository: string; provider: Provider; installId: string; installDirectory: string;
  url: string;
  principals: { id: string; role: string; fingerprint: string; tokenFile: string }[];
  deployKey: string | null;
  mergeCredential: 'deploy-key' | 'token' | 'gh' | null;
  health: boolean; status: { actor: string; role: string; repository: string };
  profiles: ProfileRegistration; drift: PlanDrift[]; nextSteps: string[];
  release: { mode: 'local' | 'release-candidate' | 'per-pr' };
  held?: { id: string; title: string; held: string }[];
}

async function refuseMovedRoster(session: InstallSession) {
  const roster = (record: InstallRecord | null) => JSON.stringify(record?.principals ?? []);
  const current = await readInstallRecord(session.directory).catch(() => null);
  if (roster(current) !== roster(session.record ?? null)) throw new Error(`The principal roster in ${session.directory}/install.json changed after this apply was planned (a mainworks principal add or remove ran); this apply wrote nothing. Run install --apply again to reconcile with it`);
}

export async function applyInstall(session: InstallSession, plan: InstallPlan): Promise<InstallSummary> {
  try {
    if (session.mode !== 'apply') throw new Error('Apply requires a session prepared in apply mode; --plan sessions create nothing');
    const blocked = plan.preflight.filter(item => !item.ok);
    if (blocked.length) throw new Error(`Preflight is incomplete; the installer changed nothing.\n${blocked.map(item => `- ${item.name}: ${item.detail}${item.fix ? `\n  ${item.fix.startsWith('HUMAN:') ? '' : 'Run: '}${item.fix}` : ''}`).join('\n')}`);
    await prepareInstallDirectory(session.directory, session.root);
    const release = await acquireApplyLock(session.directory, session.deps.now());
    try { await refuseMovedRoster(session); return await performInstall(session, plan); } finally { await release(); }
  } catch (error: any) {
    const message = session.vault.scrub(String(error?.message ?? error));
    throw message === error?.message ? error : new Error(message);
  }
}

export const applyLockFile = (directory: string) => resolve(directory, 'apply.lock');
const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; } };

export function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    if (ticks) return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${ticks}`;
  } catch {}
  if (process.platform === 'linux') return null;
  try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim() || null; } catch { return null; }
}

function liveHolder(text: string): { pid: number; host: string; startedAt: string } | null {
  let holder: any;
  try { holder = JSON.parse(text); } catch { return null; }
  if (!Number.isSafeInteger(holder?.pid) || holder.pid <= 0 || typeof holder.host !== 'string') return null;
  if (holder.host !== hostname()) return holder;
  if (!processAlive(holder.pid)) return null;
  if (typeof holder.process !== 'string') return holder;
  const running = processStart(holder.pid);
  return running === null || running === holder.process ? holder : null;
}

export type ApplyLockPauses = { readStale?: () => Promise<void>; tookToken?: () => Promise<void> };

/** Takes the exclusive `apply.lock` (GY-1876) with atomic `link()` and token-guarded stale-lock reclaim. */
export async function acquireApplyLock(directory: string, now: number, pauses: ApplyLockPauses = {}): Promise<() => Promise<void>> {
  const file = applyLockFile(directory);
  const content = `${JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date(now).toISOString(), process: processStart(process.pid) ?? undefined, nonce: randomBytes(8).toString('hex') })}\n`;
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  const release = async () => { if (await readFile(file, 'utf8').catch(() => null) === content) await unlink(file).catch(() => {}); };
  const refuse = (holder: { pid: number; host: string; startedAt: string }, what: string) =>
    new Error(`Another install --apply (pid ${holder.pid} on ${holder.host}, since ${holder.startedAt}) ${what} the lock ${file}, so this apply wrote nothing; let it finish, then apply again`);
  await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { await link(temporary, file); return release; } catch (error: any) { if (error?.code !== 'EEXIST') throw error; }
      const standing = await readFile(file, 'utf8').catch(() => null);
      if (standing === null) continue;
      const holder = liveHolder(standing);
      if (holder) throw refuse(holder, 'holds');
      await pauses.readStale?.();
      const chain = [standing], superseded: string[] = [];
      let token: string | null = null;
      for (let generation = 0; generation < 5 && !token; generation++) {
        const name = `${file}.${createHash('sha256').update(chain.join('\0')).digest('hex').slice(0, 16)}.reclaim`;
        try { await link(temporary, name); token = name; break; } catch (error: any) { if (error?.code !== 'EEXIST') throw error; }
        const claimed = await readFile(name, 'utf8').catch(() => null);
        if (claimed === null) continue;
        const reclaimer = liveHolder(claimed);
        if (reclaimer) throw refuse(reclaimer, 'is reclaiming');
        chain.push(claimed);
        superseded.push(name);
      }
      if (!token) continue;
      try {
        await pauses.tookToken?.();
        if (await readFile(file, 'utf8').catch(() => null) !== standing) continue;
        await rename(temporary, file);
        for (const name of superseded) await unlink(name).catch(() => {});
        return release;
      } finally { await unlink(token).catch(() => {}); }
    }
  } finally { await unlink(temporary).catch(() => {}); }
  throw new Error(`Could not take the lock ${file}: other applies kept taking it; apply again`);
}

async function performInstall(session: InstallSession, plan: InstallPlan): Promise<InstallSummary> {
  const { adapter, context, deps, vault } = session;
  const log = (line: string) => deps.log(vault.scrub(line));
  const observeOnly = !!session.inputs.observeOnly;
  await materializeInstall(session);
  if (usesDeployKeySsh(session) && await samlRefusedFetch(session.root, session.inputs.repository, context.transport)) {
    await context.transport.exec('git', ['-C', session.root, 'remote', 'set-url', 'origin', httpsOrigin(session.inputs.repository)]);
    await context.transport.exec('git', ['-C', session.root, 'remote', 'set-url', '--push', 'origin', sshOrigin(session.inputs.repository)]);
    log(`origin now fetches ${httpsOrigin(session.inputs.repository)} and pushes ${sshOrigin(session.inputs.repository)}: SAML SSO refused the SSH fetch`);
  }
  const observation = await adapter.observe(context);
  log(`Provisioning ${context.provider} for ${session.inputs.repository}`);
  await adapter.provision(context, observation);
  log(`Writing environment and starting ${context.provider} for ${session.inputs.repository}`);
  await writeDeploymentEnv(session, coreEnv(session), 'replace');
  const url = await adapter.url(context);
  log(`Service URL: ${url}`);
  log(`Waiting for health at ${url}`);
  const health = (await pollUntil(40, deps.wait, async () => await adapter.health(context, url) ? true : null)) === true;
  if (!health) throw new Error(`The service at ${url} did not become healthy. Inspect the ${context.provider} provider logs.`);
  let record = installRecordSchema.parse({ version: 1, installId: session.installId, repository: session.inputs.repository, createdAt: session.record?.createdAt ?? isoNow(deps.now), ...session.record, url, domain: context.domain, service: context.service, provider: context.provider, baseBranch: session.inputs.baseBranch, reviewPolicy: session.reviewPolicy, merger: session.delivery.merger ?? session.record?.merger ?? null, pushAuth: session.inputs.pushAuth, principals: principalRecords(session.principals, session.tokens), updatedAt: isoNow(deps.now) });
  await writeInstallRecord(session.directory, record, vault);
  const gh = githubCli(context.transport);
  const ensure = deps.ensureDeployKey ?? ((installDir: string, repository: string, cli: GitHubCli) => ensureDeployKey(installDir, repository, cli));
  const token = !observeOnly && session.inputs.mergeToken;
  const ghLogin = !observeOnly && session.inputs.pushAuth;
  if (token && !deps.mergeToken) throw new Error('--merge-token-stdin requires a nonempty token on stdin');
  if (token) { await writeMergeToken(session.directory, deps.mergeToken!); log(`Merge writer token stored at ${resolve(session.directory, MERGE_TOKEN_FILE)}`); }
  const deployKey = observeOnly || token || ghLogin ? null
    : existingDeployKeyRegistered(session) ? resolve(session.directory, DEPLOY_KEY_FILE)
    : await ensure(session.directory, session.inputs.repository, gh);
  if (deployKey) log(`Deploy key ${deployKey} is registered read-write on ${session.inputs.repository} for the merge writer`);
  if (ghLogin) log(`The merge writer pushes with the operator's gh login (--push-auth gh); no deploy key is registered`);
  const status = await verifyControlPlane(session, url, plan);
  const profiles = await registerProfiles(session, url);
  record = installRecordSchema.parse({
    ...record,
    deployment: { local: false, port: context.port, image: session.inputs.image ?? null },
    profiles: [
      ...(profiles.master.configured ? [{ name: 'master', principal: principalOfRole(session.principals, 'coordinator').id, kind: profiles.master.kind ?? 'unknown', role: 'master' as const }] : []),
      ...profiles.workers.map(worker => ({ name: worker.name, principal: worker.principal, kind: worker.kind, role: 'worker' as const })),
      ...profiles.reviewers.map(reviewer => ({ name: reviewer.name, principal: reviewer.name, kind: reviewer.runtime, role: 'reviewer' as const })),
    ],
    updatedAt: isoNow(deps.now),
  });
  await writeInstallRecord(session.directory, record, vault);
  await recordInstallCliPath(session.directory, deps.cliPath ?? defaultCliPath());
  await writeUserLauncher({ ...(deps.home ? { home: deps.home } : {}) });
  return scrubClean<InstallSummary>(vault, {
    repository: session.inputs.repository, provider: context.provider, installId: session.installId, installDirectory: session.directory, url,
    principals: session.principals.map(principal => ({ id: principal.id, role: principal.role, fingerprint: fingerprint(session.tokens.get(principal.id)!), tokenFile: tokenFile(session.directory, principal.id) })),
    deployKey, mergeCredential: observeOnly ? null : token ? 'token' : ghLogin ? 'gh' : 'deploy-key',
    health, status, profiles, drift: plan.drift,
    nextSteps: nextSteps(session, url, profiles, plan),
    release: { mode: session.delivery.policy.mode },
    ...(observeOnly ? { held: plan.actions.filter(action => action.state === 'held').map(action => ({ id: action.id, title: action.title, held: action.held! })) } : {}),
  }, 'the installation summary');
}

const shellWord = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

/** Exact `mainworks install ... --apply` command that resumes this install (GY-1413). */
export function resumeCommand(session: Pick<InstallSession, 'inputs'>) {
  const { inputs } = session;
  const value = (name: string, given: string | number | undefined | null) => given === undefined || given === null || given === '' ? [] : [`--${name}`, shellWord(String(given))];
  const values = (name: string, given: string[] | undefined) => (given ?? []).flatMap(item => value(name, item));
  const flag = (name: string, given: boolean | undefined) => given ? [`--${name}`] : [];
  const flags: Partial<Record<keyof InstallRequest, string[]>> = {
    provider: ['--provider', inputs.provider],
    repository: value('repo', inputs.repository),
    baseBranch: inputs.baseBranch !== 'main' ? value('base-branch', inputs.baseBranch) : [],
    domain: value('domain', inputs.domain), workers: value('workers', inputs.workers), port: value('port', inputs.port),
    producerProofs: values('producer-proof', inputs.producerProofs),
    reviewPolicy: value('review-policy', inputs.reviewPolicy),
    image: value('image', inputs.image), serverName: value('server-name', inputs.serverName),
    herdr: inputs.herdr === 'skip' ? ['--no-herdr'] : [],
    pushAuth: inputs.pushAuth ? ['--push-auth', 'gh'] : [],
  };
  return ['mainworks', 'install', ...Object.values(flags).flat(), ...flag('observe-only', inputs.observeOnly), '--apply'].join(' ');
}

/** `mainworks principal add|remove` (GY-1879): updates MAINWORKS_PRINCIPALS and reads back the served roster as admin. */
export async function applyRosterChange(session: InstallSession, record: InstallRecord, roster: RosterPrincipal[], change: { id: string; changed: boolean; entry: RosterPrincipal | null }) {
  const { context, deps, vault } = session;
  if (!record.url) throw new Error(`The installation record under ${session.directory} names no server URL; rerun mainworks install --apply first`);
  const standing = change.changed ? roster.filter(principal => principal.id !== change.id) : roster;
  for (const [principal, token] of await ensureTokens(session.directory, standing, vault, false)) session.tokens.set(principal, token);
  if (change.entry && !change.changed && !session.tokens.has(change.id)) throw new Error(`No credential is saved for ${change.id} under ${session.directory}, though the deployment serves it unchanged; nothing was minted or written. To issue it a new credential, run mainworks principal remove ${change.id}, then add it again`);
  const missing = standing.filter(principal => !session.tokens.has(principal.id));
  if (missing.length) throw new Error(`No credential is saved for ${missing.map(principal => principal.id).join(', ')} under ${session.directory}; rerun mainworks install --apply before editing the roster`);
  if (change.entry && change.changed) for (const [principal, token] of await ensureTokens(session.directory, [change.entry], vault, true)) session.tokens.set(principal, token);
  session.principals = roster;
  let deployment: { provider: Provider; service: string; variables: string[]; rewritten: boolean } | null = null;
  if (change.changed) {
    const principals = coreEnv(session).filter(value => value.name === 'MAINWORKS_PRINCIPALS');
    const { rewritten } = await writeDeploymentEnv(session, principals, 'merge');
    deployment = { provider: context.provider, service: context.service, variables: ['MAINWORKS_PRINCIPALS'], rewritten };
    await writeInstallRecord(session.directory, { ...record, principals: principalRecords(roster, session.tokens), updatedAt: isoNow(deps.now) }, vault);
    if (!change.entry) await rm(tokenFile(session.directory, change.id), { force: true });
  }
  const target = `${record.url.replace(/\/$/, '')}/api/principals`;
  const proofs = change.entry?.proofs ?? [];
  const readback = await pollUntil(40, deps.wait, async () => {
    const response = await adminRequest(session, record.url!, '/api/principals', { timeoutMs: 15_000 }).catch(() => null);
    const served = response?.ok ? (await response.json().catch(() => null))?.principals : null;
    if (!Array.isArray(served)) return null;
    const listed = served.find((principal: { id: string }) => principal.id === change.id);
    const servedProofs: string[] | undefined = proofs.length && listed ? listed.proofs ?? [] : undefined;
    if (change.entry ? listed && servedAs(listed, change.entry) && (!proofs.length || proofs.every(pattern => servedProofs!.includes(pattern))) : !listed) {
      return { url: target, principal: listed ? { id: listed.id, role: listed.role, sessionKind: listed.sessionKind ?? null, grants: listed.grants ?? [] } : null, principals: served.length, ...(servedProofs ? { proofAuthority: servedProofs } : {}) };
    }
    return null;
  });
  if (!readback) throw new Error(`${target} still ${change.entry ? `does not list ${change.id} as ${change.entry.role} with grants ${(change.entry.grants ?? []).join(', ') || 'none'}${change.entry.proofs?.length ? ` and proofs ${change.entry.proofs.join(', ')}` : ''}` : `lists ${change.id}`} after two minutes; the redeploy may still be in progress. Rerun the same command: it changes nothing and reads the roster back again`);
  return vault.scrub({ action: change.entry ? 'add' as const : 'remove' as const, repository: record.repository, installDirectory: session.directory, principal: change.entry ? { id: change.entry.id, role: change.entry.role, sessionKind: change.entry.sessionKind ?? null, grants: change.entry.grants ?? [], ...(change.entry.proofs?.length ? { proofs: change.entry.proofs } : {}) } : { id: change.id }, changed: change.changed, deployment, readback,
    ...(change.entry ? { tokenFile: tokenFile(session.directory, change.entry.id) } : {}) });
}

const servedAs = (listed: { role?: string; sessionKind?: string | null; grants?: string[] }, entry: RosterPrincipal) => listed.role === entry.role
  && (listed.sessionKind ?? null) === (entry.sessionKind ?? null) && [...(listed.grants ?? [])].sort().join(',') === [...(entry.grants ?? [])].sort().join(',');

async function adminRequest(session: InstallSession, baseUrl: string, path: string, options: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number } = {}) {
  const token = session.tokens.get(principalOfRole(session.principals, 'admin').id)!;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  return session.deps.fetch(`${baseUrl.replace(/\/$/, '')}${path}`, {
    ...(options.method ? { method: options.method } : {}),
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  });
}

async function pollUntil<T>(attempts: number, wait: (ms: number) => Promise<void>, check: () => Promise<T | null>): Promise<T | null> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await check();
    if (result !== null) return result;
    await wait(3_000);
  }
  return null;
}

async function verifyControlPlane(session: InstallSession, url: string, plan: InstallPlan) {
  const response = await adminRequest(session, url, '/api/status');
  if (!response.ok) throw new Error(`Authenticated /api/status failed (${response.status}); the server did not accept the generated admin credential`);
  const body = await response.json() as any;
  if (body?.actor?.role !== 'admin') throw new Error('The generated admin credential did not authenticate as an admin actor');
  if (String(body?.repository ?? '').toLowerCase() !== session.inputs.repository.toLowerCase()) throw new Error('The server is bound to a different repository than the one being installed');
  const action = plan.actions.find(entry => entry.id === 'mainworks.owner');
  if (action?.state === 'create') {
    const [name, email] = ['owner name', 'owner email'].map(field => action.values?.find(value => value.name === field)?.value);
    const response = await adminRequest(session, url, '/api/owner', { method: 'POST', body: { name, email } });
    if (!response.ok) throw new Error(`Recording the owner failed (${response.status}); run mainworks config owner "${name}" ${email}`);
  }
  return { actor: String(body.actor.id), role: String(body.actor.role), repository: String(body.repository) };
}

async function registerProfiles(session: InstallSession, url: string): Promise<ProfileRegistration> {
  if (session.inputs.observeOnly) return { repository: { connected: false, herdr: false, detail: `${OBSERVE_ONLY_HELD}: the repository is not connected and Herdr is left untouched` },
    master: { configured: false, kind: null, detail: `${OBSERVE_ONLY_HELD}: no master profile, supervisor unit or master loop is installed` }, workers: [], reviewers: [] };
  const { context, deps } = session;
  const runtimes = await (deps.detectRuntimes ?? detectRuntimes)(context.transport);
  const herdr = session.inputs.herdr === 'skip' ? { available: false, version: null, reason: '--no-herdr: Herdr was left untouched' } : await (deps.detectHerdr ?? detectHerdr)(context.transport);
  const workerIds = workerPrincipals(session.principals).map(principal => principal.id);
  const workers = workerProfiles(session.installId, workerIds, runtimes, principal => tokenFile(session.directory, principal));
  const master = masterRuntime(runtimes);
  const request: ProfileRequest = {
    root: session.root, url, cliPath: deps.cliPath ?? defaultCliPath(),
    hostId: deps.hostId ?? hostname(), installDirectory: session.directory,
    coordinatorToken: session.tokens.get(principalOfRole(session.principals, 'coordinator').id)!,
    workerTokens: workerIds.map(principal => ({ principal, token: session.tokens.get(principal)! })),
    runtimes, herdr, workers, reviewers: [], masterKind: master?.kind ?? null,
    ...(deps.runHerdr ? { runHerdr: deps.runHerdr } : {}),
    ...(session.inputs.pushAuth ? { pushAuth: session.inputs.pushAuth } : {}),
  };
  return deps.registerProfiles ? deps.registerProfiles(request) : (await import('./profiles.js')).registerLocalProfiles(request);
}

export function fullPlanCommand(session: Pick<InstallSession, 'inputs'>) {
  const { observeOnly: _observeOnly, herdr: _herdr, ...inputs } = session.inputs;
  return resumeCommand({ inputs: inputs as InstallSession['inputs'] }).replace(/ --apply$/, ' --plan');
}

function nextSteps(session: InstallSession, url: string, profiles: ProfileRegistration, plan: InstallPlan) {
  const steps = [`Open ${url} and sign in with the credential in ${adminTokenFile(session)}.`];
  if (session.inputs.observeOnly) return [...steps,
    `Observation-only: the control plane is deployed and nothing ${session.inputs.repository} or its product owns was changed. Held for a later full install: ${plan.actions.filter(action => action.state === 'held').map(action => action.id).join(', ')}.`,
    `Rerun "${fullPlanCommand(session)}" (this install's inputs without --observe-only) to see what the full install would change before applying it.`,
  ];
  steps.push(
    'State the first goal on Home (New task); the supervised master loop plans, dispatches, reviews and merges it.',
    `The merge writer trial-merges each submitted head and pushes ${session.inputs.baseBranch} with ${session.inputs.pushAuth ? "the operator's gh login (--push-auth gh)" : 'the deploy key alone'}; no GitHub App, webhook, pull request or branch protection is involved, and reviews run as control-plane reviewer sessions (mainworks master environments --apply writes their profiles).`,
  );
  if (!profiles.workers.length) steps.push('No authenticated agent runtime was found on this machine; sign in to a supported runtime and rerun --apply, or add a worker profile with "mainworks master worker add".');
  if (!session.principals.some(principal => principal.role === 'producer')) steps.push('No proof producer was created. Add one with --producer-proof NAME for each proof that CI may submit; a producer must never be given to an implementation worker.');
  steps.push('Never copy an admin, coordinator, or producer credential into a worker session.');
  return steps;
}
