import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runTests } from './helpers/run-tests.js';

// GY-4230: GY-4213 required mergeLedger.refusal.cause to carry a typed MergeRefusalCause in trialFailedGround,
// leaving browser-tests/task-shows-evidence.spec.ts's failed-trial fixture without cause: 'trial-failed'.
// As a result trialFailedGround returned null, the Task page omitted the "Test output" block, and
// tests/test-browser-tests-task-shows-evidence-spec-ts-pinned.test.ts failed on every run.
// GY-5520: GY-5360 made a bare '/' open Work search. The spec typed 'rm -rf /' into the read-only session output,
// which is not a field, so the '/' left the Task page for Work and the wait for "the run has ended" found no session.
// The spec now types a command with no page key in it and checks the Task page is still open; both widths run.
test('unit:test-browser-tests-task-shows-evidence-spec-ts-pinned-pinned — the Task page failed-trial fixture shows Test output, and typing into the read-only session keeps the Task page open', async () => {
  const seam = fileURLToPath(new URL('fixtures/minute-per-clock-read.mjs', import.meta.url));
  const environment = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${seam}`.trim() };
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/task-shows-evidence.spec.ts', '--workers=1', '--reporter=line', '--grep', 'px the header, the pipeline row'],
    environment,
    stdio: 'pipe',
  });
  assert.equal(suite.code, 0, `${suite.stdout}\n${suite.stderr}`);
  assert.match(suite.stdout, /2 passed/);
});
