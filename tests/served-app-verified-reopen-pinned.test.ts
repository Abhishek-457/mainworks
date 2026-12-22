import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requestedView } from '../src/model/setup-checklist.js';

const repo = new URL('..', import.meta.url).pathname;

// GY-4991: the release line renders on the Work page only (web/components/top-bar.tsx), and since
// GY-3603 an unhashed visit opens Home. The case's reopen after the broken record went to '/', so
// "failing fixture-home: step 2" never appeared and the batch gate held main red. Every release-line
// check in the case must read a page its latest open step resolves to Work.
test('unit:served-app-verified-case-pinned — every release-line check in served-app-verified reads the Work page its last open step opened', () => {
  const { steps } = JSON.parse(readFileSync(join(repo, 'e2e', 'cases', 'served-app-verified.json'), 'utf8')) as { steps: { kind: string; action?: string; path?: string; text?: string }[] };
  let opened: string | null = null;
  const checks: string[] = [];
  for (const step of steps) {
    if (step.kind !== 'browser') continue;
    if (step.action === 'open') opened = requestedView(new URL(step.path!, 'http://dashboard').hash, ['home', 'work']).view ?? 'home';
    if (step.action === 'expectText') { checks.push(step.text!); assert.equal(opened, 'work', `"${step.text}" is checked on ${opened}, where no release line renders`); }
  }
  assert.deepEqual(checks, ['Live: 12345678 · verified', 'failing fixture-home: step 2']);
});
