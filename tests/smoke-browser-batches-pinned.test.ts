import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCases } from '../src/e2e/case.js';

// GY-5044: trial 790421f5 timed out the combined step at 120 s even though
// Settings' late-load pin passed (42.8 s) and the next 15 browser tests passed
// (49.9 s). Two cold browser builds/runs shared one deadline.
test('unit:smoke-browser-batches-pinned — the late-load regression and Work browser batch retain every test under separate deadlines', async () => {
  const smoke = (await loadCases(process.cwd())).find(entry => entry.definition.id === 'smoke')!;
  const commands = smoke.definition.steps.filter(step => step.kind === 'command');
  const pin = commands.filter(step => step.run.includes('tests/agents-settings-late-load-pinned.test.ts'));
  const work = commands.filter(step => step.run.includes('browser-tests/work-list.spec.ts'));
  assert.equal(pin.length, 1);
  assert.equal(work.length, 1);
  assert.notEqual(pin[0], work[0], 'independent cold browser runs must not share the 120-second step deadline');
  assert.equal(work[0]!.timeoutSeconds, 120, 'keep the existing Work deadline');
  for (const file of ['tests/task-key-shown-and-copied.test.ts', 'browser-tests/work-snapshot-open-only.spec.ts', 'browser-tests/settings-navigation.spec.ts', 'browser-tests/dashboard-version-label.spec.ts']) {
    assert.ok(work[0]!.run.includes(file), `${file} still runs`);
  }
});
