import { test } from 'node:test';
import assert from 'node:assert/strict';
import { poll } from '../web/poll.js';

// GY-4814: browser-tests/work-snapshot-open-only.spec.ts changes the fixture, then fires visibilitychange and waits
// for the reread that brings the change in. The dashboard answers visibilitychange with polling.now(), which was
// dropped when a poll was already in flight. That poll's answer could predate the change, so the reread came only
// with the next tick, up to 5 s later, inside the spec's 30 s budget. Asking during a read now runs one more read
// as soon as it ends.
test('unit:test-browser-tests-work-snapshot-open-only-spec-ts-pinned — a read asked for while a poll is in flight runs as soon as that poll ends, not on the next tick', async () => {
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const finish: Array<() => void> = [];
  const polling = poll(() => new Promise<void>(resolve => finish.push(resolve)), 60_000);
  try {
    await settle();
    assert.equal(finish.length, 1, 'the poll reads at once');
    // The seam: the tab is shown again while the first read is still in flight.
    polling.now(); await settle();
    assert.equal(finish.length, 1, 'no second read runs alongside the one in flight');
    finish[0](); await settle();
    assert.equal(finish.length, 2, 'the asked-for read runs when the in-flight one ends, not 60 s later');
    finish[1](); await settle();
    assert.equal(finish.length, 2, 'one ask runs one extra read; the next waits for the interval');
  } finally { polling.stop(); }
});
