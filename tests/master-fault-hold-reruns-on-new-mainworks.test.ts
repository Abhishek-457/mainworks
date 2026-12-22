import { mergeTrialRunFixture } from './helpers/merge-writer-cycle.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { gateWorld, iso } from './helpers/gate-world.js';

// GY-5071 (was GY-4726): a feature-map check already red on the verified tip is a base break —
// filed once as known-red, the batch verifies, and Builders are not held. A tip-only feature-map
// regression is still bisected; with nothing left to revert the gate holds for main to move.

const featureMap = 'e2e:mainworks-feature-map';

test('integration:master-fault-hold-reruns-on-new-mainworks — a feature-map check red on tip and verified tip verifies as a base break; a tip-only regression with nothing to revert still holds for main to move', async () => {
  const yard = await gateWorld('master-fault-hold', {
    files: { 'mainworks.json': JSON.stringify({ featureMap: [] }), 'e2e/cases/smoke.json': '{}' },
  });
  let projectFault = false;
  const filed: string[] = [];
  const runs: { commit: string; proofs: string[] }[] = [];
  const reads = yard.reads({
    trial: async (commit, _files, item, _base, _step, _timing, _heads, _share, signal) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (signal) runs.push({ commit, proofs });
      const fails = proofs.filter(proof => proof === featureMap && (projectFault ? commit !== yard.verified : true));
      return mergeTrialRunFixture({ e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: fails.includes(proof) ? 1 : 0 })) } as unknown as MergeTrialRun);
    },
    createWork: async (_input, key) => { filed.push(key ?? ''); return { key: `GY-${90 + filed.length}` }; },
  });
  const cycle = yard.cycle(reads);
  const step = async () => { const flights = await batchGateStep(cycle); await flights?.gate; await flights?.diagnostics; };

  // Already red on the verified tip: base break, batch verifies, one known-red filing.
  await step();
  assert.equal(yard.record().verified, yard.tip, 'the tip verifies with the feature-map base break');
  assert.equal(yard.record().held, null, 'a base break never holds the gate');
  assert.ok(yard.record().filed?.[`known-red:${featureMap}`]?.item, 'the base break is filed once');
  const tipRuns = () => runs.filter(run => run.commit === yard.tip).length;
  assert.ok(tipRuns() >= 1, 'the full gate ran on the tip');
  const afterVerify = tipRuns();
  await step();
  assert.equal(tipRuns(), afterVerify, 'a verified tip reruns nothing');

  // A tip-only regression with the one landing already on main and nothing left to revert holds for main to move.
  projectFault = true;
  await writeGateRecord(yard.file, { ...yard.bootstrap(), diagnosticsAt: iso(yard.now()) });
  await step();
  assert.match(yard.record().held!.reason, /no merged item in the batch is left to revert/);
});
