// GY-5081: pin that tests/silent-launch-relaunched.test.ts drives the 5-minute silence check
// from the loop's recorded dispatch start timestamp and the sessionHasLog seam, with no real
// wall-clock launch wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const target = fileURLToPath(new URL('./silent-launch-relaunched.test.ts', import.meta.url));

test('unit:silent-launch-relaunched — silent-launch-relaunched.test.ts aligns its clock to the recorded dispatch start and injects sessionHasLog with no real launch wait', async () => {
  const source = await readFile(target, 'utf8');
  assert.match(source, /state\.actions\[`dispatch:\$\{work\.id\}:\$\{epoch - 1\}`\]/, 'virtual clock aligns with the loop dispatch action timestamp');
  assert.match(source, /\bsessionHasLog\s*:/, 'run-log state is injected through the existing sessionHasLog seam');
  assert.match(source, /\bstartupMs:\s*0\b/, 'dispatch does not sleep on real launch startup wall time');
  assert.doesNotMatch(source, /\bspawnHeadless\b/, 'test does not race real headless subprocess launches');
});
