import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runGate, type GateRecord } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { mergeWriterReads, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { daemonStateSchema } from '../src/daemon/state.js';
import { e2eProofsOf } from '../src/merge-writer/executor.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import type { Work } from '../src/model.js';
import { git } from './helpers/git-repo.js';
import { gateWorld } from './helpers/gate-world.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5283: on 12-07 the revert of GY-5117 for e2e:smoke ran a merge trial of every test its large
// diff touches for over 1 h 40 min on a loaded host, holding every merge push. The batch gate's
// revert trial now runs only the build and the failing check; the next batch run verifies the
// reverted tip in full.

const smoke = 'e2e:smoke', featureMap = 'e2e:mainworks-feature-map';
const smokeCase = JSON.stringify({
  id: 'smoke', title: 'Home responds', target: 'any', required: true,
  steps: [{ kind: 'http', method: 'GET', path: '/', status: 200 }],
});

const manyTestFiles = Array.from({ length: 10 }, (_, i) => `tests/suite-${i + 1}.test.ts`);
/** The repository's checks: a browser suite over web/, and a test check — selected over the diff, or (`plainTest`) one command with no selection, as a plain `npm test`. */
const policy = (core: readonly string[], plainTest = false) => mergeGateConfigFixture([
  { check: 'browser-tests/', command: 'npm run test:browser', paths: ['web/', 'browser-tests/'] },
  plainTest
    ? { check: 'test', command: 'node --import tsx tests/helpers/run-tests.ts' }
    : { check: 'test', command: 'node --import tsx tests/helpers/run-tests.ts', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } },
], { top: { gate: { core }, featureMap: [{ name: 'Home', url: '/', traps: [] }], e2e: { serve: { command: 'node serve.js', url: 'http://127.0.0.1:4391', readySeconds: 10 } } } });

/** How a stand-in command answers at `commit`: `tip` is main's tip before the revert, `beforeTip` the commit before it (GY-1's merge). */
type Answer = (commit: string, tip: string, verified: string, beforeTip: string) => boolean;
interface WorldOptions {
  /** The culprit also added the smoke case and made it a core check, so its revert removes the case (GY-3409). */
  addsSmokeCase?: boolean;
  /** The culprit also added this test file, so its revert removes the file. */
  addsTestFile?: string;
  /** The step smoke fails at on `commit` (`step N NAME: reason`), or null where it passes; every other case passes. */
  smokeFailsAt?: (commit: string, tip: string, verified: string, beforeTip: string) => string | null;
  testPassesOn?: (commit: string, files: readonly string[], tip: string, verified: string, beforeTip: string) => boolean;
  buildPassesOn?: Answer;
  /** The browser suite fails at `commit` on its one spec, and passes everywhere else. */
  browserFailsAt?: Answer;
  /** The repository's test check is one command with no selection, so its failure names no file. */
  plainTestCheck?: boolean;
  /** The test check fails at `commit` naming no file, as a run that died does; everywhere else it passes. */
  testDiesAt?: Answer;
}

/** What the revert's trial ran, as its children asked for it: the item it was trialled as, the build, the selector, a test run, the browser suite and an e2e run. */
interface RevertObservation {
  items: { key: string; type?: string; boundOnly?: boolean; proofs: string[] }[];
  builds: number;
  selectorCalls: string[][];
  testRuns: string[][];
  browserRuns: number;
  e2eRuns: string[][];
}
/** One gate trial (the revert's apart): its commit and the e2e cases it ran. */
interface GateRun { commit: string; proofs: string[] }

/**
 * A main whose verified base holds a smoke case over a declared serve, a browser check and a
 * selected test check, followed by a small `Merge GY-1` and a large `Merge GY-2` touching web/,
 * src/ and ten test files. The gate runs over the merge writer's own reads (`mergeWriterReads`):
 * its real fetch and leased push, and its real `trial` port, which maps a trial's item to
 * `runMergeTrial` as the loop does. A child runner stands in for the repository's commands and
 * answers each by commit, as `options` says.
 */
async function revertWorld(t: TestContext, label: string, options: WorldOptions = {}) {
  const baseFiles: Record<string, string> = {
    'package.json': JSON.stringify({ name: label, type: 'module', scripts: { build: 'node -e 0', test: 'node -e 0', 'test:browser': 'node -e 0' } }),
    'mainworks.json': policy(options.addsSmokeCase ? [] : ['smoke'], options.plainTestCheck),
    'web/app.ts': 'export const app = 1;\n',
    'src/core.ts': 'export const core = 1;\n',
    'browser-tests/home.spec.ts': '// home.spec.ts\n',
    ...Object.fromEntries(manyTestFiles.map(file => [file, `// ${file}\n`])),
    ...(options.addsSmokeCase ? {} : { 'e2e/cases/smoke.json': smokeCase }),
  };
  const yard = await gateWorld(label, {
    files: baseFiles,
    slots: { t, limit: 4 },
    change: land => land.merge('gy-1', 'src/other.ts', 'export const other = 1;\n', 'GY-1: small', 'Merge GY-1: small'),
  });
  const put = async (file: string, content: string) => { await mkdir(dirname(join(yard.pusher, file)), { recursive: true }); await writeFile(join(yard.pusher, file), content); };
  git(yard.pusher, 'checkout', '-q', '-b', 'gy-2');
  await put('web/app.ts', 'export const app = 2;\n');
  await put('src/core.ts', 'export const core = 2;\n');
  for (const file of manyTestFiles) await put(file, `// ${file} v2\n`);
  if (options.addsTestFile) await put(options.addsTestFile, `// ${options.addsTestFile}\n`);
  if (options.addsSmokeCase) { await put('e2e/cases/smoke.json', smokeCase); await put('mainworks.json', policy(['smoke'], options.plainTestCheck)); }
  git(yard.pusher, 'add', '.');
  git(yard.pusher, 'commit', '-q', '-m', 'GY-2: large change');
  git(yard.pusher, 'checkout', '-q', 'main');
  git(yard.pusher, 'merge', '-q', '--no-ff', '-m', 'Merge GY-2: large change', 'gy-2');
  git(yard.pusher, 'push', '-q', 'origin', 'HEAD:main');
  const tip = git(yard.pusher, 'rev-parse', 'HEAD'), beforeTip = git(yard.pusher, 'rev-parse', `${tip}^1`);
  git(yard.coordinator, 'fetch', '-q', 'origin', 'main');

  const work: Work[] = ['GY-1', 'GY-2'].map(key => workFixture({ key, title: key, criteria: [{ id: 'AC-1', text: 'works', proofs: [`unit:${key.toLowerCase()}`] }], mergeLedger: null }));
  const state = daemonStateSchema.parse({ version: 1, url: 'https://mainworks.example', repository: yard.repository });
  const revertObs: RevertObservation = { items: [], builds: 0, selectorCalls: [], testRuns: [], browserRuns: 0, e2eRuns: [] };
  const gateRuns: GateRun[] = [];
  /** The trial a child belongs to: the gate's own or the revert's. */
  let active: { commit: string; item: Parameters<MergeWriterReads['trial']>[2] } | null = null;

  const run: ChildRun = async (command, args, runOptions) => {
    const uncontained = () => defaultChildRun(command, args, { ...runOptions, wrapper: undefined });
    const own = active, revert = !!own && own.item.key !== gateTrialKey;
    if (command === 'npm' && args[0] === 'run' && args[1] === 'build') {
      if (revert) revertObs.builds++;
      if (own && options.buildPassesOn && !options.buildPassesOn(own.commit, tip, yard.verified, beforeTip)) {
        throw Object.assign(new Error('build failed'), { status: 1, stdout: 'tsc: error TS2304', stderr: '' });
      }
      return '';
    }
    if (command === 'npm' && (args[0] === 'ci' || args[0] === 'install')) return '';
    if (command === 'npm' && args[0] === 'run' && args[1] === 'test:browser') {
      if (revert) revertObs.browserRuns++;
      // The suite's own summary of its one failing spec, as Playwright prints it.
      if (own && options.browserFailsAt?.(own.commit, tip, yard.verified, beforeTip)) {
        throw Object.assign(new Error('browser tests failed'), { status: 1, stdout: `  1) [chromium] › browser-tests/home.spec.ts:3:1 › home answers ──────\n\n    Error: expect(received).toBe(200)\n\n  1 failed\n`, stderr: '' });
      }
      return '';
    }
    if (command === 'node' && args[0] === 'scripts/select.mjs') {
      if (revert) revertObs.selectorCalls.push(args.slice(1));
      // The selector names each test file it is given, and the whole suite whenever a src/ file changed.
      const given = args.slice(1);
      return `${[...new Set([...given.filter(file => /^tests\/[\w./-]+\.test\.ts$/.test(file)), ...(given.some(file => file.startsWith('src/')) ? manyTestFiles : [])])].join('\n')}\n`;
    }
    if (command === 'node' && args.includes('tests/helpers/run-tests.ts')) {
      const from = args.indexOf('--files-from');
      const files = from >= 0 && args[from + 1]
        ? (await readFile(args[from + 1]!, 'utf8')).split('\n').map(line => line.trim()).filter(Boolean)
        : args.slice(args.indexOf('tests/helpers/run-tests.ts') + 1).filter(arg => !arg.startsWith('-'));
      if (revert) revertObs.testRuns.push(files);
      if (own && options.testDiesAt?.(own.commit, tip, yard.verified, beforeTip)) throw Object.assign(new Error('the test run died'), { status: 1, stdout: 'Killed\n', stderr: '' });
      const passes = !own || !options.testPassesOn || options.testPassesOn(own.commit, files, tip, yard.verified, beforeTip);
      if (!passes) {
        const lines = files.map((file, at) => `not ok ${at + 1} - ${file}\n  ---\n  failureType: 'testCodeFailure'\n  error: 'failed'\n  ...\n`).join('');
        throw Object.assign(new Error('tests failed'), { status: 1, stdout: `TAP version 13\n${lines}1..${files.length}\n`, stderr: '' });
      }
      return `TAP version 13\n${files.map((file, at) => `ok ${at + 1} - ${file}`).join('\n')}\n1..${files.length}\n`;
    }
    if (command === 'node' && (args.at(-1) ?? '').endsWith('/run.mjs')) {
      const proofs = own ? e2eProofsOf(own.item) : [];
      if (revert) revertObs.e2eRuns.push(proofs);
      const step = own && options.smokeFailsAt ? options.smokeFailsAt(own.commit, tip, yard.verified, beforeTip) : null;
      const entries = proofs.map(proof => proof !== smoke || !step
        ? { proof, case: proof.slice(4), executed: 1, failed: 0 }
        : { proof, case: proof.slice(4), executed: 1, failed: 1, failingStep: step });
      return `mainworks-verdict:${(runOptions?.input ?? '').trim()} ${JSON.stringify(entries)}\n`;
    }
    return uncontained();
  };

  const trialBase = await temporaryDirectory(`${label}-trial-base`);
  const reads = {
    ...mergeWriterReads(loopConfig({ repository: yard.repository, run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } }), yard.coordinator, run, {
      base: trialBase, record: async () => undefined, now: yard.now,
      environment: { PATH: process.env.PATH!, HOME: process.env.HOME! },
    }),
    gate: { root: yard.coordinator, repository: yard.repository, slots: yard.trialSlots },
    createWork: async () => ({ key: 'GY-99' }),
  };
  const trial = reads.trial;
  reads.trial = async (...args) => {
    const gate = args[2].key === gateTrialKey ? { commit: args[0], proofs: e2eProofsOf(args[2]) } : null;
    if (gate) gateRuns.push(gate);
    else revertObs.items.push({ key: args[2].key, type: args[2].type, boundOnly: args[2].boundOnly, proofs: e2eProofsOf(args[2]) });
    active = { commit: args[0], item: args[2] };
    try { return await trial(...args); } finally { active = null; }
  };
  const record: GateRecord = yard.bootstrap();
  const ports = { ...batchGatePorts(reads as typeof reads & { git: NonNullable<MergeWriterReads['git']> }, work, () => record.verified, state), checkpoint: async () => {} };
  return { yard, trialBase, run, tip, beforeTip, verified: yard.verified, record, ports, revertObs, gateRuns };
}

const chore = (key: string, proofs: readonly string[]) => ({ key, type: 'chore', boundOnly: true, proofs: [...proofs] });
const culprit = (proofs: readonly string[]) => chore('GY-2', proofs);
const sameProofs = (got: readonly string[], want: readonly string[]) => JSON.stringify(got) === JSON.stringify(want);
/** The tree `commit` resolves to in the coordinator's object store, which holds every commit the gate made or fetched. */
const treeOf = (w: Awaited<ReturnType<typeof revertWorld>>, commit: string) => git(w.yard.coordinator, 'rev-parse', `${commit}^{tree}`).trim();
/** The revert is on main, `reverts` first-parent commits past the tip it was trialled on; answers main. */
const landedOn = (w: Awaited<ReturnType<typeof revertWorld>>, outcome: { outcome: string; revertSha?: string }, reverts = 1) => {
  const main = git(w.yard.origin, 'rev-parse', 'main');
  assert.equal(outcome.revertSha, main, 'the revert is pushed onto main');
  assert.equal(git(w.yard.origin, 'rev-parse', `${main}~${reverts}`), w.tip, `${reverts} revert commit(s) on the tip it was trialled on`);
  return main;
};

const homeStep = 'step 1 Home answers: expected 200, got 500', boardStep = 'step 2 Board lists the work: expected 1 item, got 0';

test('integration:gate-revert-trial-runs-failing-check — reverting a large diff that broke e2e:smoke trials only the build and e2e:smoke (no test selection, test run or browser suite), pushes it, and the next batch run verifies the reverted tip in full', { timeout: 120_000 }, async t => {
  // smoke fails only on tip (GY-2's merge); it passes on verified, GY-1 and the revert commit.
  const w = await revertWorld(t, 'revert-smoke-only', { smokeFailsAt: commit => commit === w.tip ? homeStep : null });

  const first = await runGate(w.ports, w.record);
  assert.equal(first.outcome, 'reverted', `the culprit revert lands: ${JSON.stringify(first)}`);
  assert.equal(first.outcome === 'reverted' && first.culprit, 'GY-2', 'the large merge is the culprit');
  assert.equal(first.outcome === 'reverted' && first.knownRed, undefined, 'the revert reports no known red');
  const revertSha = first.outcome === 'reverted' ? landedOn(w, first) : '';
  assert.deepEqual(w.revertObs.selectorCalls, [], `the revert trial never ran test selection for the large diff: ${JSON.stringify(w.revertObs.selectorCalls)}`);
  assert.deepEqual(w.revertObs.testRuns, [], `the revert trial ran no test file of the large diff: ${JSON.stringify(w.revertObs.testRuns)}`);
  assert.equal(w.revertObs.browserRuns, 0, 'the revert trial did not run browser-tests/ for the large diff');
  assert.deepEqual(w.revertObs.e2eRuns, [[smoke]], `the revert trial ran only the failing check e2e:smoke: ${JSON.stringify(w.revertObs.e2eRuns)}`);
  assert.equal(w.revertObs.builds, 1, 'the revert trial ran the build once: nothing runs the check again on the base tip');
  assert.deepEqual(w.revertObs.items, [culprit([smoke])], `the revert is trialled as a chore bound to its failing check alone: ${JSON.stringify(w.revertObs.items)}`);
  assert.equal(w.record.verified, w.verified, 'the reverted tip waits for the next run');

  // The next batch run tests the reverted tip in full — its build and every core case — and verifies it.
  const before = w.gateRuns.length;
  const second = await runGate(w.ports, w.record);
  assert.equal(second.outcome, 'verified', `the next batch run verifies the reverted tip: ${JSON.stringify(second)}`);
  assert.equal(w.record.verified, revertSha, 'main is now verified at the reverted tip');
  const batch = w.gateRuns.slice(before).find(entry => entry.commit === revertSha);
  assert.deepEqual(batch?.proofs, [featureMap, smoke], `the next batch run ran every core case on the reverted tip: ${JSON.stringify(w.gateRuns.slice(before))}`);
  assert.equal(w.revertObs.items.length, 1, 'no second revert');
});

test('integration:gate-revert-trial-runs-failing-check — a revert whose trial still fails the failing check is not pushed: the gate bisects the reverted tip, and with every culprit reverted and the check still failing, holds', { timeout: 120_000 }, async t => {
  // smoke passes on verified and GY-1, and fails everywhere the reverted tree is not the verified one's.
  const w = await revertWorld(t, 'revert-still-fails-smoke', {
    smokeFailsAt: (commit, _tip, verified, beforeTip) => commit === verified || commit === beforeTip ? null : homeStep,
  });

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'held', `a revert still failing the check is never pushed: ${JSON.stringify(outcome)}`);
  assert.match(outcome.outcome === 'held' ? outcome.reason : '', /fails e2e:smoke at a step that passes on \w+ with every culprit reverted/, 'the gate tried every culprit and holds');
  assert.equal(git(w.yard.origin, 'rev-parse', 'main'), w.tip, 'main stays at tip');
  assert.deepEqual(w.revertObs.items.map(entry => entry.key), ['GY-2', 'GY-1'], 'each culprit had its revert trialled');
  assert.ok(w.revertObs.items.every(entry => entry.type === 'chore' && entry.boundOnly && sameProofs(entry.proofs, [smoke])), `each trial ran the failing check alone: ${JSON.stringify(w.revertObs.items)}`);
  assert.deepEqual(w.revertObs.e2eRuns, [[smoke], [smoke]], 'each revert trial ran the failing check');
  assert.equal(w.revertObs.builds, 2, 'each revert trial ran the build');
  assert.deepEqual(w.revertObs.selectorCalls, [], 'no revert trial ran test selection');
  assert.deepEqual(w.revertObs.testRuns, [], 'no revert trial ran a test file');
  assert.equal(w.revertObs.browserRuns, 0, 'no revert trial ran browser-tests/');
  assert.equal(w.record.verified, w.verified, 'nothing is verified');
});

test('integration:gate-revert-trial-runs-failing-check — two culprits for one check: the first revert\'s trial still fails the check, so nothing lands until the gate reverts both and their trial passes', { timeout: 120_000 }, async t => {
  // Both landings break smoke: it fails everywhere but on verified's tree. GY-5583: GY-2 alone touches web/, so it is tried first, unbisected;
  // its revert still fails and the bisect over the batch names GY-1, so GY-2 is dropped until the bisect after GY-1's revert names it.
  const w = await revertWorld(t, 'revert-two-culprits', { smokeFailsAt: commit => treeOf(w, commit) === treeOf(w, w.verified) ? null : homeStep });

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', `both culprits are reverted: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.outcome === 'reverted' && outcome.culprit, 'GY-1, GY-2', 'the outcome names both');
  const main = outcome.outcome === 'reverted' ? landedOn(w, outcome, 2) : '';
  assert.equal(treeOf(w, main), treeOf(w, w.verified), 'main is back at the verified tree');
  assert.deepEqual(git(w.yard.origin, 'log', '--format=%s', `${w.tip}..main`).split('\n'), ['Revert "Merge GY-2: large change"', 'Revert "Merge GY-1: small"'], 'one revert commit per culprit, newest first');
  assert.deepEqual(w.record.reverts?.map(entry => entry.item), ['GY-1', 'GY-2'], 'both are on the record');
  assert.deepEqual(w.revertObs.items.map(entry => entry.key), ['GY-2', 'GY-1', 'GY-2'], 'the web/ guess alone, then the first culprit, then both');
  assert.ok(w.revertObs.items.every(entry => entry.type === 'chore' && entry.boundOnly && sameProofs(entry.proofs, [smoke])), `each trial ran the failing check alone: ${JSON.stringify(w.revertObs.items)}`);
  assert.deepEqual(w.revertObs.e2eRuns, [[smoke], [smoke], [smoke]], 'each revert trial ran the failing check');
  assert.equal(w.revertObs.builds, 3, 'each revert trial ran the build');
  assert.deepEqual(w.revertObs.selectorCalls, [], 'no revert trial ran test selection');
  assert.deepEqual(w.revertObs.testRuns, [], 'no revert trial ran a test file');
  // The next batch run verifies the reverted tip in full.
  const before = w.gateRuns.length;
  assert.equal((await runGate(w.ports, w.record)).outcome, 'verified', 'the next batch run verifies the reverted tip');
  assert.equal(w.record.verified, main, 'main is verified at the reverted tip');
  assert.deepEqual(w.gateRuns.slice(before).find(entry => entry.commit === main)?.proofs, [featureMap, smoke], 'the next batch run ran every core case on it');
});

test('integration:gate-revert-trial-runs-failing-check — with a smoke step the verified commit already fails, a revert that fixes the batch\'s new step lands although the trial still fails at the known step, and one that leaves the new step failing is held', { timeout: 120_000 }, async t => {
  // The verified commit fails smoke's second step (a known red); GY-2's merge breaks the first. A case stops at its first failing step.
  const steps = (commit: string, tip: string) => commit === tip ? homeStep : boardStep;
  const fixed = await revertWorld(t, 'revert-known-step-fixed', { smokeFailsAt: (commit, tip) => steps(commit, tip) });
  const outcome = await runGate(fixed.ports, fixed.record);
  assert.equal(outcome.outcome, 'reverted', `the revert that fixes the new step lands: ${JSON.stringify(outcome)}`);
  assert.equal(fixed.record.lastOutcome?.reason, 'reverted GY-2 for failing e2e:smoke', 'the revert is read as the batch\'s own break being answered');
  const revertSha = outcome.outcome === 'reverted' ? landedOn(fixed, outcome) : '';
  assert.deepEqual(fixed.revertObs.e2eRuns, [[smoke]], 'the revert trial ran smoke, and saw it fail at the known step');
  // The recut batch fails the known step alone and verifies, as before the revert.
  const recut = await runGate(fixed.ports, fixed.record);
  assert.equal(recut.outcome, 'verified', `the recut batch verifies on the known red: ${JSON.stringify(recut)}`);
  assert.equal(fixed.record.verified, revertSha, 'main is verified at the reverted tip');

  // The same batch, but the revert leaves the first step failing: the batch's break stands, so the revert is held.
  const unfixed = await revertWorld(t, 'revert-known-step-unfixed', {
    smokeFailsAt: (commit, tip, verified, beforeTip) => commit === verified || commit === beforeTip ? boardStep : homeStep,
  });
  const held = await runGate(unfixed.ports, unfixed.record);
  assert.equal(held.outcome, 'held', `a revert leaving the new step failing is held: ${JSON.stringify(held)}`);
  assert.equal(git(unfixed.yard.origin, 'rev-parse', 'main'), unfixed.tip, 'nothing is pushed');
});

test('integration:gate-revert-trial-runs-failing-check — reverting a large diff that broke the build runs only the build (no test selection, test run, browser suite or e2e)', { timeout: 120_000 }, async t => {
  const w = await revertWorld(t, 'revert-build-only', { buildPassesOn: (commit, tip) => commit !== tip });

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', `the build-breaking culprit revert lands: ${JSON.stringify(outcome)}`);
  if (outcome.outcome === 'reverted') landedOn(w, outcome);
  assert.deepEqual(w.revertObs.items, [culprit([])], 'a build revert is trialled as a chore bound to nothing but the build');
  assert.equal(w.revertObs.builds, 1, 'the revert trial ran the build');
  assert.deepEqual(w.revertObs.e2eRuns, [], 'a build revert runs no e2e case');
  assert.deepEqual(w.revertObs.selectorCalls, [], 'a build revert runs no test selection');
  assert.deepEqual(w.revertObs.testRuns, [], 'a build revert runs no test file');
  assert.equal(w.revertObs.browserRuns, 0, 'a build revert runs no browser-tests/');
});

test('integration:gate-revert-trial-runs-failing-check — reverting a large diff that broke one test file trials only the build and that test file', { timeout: 120_000 }, async t => {
  const target = manyTestFiles[0]!, check = `test:${target}`;
  const w = await revertWorld(t, 'revert-single-test', {
    // The file fails on tip and passes everywhere else, the revert commit included.
    testPassesOn: (commit, files, tip) => commit !== tip || !files.includes(target),
  });
  // A batch cut before the verdict stopped waiting for test files, adopted after a restart, keeps its test check (as a rerun batch does).
  w.record.inFlight = { tip: w.tip, startedAt: new Date(w.yard.now()).toISOString(), files: ['src/core.ts'], checks: ['build', check], results: {} };

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', `the test-breaking culprit revert lands: ${JSON.stringify(outcome)}`);
  if (outcome.outcome === 'reverted') landedOn(w, outcome);
  assert.deepEqual(w.revertObs.items, [culprit([])], 'a test revert is trialled as a chore bound to nothing but its check');
  assert.equal(w.revertObs.builds, 1, 'the revert trial ran the build');
  assert.deepEqual(w.revertObs.selectorCalls, [], 'the revert trial never ran test selection');
  assert.deepEqual(w.revertObs.testRuns, [[target]], `the revert trial ran only ${target}: ${JSON.stringify(w.revertObs.testRuns)}`);
  assert.equal(w.revertObs.browserRuns, 0, 'the revert trial did not run browser-tests/');
});

test('integration:gate-revert-trial-runs-failing-check — a revert that removes the test file it was for (the culprit added the file) trials the build alone, lands, and the next batch run verifies', { timeout: 120_000 }, async t => {
  const added = 'tests/added.test.ts';
  // The file GY-2 added fails on tip; it exists on no other commit.
  const w = await revertWorld(t, 'revert-removed-test', { addsTestFile: added, testPassesOn: (commit, files) => commit !== w.tip || !files.includes(added) });
  w.record.inFlight = { tip: w.tip, startedAt: new Date(w.yard.now()).toISOString(), files: ['src/core.ts'], checks: ['build', `test:${added}`], results: {} };

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', `the revert of the landing that added the failing file lands: ${JSON.stringify(outcome)}`);
  assert.equal(w.record.lastOutcome?.reason, `reverted GY-2 for failing test:${added}`);
  const revertSha = outcome.outcome === 'reverted' ? landedOn(w, outcome) : '';
  assert.deepEqual(w.revertObs.items, [culprit([])], `a revert that removed its file is trialled as a chore bound to nothing but the build: ${JSON.stringify(w.revertObs.items)}`);
  assert.equal(w.revertObs.builds, 1, 'the revert trial ran the build');
  assert.deepEqual(w.revertObs.testRuns, [], 'the revert trial ran no test file: the one it was for is gone');
  assert.deepEqual(w.revertObs.selectorCalls, [], 'the revert trial never ran test selection');
  assert.equal(git(w.yard.origin, 'ls-tree', '--name-only', 'main', added), '', 'the file is gone from main');

  const before = w.gateRuns.length;
  assert.equal((await runGate(w.ports, w.record)).outcome, 'verified', 'the next batch run verifies the reverted tip');
  assert.equal(w.record.verified, revertSha, 'main is verified at the reverted tip');
  assert.deepEqual(w.gateRuns.slice(before).find(entry => entry.commit === revertSha)?.proofs, [featureMap, smoke], 'the next batch ran every core case on it');
});

test('integration:gate-revert-trial-runs-failing-check — reverting a large diff that broke one browser spec runs only the build and the browser suite, the check that spec belongs to (no test selection, test file or e2e)', { timeout: 120_000 }, async t => {
  const spec = 'browser-tests/home.spec.ts';
  // The suite fails on tip alone: on verified, GY-1 and the revert commit it passes.
  const w = await revertWorld(t, 'revert-browser-spec', { browserFailsAt: commit => commit === w.tip });
  // A batch cut before the verdict stopped waiting for the browser suite, adopted after a restart, keeps its check (as a rerun batch does).
  w.record.inFlight = { tip: w.tip, startedAt: new Date(w.yard.now()).toISOString(), files: ['web/app.ts'], checks: ['build', `test:${spec}`], results: {} };

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', `the culprit revert lands: ${JSON.stringify(outcome)}`);
  assert.equal(w.record.lastOutcome?.reason, `reverted GY-2 for failing test:${spec}`, 'the spec is the check the culprit was reverted for');
  if (outcome.outcome === 'reverted') landedOn(w, outcome);
  assert.deepEqual(w.revertObs.items, [culprit([])], `the revert is trialled as a chore bound to its spec's check alone: ${JSON.stringify(w.revertObs.items)}`);
  assert.equal(w.revertObs.builds, 1, 'the revert trial ran the build');
  assert.equal(w.revertObs.browserRuns, 1, `the revert trial ran the browser suite for the spec: nothing else judged the check it failed (${w.revertObs.browserRuns} runs)`);
  assert.deepEqual(w.revertObs.selectorCalls, [], `the revert trial never ran test selection: ${JSON.stringify(w.revertObs.selectorCalls)}`);
  assert.deepEqual(w.revertObs.testRuns, [], `the revert trial ran no unit test file: ${JSON.stringify(w.revertObs.testRuns)}`);
  assert.deepEqual(w.revertObs.e2eRuns, [], 'the revert trial ran no e2e case');
});

test('integration:gate-revert-trial-runs-failing-check — a bound rerun, as the base reproduction is, keeps to the check that covers its files: a browser spec among them never starts the whole suite', { timeout: 120_000 }, async t => {
  const w = await revertWorld(t, 'rerun-browser-bound');
  const { runMergeTrial } = await import('../src/merge-writer/executor.js');
  const bound = ['browser-tests/home.spec.ts', manyTestFiles[0]!];
  const suite: string[][] = [], testRuns: string[] = [];
  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm' && (args[0] === 'ci' || args[0] === 'install' || (args[0] === 'run' && args[1] === 'build'))) return '';
    if (command === 'npm' && args[0] === 'run' && args[1] === 'test:browser') { suite.push(args); return ''; }
    if (command === 'node' && args[0] === 'scripts/select.mjs') throw new Error('a rerun of given files selects nothing');
    if (command === 'node' && args.includes('tests/helpers/run-tests.ts')) {
      const from = args.indexOf('--files-from');
      const files = (await readFile(args[from + 1]!, 'utf8')).split('\n').map(line => line.trim()).filter(Boolean);
      testRuns.push(...files);
      return `TAP version 13\n${files.map((file, at) => `ok ${at + 1} - ${file}`).join('\n')}\n1..${files.length}\n`;
    }
    return defaultChildRun(command, args, { ...options, wrapper: undefined });
  };
  // The executor's counting rerun: bound to the files it was given, as a base reproduction of an item's proofs is.
  const verdict = await runMergeTrial({ root: w.yard.coordinator, base: w.trialBase, caches: true, mergeSha: w.tip, changedFiles: bound, proofs: [], e2eProofs: [], checkProofs: [],
    reproduce: false, boundOnly: 'tests', proofFiles: [], discoverProofFiles: async () => [], key: 'rerun-proof', run, environment: { PATH: process.env.PATH!, HOME: process.env.HOME! },
    timeoutMs: 60_000, rerun: true, files: bound });
  assert.deepEqual(suite, [], `the rerun never started the browser suite for the spec it was bound to: ${JSON.stringify(suite)}`);
  // The covering selection runs the file its pattern takes; the spec is left to the suite, which a bound rerun does not start.
  assert.deepEqual(testRuns, [manyTestFiles[0]], `the rerun ran the file the covering check selects: ${JSON.stringify(testRuns)}`);
  assert.equal(verdict.build, 'pass', `the rerun reached its verdict: ${JSON.stringify(verdict)}`);
});

test('integration:gate-revert-trial-runs-failing-check — a test check that failed naming no file (a run that died) narrows to nothing, so its revert keeps the diff\'s own checks and is never pushed on the build alone', { timeout: 120_000 }, async t => {
  // The repository's test check is one command; it dies on tip alone.
  const w = await revertWorld(t, 'revert-unnamed-test', { plainTestCheck: true, testDiesAt: commit => commit === w.tip });
  w.record.inFlight = { tip: w.tip, startedAt: new Date(w.yard.now()).toISOString(), files: ['src/core.ts'], checks: ['build', 'test:test'], results: {} };

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', `the culprit revert lands: ${JSON.stringify(outcome)}`);
  assert.equal(w.record.lastOutcome?.reason, 'reverted GY-2 for failing test:test', 'the check names no file');
  if (outcome.outcome === 'reverted') landedOn(w, outcome);
  assert.deepEqual(w.revertObs.items, [{ key: 'GY-2', type: undefined, boundOnly: undefined, proofs: [] }], `nothing narrows the trial: it is the plain pseudo-item: ${JSON.stringify(w.revertObs.items)}`);
  assert.deepEqual(w.revertObs.testRuns, [[]], `the revert trial ran the check itself on the revert commit: ${JSON.stringify(w.revertObs.testRuns)}`);
  assert.equal(w.revertObs.builds, 1, 'the revert trial ran the build');
  assert.deepEqual(w.revertObs.e2eRuns, [], 'the revert trial ran no e2e case');
});

test('integration:gate-revert-trial-runs-failing-check — a revert that removes the case it was for (the culprit added the case) trials the build alone and lands', { timeout: 120_000 }, async t => {
  // smoke, which GY-2 added, fails on tip; the revert removes the case, so there is nothing to run for it.
  const w = await revertWorld(t, 'revert-removed-case', { addsSmokeCase: true, smokeFailsAt: commit => commit === w.tip ? homeStep : null });

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', `the revert of the landing that added the failing case lands: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.outcome === 'reverted' && outcome.culprit, 'GY-2');
  const revertSha = outcome.outcome === 'reverted' ? landedOn(w, outcome) : '';
  assert.deepEqual(w.revertObs.items, [culprit([])], `a revert that removed its case is trialled as a chore bound to nothing but the build: ${JSON.stringify(w.revertObs.items)}`);
  assert.equal(w.revertObs.builds, 1, 'the revert trial ran the build');
  assert.deepEqual(w.revertObs.e2eRuns, [], 'the revert trial ran no e2e case: the one it was for is gone');
  assert.deepEqual(w.revertObs.selectorCalls, [], 'the revert trial never ran test selection');
  assert.equal(git(w.yard.origin, 'ls-tree', '--name-only', 'main', 'e2e/cases/'), '', 'the case is gone from main');

  // The next batch run verifies the reverted tip, whose core checks no longer name the case.
  const before = w.gateRuns.length;
  assert.equal((await runGate(w.ports, w.record)).outcome, 'verified', 'the next batch run verifies the reverted tip');
  assert.equal(w.record.verified, revertSha, 'main is verified at the reverted tip');
  assert.deepEqual(w.gateRuns.slice(before).find(entry => entry.commit === revertSha)?.proofs, [featureMap], 'the next batch run ran the reverted tip\'s core cases');
});
