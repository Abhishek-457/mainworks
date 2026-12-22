import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// GY-5395: the batch gate failed browser-tests/ui-architecture.spec.ts's real-size case at its last Working here check:
// 3 of 7 Builders. The fixture claims the seven at the start with the engine's 120 s lease and nobody renews them, while
// that check runs after a 60 s unanswered read, two 14 s slow reads and many reloads; on a loaded host the earliest
// leases lapsed, so the Map rightly stopped drawing them. The case now holds its claims for longer than its own budget.
// This fails on the base, where the case keeps the 120 s lease.
test('unit:test-browser-tests-ui-architecture-spec-ts-pinned — the real-size Map case holds its Builders\' leases for its whole budget', () => {
  const spec = readFileSync(new URL('../browser-tests/ui-architecture.spec.ts', import.meta.url), 'utf8');
  const start = spec.indexOf("test('e2e:ui-architecture — GY-5166:");
  assert.ok(start >= 0, 'the real-size case is still in the spec');
  const end = spec.indexOf('\ntest(', start + 1);
  const body = spec.slice(start, end < 0 ? undefined : end);
  const budget = Number(body.match(/test\.setTimeout\(([\d_]+)\)/)?.[1]?.replaceAll('_', ''));
  const lease = body.match(/world\.engine\.leaseSeconds = ([\d_]+);/);
  assert.ok(budget > 0, 'the case sets its own budget');
  assert.ok(lease, 'the case sets the lease its claims hold');
  assert.ok(Number(lease[1].replaceAll('_', '')) * 1000 > budget, 'a lease outlasts the case\'s whole budget');
  assert.ok(lease.index! < body.indexOf('map.reworkedBy('), 'the lease is set before the first claim');
});
