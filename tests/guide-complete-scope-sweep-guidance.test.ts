import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { guideText } from '../src/guide.js';

const root = fileURLToPath(new URL('..', import.meta.url));

test('unit:guide-complete-scope-sweep-guidance — guide complete instructs builders to scan the entire target scope by call site and shape and verify zero unmigrated matches remain', () => {
  const cliOutput = execFileSync(process.execPath, ['bin/mainworks.mjs', 'guide', 'complete'], { cwd: root, encoding: 'utf8' });
  assert.equal(cliOutput.trim(), guideText('complete').trim());
  assert.match(cliOutput, /entire target scope by call site and structural shape/i);
  assert.match(cliOutput, /as any.*as never/i);
  assert.match(cliOutput, /zero unmigrated matches remain across the whole scope/i);
  assert.match(cliOutput, /No host worker verification runs during complete\./);
});
