import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { typecheck } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';

// GY-5622: `npm run build`'s type check ran out of its 2048 MB heap, so main stayed red. The tsc it
// spawns gets 6144 MB. A preload reports the spawned tsc process's heap limit and exits before tsc runs.

test('unit:typecheck-heap-cap — the type check spawns tsc with a heap limit of 6144 MB', async () => {
  const dir = await temporaryDirectory('typecheck-heap-cap');
  const report = join(dir, 'limit.txt'), preload = join(dir, 'preload.mjs');
  await writeFile(preload, `import { getHeapStatistics } from 'node:v8'; import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(report)}, String(getHeapStatistics().heap_size_limit)); process.exit(0);\n`);
  assert.equal(await withEnv({ NODE_OPTIONS: `--import ${preload}` }, () => typecheck(dir)), 0);
  const limitMb = Number(await readFile(report, 'utf8')) / 2 ** 20;
  assert.ok(limitMb >= 6144 && limitMb < 6144 + 512, `tsc runs with a ${Math.round(limitMb)} MB heap limit, not 6144 MB`);
});
