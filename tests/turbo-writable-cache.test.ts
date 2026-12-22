import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runTrial, trialMerge } from '../src/merge-writer/trial.js';
import { trialTemporaryVariables } from '../src/merge-writer/trial-environment.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-3229: in a linked worktree turbo writes its cache under the MAIN checkout's .turbo/cache,
// which the trial and worker verification mount read-only (Huck's onboarding failed so). Turbo's
// cache goes under the run's own scratch instead, and a step that still hits a read-only file
// system is the host's fault: one blocker naming the path, never a rework asking for a new head.
// GY-4418: seed a local stand-in pnpm@10.34.9 + turbo binary in a scratch _npx cache so the suite
// never invokes npm exec or contacts the npm registry.

const identity = {
  GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 'someone@example.com',
  GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: 'someone@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...identity } }).trim();

const standInTurboScript = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// Mirror turbo's linked-worktree cache default: when TURBO_CACHE_DIR is unset, write under the
// main checkout's .turbo/cache (which fails on a read-only checkout root).
function defaultCacheDir(cwd) {
  const dotGit = join(cwd, '.git');
  if (existsSync(dotGit) && statSync(dotGit).isFile()) {
    const match = /^gitdir:\\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    if (match) {
      const gitDir = resolve(cwd, match[1].trim());
      const common = join(gitDir, 'commondir');
      const commonDir = existsSync(common) ? resolve(gitDir, readFileSync(common, 'utf8').trim()) : gitDir;
      return join(dirname(commonDir), '.turbo', 'cache');
    }
  }
  return join(cwd, '.turbo', 'cache');
}

const cwd = process.cwd();
const cacheDir = process.env.TURBO_CACHE_DIR || defaultCacheDir(cwd);
mkdirSync(cacheDir, { recursive: true });
writeFileSync(join(cacheDir, 'run.json'), JSON.stringify({ args: process.argv.slice(2) }));
for (const pkg of ['packages/shared', 'apps/one']) {
  const script = join(cwd, pkg, 'build.mjs');
  if (existsSync(script)) execFileSync(process.execPath, [script], { cwd: join(cwd, pkg), stdio: 'inherit' });
}
console.log('turbo ' + process.argv.slice(2).join(' '));
`;

const standInPnpmScript = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const turboScript = ${JSON.stringify(standInTurboScript)};
const args = process.argv.slice(2);
if (args[0] === 'install') {
  const binDir = join(process.cwd(), 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const turboBin = join(binDir, 'turbo');
  writeFileSync(turboBin, turboScript);
  chmodSync(turboBin, 0o755);
  process.exit(0);
}
if (args[0] === 'exec' && args[1] === 'turbo') {
  execFileSync(join(process.cwd(), 'node_modules', '.bin', 'turbo'), args.slice(2), { stdio: 'inherit' });
  process.exit(0);
}
process.exit(0);
`;

const standInCachePromise = (async () => {
  const cache = await temporaryDirectory('turbo-writable-cache-pnpm', tmpdir());
  const pkgDir = join(cache, '_npx', 'standin', 'node_modules', 'pnpm');
  const binDir = join(cache, '_npx', 'standin', 'node_modules', '.bin');
  await mkdir(pkgDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: 'pnpm', version: '10.34.9' }));
  const bin = join(binDir, 'pnpm');
  await writeFile(bin, standInPnpmScript);
  await chmod(bin, 0o755);
  return cache;
})();

const offlineNpmEnv = (cache: string): Record<string, string> => ({
  npm_config_cache: cache,
  npm_config_store_dir: join(cache, 'pnpm-store'),
  npm_config_registry: 'http://127.0.0.1:9/',
  npm_config_proxy: 'http://127.0.0.1:9/',
  npm_config_https_proxy: 'http://127.0.0.1:9/',
  npm_config_prefer_offline: 'true',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  npm_config_update_notifier: 'false',
  TURBO_TELEMETRY_DISABLED: '1',
});

const runWith = (cache: string, extra: Record<string, string> = {}): ChildRun => async (command, args, { wrapper: _wrapper, ...options } = {}) =>
  defaultChildRun(command, args, { ...options, ...(options.env ? { env: { ...options.env, ...offlineNpmEnv(cache), ...extra } } : {}) });

const build = `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\nwriteFileSync('dist/index.txt', 'built');\n`;
/** A pnpm + turbo workspace: one app building after the shared package it depends on. */
const turboWorkspace: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'workspace', private: true, packageManager: 'pnpm@10.34.9', devDependencies: { turbo: '2.11.10' } }, null, 2),
  'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  'turbo.json': JSON.stringify({ tasks: { build: { dependsOn: ['^build'], outputs: ['dist/**'] } } }),
  '.gitignore': 'node_modules\ndist\n.turbo\n',
  'apps/one/package.json': JSON.stringify({ name: 'one', version: '1.0.0', private: true, scripts: { build: 'node build.mjs' }, dependencies: { shared: 'workspace:*' } }),
  'apps/one/build.mjs': build,
  'packages/shared/package.json': JSON.stringify({ name: 'shared', version: '1.0.0', private: true, scripts: { build: 'node build.mjs' } }),
  'packages/shared/build.mjs': build,
  'e2e/cases/fixture.json': JSON.stringify({ id: 'fixture', title: 'Fixture', target: 'any', required: false, steps: [{ kind: 'command', name: 'builds', run: 'node --eval 0' }] }),
};
/** A minimal npm workspace for read-only build-failure cases that do not exercise pnpm or turbo. */
const minimalWorkspace: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'ro-fixture', private: true, scripts: { build: 'node build.mjs', test: 'node -e 0' } }, null, 2),
  'build.mjs': 'process.exit(0);\n',
  'e2e/cases/fixture.json': turboWorkspace['e2e/cases/fixture.json']!,
};
const write = async (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content); }
};
/** A repository at `root` whose base holds `files` (the turbo workspace by default) and whose head applies `change`; answers both commits. */
async function repository(root: string, change: Record<string, string>, files: Record<string, string> = turboWorkspace) {
  const { head: base } = await gitRepo({ root, files });
  git(root, 'checkout', '-q', '-b', 'mainworks/gy-1-1');
  await write(root, change);
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'change');
  const head = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-q', '--detach', base);
  return { base, head };
}
const trialOf = async (root: string, base: string, head: string, retries = 0, extra: Record<string, string> = {}) => {
  const cache = await standInCachePromise;
  const merged = await trialMerge(async args => git(root, ...args), { head, baseTip: base });
  assert.ok('mergeSha' in merged);
  return runTrial({
    root, base: await temporaryDirectory('turbo-writable-cache-root', tmpdir()), mergeSha: merged.mergeSha, baseTip: base,
    changedFiles: git(root, 'diff', '--name-only', base, head).split('\n').filter(Boolean),
    timeoutMs: 300_000, environment: { PATH: process.env.PATH!, npm_config_cache: cache }, run: runWith(cache, extra), retries, secretScan: false, remote: { hosts: [] },
  });
};

describe('turbo-writable-cache', { concurrency: true }, () => {
test('integration:turbo-writable-cache — a turbo workspace whose checkout root is read-only builds in the merge trial with turbo\'s cache under the run\'s scratch, leaving no .turbo in the checkout', async () => {
  // Worker verification and the local complete rerun take the same variables for their scratch.
  assert.equal(trialTemporaryVariables('/scratch/t').TURBO_CACHE_DIR, '/scratch/t/turbo');
  const root = await temporaryDirectory('turbo-writable-cache', tmpdir());
  const { base, head } = await repository(root, { 'apps/one/build.mjs': `// changed\n${build}` });
  // The checkout root is read-only, as the trial container mounts it; its .git stays writable for the trial's worktree.
  await chmod(root, 0o555);
  try {
    const trial = await trialOf(root, base, head);
    assert.equal(trial.build, 'pass', trial.logTail);
    assert.match(trial.logTail, /turbo run build/);
    assert.equal(existsSync(join(root, '.turbo')), false, 'turbo wrote no cache into the read-only checkout');
  } finally {
    await chmod(root, 0o755);
  }
});

test('unit:turbo-writable-cache-pinned — once a host has fetched pnpm and turbo, the case builds again with the registry unreachable', async () => {
  const root = await temporaryDirectory('turbo-writable-cache-offline', tmpdir());
  const { base, head } = await repository(root, { 'apps/one/build.mjs': `// changed\n${build}` });
  const warm = await trialOf(root, base, head);
  assert.equal(warm.build, 'pass', warm.logTail);
  const offline = await trialOf(root, base, head, 0, { npm_config_proxy: 'http://127.0.0.1:9/', npm_config_https_proxy: 'http://127.0.0.1:9/' });
  assert.equal(offline.build, 'pass', offline.logTail);
  assert.match(offline.logTail, /turbo run build/);
});

test('integration:turbo-writable-cache — a read-only failure writing past the trial\'s granted directories is the containment refusing the candidate, a failed build like any other, never a host blocker', async () => {
  const root = await temporaryDirectory('turbo-read-only-escape', tmpdir());
  // GY-1565: the parent of the trial's temporary directory is read-only on purpose, so a step writing
  // past its granted directories fails with EROFS naming that parent — the head's own failure, and it
  // keeps its verdict instead of parking the item behind a host blocker.
  const { base, head } = await repository(root, { 'build.mjs': `import { dirname } from 'node:path';\nconsole.error("Error: EROFS: read-only file system, open '" + dirname(process.env.TMPDIR!) + "/package.json'");\nprocess.exit(1);\n` }, minimalWorkspace);
  const verdict = await trialOf(root, base, head);
  assert.equal(verdict.build, 'fail', verdict.logTail);
  assert.deepEqual(verdict.tests, { passed: 0, failed: [], files: 0 }, 'no test runs after a failed build');
  assert.match(verdict.logTail, /read-only file system/);
});
});
