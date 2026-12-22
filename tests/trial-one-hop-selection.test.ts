import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { changedDeclarations, changedExports, dependencyMap, listTestFiles, selectAffected } from '../scripts/ci-tests.mjs';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-3866: an item's trial selects only the tests importing a changed file directly (one hop), its
// bound proofs and the static rules; the release check's sweep still runs the transitive importers.

const staticRuleTests = ['tests/architecture.test.ts', 'tests/architecture-pinned.test.ts', 'tests/barrel-imports.test.ts', 'tests/import-cycles.test.ts', 'tests/no-old-name.test.ts', 'tests/knip-clean.test.ts'];
async function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); }
}
// An exported signature change, which the body-only narrowing (GY-3750) leaves to the full reachable selection.
const core = 'export function core(n: number) { return n + 1; }\n';
const changedCore = 'export function core(n: number, by = 1) { return n + by; }\n';
const project: Record<string, string> = {
  'src/core.ts': core,
  'src/mid.ts': "import { core } from './core.js';\nexport const mid = (n: number) => core(n) * 2;\n",
  'tests/direct.test.ts': "import { core } from '../src/core.js';\ncore(1);\n",
  'tests/transitive.test.ts': "import { mid } from '../src/mid.js';\nmid(1);\n",
  'tests/other.test.ts': '// unrelated\n',
  ...Object.fromEntries(staticRuleTests.map(rule => [rule, '// static rule test\n'])),
};

test('integration:trial-one-hop-selection — an item trial selects the direct importer and static rules, not the transitive importer; the release check is unchanged', async () => {
  const { root, head: base } = await gitRepo({ label: 'one-hop-selection', files: { 'package.json': '{}', ...project } });
  await write(root, { 'src/core.ts': changedCore });
  git(root, 'commit', '-qam', 'change');
  const changed = ['src/core.ts'], tests = listTestFiles(root), map = dependencyMap(root, tests);
  const declarations = changedDeclarations(changed, base, root, 'HEAD');

  const trial = selectAffected(changed, map, tests, declarations, changedExports(changed, base, root, 'HEAD'));
  assert.ok(trial.files.includes('tests/direct.test.ts'), `the direct importer runs: ${trial.files}`);
  assert.ok(!trial.files.includes('tests/transitive.test.ts'), `the transitive importer is left to the release check: ${trial.files}`);
  assert.ok(!trial.files.includes('tests/other.test.ts'));
  for (const rule of staticRuleTests) assert.ok(trial.files.includes(rule), `${rule} always runs`);
  assert.match(trial.reason.split('\n')[0]!, /\bselected 7 of 8 reachable\b/, trial.reason);
  assert.match(trial.reason.split('\n')[0]!, /\bdirect importers\b/, trial.reason);

  // The release check (no importer narrowing) still selects the transitive importer, with or without a base.
  for (const gate of [selectAffected(changed, map, tests, declarations), selectAffected(changed, map, tests)]) {
    assert.ok(gate.files.includes('tests/transitive.test.ts') && gate.files.includes('tests/direct.test.ts'), gate.files.join(', '));
  }
});
