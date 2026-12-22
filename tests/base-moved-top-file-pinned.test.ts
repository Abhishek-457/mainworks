// GY-5013: e2e/cases/smoke.json was the top file behind base-moved reworks (12 of 86 in the 24 h to
// 2026-12-05T23:15Z, across 7 items). Its 25-step cap made every head fold its test into an existing
// one-line step, so two heads editing the same or adjacent step lines conflicted and one went back.
// A head now pins its test with its own smoke.d/GY-N.json pin file, which the loader folds into the
// smoke pins step: two heads pinning at once merge with no conflict and keep the step count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadCases } from '../src/e2e/case.js';
import { smokeStepCap, smokeStepCount, trialFailureReason } from '../src/merge-writer/executor.js';
import { trialMerge } from '../src/merge-writer/trial.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const root = process.cwd();
const realGit = (repo: string) => async (args: string[], env?: Record<string, string>) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });

/** A repository holding this checkout's real smoke case (smoke.json and smoke.d/) and the test files it names. */
async function smokeRepo() {
  const { root: repo } = await gitRepo({ label: 'base-moved-top-file', files: { 'README.md': 'x\n' } });
  mkdirSync(join(repo, 'e2e', 'cases'), { recursive: true });
  cpSync(join(root, 'e2e', 'cases', 'smoke.json'), join(repo, 'e2e', 'cases', 'smoke.json'));
  cpSync(join(root, 'e2e', 'cases', 'smoke.d'), join(repo, 'e2e', 'cases', 'smoke.d'), { recursive: true });
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'the real smoke case');
  return { repo, base: git(repo, 'rev-parse', 'HEAD') };
}

/** A head off `base` that pins `test` to smoke the usual way: its own pin file. */
function pinHead(repo: string, base: string, key: string, test: string) {
  git(repo, 'checkout', '-q', '-B', key, base);
  writeFileSync(join(repo, 'e2e', 'cases', 'smoke.d', `${key}.json`), `${JSON.stringify({ pin: test, why: `the ${key} regression stays fixed` })}\n`);
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', `${key}: pin ${test} in smoke`);
  return git(repo, 'rev-parse', 'HEAD');
}

test('unit:base-moved-top-file-pinned — two heads that each pin a test to smoke both land with no conflict, run both tests and keep the step count (AC-2)', async () => {
  const { repo, base } = await smokeRepo();
  const run = realGit(repo), count = (commit: string) => smokeStepCount((...args) => run(args), commit);
  const before = await count(base);
  assert.ok(before !== null && before <= smokeStepCap, `the real smoke case is at or under its cap (${before})`);

  const a = pinHead(repo, base, 'GY-9001', 'tests/pinned-a.test.ts'), b = pinHead(repo, base, 'GY-9002', 'tests/pinned-b.test.ts');
  // The merge writer lands A, then B onto A's merge: the base moved under B.
  const first = await trialMerge(run, { head: a, baseTip: base });
  assert.ok('mergeSha' in first, `A merges: ${JSON.stringify(first)}`);
  const second = await trialMerge(run, { head: b, baseTip: first.mergeSha });
  assert.ok('mergeSha' in second, `B merges onto A with no conflict, so it is not sent back: ${JSON.stringify(second)}`);

  assert.equal(await count(second.mergeSha), before, 'pins add no smoke step, so the cap check stays as it was');
  const merged = await temporaryDirectory('base-moved-top-file-merged');
  git(repo, 'worktree', 'add', '-q', '--detach', merged, second.mergeSha);
  const smoke = (await loadCases(merged)).find(entry => entry.definition.id === 'smoke')!;
  assert.equal(smoke.definition.steps.length, before, 'the loaded smoke has the same number of steps');
  const pinned = smoke.definition.steps.filter(step => step.kind === 'command' && step.run.includes('tests/pinned-a.test.ts'));
  assert.equal(pinned.length, 1, 'one smoke step takes the pins');
  assert.match(pinned[0]!.name ?? '', /smoke\.d\/pins\.json/, 'the pins step is the one in smoke.d/pins.json');
  const runs = pinned[0]!.kind === 'command' ? pinned[0]!.run : '';
  assert.match(runs, /^node --import tsx tests\/helpers\/run-tests\.ts .*tests\/pinned-a\.test\.ts tests\/pinned-b\.test\.ts$/, 'the pins step names both pinned test files, fixed, in name order');
});

test('unit:base-moved-top-file-pinned — folding into a smoke.json step, the old way, conflicts and is refused naming the file the 24 h count read (AC-1)', async () => {
  const { repo, base } = await smokeRepo();
  const run = realGit(repo);
  const fold = (key: string, test: string) => {
    git(repo, 'checkout', '-q', '-B', key, base);
    const file = join(repo, 'e2e', 'cases', 'smoke.json'), smoke = readFileSync(file, 'utf8').split('\n');
    const at = smoke.findIndex(line => line.includes('"kind": "command"') && line.includes('run-tests.ts'));
    smoke[at] = smoke[at]!.replace(/("run": "[^"]*run-tests\.ts[^"]*)"/, `$1 ${test}"`);
    writeFileSync(file, smoke.join('\n'));
    git(repo, 'commit', '-qam', `${key}: fold ${test}`);
    return git(repo, 'rev-parse', 'HEAD');
  };
  const a = fold('GY-9011', 'tests/fold-a.test.ts'), b = fold('GY-9012', 'tests/fold-b.test.ts');
  const first = await trialMerge(run, { head: a, baseTip: base });
  assert.ok('mergeSha' in first);
  const second = await trialMerge(run, { head: b, baseTip: first.mergeSha });
  assert.deepEqual(second, { conflict: ['e2e/cases/smoke.json'] });
  // The recorded reason the 24 h count grouped by file ("the merge conflicts in FILE, FILE.").
  assert.match(trialFailureReason({ conflict: second.conflict })!, /the merge conflicts in e2e\/cases\/smoke\.json/);
});

test('unit:base-moved-top-file-pinned — a pin naming no test file, or with no pins step to take it, is refused naming the file (AC-2)', async () => {
  const { repo, base } = await smokeRepo();
  pinHead(repo, base, 'GY-9021', 'not-a-test.txt');
  await assert.rejects(() => loadCases(repo), /e2e\/cases\/smoke\.d\/GY-9021\.json: pin/);
  git(repo, 'checkout', '-q', '-B', 'no-pins-step', base);
  // Isolate the pin whose diagnostic this negative case checks. Real smoke pins
  // otherwise fail first when their destination step is removed below.
  for (const name of readdirSync(join(repo, 'e2e/cases/smoke.d'))) {
    if (JSON.parse(readFileSync(join(repo, 'e2e/cases/smoke.d', name), 'utf8')).pin) git(repo, 'rm', '-q', `e2e/cases/smoke.d/${name}`);
  }
  git(repo, 'rm', '-q', 'e2e/cases/smoke.d/pins.json');
  git(repo, 'commit', '-qm', 'drop the pins step');
  pinHead(repo, git(repo, 'rev-parse', 'HEAD'), 'GY-9022', 'tests/pinned-c.test.ts');
  await assert.rejects(() => loadCases(repo), /e2e\/cases\/smoke\.d\/GY-9022\.json: no step of smoke has room for this pin/);
});
