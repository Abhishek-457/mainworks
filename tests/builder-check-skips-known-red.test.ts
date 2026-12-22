import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { writeMachines } from '../src/master/verification-slots.js';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import type { MergeTrialInput, MergeTrialRun } from '../src/merge-writer/executor.js';
import type { TrialE2eCase } from '../src/merge-writer/e2e-trial.js';

// GY-5799, GY-5839: a Builder trial check does not fail a head for a check already known red on
// main's latest batch gate — only by exact check identity or an explicit single-file case mapping
// (never by guessed basename). Missing or unexecuted required checks always fail.
const build = 'gy-compute@build-a';
const red = 'tests/red.test.ts';
const fresh = 'tests/fresh.test.ts';

const caseFile = (id: string, steps: { kind: 'command'; name: string; run: string; timeoutSeconds: number }[]) =>
  JSON.stringify({ id, title: id, tags: ['api'], target: 'any', required: false, steps });
const cmdStep = (name: string, run: string) => ({ kind: 'command' as const, name, run, timeoutSeconds: 60 });

async function world(label: string, knownRed: string[] = [], extraFiles: Record<string, string> = {}) {
  const root = await temporaryDirectory(label, process.cwd());
  const slots = await temporaryDirectory('slots', root), base = await temporaryDirectory('trials', root);
  writeMachines(slots, [
    { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
    { name: build, away: false, cores: 6, busy: 0, celsius: 40 },
  ]);
  const repo = await gitRepo({
    root: join(root, 'repo'),
    files: { 'mainworks.json': JSON.stringify({ gate: { core: [] } }), ...extraFiles },
  });
  const head = repo.head;
  // The release check's latest verified batch: `results[verified]` is true for each check that failed on main's tip too.
  await writeGateRecord(gateRecordPath(repo.root), {
    ...bootstrapGate('cryptob1/project', head), verified: head, verifiedAt: new Date().toISOString(),
    results: { [head]: Object.fromEntries(knownRed.map(check => [check, true])) },
  });
  const run = (
    failing: string[],
    e2e: TrialE2eCase[] = [],
    options: { proofs?: MergeTrialRun['proofs']; assertions?: Record<string, string> } = {},
  ) => runBuilderTrial({
    root: repo.root, base, baseBranch: 'main', head, slots, pollMs: 10,
    work: { key: 'GY-5839', criteria: [] },
    trial: async (_input: MergeTrialInput): Promise<MergeTrialRun> => ({
      build: 'pass', tests: { passed: 0, failed: failing, files: failing.length }, durationMs: 5,
      logTail: 'the trial ran the two test files', files: [], proofs: options.proofs ?? {}, e2e,
      assertions: { [red]: 'AssertionError: the heading is empty', [fresh]: 'AssertionError: 1 !== 2', ...options.assertions },
    }),
  });
  return { repo, head, run };
}

test('unit:tests/builder-check-skips-known-red.test.ts — GY-5839 AC-1: seeding only e2e:fresh as red never exempts an independent failing tests/fresh.test.ts with 1 !== 2', async () => {
  // No e2e/cases/fresh.json exists: guessed basename must not map e2e:fresh to tests/fresh.test.ts.
  const absent = await world('builder-known-red-fresh-absent', ['e2e:fresh']);
  const absentResult = await absent.run([fresh]);
  assert.equal(absentResult.passed, false, JSON.stringify(absentResult));
  assert.deepEqual(absentResult.failures, [`test ${fresh}: AssertionError: 1 !== 2`]);
  assert.doesNotMatch(absentResult.output, /already red on main/);

  // Same via diagnosticFailures and journeysRed.
  const at = new Date().toISOString();
  await writeGateRecord(gateRecordPath(absent.repo.root), {
    ...bootstrapGate('cryptob1/project', absent.head), verified: absent.head, verifiedAt: at,
    diagnosticFailures: { 'e2e:fresh': { commit: absent.head, detail: 'step 1 failed', at } },
    journeysRed: [{ check: 'e2e:fresh', commit: absent.head }],
  });
  const diagResult = await absent.run([fresh]);
  assert.equal(diagResult.passed, false, JSON.stringify(diagResult));
  assert.deepEqual(diagResult.failures, [`test ${fresh}: AssertionError: 1 !== 2`]);
  assert.doesNotMatch(diagResult.output, /already red on main/);

  // Even when e2e/cases/fresh.json exists as an unrelated command case, tests/fresh.test.ts must still fail.
  const unrelated = await world('builder-known-red-fresh-unrelated', ['e2e:fresh'], {
    'e2e/cases/fresh.json': caseFile('fresh', [cmdStep('independent command', 'node -e "process.exit(1)"')]),
  });
  const unrelatedResult = await unrelated.run([fresh]);
  assert.equal(unrelatedResult.passed, false, JSON.stringify(unrelatedResult));
  assert.deepEqual(unrelatedResult.failures, [`test ${fresh}: AssertionError: 1 !== 2`]);
  assert.doesNotMatch(unrelatedResult.output, /already red on main/);
});

test('unit:tests/builder-check-skips-known-red.test.ts — AC-1: a Builder check whose only failure is a check known red on main passes and names it as already red on main', async () => {
  const { head, run } = await world('builder-known-red-only', [`test:${red}`]);
  const result = await run([red]);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual(result.failures, [], 'the known-red check is not a failure of the Builder check');
  assert.match(result.output, new RegExp(`already red on main: test ${red}`), 'the output names the check and that it is already red on main');
  assert.equal(result.head, head);
});

test('unit:tests/builder-check-skips-known-red.test.ts — AC-2: a failure in a check that is not known red on main still fails the Builder check as today', async () => {
  const known = await world('builder-known-red-mixed', [`test:${red}`]);
  const mixed = await known.run([red, fresh]);
  assert.equal(mixed.passed, false, 'the unrelated failure still fails the check');
  assert.deepEqual(mixed.failures, [`test ${fresh}: AssertionError: 1 !== 2`], 'only the unrelated failure is reported as a failure');
  assert.match(mixed.output, new RegExp(`already red on main: test ${red}: AssertionError: the heading is empty`), 'the known-red check is named beside it');

  // With nothing in the gate's latest knownRed list, both failures fail the check as before.
  const plain = await world('builder-known-red-none');
  const all = await plain.run([red, fresh]);
  assert.equal(all.passed, false);
  assert.deepEqual(all.failures, [`test ${red}: AssertionError: the heading is empty`, `test ${fresh}: AssertionError: 1 !== 2`]);
  assert.doesNotMatch(all.output, /already red on main/);
});

test('unit:tests/builder-check-skips-known-red.test.ts — AC-2: cross-identity exemption requires an explicit proven single-file case mapping, never guessed basename', async () => {
  const spec = 'browser-tests/ui-architecture.spec.ts';
  const sameBasenameUnit = 'tests/ui-architecture.test.ts';
  const other = 'browser-tests/ui-shell-all-pages.spec.ts';
  const { repo, head, run } = await world('builder-known-red-explicit-mapping', [], {
    'e2e/cases/ui-architecture.json': caseFile('ui-architecture', [cmdStep('map destination', `npm run test:browser -- ${spec}`)]),
    'e2e/cases/alias-case.json': caseFile('alias-case', [cmdStep('runs red test', `node --import tsx tests/helpers/run-tests.ts ${red}`)]),
    'e2e/cases/filtered.json': caseFile('filtered', [cmdStep('subset only', 'node --import tsx tests/helpers/run-tests.ts --test-name-pattern=e2e:filtered tests/filtered.test.ts')]),
    'e2e/cases/multi.json': caseFile('multi', [cmdStep('setup', 'node -e "0"'), cmdStep('test', 'node --import tsx tests/helpers/run-tests.ts tests/multi.test.ts')]),
    'e2e/cases/pinned.json': caseFile('pinned', [cmdStep('base', 'node --import tsx tests/helpers/run-tests.ts tests/pinned.test.ts')]),
    'e2e/cases/pinned.d/extra.json': JSON.stringify(cmdStep('extra', 'node -e "0"')),
    'e2e/cases/compound.json': caseFile('compound', [cmdStep('chained', 'node -e "0" && node --import tsx tests/helpers/run-tests.ts tests/compound.test.ts')]),
  });
  const at = new Date().toISOString();
  await writeGateRecord(gateRecordPath(repo.root), {
    ...bootstrapGate('cryptob1/project', head), verified: head, verifiedAt: at,
    diagnosticFailures: {
      'e2e:ui-architecture': { commit: head, detail: 'step 1 map destination', at },
      'e2e:alias-case': { commit: head, detail: 'step 1 runs red test', at },
      'e2e:filtered': { commit: head, detail: 'step 1 subset only', at },
      'e2e:multi': { commit: head, detail: 'step 2 test', at },
      'e2e:pinned': { commit: head, detail: 'step 1 base', at },
      'e2e:compound': { commit: head, detail: 'step 1 chained', at },
    },
  });

  // Positive: explicit single-file browser case maps to its exact browser spec.
  const only = await run([spec]);
  assert.equal(only.passed, true, JSON.stringify(only));
  assert.match(only.output, new RegExp(`already red on main: test ${spec}`));

  // Negative: another browser spec still fails.
  const mixed = await run([spec, other]);
  assert.equal(mixed.passed, false, 'another spec in the same browser check still fails the Builder check');
  assert.deepEqual(mixed.failures, [`test ${other}`]);

  // Negative: unrelated same-basename unit test does NOT inherit the browser case's exemption.
  const unrelatedSameBase = await run([sameBasenameUnit], [], { assertions: { [sameBasenameUnit]: 'AssertionError: 1 !== 2' } });
  assert.equal(unrelatedSameBase.passed, false, JSON.stringify(unrelatedSameBase));
  assert.deepEqual(unrelatedSameBase.failures, [`test ${sameBasenameUnit}: AssertionError: 1 !== 2`]);
  assert.doesNotMatch(unrelatedSameBase.output, /already red on main/);

  // Positive (different basename): e2e:alias-case explicitly runs tests/red.test.ts.
  const aliased = await run([red]);
  assert.equal(aliased.passed, true, JSON.stringify(aliased));
  assert.match(aliased.output, new RegExp(`already red on main: test ${red}`));

  // Negative: unrelated same-basename tests/alias-case.test.ts is never exempted by e2e:alias-case.
  const unrelatedAliasBase = await run(['tests/alias-case.test.ts'], [], { assertions: { 'tests/alias-case.test.ts': 'AssertionError: 1 !== 2' } });
  assert.equal(unrelatedAliasBase.passed, false, JSON.stringify(unrelatedAliasBase));
  assert.deepEqual(unrelatedAliasBase.failures, ['test tests/alias-case.test.ts: AssertionError: 1 !== 2']);

  // Negative: filtered subset, multi-step, drop-in `.d/`, and compound commands never map to whole files.
  for (const file of ['tests/filtered.test.ts', 'tests/multi.test.ts', 'tests/pinned.test.ts', 'tests/compound.test.ts']) {
    const res = await run([file], [], { assertions: { [file]: 'AssertionError: 1 !== 2' } });
    assert.equal(res.passed, false, `${file} must not be exempted: ${JSON.stringify(res)}`);
    assert.deepEqual(res.failures, [`test ${file}: AssertionError: 1 !== 2`]);
    assert.doesNotMatch(res.output, /already red on main/);
  }
});

test('unit:tests/builder-check-skips-known-red.test.ts — AC-2: a test file named only in the output of a case red on main still fails the Builder check', async () => {
  const { repo, head, run } = await world('builder-known-red-detail');
  const at = new Date().toISOString();
  // A timed-out command step keeps its last output, which names every test file the runner started, passing or not.
  await writeGateRecord(gateRecordPath(repo.root), {
    ...bootstrapGate('cryptob1/project', head), verified: head, verifiedAt: at,
    diagnosticFailures: { 'e2e:slow-case': { commit: head, detail: `still running: npm test\nmainworks: test file started: ${fresh}\nmainworks: test file ended: ${fresh}`, at } },
  });
  const result = await run([fresh]);
  assert.equal(result.passed, false, JSON.stringify(result));
  assert.deepEqual(result.failures, [`test ${fresh}: AssertionError: 1 !== 2`]);
  assert.doesNotMatch(result.output, /already red on main/);
});

test('unit:tests/builder-check-skips-known-red.test.ts — AC-2: missing or unexecuted required checks remain failures even when their names appear known red', async () => {
  const { run } = await world('builder-known-red-missing', ['e2e:known-red', 'check:lint', 'test:lint', `unit:${red}`, `test:${red}`]);

  // Missing e2e case file.
  const missing = await run([], [{ proof: 'e2e:known-red', case: 'known-red', executed: 0, failed: 1, missing: true }]);
  assert.equal(missing.passed, false, JSON.stringify(missing));
  assert.deepEqual(missing.failures, ['e2e case known-red: the head has no e2e/cases/known-red.json']);
  assert.doesNotMatch(missing.output, /already red on main/);

  // Unexecuted e2e case (never ran / stopped before running).
  const unexecutedE2e = await run([], [{ proof: 'e2e:known-red', case: 'known-red', executed: 0, failed: 1, failingStep: 'the case never ran' }]);
  assert.equal(unexecutedE2e.passed, false, JSON.stringify(unexecutedE2e));
  assert.deepEqual(unexecutedE2e.failures, ['e2e case known-red: the case never ran']);
  assert.doesNotMatch(unexecutedE2e.output, /already red on main/);

  // Unexecuted e2e case with failed=0 still fails.
  const unexecutedZero = await run([], [{ proof: 'e2e:known-red', case: 'known-red', executed: 0, failed: 0 }]);
  assert.equal(unexecutedZero.passed, false, JSON.stringify(unexecutedZero));
  assert.deepEqual(unexecutedZero.failures, ['e2e case known-red: it did not run']);
  assert.doesNotMatch(unexecutedZero.output, /already red on main/);

  // Unexecuted required preMerge check proof and unit proof still fail even when known red by name.
  const unexecutedCheck = await run([], [], {
    proofs: {
      'check:lint': { executed: 0, failed: 0, reason: 'the trial did not run preMerge check lint' },
      [`unit:${red}`]: { executed: 0, failed: 0 },
    },
  });
  assert.equal(unexecutedCheck.passed, false, JSON.stringify(unexecutedCheck));
  assert.deepEqual(unexecutedCheck.failures, [
    'check:lint: the trial did not run preMerge check lint',
    `unit:${red}: it did not run`,
  ]);
  assert.doesNotMatch(unexecutedCheck.output, /already red on main/);

  // The same e2e case actually executed and failed on the head is exempted by exact identity.
  const ran = await run([], [{ proof: 'e2e:known-red', case: 'known-red', executed: 1, failed: 1, failingStep: 'step 2 map destination' }]);
  assert.equal(ran.passed, true, JSON.stringify(ran));
  assert.match(ran.output, /already red on main: e2e case known-red: step 2 map destination/);
});
