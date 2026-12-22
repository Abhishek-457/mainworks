import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { databaseUrl } from './postgres.js';
import { listen } from './http-server.js';
import { server } from '../../src/server.js';
import { type DaemonState } from '../../src/daemon/state.js';
import { type DaemonEffects } from '../../src/daemon/effects.js';
import { mergeRecordKey, mergeWriterReads, type MergeWriterReads } from '../../src/daemon/cycle-merge-writer.js';
import { runMergeTrial, type MergePorts, type MergeTrialRun } from '../../src/merge-writer/executor.js';
import { loopConfig, loopEffects } from './loop-fixture.js';
import { type Principal, type Work } from '../../src/model.js';
import { Store } from '../../src/store.js';
import { Engine } from '../../src/engine.js';
import { gitRunnerFor, type GitRunner } from '../../src/merge-writer/local-observation.js';
import { completionBody } from '../../src/cli/complete.js';
import { defaultChildRun, type ChildRun } from '../../src/child-runner.js';
import { temporaryDirectory } from './temp-dirs.js';
import { api } from './api.js';
import { checkedSubmissions } from './builder-check.js';

export const repository = 'owner/project';
export const start = Date.parse('2030-04-01T00:00:00Z');
export const iso = (at: number) => new Date(at).toISOString();
export const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
export const config = loopConfig({ run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });

export const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
export const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
export const worker: Principal = { id: 'implementer', role: 'worker' };
export const credentials = [admin, coordinator, worker].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
export const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;

export const inFlightKey = (state: DaemonState) => (state.mergeWriter.inFlight as { key: string } | null)?.key ?? null;
const githubDouble = new Proxy({}, { get: (_, name) => { throw new Error(`the merge writer step called GitHub (${String(name)})`); } });
export const effectsFor = (world: { work: () => Work[] | Promise<Work[]>; now: () => number; mergeWriter: MergeWriterReads | null | undefined; rework?: DaemonEffects['rework'] }) =>
  loopEffects({ snapshot: async () => ({ work: await world.work(), now: iso(world.now()) }), github: githubDouble, merge: githubDouble, mergeWriter: world.mergeWriter, ...(world.rework ? { rework: world.rework } : {}) } as Partial<DaemonEffects>);

const gitIdentity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
export const gitAsync = (cwd: string, ...args: string[]) => new Promise<string>((resolve, reject) => {
  execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...gitIdentity } }, (err, stdout, stderr) =>
    err ? reject(Object.assign(err, { stderr })) : resolve(stdout.trim()));
});
export const fastImportStream = (commits: { ref: string; from?: string; mark?: number; message: string; files: Record<string, string> }[]) => {
  const parts: string[] = [];
  let ts = 1900000000;
  for (const spec of commits) {
    const msg = Buffer.from(`${spec.message}\n`);
    parts.push(`commit ${spec.ref}\n`);
    if (spec.mark !== undefined) parts.push(`mark :${spec.mark}\n`);
    parts.push(`author t <t@t> ${ts} +0000\ncommitter t <t@t> ${ts++} +0000\ndata ${msg.length}\n${spec.message}\n`);
    if (spec.from) parts.push(`from ${spec.from}\n`);
    for (const [path, text] of Object.entries(spec.files)) {
      const buf = Buffer.from(text);
      parts.push(`M 100644 inline ${path}\ndata ${buf.length}\n${text}\n`);
    }
  }
  return parts.join('');
};
export function gitStdin(cwd: string, args: string[], input: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], { stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, ...gitIdentity } });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`git ${args[0]} exited ${code}: ${stderr}`)));
    child.stdin.end(input);
  });
}
export const fastImport = (cwd: string, commits: Parameters<typeof fastImportStream>[0]) =>
  gitStdin(cwd, ['fast-import', '--quiet'], fastImportStream(commits));
export async function commitOn(cwd: string, ref: string, parent: string, files: Record<string, string>, message: string) {
  await fastImport(cwd, [{ ref, from: parent, files, message }]);
  return gitAsync(cwd, 'rev-parse', ref);
}
async function seedFixtureRepo(root: string, branches: readonly (readonly [number, string])[] = []) {
  const checkoutDir = join(root, 'checkout'), originDir = join(root, 'origin.git'), managedDir = join(root, 'managed');
  await Promise.all([mkdir(checkoutDir, { recursive: true }), mkdir(originDir, { recursive: true })]);
  await Promise.all([gitAsync(checkoutDir, 'init', '-q', '-b', 'main'), gitAsync(originDir, 'init', '-q', '--bare', '-b', 'main')]);
  const configPath = join(checkoutDir, '.git', 'config');
  await writeFile(configPath, `${await readFile(configPath, 'utf8')}[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = false\n[remote "origin"]\n\turl = ${originDir}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  await fastImport(checkoutDir, [
    { ref: 'refs/heads/main', mark: 1, message: 'base', files: { 'README.md': '# Fixture\n' } },
    { ref: 'refs/heads/main', mark: 2, from: ':1', message: 'app', files: { 'src/app.ts': 'export const app = 1;\n' } },
    { ref: 'refs/heads/main', mark: 3, from: ':2', message: 'test', files: { 'tests/app.test.ts': "import { test } from 'node:test';\ntest('unit:app-works — the app answers', () => {});\n" } },
    ...branches.map(([n, file]) => ({ ref: `refs/heads/mainworks/gy-${n}-1`, from: ':3', message: `change ${n}`, files: { [file]: `export const value = ${n};\n` } })),
  ]);
  await gitAsync(checkoutDir, 'push', '-q', '-u', 'origin', 'main');
  const refs = ['refs/remotes/origin/main', ...branches.map(([n]) => `refs/heads/mainworks/gy-${n}-1`)];
  const shas = (await gitAsync(checkoutDir, 'rev-parse', ...refs)).split('\n');
  const branchHeads: Record<number, string> = {};
  branches.forEach(([n], i) => { branchHeads[n] = shas[i + 1]!; });
  return { checkout: checkoutDir, origin: originDir, worktreeBase: managedDir, baseTip: shas[0]!, heads: branchHeads };
}

let templateDbName = '', templateAdminUrl = '', templateRepoRoot = '', templateBaseTip = '';
let templateAdminClient: pg.Client | undefined;
let templateReady: Promise<void> | undefined;
let cloneChain: Promise<unknown> = Promise.resolve();

export function ensureTemplate() {
  return templateReady ??= (async () => {
    const [tplUrl, tplRoot] = await Promise.all([
      databaseUrl('merge_exec_tpl', { migrated: true }),
      temporaryDirectory('merge-exec-tpl-repo').then(dir => realpath(dir)),
    ]);
    templateRepoRoot = tplRoot;
    const tplStore = new Store(tplUrl);
    const [, seeded] = await Promise.all([tplStore.init(), seedFixtureRepo(tplRoot)]);
    templateBaseTip = seeded.baseTip;
    await tplStore.close();
    const parsed = new URL(tplUrl);
    templateDbName = parsed.pathname.slice(1);
    parsed.pathname = '/postgres';
    templateAdminUrl = parsed.href;
    templateAdminClient = new pg.Client({ connectionString: templateAdminUrl });
    await templateAdminClient.connect();
  })();
}
export async function closeTemplate() {
  await templateAdminClient?.end();
  templateAdminClient = undefined;
}
export async function cloneDatabase(label: string): Promise<Store> {
  await ensureTemplate();
  const name = `${label.replace(/[^a-z0-9_]/gi, '_').slice(0, 24)}_${randomUUID().replaceAll('-', '')}`;
  const job = cloneChain.then(() => templateAdminClient!.query(`CREATE DATABASE "${name}" TEMPLATE "${templateDbName}"`));
  cloneChain = job.catch(() => {});
  await job;
  const dbUrl = new URL(templateAdminUrl);
  dbUrl.pathname = `/${name}`;
  return new Store(dbUrl.href);
}
export async function cloneFixtureRepo(root: string) {
  await ensureTemplate();
  const checkoutDir = join(root, 'checkout'), originDir = join(root, 'origin.git'), managedDir = join(root, 'managed');
  await cp(templateRepoRoot, root, { recursive: true });
  const configPath = join(checkoutDir, '.git', 'config');
  const text = await readFile(configPath, 'utf8');
  await writeFile(configPath, text.replace(join(templateRepoRoot, 'origin.git'), originDir));
  return { checkout: checkoutDir, origin: originDir, worktreeBase: managedDir, baseTip: templateBaseTip };
}
export async function dbEndpoint(label: string, runner: GitRunner, direct = false) {
  const localStore = direct ? new Store(await databaseUrl(label, { migrated: true })) : await cloneDatabase(label);
  if (direct) await localStore.init();
  const localEngine = new Engine(localStore, 120, repository);
  checkedSubmissions(localEngine);
  localEngine.gitRunner = runner;
  localEngine.baseBranch = 'main';
  const bound = await listen(server(localEngine, credentials));
  const localRequest = (credential: string, path: string, body?: unknown, key?: string, method = 'POST') => api(bound.url, credential, path, { method, body, key });
  const localRecord: MergePorts['record'] = async (work, event) => {
    const answer = await localRequest(token(coordinator), `work/${work.id}/merge-record`, event, mergeRecordKey(work, event));
    if (answer.status !== 200) throw Object.assign(new Error(`merge-record ${event.kind} refused (${answer.status}): ${JSON.stringify(answer.body)}`), { status: answer.status });
    return answer.body;
  };
  return {
    store: localStore, engine: localEngine, request: localRequest, record: localRecord,
    document: async (id: string) => (await localStore.workDocument(id))!,
    ledgerKinds: async (id: string) => (await localStore.pool.query("SELECT kind FROM events WHERE work_id=$1 AND kind LIKE 'merge%' ORDER BY seq", [id])).rows.map(row => row.kind as string),
    close: async () => { await bound.close(); await localStore.close(); },
  };
}
export async function isolatedFixture(label: string, direct = false) {
  const root = await realpath(await temporaryDirectory(label));
  let baseGit!: GitRunner;
  const gitCache = new Map<string, ReturnType<GitRunner>>();
  const invalidateGitCache = () => gitCache.clear();
  const cachedRunner: GitRunner = (args, options) => {
    const key = args.join('\0');
    let hit = gitCache.get(key);
    if (!hit) { hit = baseGit(args, options); gitCache.set(key, hit); }
    return hit;
  };
  const [repo, ep] = await Promise.all([direct ? seedFixtureRepo(root) : cloneFixtureRepo(root), dbEndpoint(label, cachedRunner, direct)]);
  baseGit = gitRunnerFor(repo.checkout);
  let originSynced = true;
  const localReads = (options: { record?: MergePorts['record']; trial?: (input: Parameters<typeof runMergeTrial>[0]) => Promise<MergeTrialRun> } = {}) => {
    const pushes: { args: string[]; env?: NodeJS.ProcessEnv }[] = [], trials: Parameters<typeof runMergeTrial>[0][] = [];
    const run: ChildRun = async (command, args, runOptions) => {
      if (command === 'git') {
        if (args.includes('get-url') && args.includes('origin')) return `${repo.origin}\n`;
        if (args.includes('fetch') && args.includes('origin') && originSynced) return '';
        if (args.includes('push')) pushes.push({ args, env: runOptions?.env });
      }
      const result = await defaultChildRun(command, args, runOptions);
      if (command === 'git') {
        if (args.includes('push')) { originSynced = false; invalidateGitCache(); }
        else if (args.includes('fetch')) { originSynced = true; invalidateGitCache(); }
        else if (args.includes('commit-tree') || args.includes('update-ref')) invalidateGitCache();
      }
      return result;
    };
    const trial = options.trial ?? (async (given: Parameters<typeof runMergeTrial>[0]): Promise<MergeTrialRun> => { const input = { ...given, proofFiles: [...given.proofFiles, ...(await given.discoverProofFiles?.({}) ?? [])] }; trials.push(input); return { build: 'pass', tests: { passed: input.proofFiles.length, failed: [], files: input.proofFiles.length }, durationMs: 5, logTail: 'ok', files: [...input.proofFiles], proofs: Object.fromEntries([...input.proofs, ...(input.e2eProofs ?? [])].map(proof => [proof, { executed: 1, failed: 0 }])) }; });
    const fixtureConfig = loopConfig({ run: { mergeWriter: { deployKeyFile: join(root, 'deploy-key') } } });
    const reads = mergeWriterReads(fixtureConfig, repo.checkout, run, { base: repo.worktreeBase, record: options.record ?? ep.record, trial });
    return { reads, pushes, trials };
  };
  const localSubmittedItem = async (n: number, head: string, proofs = ['unit:app-works', 'e2e:fixture'], workspace = n, actor: Principal = worker) => {
    let w = await ep.engine.execute(admin, 'create', null, { type: 'chore', title: `Executor fixture ${n}-${randomUUID().slice(0, 8)}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs }] }, randomUUID());
    w = await ep.engine.execute(admin, 'ready', w.id, {}, randomUUID());
    const pulled = await ep.engine.pullAssignment(actor, { work: w.id }, randomUUID());
    assert.equal(pulled.assigned?.id, w.id, JSON.stringify(pulled.refused)); w = pulled.assigned!;
    await ep.engine.execute(actor, 'workspace', w.id, { epoch: 1, host: 'test', path: `/tmp/exec-${label}-${workspace}`, branch: `mainworks/gy-${workspace}-1` }, randomUUID());
    const body = completionBody(['1', '--head', head], () => head);
    assert.deepEqual(body, { epoch: 1, head });
    return ep.engine.execute(actor, 'submit', w.id, body, randomUUID());
  };
  const localCommitOn = async (ref: string, parent: string, files: Record<string, string>, message: string) => {
    const s = await commitOn(repo.checkout, ref, parent, files, message);
    invalidateGitCache();
    return s;
  };
  const localFastImport = async (commits: Parameters<typeof fastImportStream>[0]) => {
    await fastImport(repo.checkout, commits);
    invalidateGitCache();
  };
  /** Clone an item produced by the real routes into `count` independent work items on `targetStore` in one transaction. */
  const cloneWorkItems = async (sourceId: string, count: number, targetStore: Store = ep.store): Promise<Work[]> => {
    const [itemRes, eventsRes] = await Promise.all([
      ep.store.pool.query('SELECT number, document FROM work_items WHERE id=$1', [sourceId]),
      ep.store.pool.query('SELECT actor, kind, payload FROM events WHERE work_id=$1 ORDER BY seq', [sourceId]),
    ]);
    const srcDoc = itemRes.rows[0].document as Work;
    const srcKey = srcDoc.key;
    const srcEvents = eventsRes.rows as { actor: string; kind: string; payload: unknown }[];
    const cloned: Work[] = [];
    const client = await targetStore.pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < count; i++) {
        const newId = randomUUID();
        const inserted = await client.query('INSERT INTO work_items(id, document) VALUES($1, $2) RETURNING number', [newId, '{}']);
        const newNum = inserted.rows[0].number as number;
        const newKey = `GY-${newNum}`;
        const rewrite = (val: unknown) => JSON.parse(JSON.stringify(val).replaceAll(sourceId, newId).replaceAll(`"${srcKey}"`, `"${newKey}"`));
        const newDoc = rewrite(srcDoc) as Work;
        (newDoc as { number?: number }).number = newNum;
        await client.query('UPDATE work_items SET document=$1 WHERE id=$2', [JSON.stringify(newDoc), newId]);
        for (const ev of srcEvents) {
          await client.query('INSERT INTO events(work_id, actor, kind, payload) VALUES($1, $2, $3, $4)', [newId, ev.actor, ev.kind, JSON.stringify(rewrite(ev.payload))]);
        }
        cloned.push(newDoc);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    return cloned;
  };
  return { ...repo, ...ep, cachedRunner, fixtureReads: localReads, firstParents: async () => (await gitAsync(repo.origin, 'rev-list', '--first-parent', 'main')).split('\n'), submittedItem: localSubmittedItem, commitOn: localCommitOn, fastImport: localFastImport, invalidateGitCache, cloneWorkItems };
}
