import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verdictRefusal } from '../src/review-cap.js';

// GY-4915: an approval that rules a criterion unmet contradicts itself; the verdict route refuses it.
const ids = ['AC-1', 'AC-2', 'AC-3'];

test('unit:approve-refuses-unmet-criterion — APPROVE with an unmet criterion is refused, naming it', () => {
  const refused = verdictRefusal('APPROVE', 'AC-1 met — the route refuses.\n[AC-2] Unmet — no test.\nAC-3 is not met: the page scrolls.', ids);
  assert.ok(refused, 'an approval ruling a criterion unmet is refused');
  assert.match(refused!, /AC-2, AC-3/);
  assert.doesNotMatch(refused!, /AC-1\b/);

  // All criteria met: the approval stands.
  assert.equal(verdictRefusal('APPROVE', 'AC-1 met.\nAC-2 met — tested.\n[AC-3] Met.', ids), null);
  // A change request may rule criteria unmet.
  assert.equal(verdictRefusal('REQUEST_CHANGES', 'AC-1 met.\nAC-2 unmet.\nAC-3 met.\nBLOCKING: AC-2 — no test proves it', ids), null);
});
