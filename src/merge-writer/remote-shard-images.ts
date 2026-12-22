// Concern: GY-5382 — the warm test images a trial's shards start from: built and self-checked here, tagged by base image,
// lockfile and commit, pruned to the newest of each family, and sent to every ready host (src/merge-writer/remote-shards.ts runs the shards).
import { createHash, randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { imageLock, withHostLock } from '../host-lock.js';
import type { ChildRun } from '../child-runner.js';
import { shellQuote } from '../shell-quote.js';
import { allowedCpus } from '../reserved-cpus.js';
import { supportsWarmImageV2 } from '../host-shim.js';
import { readHosts } from '../hosts.js';
import type { HostReading } from '../shard-placement.js';
import { harnessModules, trialImage } from './trial-container.js';
import { sendImagePipe, sendInTurn } from './image-send.js';
import { shardSshSession, type ShardSshSession } from './shard-ssh.js';

export const shardHosts = async () => (await readHosts().catch(() => [])).map(host => host.target);
const errorDetail = (error: unknown) => `${String((error as { stderr?: unknown } | null)?.stderr ?? '')}\n${(error as { message?: string } | null)?.message ?? String(error)}`;
export type LocalRun = (command: string, args: string[]) => Promise<string>;
export const remainingMs = (deadline: number) => Math.max(1_000, deadline - Date.now());
export const localRunner = (run: ChildRun, deadline: number): LocalRun => async (command, args) => String(await run(command, args, { timeoutMs: remainingMs(deadline) })).trim();
export const imageId = (local: LocalRun, image: string) => local('docker', ['image', 'inspect', '--format', '{{.Id}}', image]);
const hasImage = (local: LocalRun, image: string) => imageId(local, image).then(() => true, () => false);
const listWarmImages = async (local: LocalRun) => (await local('docker', ['images', 'mainworks-warm', '--format', '{{.Repository}}:{{.Tag}}']).catch(() => '')).split('\n').map(line => line.trim()).filter(Boolean);
export const sshPipe = (source: string, words: readonly string[], verb: string, pipefail = true) => `${pipefail ? 'set -o pipefail 2>/dev/null; ' : ''}${source} | ${['ssh', ...words, verb].map(shellQuote).join(' ')}`;
export type ReadHosts = (targets: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>;
export const errorTail = (error: unknown, limit = 300) => {
  const detail = error as { stderr?: unknown; message?: string } | null;
  return (String(detail?.stderr ?? '').trim() || String(detail?.message ?? error)).slice(-limit);
};

const warmDepsDirectory = '/home/node/deps';
export const warmDirectory = '/home/node/warm';
const warmCompileCacheDirectory = `${warmDirectory}/compile-cache`;
const warmBuildDockerFlags = () => `--user 1000:1000 --cap-drop=ALL --security-opt=no-new-privileges${allowedCpus() ? ` --cpuset-cpus=${allowedCpus()}` : ''}`;
const warmDatabaseChecks = [
  { command: 'postgres --version', script: '"$bin/postgres" --version' },
  { command: 'postgres start-and-stop', script: 'd=$(mktemp -d) && "$bin/initdb" -D "$d/data" -U check --auth=trust --no-sync >/dev/null && "$bin/pg_ctl" -D "$d/data" -o "-c listen_addresses= -k $d" -w -t 60 start >/dev/null && "$bin/pg_ctl" -D "$d/data" -w stop >/dev/null' },
].map(check => ({ ...check, script: `bin=; for d in ${warmDepsDirectory}/node_modules/@embedded-postgres/*/native/bin /deps/node_modules/@embedded-postgres/*/native/bin; do if [ -x "$d/postgres" ]; then bin=$d; fi; done; [ -n "$bin" ] || exit 0; ${check.script}` }));

const commitWarmContainer = (local: LocalRun, args: string[]) => withHostLock(imageLock, async () => {
  try { await local('docker', ['commit', ...args]); }
  catch (error) { if (!/\bNotFound\b.*\blease does not exist\b|\blease does not exist\b.*\bnot found\b/i.test(errorDetail(error))) throw error; await local('docker', ['commit', ...args]); }
}, { holder: 'a warm test image commit' });

async function runBuildContainer(local: LocalRun, prefix: string, baseImage: string, stdinCmd: string, script: string, commit: (name: string) => Promise<void>) {
  const name = `${prefix}-${randomUUID().slice(0, 8)}`;
  try {
    await local('sh', ['-c', `set -o pipefail 2>/dev/null; ${stdinCmd} | docker run -i --name ${name} ${warmBuildDockerFlags()} --entrypoint /bin/sh ${shellQuote(baseImage)} -c ${shellQuote(script)}`]);
    await commit(name);
  } finally { await local('docker', ['rm', '-f', name]).catch(() => {}); }
}

async function commitCheckedWarmImage(local: LocalRun, name: string, tag: string, changes: string[] = []) {
  const candidate = `mainworks-warm-check:${randomUUID().slice(0, 12)}`;
  await commitWarmContainer(local, [...changes, name, candidate]);
  try {
    for (const check of warmDatabaseChecks) await local('docker', ['run', '--rm', '--name', `${name}-check`, ...warmBuildDockerFlags().split(' '), '--entrypoint', '/bin/sh', candidate, '-c', check.script])
      .catch(error => { throw new Error(`the new warm image failed \`${check.command}\`, so it was not used: ${errorTail(error)}`); });
    await local('docker', ['tag', candidate, tag]);
  } finally { await local('docker', ['image', 'rm', candidate]).catch(() => {}); }
}

export const warmImageTag = (digest: string, lockHash: string, commit?: string) =>
  `mainworks-warm:${digest.replace(/^sha256:/, '').slice(0, 12)}-${lockHash.slice(0, 12)}${commit ? `-${commit.slice(0, 12)}` : ''}`;
const warmTagCommit = (tag: string) => /^mainworks-warm:[0-9a-f]{12}-(?:[0-9a-f]{12}|none)-([0-9a-f]{12})$/.exec(tag)?.[1] ?? null;

export async function warmImagesInUse(directory = warmInUseDirectory()): Promise<Set<string>> {
  const inUse = new Set<string>();
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    const [tag, pid] = name.split('.'), alive = (() => { try { process.kill(Number(pid), 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } })();
    if (alive) inUse.add(`mainworks-warm:${tag}`); else await rm(join(directory, name), { force: true });
  }
  return inUse;
}

async function pruneWarmImageFamily(tag: string, local: LocalRun) {
  const family = tag.slice(0, tag.lastIndexOf('-') + 1), inUse = await warmImagesInUse();
  for (const image of (await listWarmImages(local)).filter(image => image.startsWith(family) && image !== tag).slice(1)) if (!inUse.has(image)) await local('docker', ['image', 'rm', image]).catch(() => {});
}

/** GY-3932: recreate embedded-postgres native symlinks skipped by `npm ci --ignore-scripts`. */
export const linkNativeLibraries = `node -e 'const fs = require("fs"), path = require("path"), root = "node_modules/@embedded-postgres";
for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
  const dir = path.join(root, name), list = path.join(dir, "native", "pg-symlinks.json");
  for (const link of fs.existsSync(list) ? JSON.parse(fs.readFileSync(list, "utf8")) : []) try { fs.symlinkSync(path.basename(link.source), path.join(dir, link.target)); } catch {}
}'`;
export const warmLockHash = (lock: string) => createHash('sha256').update(lock).update('\nnative-links').digest('hex');
const lockfileHash = (local: LocalRun, root: string, commit: string) => local('git', ['-C', root, 'show', `${commit}:package-lock.json`]).catch(() => null).then(lock => ({ lock, hash: lock === null ? 'none' : warmLockHash(lock) }));

const buildingWarmImages = new Map<string, Promise<{ tag: string; built: boolean }>>();
export async function ensureWarmImage(input: { root: string; commit: string; image: string; run: ChildRun; deadline: number; v1?: boolean }): Promise<{ tag: string; built: boolean }> {
  const local = localRunner(input.run, input.deadline), digest = await imageId(local, input.image);
  const { lock, hash } = await lockfileHash(local, input.root, input.commit), tag = warmImageTag(digest, hash, input.v1 ? undefined : input.commit);
  if (await hasImage(local, tag)) return { tag, built: false };
  if (buildingWarmImages.has(tag)) return buildingWarmImages.get(tag)!;
  const build = withHostLock(imageLock, async (): Promise<{ tag: string; built: boolean }> => {
    if (await hasImage(local, tag)) return { tag, built: false };
    const hasBuiltEntry = !input.v1 && await local('git', ['-C', input.root, 'cat-file', '-e', `${input.commit}:bin/built-entry.mjs`]).then(() => true, () => false);
    const installDeps = `npm ci --ignore-scripts --no-audit --no-fund >/dev/null && ${linkNativeLibraries}`;
    const linkDeps = `([ -w /deps ] && ln -sfn ${warmDepsDirectory}/node_modules /deps/node_modules || true)`;
    const archive = `git -C ${shellQuote(input.root)} archive ${shellQuote(input.commit)}${input.v1 ? ' package.json package-lock.json' : ''}`;
    const script = input.v1
      ? `mkdir -p ${warmDepsDirectory} && cd ${warmDepsDirectory} && tar -xf - && HOME=/tmp ${installDeps} && ${linkDeps}`
      : [
        'set -e', 'export HOME=/tmp',
        `mkdir -p ${warmDepsDirectory} ${warmDirectory}/build ${warmDirectory}/dist ${warmCompileCacheDirectory}`,
        `cd ${warmDirectory}/build && tar -xf -`,
        `if [ -f package-lock.json ]; then cp package.json package-lock.json ${warmDepsDirectory}/ && (cd ${warmDepsDirectory} && ${installDeps}) && ln -s ${warmDepsDirectory}/node_modules ${warmDirectory}/build/node_modules && ln -s ${warmDepsDirectory}/node_modules ${warmDirectory}/node_modules && ${linkDeps}; fi`,
        `if [ -f bin/built-entry.mjs ] && [ -d node_modules ]; then node bin/built-entry.mjs && mv dist/cli.mjs ${warmDirectory}/dist/cli.mjs && mv dist/server.mjs ${warmDirectory}/dist/server.mjs && ln -s ${warmDirectory}/dist/cli.mjs dist/cli.mjs && ln -s ${warmDirectory}/dist/server.mjs dist/server.mjs && printf '%s\\n' ${shellQuote(input.commit)} > ${warmDirectory}/commit && chmod -R a+rX ${warmDirectory} && chmod 777 ${warmCompileCacheDirectory} && NODE_COMPILE_CACHE=${warmCompileCacheDirectory} node ${warmDirectory}/dist/cli.mjs --help >/dev/null; fi`,
        `rm -rf ${warmDirectory}/build`,
      ].join(' && ');
    const changes = (input.v1 ? [`MAINWORKS_DEPS_DIR=${warmDepsDirectory}`] : [`MAINWORKS_WARM_DIR=${warmDirectory}`, `MAINWORKS_DEPS_DIR=${warmDepsDirectory}`, `NODE_COMPILE_CACHE=${warmCompileCacheDirectory}`]).flatMap(env => ['--change', `ENV ${env}`]);
    if (lock === null && !hasBuiltEntry) await local('docker', ['tag', input.image, tag]);
    else await runBuildContainer(local, 'mainworks-warm', input.image, archive, script, name => commitCheckedWarmImage(local, name, tag, changes));
    if (!input.v1) await pruneWarmImageFamily(tag, local);
    return { tag, built: true };
  }, { holder: 'a warm test image build' });
  buildingWarmImages.set(tag, build);
  try { return await build; } finally { buildingWarmImages.delete(tag); }
}

type WarmInput = { root: string; sha: string; baseTip?: string; image: string; run: ChildRun; deadline: number };
/** GY-4512: the one warm-image choice: v1 hosts get the lockfile image; v2 picks the base tip's (or an ancestor's) image unless `select` is off. */
export const warmBase = async (input: WarmInput, version: 'v1' | 'v2', select = true) => version === 'v2' && select ? selectWarmImage(input) : (await ensureWarmImage({ ...input, commit: input.sha, v1: version === 'v1' })).tag;

async function selectWarmImage(input: WarmInput): Promise<string> {
  const local = localRunner(input.run, input.deadline), digest = await imageId(local, input.image);
  const { lock, hash } = await lockfileHash(local, input.root, input.sha), prefix = warmImageTag(digest, hash);
  if (input.baseTip && await hasImage(local, warmImageTag(digest, hash, input.baseTip))) return warmImageTag(digest, hash, input.baseTip);
  const existing = (await listWarmImages(local)).filter(tag => tag.startsWith(`${prefix}-`));
  for (const tag of existing) {
    const commit = warmTagCommit(tag);
    if (commit && await local('git', ['-C', input.root, 'merge-base', '--is-ancestor', commit, input.baseTip ?? input.sha]).then(() => true, () => false)) return tag;
  }
  if (existing.length) return existing[0]!;
  const commit = input.baseTip && (await lockfileHash(local, input.root, input.baseTip)).lock === lock ? input.baseTip : input.sha;
  return (await ensureWarmImage({ root: input.root, commit, image: input.image, run: input.run, deadline: input.deadline })).tag;
}

export async function sendWarmCommitToHosts(input: { root: string; commit: string; image?: string; hosts?: readonly string[]; read: ReadHosts; run: ChildRun; deadline?: number }): Promise<{ tag: string; built: boolean; pushed: string[]; failed: { host: string; reason: string }[] }> {
  const deadline = input.deadline ?? Date.now() + 10 * 60_000, image = input.image ?? trialImage();
  const built = await ensureWarmImage({ root: input.root, commit: input.commit, image, run: input.run, deadline });
  const targets = input.hosts ? [...input.hosts] : await shardHosts();
  if (!targets.length) return { ...built, pushed: [], failed: [] };
  const transport = shardSshSession(input.run), pushed: string[] = [], failed: { host: string; reason: string }[] = [];
  let v1Tag: Promise<string> | null = null;
  try {
    const readings = (await input.read(targets, transport)).slice(1);
    await Promise.all(readings.filter(reading => !reading.away).map(async ({ name, verbs }) => {
      try {
        const tag = supportsWarmImageV2(verbs) ? built.tag : await (v1Tag ??= warmBase({ root: input.root, sha: input.commit, image, run: input.run, deadline }, 'v1'));
        await transport.session(name, words => sendInTurn(name, () => sendImagePipe(input.run, s => sshPipe(s, words, `receive-image ${tag}`), `docker save ${shellQuote(tag)}`, remainingMs(deadline)))); pushed.push(name);
      } catch (error) { failed.push({ host: name, reason: (error instanceof Error ? error.message : String(error)).slice(-300) }); }
    }));
  } finally { await transport.close(); }
  return { ...built, pushed, failed };
}
export const warmInUseDirectory = (home = homedir()) => join(home, '.mainworks', 'warm-in-use');

export async function catalogImage(input: { root: string; commit: string; baseTip?: string; image: string; run: ChildRun; deadline: number; version: 'v1' | 'v2' }): Promise<string> {
  const local = localRunner(input.run, input.deadline), warm = await warmBase({ ...input, sha: input.commit }, input.version, Boolean(input.baseTip));
  const source = fileURLToPath(new URL('../..', import.meta.url)), release = await local('git', ['-C', source, 'rev-parse', 'HEAD']).catch(() => randomUUID());
  const key = createHash('sha256').update(`${await imageId(local, input.image)}\n${release}`).digest('hex'), { hash } = await lockfileHash(local, input.root, input.commit);
  const tag = warmImageTag(key, hash, input.version === 'v1' ? undefined : warmTagCommit(warm) ?? input.commit);
  return withHostLock(imageLock, async () => {
    if (await hasImage(local, tag)) return tag;
    const tar = `tar -cf - -C ${shellQuote(source)} src bin scripts/e2e-shard.mjs package.json -C ${shellQuote(dirname(harnessModules))} ${shellQuote(basename(harnessModules))}`;
    await runBuildContainer(local, 'mainworks-catalog', warm, tar, `mkdir -p ${warmDirectory}/harness && tar -xf - -C ${warmDirectory}/harness && chmod -R a+rX ${warmDirectory}/harness`, name => commitWarmContainer(local, ['--change', `ENV MAINWORKS_WARM_DIR=${warmDirectory}`, name, tag]));
    await pruneWarmImageFamily(tag, local);
    return tag;
  }, { holder: 'a warm catalog image build' });
}
