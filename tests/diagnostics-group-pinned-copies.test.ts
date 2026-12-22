import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootstrapGate, diagnosticsIntervalMs, gateSummary, runDiagnostics } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Work } from '../src/model.js';
import { gateCells } from '../src/test-matrix.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5594: one daily run files a failing test, its -pinned and -pinned-pinned copies and its e2e case as one item, and
// a second run with the same failures files nothing new; checks with different base names still file one item each.

const repository = 'owner/project', verified = 'b'.repeat(40);
const copies = ['test:tests/widget.test.ts', 'test:tests/widget-pinned.test.ts', 'test:tests/widget-pinned-pinned.test.ts', 'e2e:widget'];
const others = ['test:tests/gadget.test.ts', 'e2e:sprocket'];
/** Each failing file's own assertion (GY-5550): the copies fail alike; each e2e case fails at its own step. */
const assertions: Record<string, string> = {
  'tests/widget.test.ts': 'widget renders: expected 42, received 41', 'tests/widget-pinned.test.ts': 'widget renders: expected 42, received 41', 'tests/widget-pinned-pinned.test.ts': 'widget renders: expected 42, received 41',
  'tests/gadget.test.ts': 'gadget saves: expected 1 row, received 0',
};
const steps: Record<string, string> = { 'e2e:widget': 'step 2 check the widget: the command exited 1', 'e2e:sprocket': 'step 1 turn the sprocket: the command exited 1' };

/**
 * One install as the gate's diagnostics see it: the real batchGatePorts diagnose path over a trial that fails what
 * `failing` holds, and a store idempotent on its key whose open items the next cycle lists.
 */
function install(failing: Set<string>) {
  const items: Work[] = [], receipts = new Map<string, { input: string; item: string }>();
  const filed: { key: string; title: string; description: string }[] = [], noted: string[] = [], ran: { tests: readonly string[]; proofs: string[]; rerun?: boolean }[] = [];
  let clock = Date.parse('2026-12-09T04:00:00Z');
  const reads = mergeWriterReadsFixture({
    now: () => clock, fetch: async () => verified, // main has not moved
    git: async args => args[0] === 'ls-tree' ? 'widget.json\nsprocket.json\n' : '',
    trial: async (_commit, tests, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      ran.push({ tests, proofs, rerun: item.rerun });
      // The daily suite run names the whole suite; the catalog and the rerun name their own files and cases.
      const failed = tests.includes('package.json') ? [...failing].filter(check => check.startsWith('test:')).map(check => check.slice(5)) : tests.filter(file => failing.has(`test:${file}`));
      return mergeTrialRunFixture({
        tests: { passed: 10, failed, files: 14 },
        ...(failed.length ? { failingCase: assertions[failed[0]!] } : {}),
        assertions: Object.fromEntries(tests.filter(file => file in assertions).map(file => [file, assertions[file]!])),
        e2e: proofs.filter(proof => failing.has(proof)).map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 1, failingStep: steps[proof] ?? null })),
      } as unknown as Partial<MergeTrialRun>);
    },
    createWork: async (input, idempotencyKey) => {
      const fingerprint = JSON.stringify(input), receipt = receipts.get(idempotencyKey);
      if (receipt) {
        if (receipt.input !== fingerprint) throw new Error('Idempotency key reused with different input');
        return { key: receipt.item };
      }
      const name = `GY-${10 * (receipts.size + 1)}`, at = new Date(clock).toISOString();
      receipts.set(idempotencyKey, { input: fingerprint, item: name });
      filed.push({ key: idempotencyKey, title: input.title, description: input.description });
      items.push({ id: `id-${name}`, key: name, faultKey: idempotencyKey, stage: 'backlog', stageEnteredAt: at, updatedAt: at } as unknown as Work);
      return { key: name };
    },
    note: async item => { noted.push(item.key); },
  });
  const record = bootstrapGate(repository, verified);
  return { record, filed, noted, ran, cycle: () => batchGatePorts(reads, items), nextDay: () => { clock += diagnosticsIntervalMs; } };
}

test('unit:diagnostics-group-pinned-copies — a daily run failing a test, its -pinned and -pinned-pinned copies and its e2e case files one item naming all four; the next day the same failures file nothing new, and when two of them pass that item is updated, not joined by another', async () => {
  const failing = new Set([...copies, ...others]), world = install(failing);
  assert.deepEqual((await runDiagnostics(world.cycle(), world.record))!.sort(), [...copies, ...others].sort(), 'every check that failed its rerun is a failure');
  assert.deepEqual(world.ran.map(run => [run.tests.length, run.proofs.length, !!run.rerun]), [[1, 0, false], [0, 2, false], [4, 2, true]], 'the suite ran, then the catalog, then the six failures again');

  assert.equal(world.filed.length, 3, 'one item for the widget\'s four checks, one each for the gadget and the sprocket');
  const one = world.filed.find(entry => entry.key === 'diagnostic:test:widget')!;
  assert.equal(one.title, 'Diagnostic failure on main: widget (4 checks)');
  for (const check of copies) assert.ok(one.description.includes(check), `the one item names ${check}`);
  assert.match(one.description, /First failure: widget renders: expected 42, received 41\./, 'with what the first of them reported');
  assert.match(one.description, /one fix at its cause repairs them all/);
  const item = world.record.filed!['diagnostic:test:widget']!.item!;
  assert.ok(item, 'the item is recorded under the group\'s key');
  // master status and the Tests page link each of the four checks to that one item.
  const status = gateSummary(world.record)!.diagnosticFailures;
  for (const check of copies) assert.equal(status.find(failure => failure.check === check)!.item, item, `${check} shows the one item`);
  assert.deepEqual(gateCells(world.record, 'widget', true, new Map([[item, `id-${item}`]])).nightly?.link, { item: `id-${item}`, key: item }, 'the Tests page cell of the e2e case opens the one item');

  // A day later the same six fail again: nothing is filed twice; the open item is noted.
  world.nextDay();
  await runDiagnostics(world.cycle(), world.record);
  assert.equal(world.filed.length, 3, 'nothing is filed twice');
  assert.ok(world.noted.includes(item), 'the open item is noted');

  // The next day the e2e case and the second copy pass: the two that still fail keep the same item, and the two that pass are no longer failures.
  failing.delete('e2e:widget'); failing.delete('test:tests/widget-pinned-pinned.test.ts');
  world.nextDay();
  const still = [...copies, ...others].filter(check => failing.has(check));
  assert.deepEqual((await runDiagnostics(world.cycle(), world.record))!.sort(), still.sort());
  assert.equal(world.filed.length, 3, 'the remaining copies keep their item: no second widget item');
  assert.deepEqual(Object.keys(world.record.diagnosticFailures!).sort(), still.sort(), 'a check that passed is no longer a failure');
});

test('unit:diagnostics-group-pinned-copies — failing checks with different base names still file one item each, as today', async () => {
  const world = install(new Set([...copies, 'test:tests/gadget.test.ts', 'test:tests/gadget-pinned.test.ts', 'e2e:sprocket']));
  await runDiagnostics(world.cycle(), world.record);
  assert.deepEqual(world.filed.map(entry => entry.key).sort(), ['diagnostic:e2e:sprocket', 'diagnostic:test:gadget', 'diagnostic:test:widget'], 'one item per base name: the gadget\'s own copies group with it, the sprocket e2e case stands alone');
  const sprocket = world.filed.find(entry => entry.key === 'diagnostic:e2e:sprocket')!;
  assert.equal(sprocket.title, 'Diagnostic failure on main: e2e:sprocket');
  assert.match(sprocket.description, /failed e2e:sprocket: step 1 turn the sprocket: the command exited 1\. It never blocks a gate or a merge; fix it at its cause\./, 'a lone check files as it did before');
  assert.ok(!sprocket.description.includes('widget') && !sprocket.description.includes('gadget'), 'and names no other check');
});
