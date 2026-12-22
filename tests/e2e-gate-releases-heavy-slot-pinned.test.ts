import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5137: the scheduled full run of d08873ff2af8 failed e2e:gate-releases-heavy-slot at "the gate is
// held". Since GY-5071 a gate's confirmed failure is probed on the verified commit, and that probe
// trials in process through the loop's own trial read (GY-3800), never through the detached
// launcher. The case's held run — the build fails on the tip alone and no merged item is left to
// revert — refused every in-process trial ("every trial runs detached"), so the gate errored where
// it should hold. This runs the case's own step; it fails on the base tip.
test('unit:e2e-gate-releases-heavy-slot-pinned — the case\'s step passes: a gate held on a build that fails on the tip alone has probed the verified commit in process and holds no heavy-job slot', { timeout: 240_000 }, async () => {
  const result = await runTests({
    args: ['--test-name-pattern=integration:gate-releases-heavy-slot', 'tests/gate-releases-heavy-slot.test.ts'],
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\bpass 1\b/, output);
});
