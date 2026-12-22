import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runTrial, trialMerge } from '../src/merge-writer/trial.js';
import { runMergeTrial } from '../src/merge-writer/executor.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { writeMachines } from '../src/master/verification-slots.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { trialHarness } from '../src/merge-writer/trial-container.js';
import { caseResultKeysFromGit } from '../src/merge-writer/trial-caches.js';
import { reportedCases } from '../src/merge-writer/trial-cost.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-5753: a trial reuses a case's passing result when nothing that case reaches changed since
// the run that passed it. A case reaches its own file, the test files its command steps run, those
// tests' imports and data reads, the lockfile and the runtime version.
const proof = 'e2e:trial-case-result-reuse';
const repository = join(import.meta.dirname, '..');
const identity = { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...identity } }).trim();
const write = (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); }
};

const caseFile = (id: string, ...runs: string[]) => JSON.stringify({
  id, title: id, target: 'any', required: false,
  steps: runs.map((run, index) => ({ kind: 'command', name: `${id} ${index}`, run, timeoutSeconds: 30 })),
});
const realCase = (id: string) => readFileSync(join(repository, 'e2e/cases', `${id}.json`), 'utf8');
const proofs = ['e2e:case-a', 'e2e:case-b', 'e2e:case-c', 'e2e:case-d'];

/** The repository's cases: a and b reach their own web module; c fails once, then passes with the same content;
 * d runs a test and a script that is not a test file, whose reach no import names, so it runs every time;
 * e's test starts web/e.mjs in a child node, which no import names, so it runs every time too. */
async function fixture() {
  const log = join(await temporaryDirectory('trial-case-reuse-log'), 'ran.log'), marker = join(dirname(log), 'c-failed');
  const base = await temporaryDirectory('trial-case-reuse-managed');
  const { root, head } = await gitRepo({
    label: 'trial-case-reuse',
    files: {
      '.gitignore': 'node_modules\n',
      'package.json': JSON.stringify({ name: 'fixture', scripts: { build: 'node -e ""' } }),
      'package-lock.json': '{"lockfileVersion":3,"v":1}\n',
      'mainworks.json': JSON.stringify({ delivery: { mode: 'local', applications: [{ id: 'web', kind: 'static', directory: 'public', build: null }], mergeGate: { perCandidate: [], preMerge: [] } } }),
      'public/index.html': 'ok\n',
      'web/a.mjs': 'export const a = 1;\n',
      'web/b.mjs': 'export const b = 1;\n',
      'web/c.mjs': 'export const c = 1;\n',
      // A runner like this repository's tests/helpers/run-tests.ts mentions 'tests' and 'web' beside readdirSync;
      // its directory strings are for CLI args, so editing web/a.mjs must still reuse case-b.
      'tests/helpers/run-tests.mjs': `import { readdirSync } from 'node:fs';\nimport { pathToFileURL } from 'node:url';\nconst defaults = () => ['tests', 'web'].flatMap(dir => { try { return readdirSync(dir); } catch { return []; } });\nawait import(pathToFileURL(process.argv[2] ?? defaults()[0]).href);\n`,
      'tests/case-a.test.mjs': `import { appendFileSync } from 'node:fs';\nimport '../web/a.mjs';\nappendFileSync(${JSON.stringify(log)}, 'a\\n');\n`,
      'tests/case-b.test.mjs': `import { appendFileSync } from 'node:fs';\nimport '../web/b.mjs';\nawait new Promise(done => setTimeout(done, 3_500));\nappendFileSync(${JSON.stringify(log)}, 'b\\n');\n`,
      'tests/case-c.test.mjs': `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';\nimport '../web/c.mjs';\nappendFileSync(${JSON.stringify(log)}, 'c\\n');\nconst count = existsSync(${JSON.stringify(marker)}) ? Number(readFileSync(${JSON.stringify(marker)}, 'utf8')) : 0;\nwriteFileSync(${JSON.stringify(marker)}, String(count + 1));\nif (count < 2) process.exit(1);\n`,
      'e2e/cases/case-a.json': caseFile('case-a', 'node tests/helpers/run-tests.mjs tests/case-a.test.mjs'),
      'e2e/cases/case-b.json': caseFile('case-b', 'node tests/helpers/run-tests.mjs tests/case-b.test.mjs'),
      'e2e/cases/case-c.json': caseFile('case-c', 'node tests/helpers/run-tests.mjs tests/case-c.test.mjs'),
      'tests/case-d.test.mjs': 'export {};\n',
      'scripts/d.mjs': `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, 'd\\n');\n`,
      'e2e/cases/case-d.json': caseFile('case-d', 'node tests/case-d.test.mjs', 'node scripts/d.mjs'),
      'web/e.mjs': 'process.exit(0);\n',
      'tests/case-e.test.mjs': `import { appendFileSync } from 'node:fs';\nimport { execFileSync } from 'node:child_process';\nappendFileSync(${JSON.stringify(log)}, 'e\\n');\nexecFileSync(process.execPath, [new URL('../web/e.mjs', import.meta.url).pathname]);\n`,
      'e2e/cases/case-e.json': caseFile('case-e', 'node tests/case-e.test.mjs'),
      // This repository's own sign-in (browser steps) and smoke (HTTP steps) cases, beside their command steps.
      'e2e/cases/sign-in.json': realCase('sign-in'),
      'e2e/cases/smoke.json': realCase('smoke'),
    },
  });
  writeFileSync(log, '');
  return { root, base, first: head, log };
}

/** The children run directly: this proof is the cache, not the trial container. */
function runner(): { run: ChildRun; installs: string[] } {
  const installs: string[] = [];
  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm' && args[0] === 'ci') { installs.push(options?.cwd ?? ''); return 'added 0 packages'; }
    if (command === 'npm') return '';
    const script = args.at(-1) ?? '';
    // The trial writes its e2e harness under the trial image's /mainworks-harness; run it from this checkout.
    if (command === 'node' && script.endsWith('run.mjs')) {
      writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, repository));
      return defaultChildRun(command, ['--import', 'tsx', script], { ...options, cwd: repository, wrapper: undefined });
    }
    return defaultChildRun(command, args, { ...options, wrapper: undefined });
  };
  return { run, installs };
}

/** A head off main changing `files`, then the trial of its merge onto main; main advances only when asked. */
async function trial(f: Awaited<ReturnType<typeof fixture>>, run: ChildRun, name: string, files: Record<string, string>,
  options: { key?: string; caches?: boolean; probe?: boolean } = {}) {
  const main = git(f.root, 'rev-parse', 'main'), branch = `head-${name}`;
  git(f.root, 'checkout', '-q', '-b', branch, main);
  write(f.root, files);
  git(f.root, 'add', '-A'); git(f.root, 'commit', '-qm', name);
  const head = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'checkout', '-q', 'main');
  const merged = await trialMerge(async args => git(f.root, ...args), { head, baseTip: main });
  assert.ok('mergeSha' in merged);
  writeFileSync(f.log, '');
  // The reproduce-on-base probe runs the candidate's cases and tests over main's tip, as the merge executor does.
  const verdict = await runTrial({
    root: f.root, base: f.base, mergeSha: options.probe ? main : merged.mergeSha, baseTip: main, changedFiles: Object.keys(files),
    timeoutMs: 120_000, key: options.key ?? 'GY-5753', caches: options.caches ?? true, environment: { PATH: process.env.PATH! },
    run, retries: 0, secretScan: false, remote: { hosts: [] }, e2eProofs: proofs, ...(options.probe ? { e2eFrom: merged.mergeSha } : {}),
  });
  if (!options.probe) git(f.root, 'update-ref', 'refs/heads/main', merged.mergeSha);
  return { verdict, ran: readFileSync(f.log, 'utf8').split('\n').filter(Boolean).sort(), mergeSha: merged.mergeSha };
}

test(`${proof} — a changed module runs only the cases reaching it, while a last-failed case, a cache-off run, the release check, a lockfile change and a runtime change all run`, { timeout: 300_000 }, async () => {
  const f = await fixture(), { run } = runner();

  // Nothing is cached: every case runs. case-c fails once, with the same content it will pass with.
  const warm = await trial(f, run, 'warm', { 'src/unrelated.mjs': 'export {};\n' });
  assert.deepEqual([...new Set(warm.ran)], ['a', 'b', 'c', 'd'], warm.verdict.logTail);

  // Only a case whose every step runs test files is keyed: not one with a script step, not one whose test starts
  // a child node, nor this repository's sign-in and smoke cases, whose browser and HTTP steps reach the served application.
  assert.deepEqual([...caseResultKeysFromGit(f.root, warm.mergeSha, ['case-a', 'case-d', 'case-e', 'sign-in', 'smoke'], 'dependencies').keys()], ['case-a']);
  assert.equal(warm.verdict.e2e?.find(entry => entry.case === 'case-c')?.failed, 1, warm.verdict.logTail);

  // One web module changes: only its case runs; case-b is reused from the merge that passed it, and
  // case-c's last result failed so it runs again (and now passes with the same content).
  const changed = await trial(f, run, 'changed-a', { 'web/a.mjs': 'export const a = 2;\n' });
  assert.deepEqual(changed.ran, ['a', 'c', 'd'], changed.verdict.logTail);
  assert.match(changed.verdict.logTail, /reused pass from [0-9a-f]{12}.*e2e:case-b/);
  assert.equal(changed.verdict.e2e?.find(entry => entry.case === 'case-b')?.reusedFrom, warm.mergeSha);
  assert.equal(reportedCases([], changed.verdict.e2e, ['e2e:case-b'], 'merge trial')[0]?.ran, 'reused');
  assert.equal(changed.verdict.e2e?.find(entry => entry.case === 'case-c')?.failed, 0, changed.verdict.logTail);

  // Changing the runner script itself invalidates every case that runs through it.
  const runnerChanged = await trial(f, run, 'runner-edit', { 'tests/helpers/run-tests.mjs': `${readFileSync(join(f.root, 'tests/helpers/run-tests.mjs'), 'utf8')}// edited\n` });
  assert.deepEqual(runnerChanged.ran, ['a', 'b', 'c', 'd'], runnerChanged.verdict.logTail);
  assert.doesNotMatch(runnerChanged.verdict.logTail, /reused pass from/);

  // A doc edit reaches no test: every keyed case is reused, the script case runs, and the trial is faster than the cache-off run.
  const docs = await trial(f, run, 'docs', { 'README.md': 'readme\n' });
  assert.deepEqual(docs.ran, ['d'], docs.verdict.logTail);
  assert.doesNotMatch(docs.verdict.logTail, /reused pass from [0-9a-f]{12}: e2e:case-d/);
  assert.equal(docs.verdict.e2e?.filter(entry => entry.executed === 1 && entry.failed === 0).length, 4, docs.verdict.logTail);

  // The release check (the gate's own key) and an explicit cache-off run ignore the cache.
  const gate = await trial(f, run, 'gate-docs', { 'README.md': 'readme again\n' }, { key: gateTrialKey });
  assert.deepEqual(gate.ran, ['a', 'b', 'c', 'd'], gate.verdict.logTail);
  assert.doesNotMatch(gate.verdict.logTail, /reused pass from/);
  const uncached = await trial(f, run, 'uncached-docs', { 'README.md': 'readme once more\n' }, { caches: false });
  assert.deepEqual(uncached.ran, ['a', 'b', 'c', 'd'], uncached.verdict.logTail);
  assert.ok(uncached.verdict.durationMs > docs.verdict.durationMs + 1_000, `the cache-off run takes case-b's 3.5 s again: cached ${docs.verdict.durationMs} ms, uncached ${uncached.verdict.durationMs} ms`);

  // The lockfile invalidates every case's reuse.
  const lock = await trial(f, run, 'lockfile', { 'package-lock.json': '{"lockfileVersion":3,"v":2}\n' });
  assert.deepEqual(lock.ran, ['a', 'b', 'c', 'd'], lock.verdict.logTail);
  assert.doesNotMatch(lock.verdict.logTail, /reused pass from/);

  // So does the runtime version, even with the same major and no lockfile change. The pin keeps the
  // running node's major so the trial fetches no other node.
  const major = process.versions.node.split('.')[0];
  const runtime = await trial(f, run, 'runtime-1', { '.node-version': `${major}.1.0\n` });
  assert.deepEqual(runtime.ran, ['a', 'b', 'c', 'd'], runtime.verdict.logTail);
  const runtimeChanged = await trial(f, run, 'runtime-2', { '.node-version': `${major}.2.0\n` });
  assert.deepEqual(runtimeChanged.ran, ['a', 'b', 'c', 'd'], runtimeChanged.verdict.logTail);
  assert.doesNotMatch(runtimeChanged.verdict.logTail, /reused pass from/);

  // A bug fix tightens case-a's test so it fails on main, whose case-a just passed: the reproduce-on-base
  // probe runs the candidate's test over main and sees it fail, rather than reusing main's pass.
  const passedOnMain = await trial(f, run, 'docs-again', { 'README.md': 'readme at last\n' });
  assert.match(passedOnMain.verdict.logTail, /reused pass from [0-9a-f]{12}: e2e:case-a/);
  const probe = await trial(f, run, 'tightened-a', { 'tests/case-a.test.mjs': `${readFileSync(join(f.root, 'tests/case-a.test.mjs'), 'utf8')}if ((await import('../web/a.mjs')).a !== 3) process.exit(1);\n` }, { probe: true });
  assert.ok(probe.ran.includes('a'), probe.verdict.logTail);
  assert.doesNotMatch(probe.verdict.logTail, /reused pass from/);
  assert.equal(probe.verdict.e2e?.find(entry => entry.case === 'case-a')?.failed, 1, probe.verdict.logTail);
});

test(`${proof} — a Builder check of a change to one web/ file reuses every unreached case's pass and runs fewer cases in less time than with the cache off`, { timeout: 300_000 }, async () => {
  const f = await fixture(), { run } = runner(), slots = await temporaryDirectory('trial-case-reuse-slots');
  // One build machine: the Builder check takes its trial slot, and the run placed there runs here, unwrapped.
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: 'gy-compute@build-a', away: false, cores: 6, busy: 0, celsius: 40 }]);
  const work = { key: 'GY-5753', criteria: [{ id: 'AC-1', text: 'reuse', proofs: ['e2e:case-a', 'e2e:case-b', 'e2e:case-e'] }] };
  /** `mainworks check trial` on a head off main changing `files`; main never moves. */
  const check = async (name: string, files: Record<string, string>, cacheOff = false) => {
    git(f.root, 'checkout', '-q', '-b', `check-${name}`, 'main');
    write(f.root, files);
    git(f.root, 'add', '-A'); git(f.root, 'commit', '-qm', name);
    const head = git(f.root, 'rev-parse', 'HEAD');
    git(f.root, 'checkout', '-q', 'main');
    writeFileSync(f.log, '');
    let caches: unknown;
    const started = Date.now();
    const result = await runBuilderTrial({ root: f.root, base: f.base, baseBranch: 'main', head, work, slots, pollMs: 20,
      trial: input => { caches = input.caches; return runMergeTrial({ ...input, ...(cacheOff ? { caches: false } : {}), trialHost: undefined, run, environment: { PATH: process.env.PATH! }, remote: { hosts: [] } }); } });
    return { result, head, caches, ms: Date.now() - started, ran: readFileSync(f.log, 'utf8').split('\n').filter(Boolean).sort() };
  };

  // The fixture declares no test check, which the check reports beside its cases; these are its case failures.
  const caseFailures = (checked: Awaited<ReturnType<typeof check>>) => checked.result.failures.filter(line => line.startsWith('e2e case'));

  const first = await check('warm', { 'src/unrelated.mjs': 'export {};\n' });
  assert.equal(first.caches, 'results', 'the Builder check turns the result caches on');
  assert.deepEqual(first.ran, ['a', 'b', 'e'], first.result.output);
  assert.deepEqual(caseFailures(first), [], first.result.output);

  // One web/ file changes: its case and the child-process case run; case-b is reported reused from the first check's head.
  const changed = await check('web-a', { 'web/a.mjs': 'export const a = 2;\n' });
  assert.deepEqual(changed.ran, ['a', 'e'], changed.result.output);
  assert.match(changed.result.output, new RegExp(`reused pass from ${first.head.slice(0, 12)}: e2e:case-b`));
  assert.deepEqual(caseFailures(changed), [], changed.result.output);

  // The same change with the cache off runs every case and takes case-b's 3.5 s again.
  const off = await check('web-a-off', { 'web/a.mjs': 'export const a = 3;\n' }, true);
  assert.deepEqual(off.ran, ['a', 'b', 'e'], off.result.output);
  assert.doesNotMatch(off.result.output, /reused pass from/);
  assert.ok(off.ms > changed.ms + 1_000, `cached ${changed.ms} ms, cache off ${off.ms} ms`);

  // A change to the file case-e's child node runs breaks it: the case runs and the check fails, never a reused pass.
  const broken = await check('web-e', { 'web/e.mjs': 'process.exit(1);\n' });
  assert.ok(broken.ran.includes('e'), broken.result.output);
  assert.deepEqual(caseFailures(broken).map(line => line.split(':')[0]), ['e2e case case-e'], broken.result.output);
});
