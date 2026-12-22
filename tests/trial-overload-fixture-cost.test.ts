import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { caseSchema } from '../src/e2e/case.js';

// The database-backed concurrent timeout cases this guarded went with the per-head merge trial;
// the remaining overload cases need no database and still load through the compiled path.
test('smoke — overload cases load through the compiled tail-file path', async () => {
  caseSchema.parse(JSON.parse(await readFile(new URL('../e2e/cases/smoke.json', import.meta.url), 'utf8')));
  const compiled = await readFile(new URL('./helpers/compiled-launch-tests.ts', import.meta.url), 'utf8');
  assert.ok(compiled.includes('tests/trial-overload-timeout-retrial.test.ts'),
    'use the existing compiled tail-file path instead of cold tsx loading');
});
