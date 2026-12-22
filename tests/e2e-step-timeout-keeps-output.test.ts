import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { parseCase } from '../src/e2e/case.js';
import { runCases } from '../src/e2e/runner.js';

// GY-5022: a command step whose test files run in their own process groups keeps its pipes open
// after its timeout kills it, so the step never settles and the runner's own bound ends it. The
// result still keeps what the step printed and names the test files that had not ended.
test('unit:e2e-step-timeout-keeps-output — a step that prints and then hangs past its timeout keeps those lines and names the unfinished test files', async () => {
  const root = await temporaryDirectory('e2e-step-timeout');
  // The grandchild, like bounded-tests.mjs's per-file children, is detached and holds stdout; it exits on its own after the test.
  await writeFile(join(root, 'hang.cjs'), [
    `console.log('mainworks: test file started: tests/a.test.ts');`,
    `console.log('✔ a passes');`,
    `console.log('mainworks: test file ended: tests/a.test.ts');`,
    `console.log('mainworks: test file started: tests/b.test.ts');`,
    `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();`,
    `setInterval(() => {}, 1000);`,
  ].join('\n'));
  const run = `${JSON.stringify(process.execPath)} hang.cjs`;
  const definition = parseCase('e2e/cases/hang.json', JSON.stringify({ id: 'hang', title: 'Case hang', target: 'any', steps: [{ kind: 'command', run, timeoutSeconds: 1 }] }));
  const report = await runCases([{ file: 'e2e/cases/hang.json', definition }], { url: 'http://target.test:4310', token: 't', root, secretsDirectory: join(root, 'install'), artifactsDirectory: join(root, 'shots'),
    fetcher: (async () => new Response('{}')) as typeof fetch, hostEnvironment: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const outcome = report.cases[0]!, reason = outcome.failingStep!.reason, output = outcome.attemptResults[0]!.steps![0]!.output;
  assert.match(reason, /^step 1 did not finish within 2000 ms; the command did not finish within 1 s/);
  assert.match(reason, /still running: tests\/b\.test\.ts\n/);
  assert.ok(output.includes('✔ a passes') && output.includes('mainworks: test file started: tests/b.test.ts'), JSON.stringify(output));
});
