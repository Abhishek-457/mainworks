import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,writeFile } from 'node:fs/promises';
import { dirname,join } from 'node:path';
import { changedDeclarations,changedExports,dependencyMap,listTestFiles,selectAffected } from '../scripts/ci-tests.mjs';
import { allowlist,audit } from './architecture.test.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git,gitRepo } from './helpers/git-repo.js';

// GY-3826: fast static rule tests always run in item merge trials and the release check,
// whatever narrow selection the change otherwise picks.

const staticRuleTests = [
  'tests/architecture.test.ts',
  'tests/architecture-pinned.test.ts',
  'tests/barrel-imports.test.ts',
  'tests/import-cycles.test.ts',
  'tests/no-old-name.test.ts',
  'tests/knip-clean.test.ts',
];


async function writeFiles(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
}

test('integration:static-rules-always-run — a one-file trial and the release check both select all six static rule tests, and an unallowlisted git push in an unrelated source file fails its trial on git-network-door', { timeout: 300_000 }, async () => {
  const root = await temporaryDirectory('static-rules-repo');
  const source = 'src/unrelated.ts';
  const seeded: Record<string, string> = {
    [source]: 'export function unrelated(n: number) { return n + 1; }\n',
    'tests/unrelated.test.ts': "import { unrelated } from '../src/unrelated.js';\nvoid unrelated(1);\n",
    'tests/other.test.ts': '// unrelated test so affected mode stays narrow\n',
  };
  for (const rule of staticRuleTests) seeded[rule] = '// static rule test\n';

  const { head: base } = await gitRepo({ root, files: seeded });

  // AC-1: a one-file body edit selects all six static rule tests besides its own selection,
  // in both an item trial (MAINWORKS_SELECTION_BASE + MAINWORKS_SELECTION_IMPORTERS) and the
  // release check (with base and without base, no MAINWORKS_SELECTION_IMPORTERS).
  await writeFiles(root, { [source]: 'export function unrelated(n: number) { return n + 2; }\n' });
  git(root, 'add', source);
  git(root, 'commit', '-qm', 'unrelated one-file edit');

  const tests = listTestFiles(root);
  const map = dependencyMap(root, tests);
  const declarations = changedDeclarations([source], base, root);
  const exports = changedExports([source], base, root);

  const itemTrial = selectAffected([source], map, tests, declarations, exports);
  const gateWithBase = selectAffected([source], map, tests, declarations);
  const gateNoBase = selectAffected([source], map, tests);

  for (const [label, selection] of [
    ['item trial', itemTrial],
    ['release check (with base)', gateWithBase],
    ['release check (no base)', gateNoBase],
  ] as const) {
    assert.equal(selection.mode, 'affected', `${label}: ${selection.mode}: ${selection.reason}`);
    for (const rule of staticRuleTests) {
      assert.ok(selection.files.includes(rule), `${label} must select ${rule}`);
    }
    assert.ok(selection.files.some(file => !staticRuleTests.includes(file)), `${label} also keeps its own selection`);
    assert.ok(selection.files.includes('tests/unrelated.test.ts'), `${label} selects the changed file's own test`);
    assert.ok(!selection.files.includes('tests/other.test.ts'), `${label} stays narrow and skips unrelated tests`);
  }

  // AC-2: adding a git push outside the allowlist to that same unrelated source file is refused
  // by tests/architecture.test.ts (git-network-door), which the selection above runs.
  const seededWithPush = "export function unrelated(n: number) { void ['push', 'origin', 'main']; return n + 1; }\n";
  assert.ok(!Object.hasOwn(allowlist, source), `${source} is outside the git-network-door allowlist`);
  const { refusals } = audit(new Map([[source, seededWithPush]]), {});
  assert.equal(refusals.length, 1, `expected one git-network-door refusal; got ${JSON.stringify(refusals)}`);
  assert.match(refusals[0], /git-network-door/, 'refusal names the git-network-door rule');
  assert.match(refusals[0], /src\/unrelated\.ts:1\b.*push/, 'refusal names the file, line and subcommand');
});
