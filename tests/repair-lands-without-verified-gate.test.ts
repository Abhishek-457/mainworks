import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { evaluate } from '../src/model-boundary/gates.js';
import { mergeQueue } from '../src/model/merge-queue.js';
import { repairedProof } from '../src/model/unproduced-attestation.js';
import type { Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';

// GY-5006: on 12-05, 15 approved repair items (GY-4716..GY-4998) waited up to 3 h. The loop records
// manual:batch-gate-repaired only once the batch gate verifies main's tip, and none had since 14:52Z,
// so the merge writer skipped every red-main fix. A repair head now lands without that proof, and
// the batch gate on main's tip proves or reverts it, as for every other approved head (GY-4986).

const H = '5006aaaaaaaa'.padEnd(40, 'a'), B = 'b'.repeat(40);
const at = '2026-12-05T17:00:00.000Z', now = new Date('2026-12-05T18:00:00.000Z');

function approvedRepair(key: string, proofs: string[]): Work {
  const candidate = { sha: H, baseSha: B, pr: 0, branch: `mainworks/${key.toLowerCase()}-1`, author: 'worker-1' };
  const item = workFixture({
    id: randomUUID(), key, title: `Base branch main fails test test: ${key}`, type: 'bug', priority: 1, stage: 'test', revision: 3, epoch: 1,
    criteria: [{ id: 'AC-1', text: 'The test passes', proofs: ['unit:fix'] }, { id: 'AC-2', text: 'The batch gate passes again', proofs }],
    createdAt: at, updatedAt: at, stageEnteredAt: at, candidate, submission: { epoch: 1, pr: 0 }, gates: [], implementers: ['worker-1'],
    workspaces: [{ host: 'h', path: `/w/${key}`, branch: candidate.branch, epoch: 1, owner: 'worker-1' }],
    evidence: [],
    observation: observationFixture(candidate, { source: 'control-plane', at, reviews: [{ id: 1, reviewer: 'review-codex', state: 'APPROVED', sha: H, submittedAt: at }],
      protected: false, files: ['src/fix.ts'], mergeBase: B,
      scopeFiles: [{ path: 'src/fix.ts', status: 'modified', sha: 'c'.repeat(40), additions: 1, deletions: 1, binary: false }] }),
  });
  item.gates = evaluate(item, [item], now).gates;
  return item;
}

test('unit:repair-lands-without-verified-gate — an approved repair item missing only manual:batch-gate-repaired passes merge admission and leads the merge queue while the batch gate has no verified outcome; another manual proof still holds its head', () => {
  const repair = approvedRepair('GY-4716', [repairedProof, 'e2e:create-work-item']);
  assert.ok(!repair.evidence.some(entry => entry.proof === repairedProof), 'no batch gate outcome recorded the repair proof');
  for (const name of ['ready', 'build', 'review', 'acceptance'])
    assert.deepEqual(repair.gates.find(gate => gate.name === name)?.reasons, [], `${name} admits the repair head`);
  const queue = mergeQueue([repair], {}, now.getTime());
  assert.equal(queue.next?.key, 'GY-4716', 'the merge writer lands the repair head');

  const attested = approvedRepair('GY-4717', ['manual:operator-check']);
  const acceptance = attested.gates.find(gate => gate.name === 'acceptance')!;
  assert.equal(acceptance.passed, false);
  assert.deepEqual(acceptance.reasons, ['AC-2: manual:operator-check needs trusted passing evidence, with skipped = 0, for this candidate and policy']);
  assert.equal(mergeQueue([attested], {}, now.getTime()).next, null, 'a head owing another manual proof still waits');
});
