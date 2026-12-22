import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// GY-5774: from GY-5600 a failing release-check case records its failing step, reason and output instead
// of a bare 'fail'. The gate-smoke-setting scenario still compared smoke's verdict to 'fail', so the case
// failed on main while the gate itself was right. The scenario reads the failing case's recorded step.
const scenario = readFileSync(new URL('./helpers/gate-smoke-setting-scenario.ts', import.meta.url), 'utf8');

test('unit:gate-smoke-setting-verdict-pinned — the scenario reads a failing case as its recorded step, not a bare fail', () => {
  assert.match(scenario, /GY-5600: a failing case records its failing step/, 'the scenario says why the verdict is not a bare fail');
  assert.match(scenario, /const judged = casesOf\(unset\.record\)\[smoke\];/, 'it reads the judged case');
  assert.match(scenario, /judged\.step\?\.name : judged/, 'a failing case is read by its recorded failing step');
});
