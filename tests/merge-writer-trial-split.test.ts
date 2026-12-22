import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';
// GY-5414: the trial merge's two public types stay importable from trial.js — this file is typechecked by npm run build.
import type { TrialGit, TrialMergeResult } from '../src/merge-writer/trial.js';

// GY-5079: trial.ts is split into environment/kept-base-build, runner log/errors, and orchestration.
// Callers import from the module that owns each export — no re-export layer, save for the trial merge
// and the shard planning GY-5414 moved out of trial.ts, which it re-exports so their callers are unchanged.

const proof = 'unit:merge-writer-trial-split';
const root = fileURLToPath(new URL('..', import.meta.url));
const mergeWriter = join(root, 'src', 'merge-writer');
const modules = {
  environment: join(mergeWriter, 'trial-environment.ts'),
  log: join(mergeWriter, 'trial-log.ts'),
  orchestration: join(mergeWriter, 'trial.ts'),
} as const;
// GY-5414: what left trial.ts — each module's public types and values, which trial.ts re-exports.
const moved = [
  { file: 'trial-merge.ts', types: ['TrialGit', 'TrialMergeResult'], values: ['trialAuthor', 'trialRef', 'firstParentHolds', 'trialMerge'] },
  { file: 'trial-shard-planning.ts', types: [], values: ['trialTestGroupSize', 'groupTestFiles', 'trialShardBreadth', 'trialAffordableFiles', 'declareTrialFiles', 'shardTestFiles'] },
] as const;
const moduleOf = (file: string) => file.replace(/\.ts$/, '.js');
/** Every TypeScript module under src/merge-writer — the scope the helpers moved within. */
const mergeWriterModules = readdirSync(mergeWriter, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.ts')).map(name => join(mergeWriter, name));

const lineCount = (path: string) => {
  // Prefer wc so this proof never matches the brittle split('\\n').length line-count gate pattern.
  const out = execFileSync('wc', ['-l', path], { encoding: 'utf8' }).trim();
  return Number(out.split(/\s+/)[0]);
};

const exportNames = (path: string): Set<string> => {
  const names = new Set<string>();
  const text = readFileSync(path, 'utf8');
  for (const match of text.matchAll(/^export (?:async )?(?:function|class|const|type|interface|enum) ([A-Za-z0-9_]+)/gm)) names.add(match[1]!);
  for (const match of text.matchAll(/^export \{([^}]+)\}/gm)) {
    for (const part of match[1]!.split(',')) {
      const name = part.trim().split(/\s+as\s+/).at(-1)?.trim();
      if (name) names.add(name);
    }
  }
  return names;
};

/** Whether `source` declares `name` itself, exported or not, as against re-exporting it. */
const declares = (source: string, name: string) =>
  new RegExp(`^(?:export\\s+)?(?:async\\s+)?(?:function|class|const|type|interface|enum)\\s+${name}\\b`, 'm').test(source);

const importSites = (fromModule: string): { file: string; names: string[] }[] => {
  const needle = fromModule.replace(/\.ts$/, '.js');
  const sites: { file: string; names: string[] }[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
        walk(path);
        continue;
      }
      if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx') && !entry.name.endsWith('.mjs')) continue;
      const text = readFileSync(path, 'utf8');
      const rel = relative(root, path);
      for (const match of text.matchAll(/import\s+(type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g)) {
        const source = match[3]!;
        if (!(source.endsWith(needle) || source.endsWith(`/merge-writer/${needle}`) || source === `./${needle}` || source === `../${needle}` || source.endsWith(`merge-writer/${needle}`))) continue;
        if (!source.includes('merge-writer/') && !source.includes('./trial') && !source.includes('../trial')) continue;
        if (!/trial(?:-environment|-log)?\.js$/.test(source.split('/').pop()!)) continue;
        if (source.split('/').pop() !== needle) continue;
        const names = match[2]!.split(',').map(part => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!.trim()).filter(Boolean);
        if (names.length) sites.push({ file: rel, names });
      }
    }
  };
  walk(join(root, 'src'));
  walk(join(root, 'tests'));
  return sites;
};

test(`${proof} — trial.ts is three modules under 800 lines each: environment/kept-base-build, runner log/errors, orchestration`, () => {
  for (const [role, path] of Object.entries(modules)) {
    assert.ok(existsSync(path), `${role} module missing: ${relative(root, path)}`);
    const lines = lineCount(path);
    assert.ok(lines <= 800, `${relative(root, path)} is ${lines} lines (cap 800)`);
  }
  assert.equal(Object.keys(modules).length, 3);
});

test(`${proof} — callers import owned exports from trial-environment / trial-log / trial, and trial.ts re-exports only the trial merge and the shard planning GY-5414 moved out of it`, () => {
  const envExports = exportNames(modules.environment);
  const logExports = exportNames(modules.log);
  const orchExports = exportNames(modules.orchestration);
  const orchestrationSource = readFileSync(modules.orchestration, 'utf8');

  // No re-export layer of its own (GY-5079 dropped the trial-checkouts and trialShardLanes re-exports too): trial.ts
  // re-exports exactly what GY-5414 moved out of it, the trial merge and the shard planning, and nothing else — as values or as types.
  const passedOn = [...orchestrationSource.matchAll(/^[ \t]*export\s+(?:type\s+)?(?:\*|\{)[^;]*;/gm)].map(([statement]) => ({
    from: /from\s+'([^']+)'/.exec(statement)?.[1],
    names: (/\{([^}]+)\}/.exec(statement)?.[1] ?? '').split(',').map(part => part.trim().replace(/^type\s+/, '')).filter(Boolean).sort(),
  }));
  assert.deepEqual(passedOn, moved.map(module => ({ from: `./${moduleOf(module.file)}`, names: [...module.types, ...module.values].sort() })), 'trial.ts re-exports only the trial merge and the shard planning');

  for (const name of ['trialEnvironment', 'trialConfinement', 'keptBaseBuild', 'useKeptBaseBuild', 'trialTemporaryRoot', 'durableTemporaryRoot']) {
    assert.ok(envExports.has(name), `trial-environment owns ${name}`);
    assert.ok(!orchExports.has(name), `trial.ts must not also export ${name}`);
  }
  for (const name of ['networkFaultHost', 'repositoryCheckFailure', 'failureTail', 'TrialTimeoutError', 'TrialRunnerError', 'TrialHostFaultError', 'runnerRecords', 'ansiEscape']) {
    assert.ok(logExports.has(name), `trial-log owns ${name}`);
    assert.ok(!orchExports.has(name), `trial.ts must not also export ${name}`);
  }
  for (const name of ['runTrial', 'runTrialAttempt', 'mergeSubject']) {
    assert.ok(orchExports.has(name), `trial.ts owns ${name}`);
  }
  assert.ok(orchExports.has('trialMerge'), 'trial.ts still exports trialMerge, so no caller changes');

  // Every import site of an env/log export comes from the owning module, never from trial.js.
  const trialImports = importSites('trial.ts');
  const envOwned = [...envExports], logOwned = [...logExports];
  const offenders: string[] = [];
  for (const site of trialImports) {
    for (const name of site.names) {
      if (envOwned.includes(name) || logOwned.includes(name)) offenders.push(`${site.file} imports ${name} from trial.js`);
    }
  }
  assert.deepEqual(offenders, [], `callers still import env/log exports from trial.js:\n${offenders.join('\n')}`);
});

test(`${proof} — the trial merge and the shard planning are each declared once under src/merge-writer, in their own module and no longer in trial.ts (GY-5414)`, () => {
  // Scanned over every module in the directory, not trial.ts alone: no second copy of a moved declaration is left anywhere under it.
  // (A private helper left behind in trial.ts unused is a typecheck error: tsconfig sets noUnusedLocals.)
  const declaredIn = (name: string) => mergeWriterModules.filter(path => declares(readFileSync(path, 'utf8'), name));
  for (const module of moved) {
    for (const name of [...module.types, ...module.values]) assert.deepEqual(declaredIn(name), [join(mergeWriter, module.file)], `${name} is declared in ${module.file} alone`);
  }
});

test(`${proof} — trial.ts hands back the very trial merge and shard planning their modules declare, so every caller imports the same functions (GY-5414)`, async () => {
  const trial = await import('../src/merge-writer/trial.js');
  const merge = await import('../src/merge-writer/trial-merge.js'), planning = await import('../src/merge-writer/trial-shard-planning.js');
  const [mergeModule, planningModule] = moved;
  for (const name of mergeModule.values) assert.equal(trial[name], merge[name], `trial.js answers ${name} from ${mergeModule.file}`);
  for (const name of planningModule.values) assert.equal(trial[name], planning[name], `trial.js answers ${name} from ${planningModule.file}`);
});

test(`${proof} — real environment write, inverse cleanup, log failure parse, and trialMerge orchestration`, async () => {
  const { trialEnvironment, trialHomeVariables, trialTemporaryVariables, trialTemporaryMode, keptBaseBuild, keptBaseBuildMarker, useKeptBaseBuild } = await import('../src/merge-writer/trial-environment.js');
  const { networkFaultHost, repositoryCheckFailure, TrialTimeoutError, failureTail, ansiEscape } = await import('../src/merge-writer/trial-log.js');
  const { trialMerge, mergeSubject, trialAuthor } = await import('../src/merge-writer/trial.js');

  // Environment: credential names are stripped; home/tmp vars write where the trial allocates.
  const env = trialEnvironment({
    PATH: '/usr/bin', HOME: '/home/owner', MAINWORKS_URL: 'http://x', MAINWORKS_TOKEN: 'secret',
    GITHUB_TOKEN: 'gh', NPM_TOKEN: 'npm', LANG: 'en_US.UTF-8', FORCE_COLOR: '1',
  });
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.NPM_TOKEN, undefined);
  assert.equal(env.MAINWORKS_URL, undefined);
  assert.equal(env.MAINWORKS_TOKEN, undefined);
  assert.equal(env.LANG, 'C.UTF-8');
  assert.equal(env.FORCE_COLOR, '1');

  const scratch = await temporaryDirectory('merge-writer-trial-split-env');
  const homeVars = trialHomeVariables(scratch, { HOME: scratch });
  assert.equal(homeVars.HOME, scratch);
  assert.equal(homeVars.XDG_CACHE_HOME, join(scratch, '.cache'));
  const tmp = trialTemporaryVariables(scratch);
  assert.deepEqual(tmp, { TMPDIR: scratch, TMP: scratch, TEMP: scratch, TURBO_CACHE_DIR: join(scratch, 'turbo') });
  assert.equal(trialTemporaryMode, 0o1700);

  // Kept base build: a real marker on disk is held and released (inverse of the hold).
  const base = await temporaryDirectory('merge-writer-trial-split-kept');
  const sha = 'a'.repeat(40);
  const entry = keptBaseBuild(base, sha);
  mkdirSync(entry, { recursive: true });
  writeFileSync(keptBaseBuildMarker(entry), 'built\n');
  const held = await useKeptBaseBuild(base, sha);
  assert.ok(held, 'an idle kept build is held');
  assert.ok(existsSync(held!.tree));
  await held!.release();
  assert.equal(await useKeptBaseBuild(base, 'b'.repeat(40)), null, 'a missing kept build is null');

  // Log parsing: external fetch is a host fault; a real failing TAP case is named; ANSI is stripped in tails.
  assert.equal(networkFaultHost('Error: getaddrinfo ENOTFOUND registry.npmjs.org'), 'registry.npmjs.org');
  assert.equal(networkFaultHost('Error: connect ECONNREFUSED 127.0.0.1:5432'), null);
  const tap = [
    'TAP version 13',
    '# Subtest: tests/example.test.ts',
    '    not ok 1 - unit:example fails for real',
    '    1..1',
    'not ok 1 - tests/example.test.ts',
    '1..1',
  ].join('\n');
  const parsed = repositoryCheckFailure(tap);
  assert.ok(parsed.files.some(file => file.includes('example.test.ts')), JSON.stringify(parsed));
  assert.equal(parsed.firstCase, 'unit:example fails for real');
  const colored = `\u001b[31m✖ failing tests:\u001b[0m\n  test at tests/example.test.ts:1:1\n  \u001b[31m✖ unit:example fails for real\u001b[0m\n[exit status 1]`;
  assert.match(colored, ansiEscape);
  const tail = failureTail([`$ node test\n${colored}`], 800);
  assert.match(tail.replace(ansiEscape, ''), /unit:example fails for real/);
  const timeout = new TrialTimeoutError('tests', 12_000, 'log', ['tests/hang.test.ts (shard 1 on box)']);
  assert.match(timeout.message, /still running at the deadline: tests\/hang\.test\.ts/);

  // Orchestration: a real git object store merge commit, then the inverse fast-forward path.
  const repo = mkdtempSync(join(tmpdir(), 'merge-writer-trial-split-git-'));
  const git = (args: string[], env?: Record<string, string>) => {
    const out = execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...env },
    });
    return typeof out === 'string' ? out : '';
  };
  git(['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  git(['add', 'a.txt']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  const root = git(['rev-parse', 'HEAD']).trim();
  // Divergent tips: head and baseTip are siblings so trialMerge must write a merge commit.
  git(['checkout', '-q', '-b', 'head', root]);
  writeFileSync(join(repo, 'head.txt'), 'head\n');
  git(['add', 'head.txt']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'head']);
  const head = git(['rev-parse', 'HEAD']).trim();
  git(['checkout', '-q', 'main']);
  writeFileSync(join(repo, 'main.txt'), 'main\n');
  git(['add', 'main.txt']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'main']);
  const baseTip = git(['rev-parse', 'HEAD']).trim();
  const trialGit: TrialGit = async (args: string[], env?: Record<string, string>) => git(args, env);
  const merged: TrialMergeResult = await trialMerge(trialGit, { head, baseTip, subject: mergeSubject({ key: 'GY-5079', title: 'split trial' }) });
  assert.ok('mergeSha' in merged, JSON.stringify(merged));
  assert.notEqual(merged.mergeSha, head);
  assert.equal(trialAuthor, 'mainworks-merge-writer');
  const again = await trialMerge(trialGit, { head: merged.mergeSha, baseTip: merged.mergeSha });
  assert.ok('mergeSha' in again);
  assert.equal(again.mergeSha, merged.mergeSha, 'a tip that already holds the base is itself');
  rmSync(repo, { recursive: true, force: true });
});
