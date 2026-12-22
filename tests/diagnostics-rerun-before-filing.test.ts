// GY-5731: before a 'Diagnostic failure on main' item is filed, the run re-runs each failing case and
// test once on main's tip. One that passes there files nothing, and the daily run's record says which
// passed and where; one that fails again is filed with both runs' failing step and output.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { gateSummary, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { runTrialE2eGroup } from '../src/merge-writer/e2e-trial.js';
import { assertionsByFile } from '../src/merge-writer/failure-reasons.js';
import { commandApplication } from '../src/merge-writer/serve-head.js';
import { repositoryCheckFailure } from '../src/merge-writer/trial-log.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { gateWorld, iso } from './helpers/gate-world.js';
import { git } from './helpers/git-repo.js';
import { mergeTrialRunFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const own = 'e2e:diagnostics-rerun-before-filing';
const hour = 60 * 60_000;

/** A command case: it prints what the checkout's `name`.txt holds and the checkout it runs in, then fails unless the word is `expected`. */
const readsRight = (name: string, expected: string) => JSON.stringify({ id: name, title: `A guest's ${name} reads right`, target: 'any', required: false,
  steps: [{ kind: 'command', name: `the ${name} reads right`, run: `echo "${name} reads: $(cat ${name}.txt) in $(basename "$PWD")"; grep -qx ${expected} ${name}.txt`, timeoutSeconds: 60 }] });
/** The test file that asserts the same from the test runner. */
const readsRightTest = (name: string, expected: string) => `import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('${name} reads ${expected}', async () => {
  const word = (await readFile('${name}.txt', 'utf8')).trim();
  console.log('${name} reads: ' + word + ' in ' + process.cwd());
  assert.equal(word, '${expected}');
});
`;
/** The guest book on main's verified base: each of its three words is wrong, and one case checks each. */
const guestBook = {
  'welcome.txt': 'bonjour\n', 'farewell.txt': 'adieu\n', 'toast.txt': 'adieu\n',
  'e2e/cases/welcome.json': readsRight('welcome', 'hello'), 'e2e/cases/farewell.json': readsRight('farewell', 'goodbye'), 'e2e/cases/toast.json': readsRight('toast', 'cheers'),
};
/** The package and test files the day's full suite runs beside the cases. */
const guestBookTests = {
  'package.json': JSON.stringify({ name: 'guest-book', private: true, type: 'module' }),
  'tests/welcome.test.ts': readsRightTest('welcome', 'hello'), 'tests/toast.test.ts': readsRightTest('toast', 'cheers'),
};
const fixedWelcome = (land: { commit(file: string, content: string, message: string): Promise<string> }) => land.commit('welcome.txt', 'hello\n', 'welcome the guest in English');

interface TrialCall { commit: string; files: string[]; proofs: string[]; rerun: boolean; checkout: string }

/**
 * The fixture repository's trial: each bound case's command and each test file really run, through
 * the E2E runner and node:test, in a checkout of the commit under test. Every call is recorded.
 */
function executingTrial(coordinator: string, scratch: string) {
  const calls: TrialCall[] = [], exec = promisify(execFile);
  const target = commandApplication({ command: 'true', url: 'http://127.0.0.1:1', readySeconds: 1 });
  const trial: NonNullable<MergeWriterReads['trial']> = async (commit, files, item) => {
    const proofs = item.criteria.flatMap(criterion => criterion.proofs), checkout = join(scratch, `checkout-${calls.length + 1}-${commit.slice(0, 12)}`);
    calls.push({ commit, files: [...files], proofs, rerun: !!item.rerun, checkout });
    git(coordinator, 'worktree', 'add', '--detach', checkout, commit);
    try {
      const e2e = proofs.length ? await runTrialE2eGroup(target, proofs, { worktree: checkout, mergeSha: commit, proofs, env: { PATH: process.env.PATH ?? '' }, scratch,
        budgetMs: 60_000, holds: async () => true, log: () => {} }, 'http://127.0.0.1:1') : [];
      // A package.json change selects every test file the commit holds.
      const testFiles = files.includes('package.json')
        ? git(coordinator, 'ls-tree', '-r', '--name-only', commit, '--', 'tests/').split('\n').filter(file => file.endsWith('.test.ts'))
        : files.filter(file => file.endsWith('.test.ts'));
      let tap = '';
      const failed: string[] = [];
      for (const file of testFiles) {
        try { tap += `${(await exec(process.execPath, ['--test', '--test-reporter=tap', file], { cwd: checkout, env: { PATH: process.env.PATH ?? '' } })).stdout}\n`; }
        catch (error) { tap += `${(error as { stdout?: string }).stdout ?? ''}\n`; failed.push(file); }
      }
      return mergeTrialRunFixture({ tests: { passed: testFiles.length - failed.length, failed, files: testFiles.length }, e2e, files: testFiles,
        ...(failed.length ? { failingCase: repositoryCheckFailure(tap).firstCase ?? undefined, assertions: assertionsByFile(tap, failed), logTail: tap } : {}) });
    } finally { git(coordinator, 'worktree', 'remove', '--force', checkout); }
  };
  return { trial, calls };
}

type World = Awaited<ReturnType<typeof gateWorld>>;
type Filing = { key: string; title: string; description: string };

/** A test install over the guest book: `change` lands past main's verified base, the gate record starts as `fields` over gateWorld's own, and one loop cycle is `step`. */
async function install(label: string, files: Record<string, string>, change: NonNullable<Parameters<typeof gateWorld>[1]>['change'], fields: Partial<GateRecord> = {}) {
  const world = await gateWorld(label, { start: Date.parse('2026-12-11T04:00:00Z'), files, change });
  await writeGateRecord(world.file, { ...world.record(), ...fields });
  const scratch = await temporaryDirectory(`${label}-trials`);
  const running = executingTrial(world.coordinator, scratch);
  const filed: Filing[] = [];
  const cycle = world.cycle(world.reads({ trial: running.trial, createWork: async (input, key) => { filed.push({ key, title: input.title, description: input.description }); return { key: `GY-${100 + filed.length}` }; } }));
  const step = async () => { const flights = await batchGateStep(cycle); await flights!.gate; await flights!.diagnostics; };
  return { ...world, calls: running.calls, filed, cycle, step };
}

/** What master status shows of the batch gate. */
async function status(world: Pick<World, 'coordinator' | 'repository'>) {
  const credentials = await temporaryDirectory('diagnostics-rerun-credentials');
  const config = { url: 'http://127.0.0.1:5', repository: world.repository, credentialFile: join(credentials, 'coordinator.token'), hostId: 'test-host', baseBranch: 'main', workers: [], run: { intervalSeconds: 30 } } as unknown as MasterConfig;
  return await masterStatusReport(world.coordinator, config, async () => ({ work: [], now: new Date().toISOString() }),
    (command: string, args: string[]) => command === 'git' ? execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) : '') as unknown as { batchGate: { diagnostics: Record<string, unknown> } };
}

/** An item's two runs: what the first run saw, and what followed its re-run. */
function runsOf(description: string) {
  const [first, again] = description.split('\n\nIt failed again in the rerun at ');
  assert.ok(again, `the item carries the rerun after the first run:\n${description}`);
  return { first, again };
}
/** The output block a run's text ends with. */
const outputOf = (text: string) => /The last lines of (?:its|the rerun's) output:\n\n```\n([\s\S]*?)\n```$/.exec(text)?.[1] ?? null;
/** The name of the checkout where `rerun` (else the first run) ran `check`. */
function checkoutOf(world: { calls: TrialCall[] }, check: string, rerun: boolean) {
  const file = check.startsWith('test:') ? check.slice('test:'.length) : null;
  const call = world.calls.find(entry => entry.rerun === rerun && (entry.proofs.includes(check) || (!!file && (entry.files.includes(file) || entry.files.includes('package.json')))));
  assert.ok(call, `${rerun ? 'the re-run' : 'the first run'} ran ${check}`);
  return call.checkout.slice(call.checkout.lastIndexOf('/') + 1);
}

test(`${own} — the daily run re-runs each failing case and test once on main's tip: one that passes there files nothing and the run's record says so; one failing again is filed with both runs' failing step and output`, { timeout: 300_000 }, async () => {
  // The day's run is due on a base that greets its guest in French; one merge past it fixed only the welcome.
  const world = await install('diagnostics-rerun-daily', { ...guestBook, ...guestBookTests }, fixedWelcome, { diagnosticsAt: iso(Date.parse('2026-12-11T04:00:00Z') - 26 * hour) });
  await world.step();

  // The suite and the catalog ran on the verified commit; one re-run ran on main's tip with every check that failed.
  assert.deepEqual(world.calls.filter(call => call.commit === world.verified).map(call => [call.files.includes('package.json') ? 'suite' : 'catalog', [...call.proofs].sort()]),
    [['suite', []], ['catalog', ['e2e:farewell', 'e2e:toast', 'e2e:welcome']]], 'the suite and the catalog ran on the verified commit');
  assert.deepEqual(world.calls.filter(call => call.rerun).map(call => [call.commit, [...call.proofs].sort(), [...call.files].sort()]), [[world.tip, ['e2e:farewell', 'e2e:toast', 'e2e:welcome'], ['tests/toast.test.ts', 'tests/welcome.test.ts']]],
    'one re-run on main\'s tip, of each case and test that failed');

  // Nothing is filed for the welcome or its test: both pass on the tip.
  assert.deepEqual(world.filed.map(item => item.key).sort(), ['diagnostic:e2e:farewell', 'diagnostic:test:toast'], 'only what fails again on the tip is filed');
  assert.ok(world.filed.every(item => !/welcome/.test(item.title) && !/failed (?:e2e:welcome|test:tests\/welcome\.test\.ts)\b/.test(item.description)), 'the welcome and its test are no item\'s failure');

  // A case failing again carries the first run's failing step and output, then the re-run's, from the tip.
  const farewell = runsOf(world.filed.find(item => item.key === 'diagnostic:e2e:farewell')!.description);
  assert.match(farewell.first, new RegExp(`^The scheduled full run against the verified commit ${world.verified} failed e2e:farewell: step 1 the farewell reads right: the command exited 1: farewell reads: adieu in ${checkoutOf(world, 'e2e:farewell', false)}\\. It never blocks a gate or a merge; fix it at its cause\\. `
    + `It failed on \\S+ at load [\\d.]+ on \\d+ cores during the first run and [\\d.]+ during the rerun\\.`), 'the first run: its commit, failing step and host load');
  assert.equal(outputOf(farewell.first), `farewell reads: adieu in ${checkoutOf(world, 'e2e:farewell', false)}`, 'the first run\'s output, from the verified commit\'s checkout');
  assert.equal(farewell.again, `${world.tip}: step 1 the farewell reads right: the command exited 1: farewell reads: adieu in ${checkoutOf(world, 'e2e:farewell', true)}.\n\nThe last lines of the rerun's output:\n\n\`\`\`\nfarewell reads: adieu in ${checkoutOf(world, 'e2e:farewell', true)}\n\`\`\``,
    'the re-run on the tip: its failing step and output');

  // A test and its case are one item, and it carries both runs' first failure and output too.
  const toast = world.filed.find(item => item.key === 'diagnostic:test:toast')!;
  assert.equal(toast.title, 'Diagnostic failure on main: toast (2 checks)');
  assert.match(toast.description, /failed 2 checks of one test, toast: test:tests\/toast\.test\.ts, e2e:toast\. /);
  const toastRuns = runsOf(toast.description);
  assert.match(toastRuns.first, /First failure: toast reads cheers\./, 'the first run names the failing test');
  assert.match(outputOf(toastRuns.first) ?? '', new RegExp(`toast reads: adieu in \\S*/${checkoutOf(world, 'test:tests/toast.test.ts', false)}`), 'the first run\'s output, from the verified commit\'s checkout');
  assert.match(toastRuns.again, new RegExp(`^${world.tip}: toast reads cheers\\.`), 'the re-run names the failing test again');
  assert.match(outputOf(toastRuns.again) ?? '', new RegExp(`toast reads: adieu in \\S*/${checkoutOf(world, 'test:tests/toast.test.ts', true)}`), 'the re-run\'s output, from the tip\'s checkout');

  // The record and master status keep what passed on the tip, and count only what fails again as a failure.
  const record = world.record();
  assert.equal(record.diagnosticsRun?.passedOnRerun, `test:tests/welcome.test.ts, e2e:welcome passed on re-run at ${world.tip}`);
  assert.equal(record.diagnosticsRun?.outcome, 'failed');
  assert.deepEqual(Object.keys(record.diagnosticFailures ?? {}).sort(), ['e2e:farewell', 'e2e:toast', 'test:tests/toast.test.ts']);
  assert.deepEqual(gateSummary(record)!.diagnosticFailures.map(failure => [failure.check, failure.item]).sort(), [['e2e:farewell', 'GY-101'], ['e2e:toast', 'GY-102'], ['test:tests/toast.test.ts', 'GY-102']],
    'master status links each failing check to its item');
  assert.equal(world.cycle.state.actions['batch-gate:diagnostics']?.detail, `Diagnostics on ${world.verified.slice(0, 12)}: 3 failure(s) filed`);
  assert.equal((await status(world)).batchGate.diagnostics.passedOnRerun, `test:tests/welcome.test.ts, e2e:welcome passed on re-run at ${world.tip}`, 'master status shows what passed on the re-run');
});

test(`${own} — a post-verify sweep files nothing for a case a later merge fixed, and files one still failing on main's tip with both runs' failing step and output`, { timeout: 300_000 }, async () => {
  const world = await install('diagnostics-rerun-sweep', guestBook, fixedWelcome);
  // The release check verifies the merge that fixed the welcome; the day's run is not due.
  await world.step();
  assert.equal(world.record().verified, world.tip, 'the release check verified the tip');
  assert.equal(world.filed.length, 0, 'nothing has run as diagnostics');

  // A later merge fixes the farewell. The next release check verifies it while the sweep of the commit before is still running.
  const later = await world.commit('farewell.txt', 'goodbye\n', 'wave the guest off in English');
  await world.step();
  assert.equal(world.record().verified, later, 'the release check verified the later merge');
  assert.ok(world.calls.some(call => call.commit === world.tip && !call.rerun && call.proofs.includes('e2e:farewell')), 'the sweep ran the catalog on the commit verified before');
  const rerun = world.calls.find(call => call.rerun)!;
  assert.deepEqual([rerun.commit, [...rerun.proofs].sort()], [later, ['e2e:farewell', 'e2e:toast']], 'one re-run on main\'s tip, of each case that failed');

  // The farewell passes on the tip, so nothing is filed for it; the toast fails again there, with both runs on record in its item.
  assert.deepEqual(world.filed.map(item => item.key), ['diagnostic:e2e:toast'], 'only the case still failing on the tip is filed');
  const toast = runsOf(world.filed[0]!.description);
  assert.match(toast.first, new RegExp(`^The post-verify sweep of the verified commit ${world.tip} failed e2e:toast: step 1 the toast reads right: the command exited 1: toast reads: adieu in ${checkoutOf(world, 'e2e:toast', false)}\\.`), 'the first run, on the verified commit');
  assert.equal(outputOf(toast.first), `toast reads: adieu in ${checkoutOf(world, 'e2e:toast', false)}`);
  assert.equal(toast.again, `${later}: step 1 the toast reads right: the command exited 1: toast reads: adieu in ${checkoutOf(world, 'e2e:toast', true)}.\n\nThe last lines of the rerun's output:\n\n\`\`\`\ntoast reads: adieu in ${checkoutOf(world, 'e2e:toast', true)}\n\`\`\``, 'then the re-run on main\'s tip');
  assert.deepEqual(Object.keys(world.record().diagnosticFailures ?? {}), ['e2e:toast'], 'the farewell is no failure on record');
});
