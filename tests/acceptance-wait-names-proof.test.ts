import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type Work } from '../src/model.js';
import { actionAccount } from '../src/model-boundary/next-action.js';
import { trialRefusal, pushRefusal } from '../src/model/gates.js';
import { repairedProof } from '../src/model/unproduced-attestation.js';
import { workFixture } from './helpers/work-fixture.js';

// 2026-12-05: GY-4716, GY-4751 and GY-4813 were approved with build and review passed, but acceptance
// still missed manual:batch-gate-repaired. The merge writer takes no such head, yet each item's wait
// said it was "queued for the merge writer", and the stale wait woke the Lead for nothing.

const now = new Date('2030-01-01T12:00:00Z');
const sha = 'cf5350e2588d'.padEnd(40, 'a'), baseSha = '6ab7d03c3a3b'.padEnd(40, 'b');

function approved(proof: string): Work {
  const candidate = { pr: 0, sha, baseSha };
  return workFixture({
    id: 'work-4716', key: 'GY-4716', title: 'Batch gate repair', type: 'bug', priority: 1, producerProofs: [], stage: 'test', epoch: 1,
    criteria: [{ id: 'AC-2', text: 'The batch gate passes again', proofs: [proof] }],
    createdAt: now.toISOString(), updatedAt: now.toISOString(), stageEnteredAt: now.toISOString(),
    submission: { epoch: 1, pr: 0, sha } as never, candidate: candidate as never,
    observation: { at: now.toISOString(), source: 'control-plane', candidate, prState: 'open', draft: false, mergeable: true, protected: true, checks: [], reviews: [] } as never,
    gates: [
      { name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: true, reasons: [] },
      { name: 'test', passed: false, reasons: [trialRefusal(sha, baseSha)] },
      { name: 'acceptance', passed: false, reasons: [`AC-2: ${proof} needs trusted passing evidence, with skipped = 0, for this candidate and policy`] },
      { name: 'merge', passed: false, reasons: [pushRefusal(sha)] },
    ],
    autoDispatch: { review: null, producers: [], history: [] },
  });
}

test('unit:acceptance-wait-names-proof — an approved head missing acceptance proofs waits on what produces them, never on the merge writer', () => {
  const repair = approved(repairedProof);
  const account = actionAccount(repair, [repair], now);
  assert.equal(account.action, null);
  assert.equal(account.gate, 'acceptance');
  assert.deepEqual({ kind: account.wait?.kind, on: account.wait?.on }, { kind: 'session', on: 'batch-gate' });
  assert.equal(account.wait?.detail, `GY-4716 waits for the batch gate to pass again: the loop records ${repairedProof} on cf5350e2588d once the gate verifies main's tip`);

  const other = approved('manual:operator-check');
  const attest = actionAccount(other, [other], now);
  assert.equal(attest.wait?.on, 'master');
  assert.match(attest.wait!.detail, /waits on the master's attestation of manual:operator-check on cf5350e2588d/);

  // Once acceptance passes, the head is the merge writer's again.
  const proven = { ...repair, gates: repair.gates.map(gate => gate.name === 'acceptance' ? { ...gate, passed: true, reasons: [] } : gate) } as Work;
  assert.equal(actionAccount(proven, [proven], now).wait?.on, 'merge-writer');
});
