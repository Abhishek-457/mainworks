import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { launchTestFiles } from './helpers/compiled-launch-tests.js';

test('smoke installed masters share compiled launch graphs without dropping their workload', async () => {
  const compiled = new Set(await launchTestFiles());
  const files = await readdir(new URL('.', import.meta.url));
  const missing = [];
  // This fixture dynamically loads a worktree's TypeScript renderer through tsx.
  const sourceLoaded = new Set(['role-scoped-instructions.test.ts']);
  for (const file of files.filter(file => file.endsWith('.test.ts') && file !== 'soak-post-merge-refusal-probe.test.ts')) {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    // UI modules carry Vite asset imports; those files keep the tsx path.
    if (!sourceLoaded.has(file) && !source.includes('../web/') && source.includes(['helpers', 'installed-master.js'].join('/')) && !compiled.has('tests/' + file)) missing.push(file);
  }
  assert.deepEqual(missing, [], 'compile the installed-master launch graph once before smoke starts its file processes');
});
