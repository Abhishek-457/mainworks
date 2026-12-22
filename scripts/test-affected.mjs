// What a worker runs before complete (GY-3139): the tests scripts/ci-tests.mjs selects for the files
// this checkout changes against its merge-base with origin/main — committed, uncommitted and
// untracked — plus the test files named as arguments (the item's bound proof test files); above 60, only the direct importers and directory listers (GY-5258, GY-5581); on a ready
// compute host or through the suite's own runner here (GY-3610). The merge writer's trial runs the same selection; `npm test` stays for
// whole-suite runs by hand.
//
//   npm run test:affected -- tests/a.test.ts tests/b.test.ts
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedDeclarations, dependencyMap, listTestFiles, repositoryRoot, selectAffected } from './ci-tests.mjs';

const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const lines = text => text.split('\n').filter(Boolean);

const mergeBaseOf = (root, base) => { try { return git(root, ['merge-base', 'HEAD', `refs/remotes/origin/${base}`]).trim(); } catch { return null; } };

/** The files changed against the merge-base with origin/`base`, or null when there is no such base. */
export function changedFiles(root = repositoryRoot, base = 'main') {
  const mergeBase = mergeBaseOf(root, base);
  if (!mergeBase) return null;
  return [...new Set([...lines(git(root, ['diff', '--name-only', '--no-renames', mergeBase])), ...lines(git(root, ['ls-files', '--others', '--exclude-standard']))])].sort();
}

// GY-5258: a selection above this many test files runs only the tests importing a changed file directly; the batch gate runs the rest on main.
const cap = 60;

/** The selection for this checkout's changes, narrowed to the declarations they touch, with the named test files appended. */
export function affectedTests(root = repositoryRoot, extra = []) {
  const tests = listTestFiles(root), changed = changedFiles(root), mergeBase = mergeBaseOf(root, 'main'), map = dependencyMap(root, tests, changed);
  const narrowed = selectAffected(changed, map, tests, changed && mergeBase ? changedDeclarations(changed, mergeBase, root) : undefined);
  // GY-5581: unlike the trial (GY-3541), the tests listing a changed file's directory run here: they are the repo-wide guards.
  const listers = new Set((changed ?? []).flatMap(file => map.listers?.get(file) ?? []));
  const selection = { ...narrowed, files: narrowed.mode === 'full' ? narrowed.files : tests.filter(test => listers.has(test) || narrowed.files.includes(test)) };
  if (selection.files.length <= cap) return { ...selection, files: [...new Set([...selection.files, ...extra])] };
  // Unknown changes (no merge-base with origin/main) have no direct importers: only the named files run.
  const direct = new Set((changed ?? []).flatMap(file => [file, ...[...(map.importers?.get(file)?.values() ?? [])].flat(), ...(map.readers?.get(file) ?? []), ...(map.listers?.get(file) ?? [])]));
  const files = selection.files.filter(test => direct.has(test));
  return { mode: 'narrowed', reason: `${selection.files.length} test files exceed ${cap}: running the ${files.length} importing a changed file directly and left ${selection.files.length - files.length} to the batch gate`, files: [...new Set([...files, ...extra])] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const selection = affectedTests(repositoryRoot, process.argv.slice(2));
  console.log(`${selection.mode}: ${selection.reason}${selection.files.length ? `; running ${selection.files.length} test file(s)` : '; no tests to run'}`);
  if (selection.files.length) {
    // GY-3610: on a ready compute host when there is one (tests/helpers/compute-host-tests.ts), else here through the suite's own runner.
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tests/helpers/compute-host-tests.ts', ...selection.files], { cwd: repositoryRoot, stdio: 'inherit' });
    process.exitCode = run.status ?? 1;
  }
}
