import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const checkout = fileURLToPath(new URL('..', import.meta.url));
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));

// GY-5066: tests/launch-waits-for-handover.test.ts failed about one run in three at host load 65-80:
// its release switch raced the CLI's startup, so a CLI that took over 5 s to start met the matching
// commit first, never printed 'release handover: retry', and the GY-4003 check failed. This seam holds
// the launcher for 6 s before its first line, through the NODE_OPTIONS every process the file starts
// inherits: on the base tip the file fails on every run; it passes once the switch also waits for the
// launcher's first retry line.
test('unit:launch-waits-for-handover-pinned — tests/launch-waits-for-handover.test.ts passes when the CLI takes over 5 s to start', { timeout: 180_000 }, async () => {
  const dir = await temporaryDirectory('launch-waits-pinned');
  const seam = join(dir, 'slow-launcher-start.mjs');
  const held = join(dir, 'held.txt');
  await writeFile(seam, [
    "import { appendFileSync } from 'node:fs';",
    `if (process.argv[1] === ${JSON.stringify(launcher)}) {`,
    `  appendFileSync(${JSON.stringify(held)}, '1\\n');`,
    '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);',
    '}',
    '',
  ].join('\n'));

  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  const importFlag = `--import=${pathToFileURL(seam).href}`;
  let code = 0;
  let output = '';
  try {
    const result = await execFileAsync(process.execPath, ['--import', 'tsx', '--test', 'tests/launch-waits-for-handover.test.ts'], { cwd: checkout, env: { ...childEnv, NODE_OPTIONS: `${childEnv.NODE_OPTIONS ?? ''} ${importFlag}`.trim() }, timeout: 150_000 });
    output = `${result.stdout}\n${result.stderr}`;
  } catch (error) {
    const failed = error as { code?: number; signal?: string; stdout?: string; stderr?: string; message?: string };
    code = typeof failed.code === 'number' ? failed.code : 1;
    output = `${failed.signal ? `killed by ${failed.signal} at the 150 s bound\n` : ''}${failed.stdout ?? ''}\n${failed.stderr ?? ''}\n${failed.message ?? ''}`;
  }

  const holds = (await readFile(held, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length;
  assert.equal(code, 0, `tests/launch-waits-for-handover.test.ts failed under the launcher-start seam, which held ${holds} launch(es):\n${output}`);
  assert.equal(holds, 2, `the seam held ${holds} of the fixed test's two launches, so its pass says nothing about a slow CLI start`);
});
