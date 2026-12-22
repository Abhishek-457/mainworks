import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { growingSourceFilesInRepo } from '../src/master/planner.js';
import { gitRepo } from './helpers/git-repo.js';

const proof = 'unit:planner-growing-skips-moves';
const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `export const ${prefix}${i} = ${i};\n`).join('');

// GY-5604: a commit that only moves lines between src files (net zero under src/) adds nothing to either file.
test(`${proof} — a commit moving 300 lines from one src file to another adds nothing to the growing list`, async () => {
  const repo = await gitRepo({ label: 'planner-growing-skips-moves', files: { 'src/host.ts': lines('h', 300), 'README.md': 'x\n' } });
  // Move all 300 lines from src/host.ts into src/shim.ts and grow docs elsewhere: src/ net is zero.
  writeFileSync(join(repo.root, 'src/host.ts'), '');
  writeFileSync(join(repo.root, 'src/shim.ts'), lines('h', 300));
  writeFileSync(join(repo.root, 'README.md'), lines('r', 50));
  repo.git('add', '-A'); repo.git('commit', '-qm', 'move host into shim');
  // A move that also shrinks src/ (net negative) adds nothing either.
  writeFileSync(join(repo.root, 'src/shim.ts'), lines('h', 100));
  writeFileSync(join(repo.root, 'src/other.ts'), lines('o', 150));
  repo.git('add', '-A'); repo.git('commit', '-qm', 'split shim, dropping 50 lines');
  // A real growth commit counts its rows, including a file it shrinks.
  writeFileSync(join(repo.root, 'src/grow.ts'), lines('g', 40));
  writeFileSync(join(repo.root, 'src/other.ts'), lines('o', 140));
  repo.git('add', '-A'); repo.git('commit', '-qm', 'grow');

  const growing = await growingSourceFilesInRepo(repo.root);
  assert.deepEqual(growing, [
    { file: 'src/host.ts', netLines: 300 },
    { file: 'src/grow.ts', netLines: 40 },
  ], 'only the base commit and the growth commit count; moves into src/shim.ts and src/other.ts add nothing');
});
