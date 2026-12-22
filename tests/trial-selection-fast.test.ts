import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { gitRepo } from './helpers/git-repo.js';

// GY-4961: every trial spent 2-4 min in selection before a test ran: one thread parsed every file and
// walked every test's imports. On a stand-in of 1000 source files and 1000 test files, the real
// entrypoint selects the same tests as before in under 5 s.

const sources = 1000, tests = 1000;

function standIn() {
  const files: Record<string, string> = { 'package.json': '{}', 'README.md': 'stand-in\n' };
  // Source i imports its two parents, so the graph is deep and shared, like src/.
  for (let i = 0; i < sources; i++) {
    const parents = i ? [...new Set([i - 1, Math.floor(i / 2)])] : [];
    // A chain of helpers per module, the last calling the parents, so each walk passes many declarations.
    const helpers = Array.from({ length: 16 }, (_, k) => `function h${i}x${k}(n: number): number { return ${k < 15 ? `h${i}x${k + 1}(n) + n.valueOf()` : parents.length ? parents.map(p => `f${p}(n)`).join(' + ') : 'n'}; }`);
    files[`src/m${i}.ts`] = [
      ...parents.map(p => `import { f${p} } from './m${p}.js';`),
      ...helpers,
      `export function f${i}(n: number): number { const local = n + ${i}; return h${i}x0(local); }`,
      `export class C${i} { used() { return f${i}(1); } other() { return ${i}; } }`,
      `export const unused${i} = ${i};`,
      '',
    ].join('\n');
  }
  // Test j imports source j, and test 0 reads a fixture as data.
  for (let j = 0; j < tests; j++) files[`tests/t${j}.test.ts`] = `import { test } from 'node:test';\nimport { C${j % sources} } from '../src/m${j % sources}.js';\ntest('t${j}', () => { new C${j % sources}().used(); });\n`;
  files['tests/t0.test.ts'] += "import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../fixtures/case.json', import.meta.url));\n";
  files['fixtures/case.json'] = '{}\n';
  return files;
}

const run = (root: string, env: Record<string, string>, ...changed: string[]) => {
  const started = performance.now();
  const output = execFileSync(process.execPath, ['scripts/ci-tests.mjs', 'affected', ...changed], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
  return { seconds: (performance.now() - started) / 1000, lines: output.trim().split('\n') };
};
const testsFrom = (from: number) => Array.from({ length: tests - from }, (_, at) => `tests/t${at + from}.test.ts`).sort();

test('integration:trial-selection-fast — ci-tests.mjs affected on 1000 tests and 1000 sources selects the same tests as before in under 5 s', async () => {
  const { root, git, head } = await gitRepo({ label: 'trial-selection-fast', files: standIn() });
  mkdirSync(join(root, 'scripts'));
  copyFileSync(new URL('../scripts/ci-tests.mjs', import.meta.url), join(root, 'scripts/ci-tests.mjs'));
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'));

  // The batch gate's sweep: a source selects every test reaching it, transitively (tests t500..t999).
  const gate = run(root, {}, 'src/m500.ts');
  assert.equal(gate.lines[0], `affected: ${tests - 500} of ${tests} test files are affected by 1 changed file(s)`);
  assert.deepEqual(gate.lines.slice(1), testsFrom(500));
  assert.ok(gate.seconds < 5, `the gate's selection took ${gate.seconds.toFixed(1)} s`);

  // A fixture selects the test reading it; documentation selects nothing.
  assert.deepEqual(run(root, {}, 'fixtures/case.json').lines.slice(1), ['tests/t0.test.ts']);
  assert.deepEqual(run(root, {}, 'README.md').lines, ['affected: 1 changed file(s) are documentation only']);

  // An item's trial against its base: a body-only change selects only the direct importer.
  execFileSync('sed', ['-i', 's/const local = n + 700;/const local = n + 701;/', join(root, 'src/m700.ts')]);
  git('commit', '-qam', 'change');
  const trial = run(root, { MAINWORKS_SELECTION_BASE: head, MAINWORKS_SELECTION_IMPORTERS: '1' }, 'src/m700.ts');
  assert.deepEqual(trial.lines, [`affected: selected 1 of ${tests - 700} reachable: the trial runs the direct importers of 1 changed file(s)`, 'tests/t700.test.ts']);
  assert.ok(trial.seconds < 5, `the trial's selection took ${trial.seconds.toFixed(1)} s`);
});
