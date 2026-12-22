import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { affectedTests } from '../scripts/test-affected.mjs';
import { gitRepo } from './helpers/git-repo.js';

// GY-5581: test:affected keeps the tests that reach a changed file only by listing its directory, so a
// Builder runs the repo-wide directory guards (browser-specs-use-temporary-directory) before submit,
// also when the selection passes the 60-file cap. The trial still skips them (GY-3541).
const repo = resolve(import.meta.dirname, '..');
const guard = 'tests/browser-specs-use-temporary-directory.test.ts';
const spec = 'browser-tests/ui-goals.spec.ts';

async function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); }
}

test('unit:test-affected-keeps-directory-listers — a branch changing only a browser spec selects the guard listing browser-tests, also past the 60-file cap, and a spec adding mkdtempSync fails it', async () => {
  const many = Object.fromEntries(Array.from({ length: 61 }, (_, i) => [`tests/via-mid-${i}.test.ts`, "import { mid } from '../src/mid.js';\nvoid mid;\n"]));
  const { root, git } = await gitRepo({ label: 'affected-listers', files: {
    'package.json': '{}',
    [spec]: readFileSync(join(repo, spec), 'utf8'),
    [guard]: readFileSync(join(repo, guard), 'utf8'),
    'src/core.ts': 'export const core = 1;\n',
    'src/mid.ts': "import { core } from './core.js';\nexport const mid = core + 1;\n",
    'tests/core.test.ts': "import { core } from '../src/core.js';\nvoid core;\n",
    ...many,
  } });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');

  // Only the browser spec changes: the guard listing its directory runs.
  await write(root, { [spec]: `${readFileSync(join(repo, spec), 'utf8')}\n// touched\n` });
  git('commit', '-qam', 'change the spec');
  assert.ok(affectedTests(root).files.includes(guard), 'the directory guard runs for a spec-only change');

  // A second change reaching 62 tests passes the cap: the guard still runs.
  await write(root, { 'src/core.ts': 'export const core = 2;\n' });
  const capped = affectedTests(root);
  assert.equal(capped.mode, 'narrowed');
  assert.ok(capped.files.includes(guard), 'the directory guard runs past the 60-file cap');
  git('checkout', '--', 'src/core.ts');

  // A spec calling mkdtempSync: the selected guard fails.
  await write(root, { [spec]: `${readFileSync(join(repo, spec), 'utf8')}\nimport { mkdtempSync } from 'node:fs';\nvoid mkdtempSync;\n` });
  const selected = affectedTests(root).files;
  assert.ok(selected.includes(guard));
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const run = spawnSync(process.execPath, ['--test', guard], { cwd: root, encoding: 'utf8', env });
  assert.notEqual(run.status, 0, 'the guard fails the selection');
  assert.match(run.stdout, /ui-goals\.spec\.ts/);
});
