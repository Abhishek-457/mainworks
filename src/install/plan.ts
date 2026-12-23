import { installedComposeNames } from "../../bin/legacy-names.mjs";
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { configName } from '../model/repository-policy.js';
import { requiredPullRequestChecks } from '../model/delivery-policy.js';
import { carriesCredential, variableMarker, type AdapterObservation } from './adapters.js';
import { orgDeployKeysPreflight } from './org-deploy-keys.js';
import { githubCli } from './github.js';
import { DEPLOY_KEY_FILE } from './deploy-key.js';
import { MERGE_TOKEN_FILE } from './merge-token.js';
import { detectHerdr } from './runtimes.js';
import { generatedManifestScript } from './generated-files.js';
import { projectDeliveryVariable } from '../project-applications.js';
import { projectDeliveryAssignment } from '../model-boundary/project-applications.js';
import { delegationLimitAssignments, delegationLimitVariables } from './limits.js';
import { fingerprint, principalsVariable, type Vault } from './secrets.js';
import { herdrPluginBinding } from '../repository-setup.js';
import { sshOrigin } from '../merger-mode.js';
import { herdrViaEnv } from '../master/herdr.js';
import { type Transport } from './transport.js';
import { pushEnvironment } from '../merge-writer/executor.js';
import { localDatabaseVariable } from './local.js';
import { durableCheckoutPreflight } from './loop-unit.js';
import { underTestRunner } from '../runtime-environment.js';
import { deployUnitOf, perInstallUnits, proposedInstallUnits, userUnitDirectory } from './units.js';
import { unitPrefix } from './layout.js';
import { userLauncherPath, userLauncherState } from './cli-release.js';
import { REDACTED, SERVER_PORT, type EnvValue, type InstallPlan, type PlanAction, type PlanDrift, type PlanValue, type PreflightItem, type Provider } from './types.js';
import type { InstallSession } from './index.js';

export const scrubClean = <T>(vault: Vault, value: T, label: string): T => { vault.assertClean(JSON.stringify(value), label); return vault.scrub(value); };
export const gitIn = (root: string, ...args: string[]) => { try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
export const usesDeployKeySsh = (session: InstallSession) => session.delivery.merger === 'control-plane' && !session.inputs.observeOnly && !session.inputs.pushAuth;

export const OBSERVE_ONLY_HELD = 'held by observation-only (--observe-only)';
export const held = (action: Omit<PlanAction, 'state' | 'held'>, reason: string): PlanAction => ({ ...action, state: 'held', held: `${OBSERVE_ONLY_HELD}: ${reason}` });

export function coreEnv(session: InstallSession): EnvValue[] {
  const { context, inputs } = session;
  const local = context.provider === 'local';
  const names = context.composeNames ?? installedComposeNames('', context.installId);
  const databaseUrl = local ? localDatabaseVariable(context) : `postgres://${names.user}:${context.databasePassword}@db:5432/${names.database}`;
  const capacity = delegationLimitAssignments(session.principals);
  return [
    { name: 'HOST', value: local ? '127.0.0.1' : '0.0.0.0', secret: false },
    { name: 'PORT', value: String(local ? context.port : SERVER_PORT), secret: false },
    { name: 'DATABASE_URL', value: databaseUrl, secret: carriesCredential('DATABASE_URL') },
    { name: 'MAINWORKS_PRINCIPALS', value: principalsVariable(session.principals, session.tokens), secret: true },
    { name: 'GITHUB_REPOSITORY', value: inputs.repository, secret: false },
    { name: 'GITHUB_BASE_BRANCH', value: inputs.baseBranch, secret: false },
    ...delegationLimitVariables.map(name => ({ name, value: capacity.variables[name], secret: false })),
    ...(session.generatedFiles.assignment ? [{ name: session.generatedFiles.assignment.variable, value: session.generatedFiles.assignment.value, secret: false }] : []),
    ...(session.repositoryPolicy?.assignment ? [{ name: session.repositoryPolicy.assignment.variable, value: session.repositoryPolicy.assignment.value, secret: false }] : []),
    { name: projectDeliveryVariable, value: projectDeliveryAssignment(session.delivery.policy).value, secret: false },
    // GY-4491: the database bound from the volume's headroom, and the line lead status shows for how it was chosen.
    ...(session.databaseBound ? [
      { name: 'MAINWORKS_DATABASE_MAX_BYTES', value: String(session.databaseBound.bytes), secret: false },
      { name: 'MAINWORKS_DATABASE_MAX_BYTES_REASON', value: session.databaseBound.reason, secret: false },
    ] : []),
    ...(context.repoCheckout ? [{ name: 'MAINWORKS_REPOSITORY_ROOT', value: local ? context.repoCheckout : '/repo', secret: false }] : []),
  ];
}

const PENDING = 'generated on apply';
export const planValue = (value: EnvValue, materialized: boolean): PlanValue => value.secret
  ? { name: value.name, value: REDACTED, secret: true, ...(materialized ? { fingerprint: fingerprint(value.value) } : { note: PENDING }) }
  : { name: value.name, value: value.value, secret: false };

function variableDrift(session: InstallSession, action: string, values: EnvValue[], observed: Record<string, string>): PlanDrift[] {
  if (!Object.keys(observed).length) return [];
  return values.flatMap(value => {
    if (value.secret && !session.materialized) return [];
    const expected = variableMarker(value.name, value.value), current = observed[value.name];
    if (current === undefined) return [{ action, field: value.name, expected, observed: 'absent' }];
    return current === expected ? [] : [{ action, field: value.name, expected, observed: current }];
  });
}

export const GITHUB_CLI_SCOPES = ['repo'] as const;

/** Validates the `gh` login and (under `--push-auth gh`, GY-3269) that `gh auth token` works in `pushEnvironment`. */
export function githubCliPreflight(provider: Provider, status: { code: number; stdout: string; stderr?: string }, repository: string, pushAuth?: 'gh', token?: { code: number } | null): PreflightItem {
  const needed = [...GITHUB_CLI_SCOPES];
  if (status.code !== 0) return { name: 'GitHub CLI', ok: false, detail: 'gh is missing or not authenticated', fix: `Install GitHub CLI and run: gh auth login --scopes ${needed.join(',')} (the account must administer ${repository})` };
  const listed = /Token scopes:\s*(.*)/.exec(`${status.stdout}\n${status.stderr ?? ''}`)?.[1];
  const heldScopes = listed === undefined ? null : [...listed.matchAll(/[\w:-]+/g)].map(match => match[0]);
  const lacking = heldScopes ? needed.filter(scope => !heldScopes.includes(scope)) : [];
  if (lacking.length) return { name: 'GitHub CLI', ok: false, detail: `the gh login lacks scope ${lacking.join(', ')} (${provider} needs ${needed.join(', ')})`, fix: `Run: gh auth refresh --scopes ${needed.join(',')}` };
  if (pushAuth && token && token.code !== 0) return { name: 'GitHub CLI', ok: false, detail: 'the gh login answers here, but gh auth token fails in the push child\'s environment: a login kept in the system keyring reaches it only over the session bus, and an ambient GH_TOKEN is not inherited', fix: 'Run the install from a session whose keyring is unlocked (a desktop login), or pipe a fine-grained token instead: --merge-token-stdin' };
  return { name: 'GitHub CLI', ok: true, detail: pushAuth
    ? `the merge writer fetches and pushes ${repository} over https with this gh login, whose token reaches git only at the moment of each push`
    : `authenticated for the deploy key and the release wiring with ${heldScopes ? `scopes ${needed.join(', ')}` : 'unlisted scopes'}` };
}

export const httpsOrigin = (repository: string) => `https://github.com/${repository}.git`;
const sshRepositoryOf = (url: string) => /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)(.+?)(?:\.git)?$/.exec(url)?.[1];

export function samlRefusal(output: string): string | null {
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (/\b(?:SAML|SSO|single sign-?on)\b/i.test(line)) return line.slice(0, 300);
  }
  return null;
}

/** GY-3269: probes whether an SSH fetch of `origin` is refused with SAML/SSO. */
export async function samlRefusedFetch(root: string, repository: string, transport: Pick<Transport, 'exec'>): Promise<string | null> {
  if (sshRepositoryOf(gitIn(root, 'remote', 'get-url', 'origin'))?.toLowerCase() !== repository.toLowerCase()) return null;
  const probe = await transport.exec('ssh', ['-o', 'BatchMode=yes', 'git@github.com', `git-upload-pack '${repository}.git'`], { allowFailure: true, timeout: 20_000 });
  return probe.code === 0 ? null : samlRefusal(`${probe.stdout}\n${probe.stderr}`);
}

/** GY-2940 / GY-3269: checks that `origin` pushes to `repository` over SSH and probes SAML SSO fetch refusal. */
export async function repositoryOriginPreflight(root: string, repository: string, transport: Pick<Transport, 'exec'>): Promise<PreflightItem> {
  const ssh = sshOrigin(repository);
  const origin = gitIn(root, 'remote', 'get-url', '--push', 'origin');
  if (sshRepositoryOf(origin)?.toLowerCase() === repository.toLowerCase()) {
    const saml = await samlRefusedFetch(root, repository, transport);
    if (saml) return { name: 'Repository', ok: true, detail: `origin's SSH fetch of ${repository} is refused with SAML SSO (${saml}); fetch over https and push over SSH instead`, fix: `git remote set-url origin ${httpsOrigin(repository)} && git remote set-url --push origin ${ssh} — install --apply sets both; or reinstall with --push-auth gh, which fetches and pushes over https with the gh login and no deploy key` };
    return { name: 'Repository', ok: true, detail: `origin pushes to ${origin}, which the merge writer's deploy key pushes over SSH` };
  }
  const flag = gitIn(root, 'config', '--get-all', 'remote.origin.pushurl') ? ' --push' : '';
  return { name: 'Repository', ok: false, detail: origin ? `origin pushes to ${origin}, and the merge writer pushes ${repository} with the SSH deploy key alone` : `the checkout names no origin, and the merge writer pushes ${repository} with the SSH deploy key alone`, fix: `git remote set-url${flag} origin ${ssh}` };
}

function deployKeyAction(session: InstallSession): PlanAction {
  const { inputs } = session;
  if (inputs.mergeToken) return inputs.observeOnly ? held({ id: 'github.merge-token', target: 'github', title: 'Store the merge writer\'s token' }, 'no token is stored, so the merge writer cannot push')
    : { id: 'github.merge-token', target: 'github', state: existsSync(resolve(session.directory, MERGE_TOKEN_FILE)) ? 'update' : 'create', title: `Store the merge writer's fine-grained token piped to stdin (${resolve(session.directory, MERGE_TOKEN_FILE)}, mode 0600; Contents read/write on ${inputs.repository} only); the merge writer fetches and pushes ${inputs.baseBranch} over https with it, and no deploy key, GitHub App, webhook or branch protection is set up` };
  if (inputs.pushAuth) return inputs.observeOnly ? held({ id: 'github.push-auth', target: 'github', title: `Push with the operator's gh login` }, 'no master loop is installed to push')
    : { id: 'github.push-auth', target: 'github', state: 'satisfied', title: `No deploy key: the merge writer fetches and pushes ${inputs.baseBranch} over https with the operator's gh login, whose token answers git's credential prompt at the moment of each push and is never written to disk or handed to any session` };
  const title = 'Generate the merge writer\'s deploy key';
  if (inputs.observeOnly) return held({ id: 'github.deploy-key', target: 'github', title: `${title} and register it on ${inputs.repository}` }, 'no deploy key is generated or registered, so the merge writer cannot push');
  const file = resolve(session.directory, DEPLOY_KEY_FILE);
  return { id: 'github.deploy-key', target: 'github', state: existsSync(file) ? 'update' : 'create', title: `${title} (${file}, mode 0600) when absent and register it read-write on ${inputs.repository} through the gh login unless already listed; the merge writer pushes ${inputs.baseBranch} with it, and no GitHub App, webhook or branch protection is set up` };
}

/** GY-3653: true for an existing install whose deploy key is already registered and on disk. */
export function existingDeployKeyRegistered(session: Pick<InstallSession, 'record' | 'directory' | 'inputs'>): boolean {
  return !!session.record?.deployment && !session.inputs.observeOnly && !session.inputs.mergeToken && !session.inputs.pushAuth && existsSync(resolve(session.directory, DEPLOY_KEY_FILE));
}

/** Observe preflight once; apply refuses the same plan before writing anything. */
export async function buildPlan(session: InstallSession): Promise<InstallPlan> {
  const { adapter, context, record } = session;
  const observeOnly = !!session.inputs.observeOnly;
  const preflight = await adapter.preflight(context);
  const gh = githubCli(context.transport);
  if (!existingDeployKeyRegistered(session)) {
    preflight.push(githubCliPreflight(context.provider, await gh(['auth', 'status'], { allowFailure: true }), session.inputs.repository, session.inputs.pushAuth,
      session.inputs.pushAuth ? await gh(['auth', 'token'], { allowFailure: true, env: pushEnvironment({ pushAuth: 'gh' }) }) : null));
    if (!session.inputs.observeOnly && !session.inputs.mergeToken && !session.inputs.pushAuth) {
      const orgKeys = await orgDeployKeysPreflight(gh, session.inputs.repository);
      if (orgKeys) preflight.push(orgKeys);
    }
  }
  if (usesDeployKeySsh(session)) preflight.push(await repositoryOriginPreflight(session.root, session.inputs.repository, context.transport));
  if (!underTestRunner()) preflight.push(durableCheckoutPreflight(session.root));
  preflight.push(session.generatedFiles.error
    ? { name: 'Generated-file manifest', ok: false, detail: session.generatedFiles.error, fix: `Fix ${generatedManifestScript} so \`node ${generatedManifestScript} --manifest\` prints the generated files as JSON, then rerun` }
    : { name: 'Generated-file manifest', ok: true, detail: session.generatedFiles.assignment ? `declares ${session.generatedFiles.assignment.value}` : 'the repository declares no generated files' });
  if (session.repositoryPolicy?.error) preflight.push({ name: 'Repository policy', ok: false, detail: session.repositoryPolicy.error, fix: `Correct the risk, review and e2e sections of ${configName({ existsSync }, { join }, session.root)}, then rerun` });
  const herdr = await herdrAction(session);
  const observation = preflight.every(item => item.ok) ? await adapter.observe(context) : { installed: false, compute: false, database: false, app: false, url: null, variables: {}, detail: ['provider preflight is incomplete; the installation was not inspected'] } as AdapterObservation;
  const core = coreEnv(session);
  const drift: PlanDrift[] = [];
  const actions: PlanAction[] = [];
  const existing = !!record || observation.installed;
  actions.push({
    id: 'local.credentials', target: 'local', state: (observeOnly ? session.materialized || !!record : !!record) ? 'satisfied' : 'create',
    title: `Generate one credential per principal under ${session.directory} (mode 0600) and never write it to the repository`,
    values: session.principals.map(principal => {
      const token = session.tokens.get(principal.id);
      const undeclaredDeployed = record?.principals.some(deployed => deployed.id === principal.id && deployed.role === 'admin' && deployed.sessionKind !== 'human');
      const role = `${principal.role}${principal.proofs?.length ? ` limited to ${principal.proofs.join(', ')}` : ''}${principal.sessionKind ? ` (${principal.sessionKind})` : ''}${undeclaredDeployed ? '; deployed without a sessionKind, this apply declares it human' : ''}`;
      return { name: principal.id, value: REDACTED, secret: true, note: token ? role : `${role}; ${PENDING}`, ...(token ? { fingerprint: fingerprint(token) } : {}) };
    }),
  });
  actions.push(...adapter.plan(context, observation));
  const coreDrift = variableDrift(session, 'provider.env.core', core, observation.variables);
  drift.push(...coreDrift);
  const namesUnknown = observation.installed && observation.variablesObserved !== true && observeOnly;
  actions.push({ id: 'provider.env.core', target: 'provider', state: !observation.installed ? 'create' : coreDrift.length || namesUnknown ? 'update' : 'satisfied', title: `Set the control-plane variables on the application service${namesUnknown ? '; the deployed variable names are unknown (observation-only reads no values), so every one is written again and no drift is reported' : ''}`, values: core.map(value => planValue(value, session.materialized)), drift: coreDrift });
  actions.push({ id: 'provider.deploy', target: 'provider', state: observation.app ? 'update' : 'create', title: 'Deploy the application and wait for it to become healthy' });
  actions.push({ id: 'provider.url', target: 'provider', state: observation.url ? 'satisfied' : 'create', title: context.domain ? `Bind ${context.domain} to the service over HTTPS` : 'Obtain the public HTTPS URL of the service', values: observation.url ? [{ name: 'url', value: observation.url, secret: false }] : [] });
  actions.push({ id: 'verify.health', target: 'mainworks', state: 'update', title: 'Verify GET /healthz returns {"ok":true}' });
  actions.push(deployKeyAction(session));
  actions.push({ id: 'verify.status', target: 'mainworks', state: 'update', title: 'Verify authenticated GET /api/status reports the admin actor and the managed repository' });
  const change = 'change it with mainworks config owner "NAME" EMAIL';
  if (existing) actions.push({ id: 'mainworks.owner', target: 'mainworks', state: 'satisfied', title: `Keep the owner commits are authored by; ${change}` });
  else {
    const read = async (key: string) => (await session.context.transport.exec('git', ['config', '--global', key], { allowFailure: true })).stdout.trim();
    const [name, email] = [await read('user.name'), await read('user.email')];
    if (!name || !email) actions.push({ id: 'mainworks.owner', target: 'mainworks', state: 'held', held: 'git config names no user.name and user.email', title: `Author commits as Mainworks until the owner is named: ${change}` });
    else actions.push({ id: 'mainworks.owner', target: 'mainworks', state: 'create', title: `Author every commit as '${name} (Mainworks) <${email}>'; ${change}`,
      values: [{ name: 'owner name', value: name, secret: false }, { name: 'owner email', value: email, secret: false }] });
  }
  const launcher = userLauncherPath(session.deps.home);
  actions.push({
    id: 'local.launcher', target: 'local', state: userLauncherState(session.deps.home),
    title: `Install the stable mainworks launcher at ${launcher} so mainworks runs this install's current CLI from any terminal`,
    values: [{ name: 'launcher', value: launcher, secret: false }],
  });
  if (observeOnly) actions.push(
    held({ id: 'local.workers', target: 'local', title: 'Generate worker principals and their credentials' }, 'no worker principal is installed'),
    held({ id: 'local.profiles', target: 'local', title: 'Register master, reviewer, and worker profiles for authenticated agent runtimes on this machine' }, 'no profile, supervisor unit or master loop is installed or started'),
    held({ id: 'local.herdr', target: 'local', title: "Link and enable Herdr's mainworks plugin for this repository" }, 'Herdr is left untouched'));
  else {
    actions.push({ id: 'local.profiles', target: 'local', state: record?.profiles.length ? 'satisfied' : 'create', title: 'Register master, reviewer, and worker profiles for authenticated agent runtimes on this machine' });
    if (context.provider === 'compose' || context.provider === 'local') {
      const units = (() => { try { return proposedInstallUnits(session.root, session.inputs.repository, userUnitDirectory()); } catch { return perInstallUnits(session.inputs.repository, unitPrefix(session.root)); } })();
      actions.push({ id: 'local.units', target: 'local', state: existsSync(join(userUnitDirectory(), deployUnitOf(units))) ? 'satisfied' : 'create',
        title: 'Run the master loop under mainworks-master.service (master run) and the continuous deploy under mainworks-deploy.service (upgrade --watch: each new base tip built, restarted, health-checked, rolled back on failure); master init installs both',
        values: [{ name: 'mainworks-master.service', value: units.master, secret: false }, { name: 'mainworks-deploy.service', value: deployUnitOf(units), secret: false }] });
    }
    actions.push(herdr);
  }
  if (record && record.provider !== context.provider) drift.push({ action: 'local.credentials', field: 'provider', expected: context.provider, observed: record.provider });
  if (record && record.repository.toLowerCase() !== session.inputs.repository.toLowerCase()) drift.push({ action: 'local.credentials', field: 'repository', expected: session.inputs.repository, observed: record.repository });
  if (record && (record.domain ?? null) !== (context.domain ?? null)) drift.push({ action: 'provider.url', field: 'domain', expected: context.domain ?? 'provider-assigned', observed: record.domain ?? 'provider-assigned' });
  for (const deployed of record?.principals ?? []) {
    if (deployed.role !== 'admin') continue;
    const planned = session.principals.find(principal => principal.id === deployed.id);
    if (!planned || planned.sessionKind !== 'human' || deployed.sessionKind === 'human') continue;
    drift.push({ action: 'local.credentials', field: 'sessionKind', expected: `${planned.id} declared sessionKind human`,
      observed: `${deployed.id} declares ${deployed.sessionKind ? `sessionKind ${deployed.sessionKind}` : 'no sessionKind'}; human-only requests have no one who can answer them` });
  }
  const { policy, committed } = session.delivery;
  return scrubClean<InstallPlan>(session.vault, {
    version: 1, repository: session.inputs.repository, provider: context.provider, installId: session.installId,
    installDirectory: session.directory, baseBranch: session.inputs.baseBranch, reviewPolicy: session.reviewPolicy,
    domain: context.domain, url: observation.url ?? record?.url ?? null, existing, secretsRedacted: true,
    preflight, principals: session.principals, actions, drift,
    humanSteps: [
      'Authenticate the provider CLI and GitHub CLI once (the installer prints the exact command when either is missing).',
      'Approve the printed plan before rerunning with --apply.',
    ],
    delivery: { mode: policy.mode, committed, preMerge: requiredPullRequestChecks(policy),
      perCandidate: policy.mode === 'per-pr' ? [] : policy.mergeGate.perCandidate.map(entry => entry.check) }, ...(observeOnly ? { observeOnly: true } : {}),
  }, 'the installation plan');
}

async function herdrAction(session: InstallSession): Promise<PlanAction> {
  const { deps, context, inputs } = session;
  const state = await (deps.detectHerdr ?? detectHerdr)(context.transport);
  const run = deps.runHerdr ?? (async (args: string[]) => { const call = herdrViaEnv(args, null); const result = await context.transport.exec(call.command, call.args, { allowFailure: true, timeout: 30_000 }); return result.code === 0 ? result.stdout : ''; });
  const binding = state.available && inputs.herdr !== 'skip' ? await herdrPluginBinding(run, undefined, session.installId) : null;
  const title = inputs.herdr === 'skip' ? 'Leave Herdr untouched (--no-herdr): the mainworks plugin is neither linked nor reconfigured'
    : !state.available ? 'Herdr is not installed on this machine; nothing to link, and workers start from the CLI'
    : binding ? `Herdr's mainworks plugin is already bound to ${binding.bound}; it keeps that server`
    : "Link and enable Herdr's mainworks plugin for this repository (herdr plugin link, write the plugin config.json installs entry, herdr plugin enable)";
  return { id: 'local.herdr', target: 'local', state: inputs.herdr === 'skip' || !state.available || binding ? 'satisfied' : 'create', title };
}
