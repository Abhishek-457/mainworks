import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { guideText } from '../src/guide.js';

const root = fileURLToPath(new URL('..', import.meta.url));

test('unit:guide-complete-weakened-assertion-guidance — guide complete instructs builders not to weaken assertions by stubbing timed artifacts or cutting negative-check and race windows', () => {
  const cliOutput = execFileSync(process.execPath, ['bin/mainworks.mjs', 'guide', 'complete'], { cwd: root, encoding: 'utf8' });
  assert.equal(cliOutput.trim(), guideText('complete').trim());
  assert.match(cliOutput, /keeping the assertion line unchanged is not enough/i);
  assert.match(cliOutput, /real workload, observation wait, or concurrent-overlap window/i);
  assert.match(cliOutput, /never replace a timed real artifact with a stub or cut a negative-check or race window/i);
  assert.match(cliOutput, /No host worker verification runs during complete\./);
});
