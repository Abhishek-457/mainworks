import { appendFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMasterConfig, setupMaster } from '../../src/master/config.js';
import { type WorkerProfile } from '../../src/master/profiles.js';
import type { HeadlessExec } from '../../src/headless-session.js';
import { proposedRuntimes } from '../../src/model/registry.js';
import { memoryRegistry } from './registry-fixture.js';
import { temporaryDirectory } from './temp-dirs.js';
import { gitRepo } from './git-repo.js';

/**
 * GY-3632: an installation with a registry of two Claude worker accounts and a stub runtime. Each
 * worker run is recorded with its runtime words, request and directory, and prints the session id
 * `session(n)` names (null prints none); `fail(args)` makes a run exit at once with an error.
 * `launch` overrides the stored Claude runtime contract (GY-3687: one that names no model flag).
 */
export async function builderFixture(label: string, launch: { modelFlag?: string | null; args?: string[] } = {}) {
  const holder = await temporaryDirectory(label), root = join(holder, 'repository'), credentials = join(holder, 'credentials');
  await mkdir(root); await mkdir(credentials, { mode: 0o700 });
  (await gitRepo({ root })).git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const coordinatorStatus = (async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }))) as typeof fetch;
  await setupMaster(root, { url: 'https://mainworks.example', token: 'coordinator-token-'.padEnd(40, 'x'), cliPath: fileURLToPath(new URL('../../bin/mainworks.mjs', import.meta.url)), credentialDirectory: credentials, herdrWorkspace: 'w1V' }, coordinatorStatus);
  const master = await loadMasterConfig(root), hostId = master.hostId ?? 'unknown-host';
  // Each account has its own login home with a Claude login, so a hold recorded beside one home never reads as the other's (GY-5124).
  const homes = new Map<string, string>();
  for (const name of ['claude-a', 'claude-b']) {
    const home = join(holder, name);
    await mkdir(home, { recursive: true });
    await writeFile(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `access-${name}`, refreshToken: 'refresh', expiresAt: Date.now() + 86_400_000 } }), { mode: 0o600 });
    homes.set(name, home);
  }
  await mkdir(dirname(master.credentialFile), { recursive: true });
  const workerDirectory = join(holder, 'worker-credentials'), credentialFile = join(workerDirectory, 'worker.token');
  await mkdir(workerDirectory, { mode: 0o700 });
  await writeFile(credentialFile, 'worker-token-'.padEnd(40, 'x'), { mode: 0o600 });
  const profile: WorkerProfile = { name: 'registry-worker', principal: 'worker', agentName: 'builder', mode: 'launch', kind: 'claude', credentialFile, agentArgs: [], approvals: 'auto', environment: {} };
  const mem = memoryRegistry();
  mem.mutate('apply', { runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude').map(runtime => ({ ...runtime, launch: { ...runtime.launch, ...launch } })),
    models: [{ name: 'opus', id: 'claude-opus-5' }],
    accounts: ['claude-a', 'claude-b'].map(name => ({ name, runtime: 'claude', model: 'opus', credential: { host: hostId, home: homes.get(name)! } })),
    roles: [{ name: 'worker', accounts: ['claude-a', 'claude-b'], concurrency: 4 }], reason: 'fixture' });
  const { client } = mem;
  const runs: { runtime: string[]; request: string; cwd: string; account: string | null }[] = [];
  let session: (n: number) => string | null = n => `session-${n}`;
  let fail: (runtime: string[]) => boolean = () => false;
  const exec: HeadlessExec = async (_command, args, options) => {
    const runtime = args.slice(args.indexOf('--') + 1);
    runtime[0] = basename(runtime[0]!);
    const account = mem.live().at(-1)?.account ?? null;
    runs.push({ runtime: runtime.slice(0, -1), request: runtime.at(-1)!, cwd: String(options.cwd), account });
    const id = session(runs.length), log = (text: string) => appendFileSync(join(options.run, 'log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), stream: 'stdout', text })}\n`);
    if (fail(runtime)) { log('Error: No conversation found with that session ID'); throw new Error('exited with code 1'); }
    log(JSON.stringify({ type: 'result', result: 'done', ...(id ? { session_id: id } : {}) }));
    return '';
  };
  const disable = (name: string) => { const account = mem.current().accounts.find(entry => entry.name === name); if (account) account.enabled = false; };
  /** The worker role's accounts, as an operator changes them (`master registry role set`). */
  const role = (accounts: string[]) => { mem.mutate('role.set', { role: { name: 'worker', accounts, concurrency: 4 }, reason: 'fixture' }); };
  return {
    root, profile, client, exec, runs, disable, role, hostId, homes,
    printSessions: (next: (n: number) => string | null) => { session = next; },
    failWhen: (next: (runtime: string[]) => boolean) => { fail = next; },
    probe: () => ({ registry: client, quota: false, cacheMs: 0, smoke: async () => ({ ok: true }), now: () => Date.now() }) as never,
  };
}
