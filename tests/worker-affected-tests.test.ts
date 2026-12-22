import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { affectedTests, changedFiles } from '../scripts/test-affected.mjs';
import { guideText } from '../src/guide.js';
import { submissionPolicyRule } from '../src/master/harness.js';
import { masterInstructions } from '../src/master/instructions.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-3139: a worker's full `npm test` held a host verification slot for 20-50 minutes and produced no
// trusted evidence; the merge writer's trial runs the affected selection anyway. Workers now run
// `npm run test:affected -- <bound proof test files>`: the tests scripts/ci-tests.mjs selects for the
// files changed against the merge-base with origin/main, plus the named files.

async function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); }
}

test('unit:worker-affected-tests — selects the tests reached by committed, uncommitted and untracked changes against the merge-base with origin/main, plus the named test files, and the full suite when the selection says so (GY-3192: narrowed to the declarations a change touches)', async () => {
  const { root, git } = await gitRepo({ label: 'worker-affected', files: {
    'package.json': '{}',
    'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n', 'src/c.ts': 'export const c = 1;\n',
    'tests/a.test.ts': "import { a } from '../src/a.js';\nvoid a;\n",
    'tests/b.test.ts': "import { b } from '../src/b.js';\nvoid b;\n",
    'tests/c.test.ts': "import { c } from '../src/c.js';\nvoid c;\n",
    'tests/proof.test.ts': 'export {};\n',
  } });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.deepEqual(affectedTests(root), { mode: 'affected', reason: '0 changed file(s) are documentation only', files: [] }, 'an unchanged checkout runs nothing');

  // Committed: src/a.ts; uncommitted: src/b.ts; untracked: notes.md (documentation selects nothing).
  await write(root, { 'src/a.ts': 'export const a = 2;\n' });
  git('commit', '-qam', 'change a');
  await write(root, { 'src/b.ts': 'export const b = 2;\n', 'notes.md': '# notes\n' });
  assert.deepEqual(changedFiles(root), ['notes.md', 'src/a.ts', 'src/b.ts']);
  const selection = affectedTests(root, ['tests/proof.test.ts']);
  assert.equal(selection.mode, 'affected');
  assert.deepEqual(selection.files, ['tests/a.test.ts', 'tests/b.test.ts', 'tests/proof.test.ts'], 'exactly the affected tests plus the named proof file');

  // An untracked file outside the dependency map selects the tests naming it (none); the install runs the whole suite, as the trial's selection does.
  await write(root, { 'src/new.ts': 'export const n = 1;\n' });
  assert.deepEqual(affectedTests(root, ['tests/proof.test.ts']).files, ['tests/a.test.ts', 'tests/b.test.ts', 'tests/proof.test.ts']);
  await write(root, { 'package.json': '{ "private": true }' });
  const full = affectedTests(root, ['tests/proof.test.ts']);
  assert.equal(full.mode, 'full');
  assert.deepEqual(full.files, ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts', 'tests/proof.test.ts']);
});

test('integration:tests/worker-affected-tests.test.ts — a change selecting more than 60 test files runs only the tests importing a changed file directly plus the named test files, and says how many it left to the batch gate (GY-5258)', async () => {
  const many = Object.fromEntries(Array.from({ length: 61 }, (_, i) => [`tests/via-mid-${i}.test.ts`, "import { mid } from '../src/mid.js';\nvoid mid;\n"]));
  const { root, git } = await gitRepo({ label: 'worker-affected-cap', files: {
    'package.json': '{}',
    'src/core.ts': 'export const core = 1;\n',
    'src/mid.ts': "import { core } from './core.js';\nexport const mid = core + 1;\n",
    'tests/core.test.ts': "import { core } from '../src/core.js';\nvoid core;\n",
    'tests/proof.test.ts': 'export {};\n',
    ...many,
  } });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');

  // 61 tests reach src/mid.ts directly: 61 selected, at most 60 run unchanged — so this one runs as selected.
  await write(root, { 'src/mid.ts': "import { core } from './core.js';\nexport const mid = core + 2;\n" });
  const direct = affectedTests(root, ['tests/proof.test.ts']);
  assert.equal(direct.mode, 'narrowed', 'the 61 direct importers exceed the cap, but they are all direct importers');
  assert.equal(direct.files.length, 62, 'every direct importer plus the named proof file');

  // src/core.ts reaches 62 tests, only one of them directly: the run narrows to it plus the named proof file.
  git('checkout', '--', 'src/mid.ts');
  await write(root, { 'src/core.ts': 'export const core = 2;\n' });
  const narrowed = affectedTests(root, ['tests/proof.test.ts']);
  assert.equal(narrowed.mode, 'narrowed');
  assert.deepEqual(narrowed.files, ['tests/core.test.ts', 'tests/proof.test.ts']);
  assert.match(narrowed.reason, /62 test files exceed 60: running the 1 importing a changed file directly and left 61 to the batch gate/);

  // Without a merge-base with origin/main the changes are unknown: the 63-file full suite narrows to the named files.
  git('update-ref', '-d', 'refs/remotes/origin/main');
  const unknown = affectedTests(root, ['tests/proof.test.ts']);
  assert.equal(unknown.mode, 'narrowed');
  assert.deepEqual(unknown.files, ['tests/proof.test.ts']);
  assert.match(unknown.reason, /63 test files exceed 60: running the 0 importing a changed file directly and left 63 to the batch gate/);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');

  // A selection of 60 or fewer runs unchanged.
  git('checkout', '--', 'src/core.ts');
  await write(root, { 'tests/via-mid-0.test.ts': "import { mid } from '../src/mid.js';\nvoid mid + 1;\n" });
  assert.deepEqual(affectedTests(root, ['tests/proof.test.ts']), { mode: 'affected', reason: '1 of 63 test files are affected by 1 changed file(s)', files: ['tests/via-mid-0.test.ts', 'tests/proof.test.ts'] });
});

test('unit:worker-affected-tests — the npm script, AGENTS.md, the guide and the worker and master instructions point workers at test:affected with their bound proof test files', async () => {
  const root = join(import.meta.dirname, '..');
  const scripts = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).scripts;
  assert.equal(scripts['test:affected'], 'node scripts/test-affected.mjs');
  assert.equal(scripts.test, 'node --import tsx tests/helpers/run-tests.ts', 'npm test stays the whole suite');
  const agents = await readFile(join(root, 'AGENTS.md'), 'utf8');
  assert.match(agents, /`npm run test:affected -- <your bound proof test files>` for domain\/API changes/);
  assert.match(guideText('proof'), /npm run test:affected -- with the bound proof test files/);
  assert.match(submissionPolicyRule, /run the build and npm run test:affected -- BOUND_PROOF_TEST_FILES, not npm test\./);
  assert.match(masterInstructions.replace(/\s+/g, ' '), /Workers check their change with `npm run test:affected` and their bound proof test files, not npm test/);
});
