import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Work } from '../src/model.js';
import { writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { criterionProofs, e2eProofsOf, runMergeTrial, type MergeTrialRun } from '../src/merge-writer/executor.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { gateRecord, gateWorld, iso } from './helpers/gate-world.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4881: every batch gate run timed out past its bound (run 66223118 on 2026-12-05: tests: e2e
// 2015 s, then tests: browser-tests/ 180 s, selection 119 s and the sweep 708 s — 3022 s in a row,
// past 49 minutes), so nothing merged was verified for release. The gate's trial now runs its e2e
// cases lane beside its test checks, so the gate takes about the longer lane. Each lane keeps its own
// step, a lane whose runner dies ends the other and fails the trial, and the verdict and the filings
// are the ones the same lanes gave in a row.

const smoke = 'e2e:smoke', testFile = 'tests/a.test.ts', testCheck = `test:${testFile}`;
/** The name of a trial that is not the gate's: its lanes run one after the other, as every merge trial's do. */
const serialTrial = 'GY-4881-serial';
/** A lane takes its time, or ends at once when the trial stops it — a runner child the trial signals ends. */
const laneTakes = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const end = () => { clearTimeout(timer); signal?.removeEventListener('abort', end); resolve(); };
  const timer = setTimeout(end, ms);
  if (signal?.aborted) end(); else signal?.addEventListener('abort', end, { once: true });
});
/** A runner child that died on a signal, as the child runner reports one the trial killed. */
const killed = (signal: 'SIGTERM' | 'SIGKILL') => Object.assign(new Error(`Command failed: node (killed by ${signal})`), { status: null, signal, stdout: '', stderr: '' });
const browserSpec = 'browser-tests/home.spec.ts', browserCheck = `test:${browserSpec}`;
/** The browser suite's own report of one failing spec, as Playwright prints it. */
const browserFailure = ['Running 12 tests using 4 workers', `  1) [chromium] › ${browserSpec}:10:3 › Home responds`, '',
  '    Error: expect(locator).toHaveText(/Home/)', '    Expected pattern: /Home/', '    Received string:  ""', '', '  1 failed', '  11 passed (2.1s)'].join('\n');
/** What the e2e runner logs beside the other lane: 60 step lines, past the trial's 4000-character log tail. */
const chatter = `${Array.from({ length: 60 }, (_, at) => `[e2e] smoke step ${at + 1}/60: ${'waiting for Home to answer '.repeat(3)}`).join('\n')}\n`;

/** What a lane answers each time it runs inside one trial call; the last answer repeats. The e2e lane answers per case; `crash` is the lane whose runner dies; `chatter` makes the e2e runner log 6 KB of step lines. */
interface Script { e2e?: Record<string, ('pass' | 'fail')[]>; tests?: ('pass' | 'fail')[]; browser?: ('pass' | 'fail')[]; crash?: 'e2e' | 'tests'; chatter?: boolean }
/** How long each lane takes inside one trial call: the e2e runner, the browser check and a test shard. */
interface Lanes { e2e: number; tests: number; browser?: number }
type Span = [started: number, ended: number];
/** When a lane ran inside one trial call; a lane the trial re-ran has two. */
interface LaneSpans { e2e?: Span[]; tests?: Span[] }
/** One trial call as the gate made it. */
interface Call { commit: string; files: string[]; e2e: string[] }
interface World { tip: string; verified: string }

const item = (key: string): Work => workFixture({ key, title: `${key} change`, criteria: [{ id: 'AC-1', text: `${key} works`, proofs: ['unit:works'] }] });

/** The gate's repository: a smoke case over a declared serve, a browser check and a selected test check. */
const files = {
  'package.json': JSON.stringify({ name: 'gate-lanes', type: 'module', scripts: { test: 'node --eval 0' } }),
  'mainworks.json': mergeGateConfigFixture([
    { check: 'browser-tests/', command: 'node scripts/browser.mjs' },
    { check: 'test', command: 'node --import tsx tests/helpers/run-tests.ts', selection: { command: 'node scripts/select.mjs' } },
  ], { top: {
    gate: { core: ['smoke'] },
    e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'node serve.js', url: 'http://127.0.0.1:4391', readySeconds: 10 } },
    featureMap: [{ name: 'Home', url: '/', traps: [] }],
  } }),
  'e2e/cases/smoke.json': JSON.stringify({ id: 'smoke', title: 'Home responds', target: 'any', required: false, steps: [{ kind: 'http', method: 'GET', path: '/', status: 200 }] }),
  [testFile]: 'import { test } from "node:test";\ntest("a", () => {});\n',
};

/** The real trial over the stand-in lanes: the e2e runner and the test sweep each take their lane's time, and answer as `script` says. */
function laneRunner(script: Script, lanes: Lanes, spans: LaneSpans, proofs: readonly string[]): ChildRun {
  const took = { e2e: 0, tests: 0, browser: 0 };
  const answer = (answers: readonly ('pass' | 'fail')[] | undefined, taken: number) => answers?.[Math.min(taken, answers.length - 1)] ?? 'pass';
  return async (command, args, options) => {
    const uncontained = () => defaultChildRun(command, args, { ...options, wrapper: undefined });
    if (command === 'node' && (args.at(-1) ?? '').endsWith('/run.mjs')) {
      const started = Date.now();
      await laneTakes(lanes.e2e, options?.signal);
      (spans.e2e ??= []).push([started, Date.now()]);
      if (options?.signal?.aborted) throw killed('SIGTERM');
      if (script.crash === 'e2e') throw new Error('the e2e runner died');
      return `${script.chatter ? chatter : ''}mainworks-verdict:${(options?.input ?? '').trim()} ${JSON.stringify(proofs.map(proof => {
        const failed = answer(script.e2e?.[proof.slice(4)], took.e2e++) === 'fail';
        return { proof, case: proof.slice(4), executed: 1, failed: failed ? 1 : 0, ...(failed ? { failingStep: 'step 1 GET /: expected 200, got 500' } : {}) };
      }))}\n`;
    }
    if (command === 'node' && args[0] === 'scripts/select.mjs') return `${testFile}\n`;
    if (command === 'node' && args[0] === 'scripts/browser.mjs') {
      const started = Date.now();
      if (lanes.browser) { await laneTakes(lanes.browser, options?.signal); (spans.tests ??= []).push([started, Date.now()]); }
      if (options?.signal?.aborted) throw killed('SIGTERM');
      if (answer(script.browser, took.browser++) === 'fail') throw Object.assign(new Error('Command failed: node scripts/browser.mjs'), { status: 1, stdout: `${browserFailure}\n`, stderr: '' });
      return '';
    }
    if (command === 'node' && args.includes('--files-from')) {
      const started = Date.now();
      await laneTakes(lanes.tests, options?.signal);
      (spans.tests ??= []).push([started, Date.now()]);
      if (options?.signal?.aborted) throw killed('SIGTERM');
      if (script.crash === 'tests') throw killed('SIGKILL');
      const failed = answer(script.tests, took.tests++) === 'fail';
      await writeFile(args[args.indexOf('--durations') + 1]!, `${JSON.stringify({ file: testFile, passed: !failed, durationMs: 1 })}\n`);
      return `ok 1 - ${testFile}\n`;
    }
    return uncontained();
  };
}

/** One gate run over the stand-in lanes, through the loop's own `batchGateStep`: its record on disk, the trial calls it made and what each answered, when each lane ran in each call, and how long it all took. */
async function gateRun(world: Awaited<ReturnType<typeof gateWorld>>, scripts: Script[], lanes: Lanes, options: { key?: string; work?: Work[] } = {}) {
  const calls: Call[] = [], spans: LaneSpans[] = [], runs: MergeTrialRun[] = [];
  const trial: MergeWriterReads['trial'] = async (mergeSha, files, item, baseTip, onStep, _timing, _heads, _share, signal, timeoutMs) => {
    const script = scripts[calls.length] ?? {}, proofs = e2eProofsOf(item);
    calls.push({ commit: mergeSha.slice(0, 7), files: [...files], e2e: proofs });
    spans.push({});
    const run = await runMergeTrial({
      root: world.coordinator, base: join(world.base, 'managed'), mergeSha, changedFiles: files, proofs: criterionProofs(item), e2eProofs: proofs, proofFiles: [],
      key: options.key ?? gateTrialKey, baseTip: baseTip ?? undefined, onStep, signal, timeoutMs: timeoutMs ?? 600_000, run: laneRunner(script, lanes, spans.at(-1)!, proofs), remote: { hosts: [] }, retries: 0, cpu: () => null,
      environment: { PATH: process.env.PATH!, HOME: process.env.HOME! }, secretScan: false,
    });
    runs.push(run);
    return run;
  };
  // A new batch's verdict runs no test file; a batch cut before that change and adopted after a restart keeps its affected tests, the lanes beside its cases.
  const inFlight = { tip: world.tip, startedAt: iso(world.now()), checks: ['build', 'e2e:mainworks-feature-map', smoke, 'affected'] };
  await writeGateRecord(world.file, gateRecord(world.verified, { repository: world.repository, diagnosticsAt: iso(world.now()), inFlight }));
  const cycle = { ...world.cycle(world.reads({ trial })), snapshot: { work: options.work ?? [], now: new Date(world.now()).toISOString() } };
  const started = Date.now();
  const flights = await batchGateStep(cycle as Parameters<typeof batchGateStep>[0]);
  await flights!.gate;
  return { record: world.record(), calls, spans, elapsedMs: Date.now() - started, runs };
}

const call = (commit: string, files: string[], e2e: string[]): Call => ({ commit: commit.slice(0, 7), files, e2e });
/** The batch's trial call: a declared serve makes the feature map a core check beside smoke. */
const batchCall = (world: World, files: string[] = ['f1.ts']) => call(world.tip, files, ['e2e:mainworks-feature-map', smoke]);
/** Whether the sweep of one batch ran while its e2e lane still ran. */
const beside = (spans: LaneSpans | undefined) => !!spans?.e2e?.length && !!spans.tests?.some(tests => tests[0] < spans.e2e![0]![1] && spans.e2e![0]![0] < tests[1]);
/** The record without what the wall clock wrote: its last write and the bootstrap's verified time. */
const settled = (record: GateRecord) => ({ ...record, at: undefined, verifiedAt: undefined });

test('integration:batch-gate-reaches-verdict — a gate run whose e2e lane and test-sweep lane each take 3 s reaches its verdict under 5 s with the lanes beside each other, and records what the same lanes in a row record', { timeout: 60_000 }, async () => {
  const world = await gateWorld('gate-lanes-beside', { files });
  const lanes = { e2e: 3000, tests: 3000 };
  const besideRun = await gateRun(world, [], lanes);
  assert.equal(besideRun.record.verified, world.tip, 'the batch is verified');
  assert.equal(besideRun.record.lastOutcome?.outcome, 'verified');
  assert.deepEqual(besideRun.calls, [batchCall(world)], 'one trial runs the batch, carrying the e2e cases and the changed files');
  assert.ok(beside(besideRun.spans[0]), `the lanes run beside each other: e2e ${JSON.stringify(besideRun.spans[0]?.e2e)}, sweep ${JSON.stringify(besideRun.spans[0]?.tests)}`);
  assert.ok(besideRun.elapsedMs < 5000, `the gate run finished in ${besideRun.elapsedMs} ms; two lanes of 3 s in a row take past 6000 ms`);

  const inRow = await gateRun(world, [], lanes, { key: serialTrial });
  assert.ok(inRow.elapsedMs >= 6000, `the same lanes one after the other take ${inRow.elapsedMs} ms`);
  assert.equal(beside(inRow.spans[0]), false, `in a row the sweep starts once the e2e lane ended: e2e ${JSON.stringify(inRow.spans[0]?.e2e)}, sweep ${JSON.stringify(inRow.spans[0]?.tests)}`);
  assert.deepEqual(inRow.calls, besideRun.calls);
  assert.deepEqual(settled(besideRun.record), settled(inRow.record), 'the verdict and the record are the ones the lanes in a row give');
});

interface Scenario {
  name: string;
  land?: NonNullable<Parameters<typeof gateWorld>[1]>['change'];
  work?: Work[];
  /** What each trial call's lanes answer. */
  scripts: Script[];
  /** How long each lane takes; a check's lanes each take 250 ms. */
  lanes?: Lanes;
  calls: (world: World) => Call[];
  check: (record: GateRecord, world: World, calls: Call[], elapsedMs: number, runs: MergeTrialRun[]) => void;
}

test('integration:batch-gate-reaches-verdict — a passing, a failing, a known-red and a flaking check in either lane, the browser suite failing, a lane whose runner dies, and a revert, verify, hold, fail and file exactly as the same lanes in a row do', { timeout: 240_000 }, async () => {
  const lanes = { e2e: 250, tests: 250 };
  const fail: ('pass' | 'fail')[] = ['fail', 'fail'], flake: ('pass' | 'fail')[] = ['fail', 'pass'];
  /** The gate's re-run of `e2e` and `files` on the batch, then its probe of them on the verified commit. */
  const retest = (world: World, e2e: string[], files: string[]) => [call(world.tip, files, e2e), call(world.verified, files, e2e)];
  const scenarios: Scenario[] = [
    {
      name: 'a passing batch verifies and files nothing', scripts: [{}],
      calls: world => [batchCall(world)],
      check: (record, world) => {
        assert.equal(record.verified, world.tip);
        assert.equal(record.lastOutcome?.outcome, 'verified');
        assert.deepEqual(record.flakes ?? [], []);
        assert.deepEqual(record.filed ?? {}, {});
      },
    },
    {
      name: 'a test file failing on the batch and on the verified commit is a known red', scripts: [{ tests: fail }, { tests: fail }, { tests: fail }],
      calls: world => [batchCall(world), ...retest(world, [], [testFile])],
      check: (record, world) => {
        assert.equal(record.lastOutcome?.outcome, 'verified', 'a known red exempts the batch');
        assert.equal(record.verified, world.tip);
        assert.ok('known-red:test:tests/a.test.ts' in (record.filed ?? {}), `the known red is filed once: ${JSON.stringify(record.filed)}`);
        assert.deepEqual(record.sweeps?.at(-1)?.failed, [], 'a known red is no failure of the batch');
      },
    },
    {
      name: 'a test file that fails and passes on the trial\'s own re-run is noted as a flake', scripts: [{ tests: flake }],
      calls: world => [batchCall(world)],
      check: (record, world) => {
        assert.equal(record.lastOutcome?.outcome, 'verified');
        assert.equal(record.verified, world.tip);
        assert.deepEqual(record.flakes?.map(entry => [entry.file, entry.tip]), [[testFile, world.tip]], 'the flake is on the record');
        assert.deepEqual(record.filed ?? {}, {}, 'the trial\'s own re-run files nothing');
      },
    },
    {
      name: 'a test file that fails the batch and passes the gate\'s re-run is filed as flaky', scripts: [{ tests: fail }, { tests: ['pass'] }],
      calls: world => [batchCall(world), call(world.tip, [testFile], [])],
      check: (record, world) => {
        assert.equal(record.lastOutcome?.outcome, 'verified');
        assert.equal(record.verified, world.tip);
        assert.ok('flake:test:tests/a.test.ts' in (record.filed ?? {}), `the flake is filed once: ${JSON.stringify(record.filed)}`);
        assert.deepEqual(record.flakes?.map(entry => [entry.file, entry.tip]), [[testFile, world.tip]]);
      },
    },
    {
      name: 'smoke failing the same step on the batch and on the verified commit is a known red', scripts: [{ e2e: { smoke: fail } }, { e2e: { smoke: fail } }, { e2e: { smoke: fail } }],
      calls: world => [batchCall(world), ...retest(world, [smoke], [])],
      check: (record, world) => {
        assert.equal(record.lastOutcome?.outcome, 'verified');
        assert.equal(record.verified, world.tip);
        assert.ok('known-red:e2e:smoke' in (record.filed ?? {}), `the known red is filed once: ${JSON.stringify(record.filed)}`);
      },
    },
    {
      name: 'smoke failing the batch at a step the verified commit passes holds the gate', scripts: [{ e2e: { smoke: fail } }, { e2e: { smoke: fail } }, { e2e: { smoke: ['pass'] } }],
      calls: world => [batchCall(world), ...retest(world, [smoke], [])],
      check: (record, world) => {
        assert.equal(record.verified, world.verified, 'the batch is not verified');
        assert.equal(record.lastOutcome?.outcome, 'held');
        assert.match(record.held?.reason ?? '', /fails e2e:smoke and no merged item in the batch is left to revert/);
      },
    },
    {
      name: 'a test file failing the batch and its merge, not the verified commit, reverts the merge',
      land: land => land.merge('item-1', 'src/f1.ts', 'ok\n', 'change 1', 'Merge GY-1: change 1'), work: [item('GY-1')],
      scripts: [{ tests: fail }, { tests: fail }, { tests: ['pass'] }, { tests: ['pass'] }],
      calls: world => [batchCall(world, ['src/f1.ts']), ...retest(world, [], [testFile]), call('', [testFile], [])],
      check: (record, world, calls) => {
        assert.equal(record.lastOutcome?.outcome, 'reverted');
        assert.equal(record.lastOutcome?.reason, `reverted GY-1 for failing ${testCheck}`);
        assert.deepEqual(record.merges.map(merge => [merge.sha, merge.item, merge.reverted]), [[world.tip, 'GY-1', true]]);
        assert.deepEqual(record.reverts?.map(revert => revert.item), ['GY-1']);
        assert.deepEqual(record.sweeps?.at(-1)?.failed, [testFile], 'the sweep names the file that failed the batch');
        assert.equal(record.verified, world.verified, 'the reverted tip waits for the next run');
        assert.ok(calls[3] && calls[3].commit !== world.tip.slice(0, 7) && calls[3].commit !== world.verified.slice(0, 7), `the revert commit is trialled before its push: ${JSON.stringify(calls[3])}`);
      },
    },
    {
      name: 'the browser suite failing beside an e2e lane that logs past the log tail keeps its own output, and is filed flaky once its re-run passes',
      scripts: [{ browser: ['fail'], chatter: true }, { browser: ['pass'] }], lanes: { e2e: 150, tests: 250, browser: 400 },
      calls: world => [batchCall(world), call(world.tip, [browserSpec], [])],
      check: (record, world, _calls, _elapsedMs, runs) => {
        assert.equal(record.lastOutcome?.outcome, 'verified');
        assert.equal(record.verified, world.tip);
        assert.ok(`flake:${browserCheck}` in (record.filed ?? {}), `the flake is filed once: ${JSON.stringify(record.filed)}`);
        assert.deepEqual(record.flakes?.map(entry => [entry.file, entry.tip]), [[browserSpec, world.tip]]);
        assert.deepEqual(runs[0]?.tests.failed, [browserSpec], 'the batch\'s verdict names the failing spec');
        assert.match(runs[0]?.failingCase ?? '', /browser-tests\/home\.spec\.ts:10 › Home responds/);
        assert.deepEqual(runs[0]?.e2e?.map(entry => [entry.proof, entry.failed]), [['e2e:mainworks-feature-map', 0], [smoke, 0]], 'the e2e lane beside it passed');
        assert.match(runs[0]?.logTail ?? '', /^\$ node scripts\/browser\.mjs\n/, `the verdict's tail is the failing check's own output:\n${runs[0]?.logTail}`);
        assert.match(runs[0]?.logTail ?? '', /Error: expect\(locator\)\.toHaveText\(\/Home\/\)/);
        assert.doesNotMatch(runs[0]?.logTail ?? '', /\[e2e\] smoke step/, 'nothing of the lane beside it is in the failing check\'s output');
      },
    },
    {
      name: 'the sweep\'s runner dying ends the e2e lane beside it, and the gate fails as it does with the lanes in a row',
      scripts: [{ crash: 'tests' }], lanes: { e2e: 3000, tests: 150 },
      calls: world => [batchCall(world)],
      check: (record, world, _calls, elapsedMs) => {
        assert.equal(record.lastOutcome?.outcome, 'error');
        assert.match(record.lastOutcome?.reason ?? '', /tests runner exited \(signal SIGKILL\) naming no failing test/);
        assert.equal(record.verified, world.verified, 'the batch is not verified');
        assert.equal(record.inFlight, null);
        assert.ok(elapsedMs < 2500, `the e2e lane ended with the sweep: the gate run finished in ${elapsedMs} ms, and that lane alone takes 3000 ms`);
      },
    },
    {
      name: 'the e2e runner dying ends the sweep beside it, and the gate fails as it does with the lanes in a row',
      scripts: [{ crash: 'e2e' }], lanes: { e2e: 150, tests: 3000 },
      calls: world => [batchCall(world)],
      check: (record, world, _calls, elapsedMs) => {
        assert.equal(record.lastOutcome?.outcome, 'error');
        assert.match(record.lastOutcome?.reason ?? '', /tests runner exited \(status unknown\) naming no failing test/);
        assert.equal(record.verified, world.verified, 'the batch is not verified');
        assert.equal(record.inFlight, null);
        assert.ok(elapsedMs < 2500, `the sweep ended with the e2e lane: the gate run finished in ${elapsedMs} ms, and the sweep alone takes 3000 ms`);
      },
    },
  ];
  for (const scenario of scenarios) {
    const world = await gateWorld(`gate-lanes-${scenario.name.replace(/\W+/g, '-').slice(0, 60)}`, { files, ...(scenario.land ? { change: scenario.land } : {}) });
    // The revert commit's sha is each run's own: normalize any commit other than tip or verified.
    const shape = (calls: Call[]) => calls.map(entry => entry.commit !== world.tip.slice(0, 7) && entry.commit !== world.verified.slice(0, 7) ? { ...entry, commit: '' } : entry);
    const besideRun = await gateRun(world, scenario.scripts, scenario.lanes ?? lanes, { work: scenario.work });
    scenario.check(besideRun.record, world, besideRun.calls, besideRun.elapsedMs, besideRun.runs);
    assert.ok(beside(besideRun.spans[0]), `${scenario.name}: the batch's lanes ran beside each other`);
    assert.deepEqual(shape(besideRun.calls), scenario.calls(world), `${scenario.name}: the gate trialed the commits it trialed`);

    const inRow = await gateRun(world, scenario.scripts, scenario.lanes ?? lanes, { key: serialTrial, work: scenario.work });
    assert.deepEqual(shape(inRow.calls), shape(besideRun.calls), `${scenario.name}: the lanes in a row trial the same commits`);
    assert.deepEqual(settled(besideRun.record), settled(inRow.record), `${scenario.name}: the record is the one the lanes in a row give`);
  }
});
