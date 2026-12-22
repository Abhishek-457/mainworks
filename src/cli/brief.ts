// Concern: `mainworks brief FILE [--install NAME]` (GY-4126) — save a brief into the selected
// installation's repository .mainworks/master-inbox (readable by its Lead and caretaker) and send
// that Lead one input naming the delivered path (GY-5809: never under the install directory, and
// GY-5846: --install B never writes to the checkout the caller happens to be in).
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { defineCommands } from './registry.js';

export const maxBriefBytes = 1024 * 1024;
const briefUsage = 'Use mainworks brief FILE [--install NAME]';

const insideDirectory = (path: string, parent: string) => {
  const from = relative(resolve(parent), resolve(path));
  return from !== '' && from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from);
};

export async function deliverBrief(file: string, options: { install?: string; cwd?: string } = {}) {
  const [
    { configHome, installDirectory, readInstallRecord, readToken },
    { installIdFor },
    { loadStoredMasterConfig },
    { repositoryFromRemote },
    { readCredentialFile },
    { loadConnection },
    { saveInboxFile },
    { setting },
    { resolveInstallPaths },
  ] = await Promise.all([
    import('../install/secrets.js'),
    import('../install/types.js'),
    import('../master/config.js'),
    import('../onboarding.js'),
    import('../private-file.js'),
    import('../repository-setup.js'),
    import('../master/inbox.js'),
    import('../setting.js'),
    import('../install/paths.js'),
  ]);

  const cwd = options.cwd ?? process.cwd();
  const source = resolve(cwd, file);
  const info = await stat(source).catch(() => { throw new Error(`Cannot read ${file}`); });
  if (!info.isFile()) throw new Error(`${file} is not a regular file`);
  if (info.size > maxBriefBytes) throw new Error(`Refusing ${file}: ${info.size} bytes exceeds the 1 MB brief limit`);
  const data = await readFile(source);
  if (data.length > maxBriefBytes) throw new Error(`Refusing ${file}: ${data.length} bytes exceeds the 1 MB brief limit`);

  const home = configHome();
  let directory: string | null = null;
  let masterUrl: string | null = null;
  let masterCredential: string | null = null;
  if (options.install) {
    const candidates = [installDirectory(options.install, home), ...(options.install.includes('/') ? [installDirectory(installIdFor(options.install), home)] : [])]
      .filter(candidate => insideDirectory(candidate, home));
    directory = candidates.find(candidate => existsSync(candidate)) ?? null;
    if (!directory) throw new Error(`No install named ${options.install} under ${home}; check the name and pass --install NAME`);
  } else {
    const master = await loadStoredMasterConfig(cwd).catch(() => null);
    masterUrl = master?.url ?? null;
    masterCredential = master?.credentialFile ?? null;
    let repo: string | null = master?.repository ?? null;
    if (!repo) {
      try { repo = repositoryFromRemote(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); }
      catch { repo = null; }
    }
    if (repo) {
      const candidate = installDirectory(installIdFor(repo), home);
      if (existsSync(candidate)) directory = candidate;
    }
    if (!directory) {
      const entries = await readdir(home, { withFileTypes: true }).catch(() => []);
      const installs = entries
        .filter(entry => entry.isDirectory() && (existsSync(join(home, entry.name, 'install.json')) || existsSync(join(home, entry.name, 'tokens'))))
        .map(entry => entry.name)
        .sort();
      if (installs.length === 1) directory = join(home, installs[0]!);
      else if (installs.length > 1) throw new Error(`Multiple installs under ${home} (${installs.join(', ')}): pass --install NAME`);
      else throw new Error(`No install found under ${home}: run mainworks install first or pass --install NAME`);
    }
  }

  const record = await readInstallRecord(directory).catch(() => null);
  const connection = !options.install ? await loadConnection(cwd).catch(() => null) : null;
  const installName = basename(directory);
  // --install names the installation whose Lead must receive the brief, so only its recorded
  // connection and credential may be used — never fall back to the calling session's env.
  const url = options.install
    ? record?.url?.trim() || null
    : setting('URL') || record?.url || masterUrl || connection?.url || null;
  if (!url) {
    throw new Error(options.install
      ? `No control plane URL recorded for install ${installName} in ${join(directory, 'install.json')}`
      : `No control plane URL found for ${installName}; set MAINWORKS_URL or run from the install's checkout`);
  }

  const recordedToken = async () => {
    const admins = record?.principals.filter(principal => principal.role === 'admin') ?? [];
    const operator = admins.find(principal => principal.sessionKind === 'human')?.id ?? admins[0]?.id ?? `${installName}-operator`;
    return readToken(directory, operator).catch(() => null);
  };
  let token: string | null = options.install ? await recordedToken() : setting('TOKEN')?.trim() || null;
  if (!options.install) {
    if (!token && setting('TOKEN_FILE')) token = await readCredentialFile(setting('TOKEN_FILE')!);
    if (!token) token = await recordedToken();
    if (!token && masterCredential) token = await readCredentialFile(masterCredential).catch(() => null);
  }
  if (!token) {
    throw new Error(options.install
      ? `No operator credential found for install ${installName} in ${join(directory, 'tokens')}; run mainworks install`
      : `No operator credential found in ${join(directory, 'tokens')}; set MAINWORKS_TOKEN or run mainworks install`);
  }

  // The Lead's harness allows Read of the repository's master inbox and denies the install
  // directory, so a brief saved beside the install was a file the Lead could never open (GY-5809).
  // A brief belongs to the repository of the installation it names (GY-5846): resolve that
  // installation's recorded checkout once, for both the inbox and the path the Lead is told, and
  // never fall back to the checkout A happens to be in.
  const configuredRoot = setting('REPOSITORY_ROOT')?.trim();
  const checkout = options.install
    ? (await resolveInstallPaths({ install: options.install, cwd: configuredRoot ? resolve(cwd, configuredRoot) : cwd, configHome: home })).checkout
    : configuredRoot ? resolve(cwd, configuredRoot) : cwd;
  if (!checkout) throw new Error(`Cannot resolve the repository root for install ${installName}: no recorded loop unit, compose mount or checkout names one`);
  // The main checkout's root, not a worktree's: the Lead reads the coordinator checkout it runs in.
  const root = (() => {
    try {
      const common = resolve(checkout, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
      return basename(common) === '.git' ? dirname(common) : common;
    } catch {
      throw new Error(options.install
        ? `The repository root for install ${installName} is not a readable Git checkout: ${checkout}`
        : `Run this from the repository checkout: a brief is saved into the repository's .mainworks/master-inbox`);
    }
  })();
  let deliveredPath: string;
  try { deliveredPath = saveInboxFile(root, basename(source), data); }
  catch (error) { throw new Error(`Cannot save the brief to the master inbox in ${root}: ${error instanceof Error ? error.message : String(error)}`); }

  let response: Response;
  try {
    response = await fetch(`${url.replace(/\/+$/, '')}/api/master/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ text: `Brief delivered to ${deliveredPath}. Read it and act on it.`, source: 'Brief' }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`Could not deliver the brief to ${installName} at ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = await response.json().catch(() => ({})) as any;
  if (!response.ok) throw new Error(body?.error ? `Control plane for ${installName} refused the brief: ${body.error}` : `Control plane for ${installName} refused the brief message (${response.status})`);
  return { install: installName, path: deliveredPath, bytes: data.length, message: body.id };
}

export const briefCommands = defineCommands([
  {
    name: 'brief',
    help: ['  brief FILE [--install NAME]  Save a brief (up to 1 MB) to the selected installation\'s repository inbox and prompt its Lead'],
    readsConnection: () => false,
    async run({ id, args, print }) {
      const raw = [id, ...args].filter((word): word is string => word !== undefined);
      const parsed = parseArgs({ args: raw, options: { install: { type: 'string' } }, allowPositionals: true });
      const file = parsed.positionals[0];
      if (!file || parsed.positionals.length > 1) throw new Error(briefUsage);
      return print(await deliverBrief(file, { install: parsed.values.install }));
    },
  },
]);
