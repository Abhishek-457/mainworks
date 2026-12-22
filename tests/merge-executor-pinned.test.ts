import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { oldRepositoryConfigName } from '../bin/legacy-names.mjs';
import { runMergeTrial } from '../src/merge-writer/executor.js';
import type { ChildRun } from '../src/child-runner.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { answerCheckout } from './helpers/trial-checkout.js';

const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
function recordingRun(answers: (command: string, args: string[]) => string | Promise<string>) {
  const calls: { command: string; args: string[] }[] = [];
  const run: ChildRun = async (command, args) => { calls.push({ command, args }); return answers(command, args); };
  return { calls, run };
}

test('unit:merge-executor-pinned — a trial over a checkout holding mainworks.json finds its declaration there and never reads the former declaration name, so the trial passes', async () => {
  const checkout = { worktree: '' };
  const runner = recordingRun(async (command, args) => {
    await answerCheckout(checkout, command, args);
    if (command === 'node' && args[0] === 'scripts/ci-tests.mjs') return 'affected: 1 of 5 test files are affected by 1 changed file(s)\ntests/a.test.ts\n';
    if (command === 'node' && args.includes('tests/helpers/run-tests.ts')) return ['TAP version 13', '# Subtest: tests/a.test.ts', '    ok 1 - unit:alpha-works — the thing', '    1..1', 'ok 1 - tests/a.test.ts', '1..1', ''].join('\n');
    return '';
  });
  const verdict = await runMergeTrial({ root: '/coordinator', base: await temporaryDirectory('merge-trial-base'), mergeSha: sha('pinned'), changedFiles: ['src/app.ts'], proofs: ['unit:alpha-works'], proofFiles: ['tests/a.test.ts'], timeoutMs: 60_000, key: 'GY-1', temporaryRoots: [await temporaryDirectory('executor-trial')], checkoutRoots: [], run: runner.run, remove: async () => {}, cores: 2 });
  assert.deepEqual([verdict.build, verdict.tests], ['pass', { passed: 1, failed: [], files: 1 }], verdict.logTail);
  const probed = runner.calls.filter(call => call.args.includes('cat-file')).map(call => call.args.at(-1)!.split(':')[1]);
  assert.ok(probed.includes('mainworks.json'), `the trial looked for mainworks.json: ${probed.join(', ')}`);
  assert.ok(!probed.includes(oldRepositoryConfigName), `found under its current name, the former name is never asked for: ${probed.join(', ')}`);
});

test('unit:merge-executor-pinned — the trial fixture answers cat-file as git does: a path its checkout holds is present, any other path fails with status 128', async () => {
  const checkout = { worktree: '' };
  await assert.rejects(answerCheckout(checkout, 'git', ['-C', '/c', 'cat-file', '-e', `${sha('x')}:mainworks.json`]), { status: 128 }, 'nothing is checked out yet');
  await answerCheckout(checkout, 'git', ['-C', '/c', 'worktree', 'add', '--detach', `${await temporaryDirectory('trial-checkout')}/checkout`, sha('x')]);
  for (const file of ['mainworks.json', 'package.json']) await answerCheckout(checkout, 'git', ['-C', '/c', 'cat-file', '-e', `${sha('x')}:${file}`]);
  await assert.rejects(answerCheckout(checkout, 'git', ['-C', '/c', 'cat-file', '-e', `${sha('x')}:${oldRepositoryConfigName}`]), { status: 128 });
});
