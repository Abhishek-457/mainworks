import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// GY-5138: the scheduled full run of d08873ff failed e2e:architecture-agent-overlay-handoff at its
// first figure check: GY-2's Builder Ada Lovelace never stood at src/merge-writer. Ada claimed the
// item under a 3 s lease before two more submissions, sign-in and the map open, and on the loaded
// host the page's first overlays read came after that lease lapsed, so no poll ever drew her. The
// spec now opens the map first and Ada claims last, under a lease of two polls: the next poll draws
// her whatever the host's load, and the lease still lapses on its own for the hand-off. A first
// overlays read held 5.5 s (BROWSER_BURST_LATE_LOAD_MS) pins it.
test('unit:e2e-architecture-agent-overlay-handoff-pinned — Ada stands at her building when the page\'s first overlays read lands after 5 s', { timeout: 300_000 }, async () => {
  const late = 5500;
  const result = await runTests({
    browser: true,
    args: ['browser-tests/architecture-agent-overlay-handoff.spec.ts', '--reporter=line', '--retries=0'],
    environment: { ...process.env, BROWSER_BURST_LATE_LOAD_MS: String(late) },
    stdio: 'pipe',
  });
  const output = `${result.stdout}\n${result.stderr}`;
  const marker = `architecture-agent-overlay-handoff: late load ${late} ms`;
  assert.equal(output.split(marker).length - 1, 1, `the page's first overlays read is held once:\n${output}`);
  assert.equal(result.code, 0, output);
  assert.match(result.stdout, /\b1 passed\b/, output);
});
