import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseStepFile } from '../src/e2e/case.js';
import { hostPassthrough } from '../src/e2e/steps.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4733: smoke's GY-4551 step timed out at 120 s on loaded build machines. Timed on the step's
// real command in a fresh clone with the e2e step's fresh home and tmp, beside busy loops so the
// step has 0.2 of one core (a loaded build machine's share): the suite runner cost more than the
// tests. Through tests/helpers/run-tests.ts each file paid tsx loading the runner's module graph,
// a /bin/sh, a bounded-tests.mjs Node process and a second Node process for the file before its
// first assertion, and the tailnet file then read 713 source files one awaited readFile at a time.
// Each step now runs in one Node process through tests/helpers/run-fast.mjs, the smoke case's
// image-lock step's runner: plain Node, one esbuild call, one Postgres cluster, no tsx.
// - each file loaded the server's source graph through tsx and ran full SQL migrations instead of
//   cloning the migrated template (shards still compile them once per shard);
// - the terminal file's 36 MB message hit quadratic frame buffering in readFrames;
// - the tailnet file ran 4 CLI processes sequentially without NODE_COMPILE_CACHE (spawning 8 Node
//   processes because e2e stepEnvironment stripped NODE_COMPILE_CACHE) and an unreadable git commit
//   on a loaded host triggered bin/mainworks.mjs's 60 s release-handover retry loop twice (120+ s).
test('unit:tailnet-step-fixture-cost — both GY-4551 steps run in one Node process through run-fast.mjs with every assertion, clone the migrated schema, run CLI checks in parallel with compile cache and no handover retry, and read large terminal frames in linear time', async () => {
  for (const name of ['install-reached-only-on-its-tailnet', 'terminal-open-only-to-permitted-roles']) {
    const entry = JSON.parse(await readFile(new URL(`./helpers/compiled-launch-tests.d/${name}.json`, import.meta.url), 'utf8'));
    assert.equal(entry, `tests/${name}.test.ts`, `${name} is declared on the compiled launch path`);
  }
  const runner = await readFile(new URL('./helpers/run-tests.ts', import.meta.url), 'utf8');
  assert.match(runner, /buildLaunchTests\(scratch, selection\.args\)/, 'the runner compiles only the selected launch tests');
  const terminal = await readFile(new URL('../src/server/terminal.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(terminal, /pending = Buffer\.concat\(\[pending, chunk\]\)/, 'readFrames does not recopy everything buffered on every chunk');
  assert.doesNotMatch(terminal, /\.map\(\(byte, index\) => byte \^ mask/, 'readFrames unmasks without a callback per byte');
  assert.ok((hostPassthrough as readonly string[]).includes('NODE_COMPILE_CACHE'), 'e2e command steps inherit NODE_COMPILE_CACHE from the warm image');
  const served = await readFile(new URL('./helpers/served-install.ts', import.meta.url), 'utf8');
  assert.match(served, /withDatabase\(label,\s*\{\s*migrated:\s*true\s*\}\)/, 'servedInstall clones the pre-migrated template database');
  const tailnet = await readFile(new URL('./install-reached-only-on-its-tailnet.test.ts', import.meta.url), 'utf8');
  assert.match(tailnet, /NODE_COMPILE_CACHE/, 'tailnet CLI checks use the in-process compile-cache path');
  assert.match(tailnet, /MAINWORKS_RELEASE_HANDOVER_MS:\s*'0'/, 'tailnet CLI checks never enter a 60 s release-handover retry loop');
  assert.match(tailnet, /Promise\.all/, 'tailnet CLI checks run concurrently');
  assert.match(tailnet, /timeout: cliExitBoundMs/, 'a tailnet CLI check that does not exit fails as that check instead of timing out the step');
  assert.match(tailnet, /const texts = await Promise\.all\(files\.map\(file => readFile\(join\(root, file\), 'utf8'\)\)\)/, 'tailnet reads every source file concurrently, not one awaited read at a time');
  const context = await readFile(new URL('../src/cli/context.ts', import.meta.url), 'utf8');
  assert.match(context, /ownRelease\.unreadable/, 'an unreadable CLI checkout is not treated as a release handover');
  const steps = parseStepFile('e2e/cases/smoke.d/GY-4551.json', await readFile(new URL('../e2e/cases/smoke.d/GY-4551.json', import.meta.url), 'utf8'));
  assert.equal(steps.length, 2, 'GY-4551 runs as two separate smoke steps, one per test file');
  const expectedFiles = ['tests/install-reached-only-on-its-tailnet.test.ts', 'tests/terminal-open-only-to-permitted-roles.test.ts'];
  for (const [index, file] of expectedFiles.entries()) {
    const step = steps[index]!;
    assert.equal(step.kind, 'command');
    assert.ok(step.timeoutSeconds <= 120, `step ${index + 1} does not raise the 120 s timeout`);
    assert.equal(step.run, `node tests/helpers/run-fast.mjs ${file}`, `step ${index + 1} runs only ${file}, in one Node process without tsx or the suite runner`);
  }
  const fast = await readFile(new URL('./helpers/run-fast.mjs', import.meta.url), 'utf8');
  assert.match(fast, /isolation: 'none'/, 'run-fast runs its files in the one process');
  assert.match(fast, /'import\.meta\.url': '__moduleUrl'/, 'run-fast keeps each module on its own source path');
  // Behaviour: a file run through run-fast still finds the repository from its own source path.
  const root = fileURLToPath(new URL('..', import.meta.url));
  const probe = join(await temporaryDirectory('run-fast-paths'), 'probe.test.ts');
  await writeFile(probe, `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
test('source path', () => assert.equal(fileURLToPath(import.meta.url), ${JSON.stringify(probe)}));
`);
  const run = await promisify(execFile)(process.execPath, [join(root, 'tests', 'helpers', 'run-fast.mjs'), probe], { cwd: root });
  assert.match(run.stdout, /pass 1/, run.stdout);
});
