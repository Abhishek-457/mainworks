import { randomUUID } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { authorEnvironment } from './check-in-author.js';
import { containedInstall, npmCiEnvironment } from './cli/test-isolation.js';
import { loopCodeRoot } from './daemon/checkout-state.js';
import { checkoutTrustRefusals } from './harness.js';
import { ensureHerdrBinary, ensureHerdrServer, ensureHerdrWorkspace, HerdrSetupFailure, herdrSync, hostHerdrDeps, withLocalBin, type HerdrHostDeps } from './herdr-host.js';
import { stateDirectory } from './install/layout.js';
import { installDirectory, readInstallRecord } from './install/secrets.js';
import { installIdFor } from './install/types.js';
import { readLandlockAbi } from './landlock.js';
import { loadStoredMasterConfig, recordHerdrWorkspace, recordSupervision } from './master/config.js';
import { mergeWriterSettings } from './master/merge-writer-settings.js';
import { coordinatorCheckoutRefusal, coordinatorCheckoutRoot, dirtyCheckoutPaths, readCoordinatorCheckout } from './master/profiles.js';
import { mergeWriterRemote, pushEnvironment } from './merge-writer/executor.js';
import { onboardingBranch, onboardingCasePath } from './model/onboarding-work.js';
import { configName } from './model/repository-policy.js';
import { fileOnboardingWork, onboardingChecks, onboardingFirstCase } from './onboarding.js';
import { installArgv, packageManager } from './package-manager.js';
import { herdrPluginBinding, herdrPluginEnabled, liftLoopPins, readLoopCode, removeHeldCliPin } from './repository-setup.js';
import { masterCredential, planeRequest } from './setup-from-zero.js';
import { readTailnet } from './tailnet.js';
import { applyTailnetCommand, hostGithubLogin, lastLines, masterJson, recordedCredentialAnswers, type CliResult, type UpDependencies, type UpEvent, type UpHerdr, type UpRequest } from './up.js';

export const readToken = async (file: unknown, read: (path: string) => Promise<string> = path => readFile(path, 'utf8')) => {
  const token = typeof file === 'string' && file ? (await read(file).catch(() => '')).trim() : '';
  return token.length >= 32 ? token : null;
};

export async function mintSignIn(server: string, file: string | null, fetcher: typeof fetch = fetch, token = ''): Promise<string | null> {
  if (!token) token = await readToken(file) ?? '';
  if (token.length < 32) return null;
  const base = server.replace(/\/+$/, '');
  const response = await fetcher(`${base}/api/sign-in-links`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: '{}', signal: AbortSignal.timeout(30_000) });
  const code = response.ok ? ((await response.json()) as { code?: string }).code : null;
  return typeof code === 'string' ? `${base}/#sign-in=${code}` : null;
}

/** Spend a host install's one-time claim (`SERVER/#claim=CODE`) for the admin credential it yields. */
export async function redeemSignInClaim(link: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  const match = link.match(/^(https?:\/\/[^#]+?)[/]*#claim=([A-Za-z0-9_-]{16,200})$/);
  if (!match) return null;
  const response = await fetcher(`${match[1]}/api/signin/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: match[2] }), signal: AbortSignal.timeout(30_000) });
  const token = response.ok ? ((await response.json()) as { token?: string }).token : null;
  return typeof token === 'string' && token.length >= 32 ? token : null;
}

export const mainworksGitIdentity = { GIT_AUTHOR_NAME: 'Mainworks', GIT_AUTHOR_EMAIL: 'mainworks@localhost', GIT_COMMITTER_NAME: 'Mainworks', GIT_COMMITTER_EMAIL: 'mainworks@localhost' } as const;

/** Publish onboarding files as one commit on `mainworks/onboarding` above the base tip using a scratch index. */
export async function publishOnboarding(root: string, repository: string, run: (program: string, args: string[], env?: Record<string, string>) => string, workflows: readonly string[] = []): Promise<{ commit: string } | null> {
  const child = (program: string, args: string[], env?: Record<string, string>) => {
    try { return run(program, args, env); } catch (error: any) { error.argv = [program, ...args]; if (typeof error?.stderr !== 'string') error.stderr = ''; throw error; }
  };
  const git = (args: string[], env?: Record<string, string>) => child('git', args, env);
  const declaration = configName({ existsSync }, { join }, root);
  const requiredFiles = ['AGENTS.md', declaration];
  const candidateFiles = ['AGENTS.md', '.gitignore', declaration, onboardingCasePath];
  const missing = [...requiredFiles, ...workflows].filter(file => !existsSync(resolve(root, file)));
  if (missing.length) throw new Error(`publishOnboarding refuses: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing from ${root}; rerun mainworks init --scan --apply, then mainworks up`);
  const installId = installIdFor(repository), record = await readInstallRecord(installDirectory(installId)).catch(() => null);
  const resolved = mergeWriterSettings(record?.pushAuth ? { mergeWriter: { pushAuth: record.pushAuth } } : {}, installId);
  const credential = resolved.pushAuth || existsSync(resolved.tokenFile ?? '') || existsSync(resolved.deployKeyFile ?? '') ? resolved : undefined;
  const remote = mergeWriterRemote(repository, credential), credentialEnvironment = credential ? pushEnvironment(resolved) : undefined;
  const base = record?.baseBranch ?? child('gh', ['repo', 'view', repository, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name']).trim();
  git(['fetch', '--quiet', remote, base], credentialEnvironment);
  const baseCommit = git(['rev-parse', 'FETCH_HEAD']).trim(), index = resolve(stateDirectory(root), `onboarding-index.${process.pid}`);
  await mkdir(dirname(index), { recursive: true });
  try {
    const env = { GIT_INDEX_FILE: index };
    git(['read-tree', baseCommit], env);
    const present = [...new Set([...candidateFiles, ...workflows])].filter(file => existsSync(resolve(root, file)));
    if (present.length) git(['add', '--', ...present], env);
    const tree = git(['write-tree'], env).trim();
    if (tree === git(['rev-parse', `${baseCommit}^{tree}`]).trim()) return null;
    const global = (key: string) => { try { return String(git(['config', '--global', key])).trim(); } catch { return ''; } };
    const [name, email] = [global('user.name'), global('user.email')], date = git(['show', '-s', '--format=%cI', baseCommit]);
    const dated = { ...env, ...mainworksGitIdentity, ...authorEnvironment(name && email ? { name, email } : null), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    const commit = git(['commit-tree', tree, '-p', baseCommit, '-m', 'Add Mainworks onboarding: coordination instructions, configuration and delivery workflows'], dated).trim();
    git(['push', '--force', remote, `${commit}:refs/heads/${onboardingBranch}`], credentialEnvironment);
    return { commit };
  } finally { await rm(index, { force: true }); }
}

export function upDependencies(root: string, cliPath: string, request: UpRequest, emit: (event: UpEvent) => void): UpDependencies & { children: Set<ChildProcess> } {
  const children = new Set<ChildProcess>();
  const serverUrl = async () => request.url || String((await masterJson(root))?.url ?? '') || (await readInstallRecord(installDirectory(installIdFor(request.repository))).catch(() => null))?.url || null;
  const masterToken = async () => { const url = await serverUrl(); return url ? (await masterCredential(root, url))?.token ?? null : null; };
  const planeCall = async (path: string) => { const url = await serverUrl(), token = await masterToken(); return url && token ? planeRequest(url, token)(path) : null; };
  const childIn = (command: string, args: string[], input?: string, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => new Promise<CliResult>(accept => {
    const child = spawn(command, args, { cwd: options.cwd ?? root, ...(options.env ? { env: options.env } : {}), stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== undefined) child.stdin!.end(input);
    let stdout = '', stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    child.on('error', error => accept({ code: 1, stdout, stderr: String(error.message ?? error) }));
    child.on('close', code => accept({ code: code ?? 1, stdout, stderr }));
  });
  return {
    root, emit, serverUrl, masterToken, children,
    gh: (args, input) => childIn('gh', args, input),
    git: args => childIn('git', args),
    installDirectory: () => installDirectory(installIdFor(request.repository)),
    controlPlaneAnswers: async () => {
      const url = await serverUrl();
      const response = url ? await fetch(new URL('/healthz', url), { signal: AbortSignal.timeout(15_000) }).catch(() => null) : null;
      return !!response?.ok && (await response.json().catch(() => null))?.ok === true;
    },
    npmCi: async cwd => {
      const argv = installArgv(packageManager(cwd));
      try { const install = containedInstall(cwd, argv); return { ...await childIn(install.command, install.args, undefined, { cwd, env: npmCiEnvironment() }), command: [install.command, ...install.args].join(' ') }; }
      catch (error: any) { return { code: 1, command: argv.join(' '), stderr: String(error?.message ?? error) }; }
    },
    publishOnboarding: workflows => publishOnboarding(root, request.repository, (program, args, env) => execFileSync(program, args, { cwd: root, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env: { ...process.env, ...env } } : {}) }), workflows),
    cliCheckout: async () => { const checkout = await readCoordinatorCheckout(coordinatorCheckoutRoot(cliPath)); return { root: checkout.root, dirty: dirtyCheckoutPaths(checkout) }; },
    landlockAbi: readLandlockAbi,
    loopRefusal: async () => {
      const recorded = (await masterJson(root))?.cliPath;
      return coordinatorCheckoutRefusal(await readCoordinatorCheckout(coordinatorCheckoutRoot(typeof recorded === 'string' && recorded ? recorded : cliPath)), 'the master loop');
    },
    loopCode: async () => readLoopCode(root, { cliPath }),
    removeHeldCliPin: async () => removeHeldCliPin(loopCodeRoot(cliPath, root)),
    liftLoopPins: async () => liftLoopPins(root, { repository: request.repository }),
    fileOnboarding: async (commit, operatorTokenFile, requestId) => {
      const server = await serverUrl(), token = await readToken(operatorTokenFile);
      return server && token ? fileOnboardingWork({ server, token, commit, checks: await onboardingChecks(root), caseId: await onboardingFirstCase(root), host: hostname(), path: resolve(stateDirectory(root), 'onboarding'), requestId }) : null;
    },
    work: async () => (await planeCall('work-snapshot?view=bounded'))?.work ?? null,
    signIn: async (file, token) => { const url = await serverUrl(); return url ? mintSignIn(url, file, fetch, token) : null; },
    redeemClaim: redeemSignInClaim,
    tailnet: readTailnet, applyTailnet: applyTailnetCommand,
    herdr: upHerdr(root, request.repository), operatorToken: readToken,
    sleep: ms => new Promise(accept => setTimeout(accept, ms)), now: () => Date.now(),
    cli: (args, options = {}) => new Promise((accept, reject) => {
      const child = spawn(process.execPath, [cliPath, ...args], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], ...(options.signal ? { signal: options.signal } : {}), env: { ...process.env, ...options.env, PATH: withLocalBin(process.env.PATH) } });
      children.add(child);
      child.on('exit', () => children.delete(child));
      let stdout = '', pending = '', stderr = '', firstStderr: string | undefined;
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => {
        pending += chunk; stderr = (stderr + chunk).slice(-64_000);
        const lines = pending.split('\n'); pending = lines.pop() ?? '';
        for (const line of lines) { if (firstStderr === undefined && line.trim()) firstStderr = line.slice(0, 4_000); if (!request.agent) process.stderr.write(`${line}\n`); options.onLine?.(line); }
      });
      child.on('error', reject);
      child.on('close', code => {
        if (pending) options.onLine?.(pending);
        if (firstStderr === undefined && pending.trim()) firstStderr = pending.slice(0, 4_000);
        accept({ code: code ?? 1, stdout, stderr, ...(firstStderr === undefined ? {} : { firstStderr }) });
      });
      child.stdin.end(options.stdin ?? '');
    }),
    credentialAnswers: async admin => { const url = await serverUrl(); return url ? recordedCredentialAnswers(root, url, fetch, admin) : []; },
    checkoutTrust: async checkout => {
      const hostId = (await loadStoredMasterConfig(root).catch(() => null))?.hostId;
      return hostId ? planeCall('agent-registry/document').then(doc => doc ? checkoutTrustRefusals(checkout, doc, hostId) : [], () => []) : [];
    },
    status: () => planeCall('status'),
    supervise: async () => ({ operatorLogin: (await recordSupervision(root, 'supervised', hostGithubLogin())).operatorLogin }),
  };
}

export function upHerdr(root: string, repository: string, deps: HerdrHostDeps = hostHerdrDeps()): UpHerdr {
  const runHerdr = (args: string[]) => herdrSync(args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }, null);
  return {
    binary: () => ensureHerdrBinary(deps),
    server: async (binary, installId) => ({ ...await ensureHerdrServer(deps, binary, null, installId), workspace: await ensureHerdrWorkspace(deps, binary, null, root, `mainworks-${installId}`) }),
    record: async workspace => { await recordHerdrWorkspace(root, workspace); },
    plugin: async () => { const url = (await herdrPluginBinding(runHerdr, undefined, installIdFor(repository)))?.url; return url ? { url, enabled: await herdrPluginEnabled(runHerdr) === true } : null; },
    enable: async () => {
      try { runHerdr(['plugin', 'enable', 'mainworks']); }
      catch (error: any) { throw new HerdrSetupFailure('plugin', `herdr plugin enable mainworks exited ${error?.status ?? 'abnormally'}: ${lastLines(String(error?.stderr ?? ''), 3) || error?.message || 'no output'}`); }
    },
  };
}
