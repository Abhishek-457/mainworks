import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapGate, runDiagnostics } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { neverRanStep } from '../src/merge-writer/e2e-trial.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5808: the daily run on 926b2433 filed e2e:ui-lead and e2e:ui-shell-all-pages as failing one
// assertion, "the run stopped at required case cancelled". Neither case ever started: the catalog's
// shard ran out of its budget first (at load 8.4), and its rerun was cut the same way. A case the run
// never started failed nothing of its own (GY-5301), so the diagnostics must not file it as failing;
// when the rerun does start it and fails, the failure it reports is filed at its own step.

const own = 'unit:assertion-96003d56155f-pinned';
const repository = 'owner/project';
const verified = 'b'.repeat(40);
const cancelled = neverRanStep('cancelled');
const cases = ['ui-lead', 'ui-shell-all-pages'];

/** A daily run over `cases` whose catalog never started them; `rerunStep` says what the rerun reports for each case. */
function world(label: string, rerunStep: (proof: string) => string) {
  const filed: { key: string; title: string; description: string }[] = [], ran: { proofs: string[]; rerun: boolean }[] = [];
  const reads = mergeWriterReadsFixture({
    now: () => Date.parse('2026-12-11T08:00:00Z'), fetch: async () => verified,
    git: async args => args[0] === 'ls-tree' ? cases.map(id => `${id}.json`).join('\n') : '',
    trial: async (_commit, _files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (!proofs.length) return mergeTrialRunFixture(); // the suite passes
      ran.push({ proofs, rerun: !!item.rerun });
      return mergeTrialRunFixture({ e2e: proofs.map(proof => item.rerun
        ? { proof, case: proof.slice(4), executed: 1, failed: 1, failingStep: rerunStep(proof) }
        : { proof, case: proof.slice(4), executed: 0, failed: 1, failingStep: cancelled }) });
    },
    createWork: async (input, key) => { filed.push({ key, title: input.title, description: input.description }); return { key: `GY-${filed.length}` }; },
  });
  const record = { ...bootstrapGate(repository, verified), diagnosticsAt: '2026-12-10T08:00:00.000Z' };
  return { reads, record, filed, ran, label };
}

test(`${own} — a case whose catalog run never started and whose rerun never started is not a failure and files nothing`, async () => {
  const world0 = world('cancelled', () => cancelled);
  const failed = await runDiagnostics(batchGatePorts({ ...world0.reads, git: world0.reads.git! }, []), world0.record);

  assert.deepEqual(world0.ran.map(run => [run.proofs.length, run.rerun]), [[2, false], [2, true]], 'the catalog ran, then its two cases reran');
  assert.deepEqual(failed, [], 'neither cancelled case is a failure');
  assert.deepEqual(world0.filed, [], 'nothing is filed against cases that never ran');
  assert.deepEqual(world0.record.diagnosticFailures, {}, 'no diagnostic failure is recorded');
  assert.deepEqual(world0.record.journeysRed ?? [], [], 'a cancelled catalogue does not wake the Lead');
  assert.deepEqual(world0.record.flakes ?? [], [], 'a case that never ran is not a flake either');
});

test(`${own} — a case the catalog never started but the rerun did start and fail is filed at the rerun's own step`, async () => {
  const realStep = 'step 2 sign in: locator.click: Timeout 30000ms exceeded';
  const world1 = world('rerun-failed', proof => proof === 'e2e:ui-lead' ? realStep : cancelled);
  const failed = await runDiagnostics(batchGatePorts({ ...world1.reads, git: world1.reads.git! }, []), world1.record);

  assert.deepEqual(failed, ['e2e:ui-lead'], 'only the case the rerun actually started and failed is a failure');
  assert.equal(world1.filed.length, 1, 'it files one item');
  assert.equal(world1.filed[0]!.key, 'diagnostic:e2e:ui-lead');
  assert.match(world1.filed[0]!.description, /locator\.click: Timeout 30000ms exceeded/, 'naming the rerun\'s failing step, not the cancellation');
  assert.doesNotMatch(world1.filed[0]!.description, /never started|stopped at required case cancelled/, 'a case that did start is not reported as never having run');
});
