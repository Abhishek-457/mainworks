// GY-5820: GY-5749 retired tests/launch-needs-load-headroom.test.ts, leaving GY-5074's step to skip
// it through `test ! -e`. The hotfix that dropped that step to satisfy smoke's existence check broke
// e2e:create-work-item-split, whose first case holds every old step unchanged. Keep the guarded step
// and let the smoke gate honour the guard, as it does for every area case's checkout test steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadCases } from '../src/e2e/case.js';
import { runTests } from './helpers/run-tests.js';

test('unit:e2e-create-work-item-split-pinned — the guarded GY-5074 step stays in slots-and-hosts and the smoke gate accepts its retired test', async () => {
  const shipped = await loadCases(process.cwd());
  const slots = shipped.find(entry => entry.definition.id === 'slots-and-hosts');
  assert.ok(slots, 'the slots-and-hosts area case ships');
  const step = slots.definition.steps.find(candidate => candidate.kind === 'command' && candidate.name?.includes('GY-5074'));
  assert.ok(step && step.kind === 'command', 'the GY-5074 step stays in slots-and-hosts');
  assert.equal(
    step.run,
    'test ! -e tests/launch-needs-load-headroom.test.ts || node --import tsx tests/helpers/run-tests.ts tests/launch-needs-load-headroom.test.ts',
    'the step is the old one, unchanged',
  );
  assert.equal(existsSync(join(process.cwd(), 'tests/launch-needs-load-headroom.test.ts')), false, 'the test it guards was retired');
  // Run the real readers that refused the step: the smoke gate and the split case itself, not copies of their rules.
  const run = await runTests({ args: ['tests/smoke-steps-from-directory.test.ts', 'tests/create-work-item-split.test.ts'], stdio: 'pipe' });
  const output = `${run.stdout}\n${run.stderr}`;
  assert.equal(run.code, 0, output);
  assert.match(output, /\bpass [1-9]\d*\b/, output);
  assert.match(output, /\bfail 0\b/, output);
});
