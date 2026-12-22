import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { mergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { runMergeTrial, type MergeTrialRun } from '../src/merge-writer/executor.js';
import { keptBaseBuild, keptBaseBuildMarker, keptBaseBuildSha, keptBuildLimit } from '../src/merge-writer/trial-environment.js';
import { runTrialAttempt } from '../src/merge-writer/trial.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { cycleConfig, gitIdentity, trialPolicy } from './helpers/merge-writer-cycle.js';

// GY-3589: a merge trial's base-tip pass reuses the base tip's kept built tree, so two trials
// against one base commit build that commit once — the second base pass records a reused build
// under 2 s. GY-3640: the tree is kept per commit, the most recently used few staying; a pass that
// arrives while another builds the commit waits for that build.
/** Where a kept tree's entry leads: the directory its build ran in. */
const treeOf = (entry: string) => realpathSync(entry);

const proof = 'integration:trial-reuses-base-build';
const config = cycleConfig({ run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });

/** Async git in `cwd` under the test identity so concurrent test blocks never stall the event loop. */
const gitAsync = async (cwd: string, ...args: string[]) =>
  String(await defaultChildRun('git', ['-C', cwd, ...args], { env: { ...process.env, ...gitIdentity } })).trim();

/** Create a scratch git repository asynchronously so concurrent blocks initialize in parallel. */
async function asyncGitRepo(label: string, files: Record<string, string>) {
  const root = await temporaryDirectory(label);
  mkdirSync(root, { recursive: true });
  await gitAsync(root, 'init', '-q', '-b', 'main');
  await gitAsync(root, 'config', 'user.name', 't');
  await gitAsync(root, 'config', 'user.email', 't@t');
  await gitAsync(root, 'config', 'commit.gpgsign', 'false');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  await gitAsync(root, 'add', '-A');
  await gitAsync(root, 'commit', '-q', '--allow-empty', '-m', 'base');
  const head = await gitAsync(root, 'rev-parse', 'HEAD');
  return { root, head };
}

/** Local runner for fixture repos: runs real git, records npm build, and evaluates the checkout's test check in-process. */
function localFixtureRunner(check: (cwd: string) => { ok: boolean; output: string }, onBuild?: (cwd: string) => void): ChildRun {
  return async (command, args, options) => {
    options = { ...options, wrapper: undefined };
    if (command === 'git') return defaultChildRun(command, args, { ...options, env: { ...process.env, ...gitIdentity, ...options?.env } });
    if (command !== 'npm') return defaultChildRun(command, args, options);
    if (args[0] === 'run' && args[1] === 'build') { onBuild?.(options?.cwd ?? ''); return ''; }
    if (args[0] === 'test' || (args[0] === 'run' && args[1] === 'test')) {
      const result = check(options?.cwd ?? '');
      if (result.ok) return result.output;
      throw Object.assign(new Error('Command failed: npm run test'), { status: 1, signal: null, stdout: result.output, stderr: '' });
    }
    return '';
  };
}

const fixedCheck = (cwd: string) => {
  const ok = existsSync(join(cwd, 'src/fixed'));
  return { ok, output: `${ok ? 'ok' : 'not ok'} 1 - ${proof} the fix holds\n` };
};

/** A repository whose proof fails on the base tip (the fix is absent there) and passes on every head (each adds it). */
async function repository() {
  const { root, head: initial } = await asyncGitRepo('base-build-repo', {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', test: 'node test.js' } }),
    'mainworks.json': JSON.stringify({ delivery: trialPolicy }),
    'test.js': `const { existsSync } = require('node:fs');\nconst ok = existsSync('src/fixed');\nconsole.log((ok ? 'ok' : 'not ok') + ' 1 - ${proof} the fix holds');\nprocess.exit(ok ? 0 : 1);\n`,
  });
  const write = (path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
  let base = initial;
  await gitAsync(root, 'checkout', '-q', '--detach');
  return {
    get root() { return root; },
    get base() { return base; },
    /** A head on the current base that adds the fix plus its own file; main itself stays at the base. */
    head: async (name: string) => {
      await gitAsync(root, 'checkout', '-q', '--detach', base);
      write(`src/${name}`, '');
      write('src/fixed', '');
      await gitAsync(root, 'add', '-A'); await gitAsync(root, 'commit', '-q', '-m', name);
      const sha = await gitAsync(root, 'rev-parse', 'HEAD');
      await gitAsync(root, 'checkout', '-q', 'main');
      return sha;
    },
    /** Moves main one commit forward (the fix still absent) and answers the new tip. */
    advance: async (name: string) => {
      const sha = await gitAsync(root, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', `moved ${name}`);
      await gitAsync(root, 'update-ref', 'refs/heads/main', sha);
      base = sha;
      return name;
    },
  };
}

interface Merged { trial: MergeTrialRun; steps: string[]; timings: [string, number][] }

/** One head merged onto the base and trialled by the merge writer's own reads: a caching trial when `reuse`, else one that caches nothing. */
async function merge(repo: { root: string; base: string }, key: string, head: string, options: { baseRoot: string; reuse: boolean; run: ChildRun }): Promise<Merged> {
  const steps: string[] = [], timings: [string, number][] = [];
  const reads = mergeWriterReads(config, repo.root, options.run, { base: options.baseRoot, record: async () => {}, environment: { PATH: process.env.PATH! },
    trial: (input: Parameters<typeof runMergeTrial>[0]) => runMergeTrial({ ...input, trialHost: undefined, caches: options.reuse, remote: { hosts: [] } }) });
  const work = workFixture({ id: `w-3589-${key}`, key, type: 'bug', candidate: { sha: head, baseSha: repo.base, pr: 1, branch: `mainworks/${key.toLowerCase()}-1`, author: 'worker' },
    submission: { epoch: 1, pr: 1 }, criteria: [{ id: 'AC-1', text: 'the fix holds', proofs: [proof] }] });
  const merged = await reads.merge(head, repo.base, work);
  assert.ok(!('conflict' in merged), JSON.stringify(merged));
  const trial = await reads.trial(merged.mergeSha, merged.files, work, repo.base, step => { steps.push(step); }, (step, durationMs) => { timings.push([step, durationMs]); });
  return { trial, steps, timings };
}

describe(proof, { concurrency: true }, () => {
test(`${proof} — two trials on one base commit build the tip once, the second base pass recording a reused build under 2 s; a moved base takes the old tip's tree back and builds the new tip once`, { timeout: 300_000 }, async () => {
  // The same two heads without reuse (each with its own repo, cache root and runner) run alongside the caching path.
  const runPlain = async (name: string, key: string) => {
    const plainRepo = await repository();
    const head = await plainRepo.head(name);
    const plainRoot = await temporaryDirectory(`base-build-plain-${name}`, tmpdir());
    const plainRun = localFixtureRunner(fixedCheck);
    return merge(plainRepo, key, head, { baseRoot: plainRoot, reuse: false, run: plainRun });
  };
  const runReuse = async () => {
    const repo = await repository();
    const headA = await repo.head('a'), headB = await repo.head('b');
    const builds: string[] = [];
    const run = localFixtureRunner(fixedCheck, cwd => builds.push(cwd));
    const reuseRoot = await temporaryDirectory('base-build-trials', tmpdir());
    const kept1 = keptBaseBuild(reuseRoot, repo.base);
    const first = await merge(repo, 'GY-3589-C', headA, { baseRoot: reuseRoot, reuse: true, run });
    const second = await merge(repo, 'GY-3589-D', headB, { baseRoot: reuseRoot, reuse: true, run });

    assert.equal(first.trial.build, 'pass', first.trial.logTail);
    assert.equal(second.trial.build, 'pass', second.trial.logTail);
    assert.ok(existsSync(kept1) && existsSync(keptBaseBuildMarker(kept1)), 'the tip\'s built tree stays kept');
    assert.equal(builds.filter(cwd => cwd === treeOf(kept1)).length, 1, `the base tip's build ran once: ${JSON.stringify(builds)}`);
    assert.ok(!first.steps.includes('build: reused'), 'the first trial built the base tip itself');
    const reused = second.timings.find(([step]) => step === 'build: reused');
    assert.ok(reused, `the second trial's base pass records a reused build step: ${JSON.stringify(second.steps)}`);
    assert.ok(reused[1] < 2000, `the reused build step took ${reused[1]} ms of wall time`);

    // Main moves: the new tip is built once, and the old tip's tree stays while it is among the most recently used.
    await repo.advance('one');
    const headC = await repo.head('c');
    const kept2 = keptBaseBuild(reuseRoot, repo.base), tree1 = treeOf(kept1);
    const third = await merge(repo, 'GY-3589-E', headC, { baseRoot: reuseRoot, reuse: true, run });
    assert.equal(third.trial.build, 'pass', third.trial.logTail);
    assert.ok(existsSync(kept2) && existsSync(keptBaseBuildMarker(kept2)), 'the new tip\'s built tree is kept');
    assert.equal(builds.filter(cwd => cwd === treeOf(kept2)).length, 1, 'the new tip\'s build ran once');
    assert.equal(builds.filter(cwd => cwd === tree1).length, 1, 'and the old tip still exactly once');

    // Past the limit the least recently used trees go, with their markers and directories.
    for (let moved = 0; moved <= keptBuildLimit; moved++) {
      await repo.advance(`more-${moved}`);
      await runTrialAttempt({ root: repo.root, base: reuseRoot, mergeSha: repo.base, baseTip: repo.base, changedFiles: ['src/fixed'], timeoutMs: 60_000, caches: true, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] } });
    }
    assert.ok(!existsSync(kept1) && !existsSync(keptBaseBuildMarker(kept1)) && !existsSync(tree1), 'the oldest tip\'s kept build went');
    assert.equal(new Set(readdirSync(reuseRoot).map(keptBaseBuildSha).filter(Boolean)).size, keptBuildLimit + 1, 'the last pass\'s tree and the limit of idle ones stay');
    return { first, second };
  };

  const [plainA, plainB, { first, second }] = await Promise.all([
    runPlain('a', 'GY-3589-A'),
    runPlain('b', 'GY-3589-B'),
    runReuse(),
  ]);
  for (const plain of [plainA, plainB]) {
    assert.equal(plain.trial.build, 'pass', plain.trial.logTail);
    assert.deepEqual(plain.trial.proofs[proof], { executed: 1, failed: 0 });
  }
  // AC-1: both verdicts match the run without reuse, and the base tip's build ran once.
  for (const [reuse, plain] of [[first, plainA], [second, plainB]] as const) {
    const verdict = ({ build, tests, proofs }: MergeTrialRun) => ({ build, tests, proofs });
    assert.deepEqual(verdict(reuse.trial), verdict(plain.trial), 'the verdict matches the run without reuse');
  }
});

test(`${proof} — bare unbuilt kept directory is reclaimed when main moves, a concurrent base pass waits for the build in progress, and pnpm workspace populates kept tree with a full build`, { timeout: 300_000 }, async () => {
  const sha = 'a'.repeat(40);
  assert.equal(keptBaseBuildSha(`mainworks-base-build-${sha}`), sha);
  assert.equal(keptBaseBuildSha(`mainworks-base-build-${sha}.built`), sha);
  assert.equal(keptBaseBuildSha(`mainworks-base-build-${sha}.lock`), sha);
  assert.equal(keptBaseBuildSha(`mainworks-base-build-${sha}.lock.owner`), sha);
  assert.equal(keptBaseBuildSha(`mainworks-base-build-${sha}.use-0b9f6c1e-1111-4222-8333-444455556666`), sha);
  assert.equal(keptBaseBuildSha(`mainworks-base-build-${sha}.use-0b9f6c1e-1111-4222-8333-444455556666.owner`), sha);
  assert.equal(keptBaseBuildSha(`mainworks-base-build-${sha}.other`), null);

  // 1. Bare unbuilt directory left after a failed/aborted build is reclaimed when main moves.
  const staleReclaim = async () => {
    const repo = await repository();
    const run = localFixtureRunner(fixedCheck);
    const baseRoot = await temporaryDirectory('base-build-edge', tmpdir());
    const staleTree = keptBaseBuild(baseRoot, repo.base);
    mkdirSync(staleTree, { recursive: true });
    assert.ok(existsSync(staleTree) && !existsSync(keptBaseBuildMarker(staleTree)));

    await repo.advance('next');
    const currentKept = keptBaseBuild(baseRoot, repo.base);
    const moved = await runTrialAttempt({
      root: repo.root, base: baseRoot, mergeSha: repo.base, baseTip: repo.base, changedFiles: ['src/fixed'],
      timeoutMs: 60_000, caches: true, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] },
    });
    assert.equal(moved.build, 'pass');
    assert.ok(!existsSync(staleTree), 'bare unbuilt directory of the old tip was removed');
    assert.ok(existsSync(currentKept) && existsSync(keptBaseBuildMarker(currentKept)));
  };

  // 2. A base pass that arrives while another builds the tip waits for that build and runs in its tree: one build.
  const concurrentWait = async () => {
    const repo = await repository();
    const baseRun = localFixtureRunner(fixedCheck);
    const concRoot = await temporaryDirectory('base-build-conc', tmpdir());
    const concKept = keptBaseBuild(concRoot, repo.base);
    let releaseFirst!: () => void, concBuilds = 0;
    const concRun: ChildRun = async (command, args, options) => {
      if (command === 'npm' && args[0] === 'run' && args[1] === 'build' && ++concBuilds === 1) { entered(); await new Promise<void>(done => { releaseFirst = done; }); return ''; }
      return baseRun(command, args, options);
    };
    let entered!: () => void;
    const firstEnteredBuild = new Promise<void>(resolve => { entered = resolve; });
    let secondWaiting!: () => void;
    const secondEnteredWait = new Promise<void>(resolve => { secondWaiting = resolve; });
    const concPass = (onStep?: (step: string) => void) => runTrialAttempt({
      root: repo.root, base: concRoot, mergeSha: repo.base, baseTip: repo.base, changedFiles: ['src/fixed'],
      timeoutMs: 60_000, caches: true, run: concRun, environment: { PATH: process.env.PATH! }, remote: { hosts: [] }, ...(onStep ? { onStep } : {}),
    });
    const firstPromise = concPass();
    await firstEnteredBuild;
    let secondSettled = false;
    const secondPromise = concPass(step => { if (step === 'waiting for base build') secondWaiting(); }).finally(() => { secondSettled = true; });
    await Promise.race([secondEnteredWait, secondPromise]);
    assert.ok(!secondSettled && !existsSync(keptBaseBuildMarker(concKept)), 'the second pass waits while the first still builds');
    releaseFirst();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    assert.equal(first.build, 'pass');
    assert.equal(second.build, 'pass');
    assert.equal(concBuilds, 1, 'the tip was built once for both passes');
    assert.match(second.logTail, /reused: an earlier pass already built this commit/);
    assert.ok(existsSync(keptBaseBuildMarker(concKept)), 'the building pass marked the kept tree built');
  };

  // 3. pnpm workspace: populating the kept base tree builds the full workspace, not only packages affected by changedFiles.
  const pnpmWorkspace = async () => {
    const { root: pnpmRepo, head: pnpmBase } = await asyncGitRepo('base-build-pnpm', {
      'package.json': JSON.stringify({ name: 'ws', private: true, packageManager: 'pnpm@10.0.0', scripts: { test: 'node test.js' } }),
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'packages/a/package.json': JSON.stringify({ name: 'pkg-a', scripts: { build: 'true' } }),
      'packages/b/package.json': JSON.stringify({ name: 'pkg-b', scripts: { build: 'true' } }),
      'mainworks.json': JSON.stringify({ delivery: trialPolicy }),
      'test.js': `console.log('ok 1 - pass');\n`,
    });
    await gitAsync(pnpmRepo, 'checkout', '-q', '--detach');
    const pnpmBuildCalls: string[][] = [];
    const pnpmRun: ChildRun = async (command, args, options) => {
      options = { ...options, wrapper: undefined };
      if (command === 'git') return defaultChildRun(command, args, { ...options, env: { ...process.env, ...gitIdentity, ...options?.env } });
      if (command === 'npm' && args.includes('build')) { pnpmBuildCalls.push(args); return ''; }
      if (command === 'npm' && args.includes('test')) return 'ok 1 - pass\n';
      return '';
    };
    const pnpmBaseRoot = await temporaryDirectory('base-build-pnpm-trials', tmpdir());
    const pnpmFirst = await runTrialAttempt({
      root: pnpmRepo, base: pnpmBaseRoot, mergeSha: pnpmBase, baseTip: pnpmBase, changedFiles: ['packages/a/index.ts'],
      timeoutMs: 60_000, caches: true, run: pnpmRun, environment: { PATH: process.env.PATH! }, remote: { hosts: [] },
    });
    assert.equal(pnpmFirst.build, 'pass');
    assert.equal(pnpmBuildCalls.length, 1, `expected one full workspace build: ${JSON.stringify(pnpmBuildCalls)}`);
    assert.ok(!pnpmBuildCalls[0]!.some(arg => arg.startsWith('--filter=')), `kept pnpm workspace build must not filter to one package: ${JSON.stringify(pnpmBuildCalls[0])}`);
    const pnpmSecond = await runTrialAttempt({
      root: pnpmRepo, base: pnpmBaseRoot, mergeSha: pnpmBase, baseTip: pnpmBase, changedFiles: ['packages/b/index.ts'],
      timeoutMs: 60_000, caches: true, run: pnpmRun, environment: { PATH: process.env.PATH! }, remote: { hosts: [] },
    });
    assert.equal(pnpmSecond.build, 'pass');
    assert.equal(pnpmBuildCalls.length, 1, 'second base pass for another workspace package reused the full kept build');
  };

  await Promise.all([staleReclaim(), concurrentWait(), pnpmWorkspace()]);
});

test(`${proof} — a kept tree that took the warm dependency image keeps its node_modules after that image is evicted`, { timeout: 300_000 }, async () => {
  const run = localFixtureRunner(cwd => {
    const ok = existsSync(join(cwd, 'node_modules/dep.js'));
    return { ok, output: `${ok ? 'ok' : 'not ok'} 1 - dependencies installed\n` };
  });
  const { root, head: firstTip } = await asyncGitRepo('base-build-warm', {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', test: 'node test.js' } }),
    'package-lock.json': JSON.stringify({ name: 'fixture', lockfileVersion: 3 }),
    '.gitignore': 'node_modules\n',
    'mainworks.json': JSON.stringify({ delivery: trialPolicy }),
    'test.js': `const ok = require('node:fs').existsSync('node_modules/dep.js');\nconsole.log((ok ? 'ok' : 'not ok') + ' 1 - dependencies installed');\nprocess.exit(ok ? 0 : 1);\n`,
  });
  const write = (path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
  const installRun: ChildRun = async (command, args, options) => {
    if (command === 'npm' && args[0] === 'ci') { mkdirSync(join(options!.cwd!, 'node_modules'), { recursive: true }); writeFileSync(join(options!.cwd!, 'node_modules', 'dep.js'), ''); return ''; }
    return run(command, args, options);
  };
  const baseRoot = await temporaryDirectory('base-build-warm-trials', tmpdir());
  const passed = { passed: 1, failed: [], files: 1 };
  const pass = (sha: string) => runTrialAttempt({ root, base: baseRoot, mergeSha: sha, baseTip: sha, changedFiles: ['src/x'],
    timeoutMs: 60_000, caches: true, run: installRun, environment: { PATH: process.env.PATH! }, remote: { hosts: [] } });

  // The first tip installs and commits the dependency image; the next tip (same lockfile) takes that image.
  assert.deepEqual((await pass(firstTip)).tests, passed);
  write('src/moved', ''); await gitAsync(root, 'add', '-A'); await gitAsync(root, 'commit', '-q', '-m', 'moved');
  const second = await gitAsync(root, 'rev-parse', 'HEAD');
  assert.deepEqual((await pass(second)).tests, passed);
  assert.ok(existsSync(keptBaseBuildMarker(keptBaseBuild(baseRoot, second))));

  // A lockfile change elsewhere evicts that image; the kept tree's reuse must still find its dependencies.
  rmSync(join(root, '.git', 'mainworks-dependency-images'), { recursive: true, force: true });
  const reused = await pass(second);
  assert.deepEqual(reused.tests, passed, 'the reused kept tree still holds its node_modules');
});

test(`${proof} — a base pass with e2eFrom overlay holds exclusive access to the kept tree so a concurrent base pass never sees candidate files`, { timeout: 300_000 }, async () => {
  const run = localFixtureRunner(cwd => {
    const title = JSON.parse(readFileSync(join(cwd, 'e2e/cases/demo.json'), 'utf8')).title;
    const ok = title === 'base' && !existsSync(join(cwd, 'tests/candidate-only.test.ts'));
    return { ok, output: `${ok ? 'ok' : 'not ok'} 1 - base tree is clean (title=${title})\n` };
  });
  const { root, head: base } = await asyncGitRepo('base-build-e2e-from', {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'true', test: 'node test.js' } }),
    'mainworks.json': JSON.stringify({ delivery: trialPolicy, e2e: { serve: { command: 'true', url: 'http://127.0.0.1:1', readySeconds: 1 } } }),
    'e2e/cases/demo.json': JSON.stringify({ id: 'demo', title: 'base', steps: [] }),
    'test.js': `const { existsSync, readFileSync } = require('node:fs');
const title = JSON.parse(readFileSync('e2e/cases/demo.json', 'utf8')).title;
const ok = title === 'base' && !existsSync('tests/candidate-only.test.ts');
console.log((ok ? 'ok' : 'not ok') + ' 1 - base tree is clean (title=' + title + ')');
process.exit(ok ? 0 : 1);
`,
  });
  const write = (path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
  write('e2e/cases/demo.json', JSON.stringify({ id: 'demo', title: 'candidate', steps: [] }));
  write('tests/candidate-only.test.ts', '// candidate only\n');
  await gitAsync(root, 'add', '-A'); await gitAsync(root, 'commit', '-q', '-m', 'candidate');
  const head = await gitAsync(root, 'rev-parse', 'HEAD');
  await gitAsync(root, 'checkout', '-q', '--detach', base);

  const baseRoot = await temporaryDirectory('base-build-e2e-from-trials', tmpdir());
  let buildCount = 0;
  let overlayEntered!: () => void;
  const overlayStarted = new Promise<void>(resolve => { overlayEntered = resolve; });
  let releaseOverlay!: () => void;
  const overlayGate = new Promise<void>(resolve => { releaseOverlay = resolve; });
  const overlayRun: ChildRun = async (command, args, options) => {
    if (command === 'npm' && args[0] === 'run' && args[1] === 'build') { buildCount++; return ''; }
    if (command === 'node' && args[0] === '--import' && args[2]?.endsWith('run.mjs')) {
      assert.equal(JSON.parse(readFileSync(join(options!.cwd!, 'e2e/cases/demo.json'), 'utf8')).title, 'candidate');
      assert.ok(existsSync(join(options!.cwd!, 'tests/candidate-only.test.ts')));
      overlayEntered();
      await overlayGate;
      const nonce = (options?.input ?? '').trim();
      assert.ok(nonce, 'verdict nonce passed on stdin');
      return `mainworks-verdict:${nonce} ${JSON.stringify([{ proof: 'e2e:demo', case: 'demo', executed: 1, failed: 0 }])}\n`;
    }
    return run(command, args, options);
  };

  // Start the e2eFrom pass on base; once it has overlaid candidate files into the kept tree, start a second base pass.
  const first = runTrialAttempt({
    root, base: baseRoot, mergeSha: base, baseTip: base, changedFiles: ['e2e/cases/demo.json'],
    e2eFrom: head, e2eProofs: ['e2e:demo'], timeoutMs: 60_000, caches: true, run: overlayRun, environment: { PATH: process.env.PATH! }, remote: { hosts: [] },
  });
  await overlayStarted;
  let secondWaiting!: () => void;
  const secondEnteredWait = new Promise<void>(resolve => { secondWaiting = resolve; });
  let secondSettled = false;
  const second = runTrialAttempt({
    root, base: baseRoot, mergeSha: base, baseTip: base, changedFiles: ['test.js'],
    timeoutMs: 60_000, caches: true, run: overlayRun, environment: { PATH: process.env.PATH! }, remote: { hosts: [] },
    onStep: step => { if (step === 'waiting for base build') secondWaiting(); },
  }).finally(() => { secondSettled = true; });
  await Promise.race([secondEnteredWait, second]);
  assert.equal(secondSettled, false, 'the second base pass must wait while e2eFrom holds the kept tree');
  releaseOverlay();
  const [firstVerdict, secondVerdict] = await Promise.all([first, second]);
  assert.equal(firstVerdict.build, 'pass');
  assert.deepEqual(firstVerdict.tests.failed, [], firstVerdict.logTail);
  assert.equal(secondVerdict.build, 'pass');
  assert.deepEqual(secondVerdict.tests.failed, [], secondVerdict.logTail);
  assert.equal(buildCount, 1, 'base commit was built once across both passes');
});
});
