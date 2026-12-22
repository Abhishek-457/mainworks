import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { runTests } from './helpers/run-tests.js';

// GY-5742: the post-verify sweep of e4c58817 failed browser-tests/seeded/GY-5439.spec.ts on build-host at load 73.5 on 24 cores
// (and 65.6 on its rerun): the Test cases page stayed on "Loading test cases…" past the walk's 15 s while the spec held the
// coordination lock. The library's first read parses every case file at the base commit through the checkout's git on the
// request path; on that loaded host the cold read alone outlasted 15 s, so the spec judged the fixture's first read rather
// than the locked read it means to. The spec now reads the library once in its beforeAll, inside that hook's own bound, so
// the page's read under the lock is the one it judges. The injected condition: a git on PATH that takes 6 s a call, as the
// checkout's did on the loaded host; on the base the page's first read runs 18 s and the spec fails at the walk's 15 s.
test('unit:test-browser-tests-seeded-gy-5439-spec-ts-pinned — the Test cases page is judged on its locked read, not the first library read the loaded checkout stretches past 15 s', { timeout: 600_000 }, async () => {
  const shim = await temporaryDirectory('gy-5439-slow-git'), calls = join(shim, 'calls.log');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(shim, 'git'), `#!/bin/sh\necho "$*" >> '${calls}'\nsleep 6\nexec '${realGit}' "$@"\n`);
  chmodSync(join(shim, 'git'), 0o755);
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/seeded/GY-5439.spec.ts', '--reporter=line'],
    environment: { ...process.env, PATH: `${shim}:${process.env.PATH}` },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.ok(readFileSync(calls, 'utf8').trim().split('\n').length >= 3, `the slow git must answer the library's reads:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b2 passed\b/, output);
});
