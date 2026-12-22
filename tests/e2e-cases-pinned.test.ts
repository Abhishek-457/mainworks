import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5307: GY-5173 added a command step (tests/goal-review-signs-in.test.ts) to e2e/cases/sign-in.json,
// breaking unit:e2e-command-and-agent-steps in tests/e2e-cases.test.ts because 'sign-in' was still in
// contractIds (which asserts http|browser-only steps), and causing unit:e2e-runner-results's mocked
// browser-steps test to execute that real command step for ~105 s.
// Run both real tests in tests/e2e-cases.test.ts to pin the fix.
test('unit:e2e-cases-pinned — tests/e2e-cases.test.ts allows sign-in command step and mocks it in the browser-steps unit test', async () => {
  const result = await runTests({
    args: ['--test-name-pattern=unit:e2e-command-and-agent-steps|browser steps open, fill, click and expect text on one page', 'tests/e2e-cases.test.ts'],
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, output);
  assert.match(output, /unit:e2e-command-and-agent-steps/, output);
  assert.match(output, /browser steps open, fill, click and expect text on one page/, output);
  assert.match(output, /\bpass 2\b/, output);
  assert.match(output, /\bfail 0\b/, output);
});

// GY-5523: create-work-item.d/ drop-ins (GY-5336 and after) ran checkout tests unguarded, so the case failed
// in a case-only scratch repository (unit:e2e-cases-scratch-create-work-item). GY-5754 moved them into area
// cases: every area case's command step that runs a tests/ file must skip when that file is absent, as GY-3773's step does.
test('unit:e2e-cases-pinned — every area case command step that runs a tests/ file skips when the file is absent (GY-5523)', async () => {
  const { loadCases } = await import('../src/e2e/case.js');
  const areas = ['work-item-intake', 'slots-and-hosts', 'planner', 'release-gate', 'reviews', 'accounts', 'loop-and-status', 'sre-and-faults', 'install-and-deploy', 'worktrees', 'knowledge-and-guides', 'ui', 'trial-and-e2e'];
  const shipped = await loadCases(process.cwd());
  const unguarded = shipped.filter(entry => areas.includes(entry.definition.id)).flatMap(entry => entry.definition.steps
    .filter(step => step.kind === 'command' && /\btests\/[\w./-]+\.test\.ts\b/.test(step.run) && !step.run.includes('test ! -e '))
    .map(step => `${entry.definition.id}: ${step.name ?? 'unnamed step'}`));
  assert.deepEqual(unguarded, []);
});
