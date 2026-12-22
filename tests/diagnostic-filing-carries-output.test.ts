import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrapGate, gateSummary, runDiagnostics, runGate } from '../src/batch-gate.js';
import { gateCells } from '../src/test-matrix.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { runTrialE2eGroup } from '../src/merge-writer/e2e-trial.js';
import { commandApplication } from '../src/merge-writer/serve-head.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { gateWorld } from './helpers/gate-world.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-3265: a diagnostic run on main whose e2e case fails at a named step files an item naming the
// case, the failing step and the last lines of that step's output; the trial record keeps none of it.

test('e2e:diagnostic-filing-carries-output — a fixture diagnostic run on main whose case fails at a named step files the case, the step and the last lines of its output (GY-3265)', async () => {
  const worktree = await temporaryDirectory('diagnostic-output');
  await mkdir(join(worktree, 'e2e/cases'), { recursive: true });
  await writeFile(join(worktree, 'e2e/cases/fixture-red.json'), JSON.stringify({
    id: 'fixture-red', title: 'A fixture case that fails', target: 'any', required: false,
    steps: [{ kind: 'command', name: 'solve the fixture', run: 'for i in $(seq 1 120); do echo "fixture line $i"; done; echo "expected 42, received 41"; exit 1', timeoutSeconds: 60 }],
  }));
  const target = commandApplication({ command: 'true', url: 'http://127.0.0.1:1', readySeconds: 1 });
  const filed: { key: string; description: string }[] = [];
  const reads = mergeWriterReadsFixture({
    git: async args => args[0] === 'ls-tree' ? 'fixture-red.json' : '',
    trial: async (_commit, _files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      const e2e = proofs.length ? await runTrialE2eGroup(target, proofs, { worktree, mergeSha: 'a'.repeat(40), proofs, env: { PATH: process.env.PATH ?? '' }, scratch: worktree,
        budgetMs: 60_000, holds: async () => true, log: () => {} }, 'http://127.0.0.1:1') : [];
      return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: [], proofs: {}, e2e } as unknown as MergeTrialRun;
    },
    createWork: async (input, key) => { filed.push({ key, description: input.description }); return { key: 'GY-1' }; },
  });
  const record = bootstrapGate('owner/project', 'b'.repeat(40));
  assert.deepEqual(await runDiagnostics(batchGatePorts({ ...reads, git: reads.git! }, []), record), ['e2e:fixture-red']);
  const description = filed.find(entry => entry.key === 'diagnostic:e2e:fixture-red')?.description ?? '';
  assert.match(description, /failed e2e:fixture-red: step 1 solve the fixture: the command exited 1/, 'the case and its failing step');
  assert.match(description, /The last lines of its output:[\s\S]*fixture line 120\nexpected 42, received 41\n```$/, 'the step\'s last lines of output close the description');
  assert.doesNotMatch(description, /fixture line 10\n/, 'only the tail is kept');
});

// GY-5595: a test file that is itself a pin and fails on main is filed with that pin as its proof, never a new -pinned-pinned copy;
// any other failing test is still filed asking for a new pin.
test('e2e:diagnostic-filing-carries-output — a gate run on main filing a failing -pinned test binds that test itself as the proof (GY-5595)', async () => {
  const yard = await gateWorld('pinned-filing', { repository: 'hello-huck/huck', files: { 'README.md': 'base\n', 'package.json': JSON.stringify({ name: 'huck', scripts: { test: 'node --test' } }) },
    change: land => land.merge('item-1', 'src/f1.ts', 'ok\n', 'change 1', 'Merge GY-1: change 1') });
  const filings: { proofs: string[][]; key: string }[] = [];
  const reads = yard.reads({
    now: () => Date.parse('2030-04-01T00:00:00Z'),
    trial: async () => (mergeTrialRunFixture({ tests: { passed: 1, failed: ['tests/locked-read-pinned.test.ts', 'tests/board.test.ts'], files: 2 } } as never)) as unknown as MergeTrialRun,
    createWork: async (item, key) => { filings.push({ key, proofs: (item as { criteria: { proofs: string[] }[] }).criteria.map(criterion => criterion.proofs) }); return { key: 'GY-101' }; },
  }) as MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> };
  const inFlight = { tip: yard.tip, startedAt: new Date(Date.parse('2030-04-01T00:00:00Z')).toISOString(), checks: ['build', 'affected'] };
  const outcome = await runGate(batchGatePorts(reads, []), { ...yard.bootstrap(), inFlight });
  assert.equal(outcome.outcome, 'verified', JSON.stringify(outcome));
  const proofs = Object.fromEntries(filings.map(entry => [entry.key, entry.proofs]));
  assert.deepEqual(Object.keys(proofs).sort(), ['known-red:test:tests/board.test.ts', 'known-red:test:tests/locked-read-pinned.test.ts'], 'each known red is filed once');
  assert.deepEqual(proofs['known-red:test:tests/locked-read-pinned.test.ts'], [['unit:locked-read-pinned'], ['manual:batch-gate-repaired', 'e2e:locked-read-pinned']], 'the failing pin is its own proof');
  assert.deepEqual(proofs['known-red:test:tests/board.test.ts'], [['unit:board-pinned'], ['manual:batch-gate-repaired', 'e2e:board-pinned']], 'any other failing test asks for a new pin');
});

// GY-5824: the browser suite reports one failing test as `test:browser-tests/X.spec.ts` and its E2E case as
// `e2e:X`; both are one repair, whether they arrive in one sweep or in consecutive sweeps while it is open.

const browserCheck = 'test:browser-tests/client-beacon.spec.ts', clientCase = 'e2e:client-beacon';

/** One install as the gate's diagnostics see it, with the failures each sweep's diagnose reports. */
function clientFailureWorld() {
  const items: { key: string; stage: string }[] = [], receipts = new Map<string, { input: string; item: string }>();
  const filed: { key: string; title: string; description: string }[] = [], noted: string[] = [];
  let clock = Date.parse('2030-05-01T00:00:00Z'), failing: string[] = [], details: Record<string, string> = {};
  const reads = mergeWriterReadsFixture({
    now: () => clock, fetch: async () => record.verified ?? '', git: async () => '',
    createWork: async (input, idempotencyKey) => {
      const fingerprint = JSON.stringify(input), receipt = receipts.get(idempotencyKey);
      if (receipt) {
        if (receipt.input !== fingerprint) throw new Error('Idempotency key reused with different input');
        return { key: receipt.item };
      }
      const name = `GY-${10 * (receipts.size + 1)}`;
      receipts.set(idempotencyKey, { input: fingerprint, item: name });
      filed.push({ key: idempotencyKey, title: input.title, description: input.description });
      items.push({ key: name, stage: 'backlog' });
      return { key: name };
    },
    note: async item => { noted.push(item.key); },
  });
  const record = bootstrapGate('owner/project', 'a'.repeat(40));
  const cycle = () => ({
    ...batchGatePorts(reads, items as never),
    diagnose: async () => ({ failed: [...failing], details: { ...details }, outputs: {}, catalogMs: 1 }),
    run: async (_commit: string, checks: readonly string[]) => checks.filter(check => failing.includes(check)),
  });
  return {
    record, filed, noted, items, cycle,
    setFailing(checks: readonly string[], next: Record<string, string> = {}) {
      failing = [...checks];
      details = Object.fromEntries(checks.map(check => [check, next[check] ?? `${check} failed`]));
    },
    /** A post-verify sweep of `verified` started from `since`, so its failures add to the last sweep's. */
    sweep(verified: string, since: string) { record.verified = verified; record.swept = since; record.diagnosticsAt = new Date(clock).toISOString(); },
    fileDetail(check: string) { return details[check]; },
    nextDay() { clock += 24 * 60 * 60_000; },
  };
}

test('e2e:diagnostic-filing-carries-output — a browser spec and its E2E case failing together file one item naming both sources and keeping both details (GY-5824)', async () => {
  const world = clientFailureWorld();
  world.setFailing([browserCheck, clientCase], { [browserCheck]: 'client beacon: expected one fault', [clientCase]: 'step 1 open the dashboard: expected one fault' });
  assert.deepEqual((await runDiagnostics(world.cycle(), world.record))!.sort(), [browserCheck, clientCase].sort(), 'both required checks still fail');
  assert.equal(world.filed.length, 1, 'the two sources file one repair');
  assert.equal(world.filed[0]!.key, 'diagnostic:test:client-beacon', 'the existing shared test key');
  assert.ok(world.filed[0]!.description.includes(browserCheck), 'the filing names the browser spec');
  assert.ok(world.filed[0]!.description.includes(clientCase), 'and its E2E case');
  const item = world.record.filed!['diagnostic:test:client-beacon']!.item!;
  for (const check of [browserCheck, clientCase]) {
    assert.equal(world.record.diagnosticFailures![check]!.detail, world.fileDetail(check), `${check} keeps its own detail`);
    assert.equal(gateSummary(world.record)!.diagnosticFailures.find(failure => failure.check === check)!.item, item, `${check} opens the one item`);
  }
});

test('e2e:diagnostic-filing-carries-output — a browser spec and its E2E case arriving in consecutive sweeps reuse the open item in either order (GY-5824)', async () => {
  for (const order of [[browserCheck, clientCase], [clientCase, browserCheck]] as const) {
    const world = clientFailureWorld();
    world.sweep('b'.repeat(40), 'a'.repeat(40));
    world.setFailing([order[0]]);
    assert.deepEqual(await runDiagnostics(world.cycle(), world.record), [order[0]], 'the first sweep reports its one source');
    assert.equal(world.filed.length, 1, 'the first source files its repair');
    const item = Object.values(world.record.filed!)[0]!.item!;

    world.sweep('c'.repeat(40), 'b'.repeat(40));
    world.setFailing([order[1]]);
    assert.deepEqual(await runDiagnostics(world.cycle(), world.record), [order[1]], 'the next sweep reports the other source');
    assert.equal(world.filed.length, 1, 'the open repair is reused, not filed twice');
    assert.equal(Object.keys(world.record.filed!).length, 1, 'both sources resolve through one filing key');
    for (const check of [browserCheck, clientCase]) {
      assert.ok(world.record.diagnosticFailures![check], `${check}'s result stays traceable`);
      assert.equal(gateSummary(world.record)!.diagnosticFailures.find(failure => failure.check === check)!.item, item, `${check} opens the same item`);
    }
  }
});

test('e2e:diagnostic-filing-carries-output — a separate failing test keeps its own repair, and a closed browser failure can be filed again when it recurs (GY-5824)', async () => {
  const world = clientFailureWorld(), other = 'test:tests/widget.test.ts';
  world.setFailing([browserCheck, clientCase, other]);
  assert.deepEqual((await runDiagnostics(world.cycle(), world.record))!.sort(), [browserCheck, clientCase, other].sort(), 'neither browser source is dropped from the failing checks');
  assert.deepEqual(world.filed.map(entry => entry.key).sort(), ['diagnostic:test:client-beacon', 'diagnostic:test:tests/widget.test.ts'], 'the other test still gets its own repair');
  const first = world.record.filed!['diagnostic:test:client-beacon']!.item!;

  world.items.find(item => item.key === first)!.stage = 'done';
  world.nextDay();
  world.setFailing([browserCheck, clientCase]);
  assert.deepEqual((await runDiagnostics(world.cycle(), world.record))!.sort(), [browserCheck, clientCase].sort(), 'both sources still report after the fix');
  assert.equal(world.filed.filter(entry => entry.key.startsWith('diagnostic:test:client-beacon')).length, 2, 'a recurrence after the item closed files again');
  assert.notEqual(world.record.filed!['diagnostic:test:client-beacon']!.item, first, 'the recurrence has its own repair');
});

for (const [cause, detail, changed] of [
  ['assertion', 'expected 42, received 41', 'expected 42, received 0'],
  ['build step', 'the build step compile failed: missing module', 'the build step bundle failed: missing module'],
]) {
  test(`e2e:diagnostic-filing-carries-output — one remaining check keeps its open ${cause} repair across sweeps (GY-5838)`, async () => {
    const world = clientFailureWorld(), a = 'e2e:board', b = 'e2e:search', unrelated = 'e2e:settings';
    const failures = () => gateSummary(world.record)!.diagnosticFailures;
    const item = (check: string) => failures().find(one => one.check === check)!.item;
    world.setFailing([a, b], { [a]: detail, [b]: detail });
    await runDiagnostics(world.cycle(), world.record);
    const repair = item(a);
    assert.ok(repair);
    assert.equal(item(b), repair);
    world.sweep('b'.repeat(40), 'a'.repeat(40));
    world.setFailing([a], { [a]: detail });
    await runDiagnostics(world.cycle(), world.record);
    assert.equal(world.filed.length, 1);
    assert.deepEqual(failures().map(f => [f.check, f.commit, f.detail, f.item]).sort(), [
      [a, 'b'.repeat(40), detail, repair], [b, 'a'.repeat(40), detail, repair],
    ]);
    // The current group wins over a stale standalone filing in the Tests page.
    const filed = { ...world.record.filed, ['diagnostic:' + a]: { item: 'GY-1', at: '2029-01-01T00:00:00Z' } };
    const items = new Map([[repair, 'current'], ['GY-1', 'stale']]);
    assert.deepEqual(gateCells({ ...world.record, filed }, 'board', true, items).nightly?.link, { item: 'current', key: repair });
    world.sweep('c'.repeat(40), 'b'.repeat(40));
    world.setFailing([a, unrelated], { [a]: changed, [unrelated]: detail });
    await runDiagnostics(world.cycle(), world.record);
    assert.ok(item(a) && item(unrelated));
    assert.equal(new Set([item(a), item(unrelated), repair]).size, 3);
    assert.equal(item(b), repair);
    world.items.find(entry => entry.key === repair)!.stage = 'done';
    world.sweep('d'.repeat(40), 'c'.repeat(40));
    world.setFailing([b], { [b]: detail });
    await runDiagnostics(world.cycle(), world.record);
    assert.ok(item(b) && item(b) !== repair);
    assert.equal(world.filed.length, 4);
  });
}
