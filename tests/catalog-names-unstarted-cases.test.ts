// GY-5870: the daily diagnostics filed e2e-catalog three times as "timed out during its tests after 2701s". A sweep's part whose
// trial timed out became that one failing check, and every part no slot started by the deadline was dropped: neither named a case,
// so the Lead could not tell which to repair. A part the sweep never started, or whose trial ended with no verdict, now names each
// of its cases as never ran with the part's context; the existing inconclusive path (GY-5808, GY-5853) files nothing for them, and
// the rerun or a later sweep runs them. A part that ran to its verdict keeps it, so only a genuine defect is filed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapGate, gateLimitMs, gateSummary, runDiagnostics } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/batch-gate-ports.js';
import { neverRanStep, type TrialE2eCase } from '../src/merge-writer/e2e-trial.js';
import { HostDroppedError, remoteRunTimeoutError, type HostReading } from '../src/merge-writer/remote-shards.js';
import { TrialTimeoutError } from '../src/merge-writer/trial-log.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { slotsDirectoryVariable, tryTakeIdleHostTrialSlot, writeMachines } from '../src/master/verification-slots.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const own = 'e2e:catalog-names-unstarted-cases';
const build = 'gy-compute@build-a', repository = 'owner/project', verified = 'b'.repeat(40), since = 'a'.repeat(40);
const timedOut = `The trial timed out during its tests after ${Math.round(gateLimitMs / 1000)}s`;
const deadlinePassed = 'the sweep reached its deadline before any slot started its part';
const handedBack = `${build} handed its part back and no slot restarted it before the sweep's deadline`;
/** Eight roaming cases of equal weight deal into three parts; a-fails sorts first, so it is in the part the held slot starts. */
const eight = ['a-fails', ...Array.from({ length: 7 }, (_, index) => `case-${index + 1}`)];
/** Four roaming cases of equal weight deal into two parts of two. */
const four = ['a-fails', 'b-unstarted', 'c-passes', 'd-unstarted'];
const firstPart = ['e2e:a-fails', 'e2e:c-passes'], secondPart = ['e2e:b-unstarted', 'e2e:d-unstarted'];
const passed = (proof: string): TrialE2eCase => ({ proof, case: proof.slice(4), executed: 1, failed: 0 });
const failed = (proof: string): TrialE2eCase => ({ proof, case: proof.slice(4), executed: 1, failed: 1, failingStep: `step 1 check ${proof.slice(4)}: assert.equal(1, 2)` });
const neverRan = (proof: string): TrialE2eCase => ({ proof, case: proof.slice(4), executed: 0, failed: 1, failingStep: neverRanStep() });
const runOf = (e2e: readonly TrialE2eCase[]) => mergeTrialRunFixture({ e2e } as unknown as MergeTrialRun);
/** A trial's result: `verdicts` by case, a pass for any case it names none. */
const results = (verdicts: Record<string, (proof: string) => TrialE2eCase>) => async (proofs: readonly string[]) => runOf(proofs.map(proof => verdicts[proof]?.(proof) ?? passed(proof)));
/** The catalog cases a sweep's result passed; the suite's own `build` pass beside them is not a case. */
const casesPassed = (result: { passed?: readonly string[] }) => (result.passed ?? []).filter(check => check.startsWith('e2e:'));
/** The cases a run's record says passed on their re-run. */
const passedOnRerun = (saved: { passedOnRerun?: string }) => (saved.passedOnRerun ?? '').replace(/ passed on re-run at .*$/, '').split(', ').filter(Boolean);
/** The cases a run's record names as never ran for `why`, each once; anything else in the line fails. */
const neverRanOf = (saved: { neverRan?: string }, why: string): string[] => {
  const line = saved.neverRan ?? '';
  assert.ok(line.endsWith(` never ran: ${why}`), `the record names why: ${line}`);
  const named = line.slice(0, -` never ran: ${why}`.length).split(', ');
  assert.equal(new Set(named).size, named.length, 'each case once');
  return named;
};

/** A loop whose slots live in `slots`, a 12-core Lead and a build machine of `cores` cores (none when 0), with the catalog `cases`, each about 100 s so three fill one five-minute part; `localOnly` cases name bwrap, so only this machine or the held slot's whole trial runs them. */
async function world(label: string, cases: readonly string[], cores: number, options: { localOnly?: readonly string[] } = {}) {
  const root = await temporaryDirectory(label), slots = await temporaryDirectory('slots', root);
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 }, ...(cores ? [{ name: build, away: false, cores, busy: 0, celsius: 40 }] : [])]);
  const saved = { slots: process.env[slotsDirectoryVariable], poll: process.env.MAINWORKS_VERIFICATION_POLL_MS };
  process.env[slotsDirectoryVariable] = slots; process.env.MAINWORKS_VERIFICATION_POLL_MS = '10';
  const restore = () => {
    for (const [name, value] of [[slotsDirectoryVariable, saved.slots], ['MAINWORKS_VERIFICATION_POLL_MS', saved.poll]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  };
  let now = Date.parse('2026-12-13T10:00:00Z');
  const hooks = {
    remote: (async (_part: number, cases: readonly string[]) => cases.map(passed)) as (part: number, cases: readonly string[], signal?: AbortSignal) => Promise<TrialE2eCase[]>,
    trial: (async (proofs: readonly string[]) => runOf(proofs.map(passed))) as (proofs: readonly string[], item: { trialHost?: string; rerun?: boolean }) => MergeTrialRun | Promise<MergeTrialRun>,
  };
  const parts: { part: number; cases: readonly string[] }[] = [], here: { host?: string; proofs: readonly string[] }[] = [], filed: { key: string; title: string; description: string }[] = [];
  const reading: HostReading = { name: build, cores, busy: 0, steal: 0, celsius: null, limit: 90, away: false };
  const reads = mergeWriterReadsFixture({
    now: () => now, fetch: async () => verified,
    git: async args => {
      if (args[0] === 'ls-tree') return cases.map(id => `${args.includes('-r') ? 'e2e/cases/' : ''}${id}.json`).join('\n');
      const path = args[0] === 'show' ? args[1]!.slice(args[1]!.indexOf(':') + 1) : '';
      if (path === 'tests/helpers/timing-baseline.json') return JSON.stringify({ files: { 'tests/slow.test.ts': 100_000 } });
      if (path.startsWith('e2e/cases/')) return JSON.stringify({ id: path.slice(10, -5), steps: [{ kind: 'command', name: 'runs', run: options.localOnly?.includes(path.slice(10, -5)) ? 'bwrap --ro-bind / / node tests/slow.test.ts' : 'node tests/slow.test.ts' }] });
      if (path === 'tests/slow.test.ts') return 'export const ok = true;\n';
      return '';
    },
    trial: async (_commit, files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (!proofs.length) return mergeTrialRunFixture({ tests: { passed: 1, failed: [], files: files.length } });
      here.push({ ...(item.trialHost ? { host: item.trialHost } : {}), proofs });
      return hooks.trial(proofs, item);
    },
    createWork: async (input, key) => { filed.push({ key, title: input.title, description: input.description }); return { key: `GY-${filed.length}` }; },
    gate: {
      root, repository,
      catalogHosts: async () => ({ hosts: cores ? [reading] : [], close: async () => {},
        run: async (host: string, part: number, group: readonly string[], signal?: AbortSignal) => { assert.equal(host, build); parts.push({ part, cases: [...group] }); return hooks.remote(part, group, signal); } }),
    },
  });
  const ports = () => batchGatePorts({ ...reads, git: reads.git! }, []);
  return { slots, parts, here, filed, hooks, restore, cases: cases.map(id => `e2e:${id}`), ports,
    record: () => ({ ...bootstrapGate(repository, verified), diagnosticsAt: '2026-12-12T10:00:00.000Z' }),
    advance: (ms: number) => { now += ms; } };
}

test(`${own} — every part the held slot never started by the deadline is named as never ran, each case once, while the part that ran keeps its verdicts and only the genuine defect is filed`, { timeout: 60_000 }, async () => {
  const line = await world('unstarted-held', eight, 6);
  try {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    line.hooks.remote = async (_part, cases) => {
      // The first part runs past the sweep's deadline; the other two then never start.
      await blocked;
      return cases.map(proof => proof === 'e2e:a-fails' ? failed(proof) : passed(proof));
    };
    // On the rerun a-fails fails again and every case that never started passes.
    line.hooks.trial = results({ 'e2e:a-fails': failed });
    const record = line.record(), run = runDiagnostics(line.ports(), record);
    await until(() => line.parts.length === 1, 'the held slot starts the first part');
    line.advance(gateLimitMs + 1);
    release();
    assert.deepEqual(await run, ['e2e:a-fails'], 'only the case that failed again is a failure');

    const ran = line.parts[0]!.cases;
    assert.ok(ran.includes('e2e:a-fails') && ran.length === 3, `the first part holds the failing case: ${ran.join(', ')}`);
    const unstarted = line.cases.filter(proof => !ran.includes(proof));
    assert.equal(line.parts.length, 1, 'no further part started');
    assert.deepEqual(line.filed.map(item => item.key), ['diagnostic:e2e:a-fails'], 'one item: the genuine defect, no e2e-catalog');
    assert.match(line.filed[0]!.description, /e2e:a-fails: step 1 check a-fails: assert\.equal\(1, 2\)/, 'filed at its own assertion');
    assert.deepEqual(Object.keys(record.diagnosticFailures ?? {}), ['e2e:a-fails'], 'no diagnostic failure for a case that never ran');
    assert.deepEqual(record.flakes ?? [], [], 'a case that never ran is not a flake');
    assert.deepEqual(record.journeysRed ?? [], [{ check: 'e2e:a-fails', commit: verified }], 'only the genuine failure wakes the Lead');

    const saved = record.diagnosticsRun!;
    assert.equal(saved.outcome, 'failed');
    assert.equal(saved.reason, '1 failing: e2e:a-fails');
    assert.deepEqual(neverRanOf(saved, deadlinePassed).sort(), unstarted, 'the saved run names every unstarted case once with why');
    assert.deepEqual(passedOnRerun(saved).sort(), unstarted, 'the rerun ran them, and the record says so');
    assert.deepEqual(saved.shards?.map(shard => [shard.host, shard.cases]), [[build, 3], ['none', 5]], 'the part that ran and the parts no host took are both on record');
    assert.equal(gateSummary(record)!.diagnostics!.neverRan, saved.neverRan, 'master status shows it');
  } finally { line.restore(); }
});

test(`${own} — a part an extra slot handed back that no slot restarted by the deadline is named as never ran`, { timeout: 60_000 }, async () => {
  const line = await world('unstarted-extra', four, 12);
  try {
    let release!: () => void, aborted = 0;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    line.hooks.remote = async (part, cases, signal) => {
      if (part === 1) { await blocked; return [failed('e2e:a-fails'), passed('e2e:c-passes')]; }
      // The extra slot's part runs until the slot yields.
      await new Promise<never>((_resolve, reject) => { signal!.addEventListener('abort', () => { aborted++; reject(signal!.reason); }, { once: true }); });
      return cases.map(passed);
    };
    line.hooks.trial = results({ 'e2e:a-fails': failed, 'e2e:b-unstarted': neverRan, 'e2e:d-unstarted': neverRan });
    const record = line.record(), run = runDiagnostics(line.ports(), record);
    await until(() => line.parts.length === 2, 'the held slot and an extra slot each start a part');
    // A Builder check that finds no slot waits, as a real one does: that makes the extra slot yield its part.
    assert.equal(await tryTakeIdleHostTrialSlot(line.slots, 'builder trial check GY-9', repository), null);
    await until(() => aborted === 1, 'the extra slot handed its part back', 10_000);
    line.advance(gateLimitMs + 1);
    release();
    assert.deepEqual(await run, ['e2e:a-fails']);
    assert.deepEqual(line.parts.map(part => [part.part, part.cases]), [[1, firstPart], [2, secondPart]], 'the handed-back part never started again');
    assert.deepEqual(line.filed.map(item => item.key), ['diagnostic:e2e:a-fails']);
    assert.deepEqual(neverRanOf(record.diagnosticsRun!, handedBack).sort(), secondPart, 'named with the machine whose slot handed the part back');
    assert.deepEqual(record.diagnosticsRun!.shards?.map(shard => [shard.host, shard.cases]), [[build, 2], ['none', 2]], 'the part that ran and the part no host restarted are both on record');
    assert.deepEqual(record.flakes ?? [], []);
    assert.equal(record.diagnosticsRun!.passedOnRerun, undefined, 'a rerun that never started them passes none');
  } finally { line.restore(); }
});

test(`${own} — the remaining Lead-only cases whose whole trial on the held build machine timed out are named as never ran with that host, never as a failing e2e-catalog`, { timeout: 60_000 }, async () => {
  const rest = ['e2e:needs-bwrap-1', 'e2e:needs-bwrap-2'];
  const line = await world('rest-timed-out', ['a-fails', 'b-passes', 'needs-bwrap-1', 'needs-bwrap-2'], 6, { localOnly: ['needs-bwrap-1', 'needs-bwrap-2'] });
  try {
    line.hooks.remote = async () => [failed('e2e:a-fails'), passed('e2e:b-passes')];
    line.hooks.trial = async (proofs, item) => {
      if (item.trialHost && !item.rerun) throw new TrialTimeoutError('tests', gateLimitMs, 'the part ran out of its time');
      return results({ 'e2e:a-fails': failed, 'e2e:needs-bwrap-2': neverRan })(proofs);
    };
    const result = await line.ports().diagnose(verified);
    assert.deepEqual(line.here, [{ host: build, proofs: rest }], 'the Lead-only cases ran as one whole trial on the held slot');
    assert.deepEqual(result.failed, ['e2e:a-fails', ...rest], 'no e2e-catalog: the part\'s own cases, each once');
    assert.deepEqual(casesPassed(result), ['e2e:b-passes'], 'the part that ran keeps its verdict');
    assert.equal(result.details?.['e2e:a-fails'], 'step 1 check a-fails: assert.equal(1, 2)', 'the genuine failure keeps its assertion');
    for (const proof of rest) assert.equal(result.details?.[proof], `the case never ran: its part on ${build}: ${timedOut}`, 'the timeout stays the part\'s context on its host');
    assert.deepEqual(result.shards?.map(shard => [shard.host, shard.cases]), [[build, 2], [build, 2]], 'both parts are on record with their host');

    const record = line.record();
    assert.deepEqual(await runDiagnostics(line.ports(), record), ['e2e:a-fails'], 'only the genuine defect is a failure after the rerun');
    assert.deepEqual(line.filed.map(item => item.key), ['diagnostic:e2e:a-fails'], 'no item for a part that timed out');
    assert.deepEqual(neverRanOf(record.diagnosticsRun!, `its part on ${build}: ${timedOut}`).sort(), rest);
    assert.deepEqual(record.flakes ?? [], []);
  } finally { line.restore(); }
});

test(`${own} — cases left to this machine's lane, by a dropped build machine or by no build machine at all, whose trial timed out are named as never ran with this machine and file nothing`, { timeout: 60_000 }, async () => {
  for (const [label, cores] of [['rest-local-after-drop', 6], ['rest-local-no-machine', 0]] as const) {
    const line = await world(label, four, cores);
    try {
      line.hooks.remote = async () => { throw new HostDroppedError(build, 'connection closed'); };
      line.hooks.trial = async (proofs, item) => {
        if (item.rerun) return runOf(proofs.map(passed));
        throw new TrialTimeoutError('tests', gateLimitMs, 'the lane ran out of its time');
      };
      const result = await line.ports().diagnose(verified);
      assert.deepEqual(line.here, [{ proofs: line.cases }], 'every case ran in this machine\'s lane, once');
      assert.deepEqual(result.failed, line.cases, 'no e2e-catalog: each case once');
      assert.deepEqual(casesPassed(result), [], 'nothing that never ran is a pass');
      for (const proof of line.cases) assert.equal(result.details?.[proof], `the case never ran: its part on this machine: ${timedOut}`);
      assert.deepEqual(result.shards?.map(shard => [shard.host, shard.cases]), [['local', 4]], 'the lane is on record with its host');

      const record = line.record();
      assert.deepEqual(await runDiagnostics(line.ports(), record), [], 'nothing is a failure after a rerun that passed');
      assert.deepEqual(line.filed, [], 'nothing is filed for a lane that timed out');
      assert.deepEqual(record.diagnosticFailures, {});
      assert.deepEqual(record.flakes ?? [], [], 'a case that passed only on its rerun after never running is no flake');
      assert.equal(record.diagnosticsRun!.outcome, 'passed');
      assert.deepEqual(neverRanOf(record.diagnosticsRun!, `its part on this machine: ${timedOut}`).sort(), line.cases);
      assert.equal(record.diagnosticsRun!.passedOnRerun, `${line.cases.join(', ')} passed on re-run at ${verified}`);
    } finally { line.restore(); }
  }
});

test(`${own} — a part whose remote run timed out is named as never ran with its part and host`, { timeout: 60_000 }, async () => {
  const line = await world('part-timed-out', four, 6);
  try {
    line.hooks.remote = async part => {
      if (part === 1) throw remoteRunTimeoutError('shard', 2_700_000, { stderr: 'cases still running at the deadline' });
      return secondPart.map(passed);
    };
    const result = await line.ports().diagnose(verified);
    assert.deepEqual(result.failed, firstPart, 'the timed-out part\'s cases, each once, and no e2e-catalog');
    assert.deepEqual(casesPassed(result), secondPart, 'the part that ran keeps its verdict');
    const why = `part 1 on ${build}: remote shard timed out after 2700000 ms: cases still running at the deadline`;
    for (const proof of firstPart) assert.equal(result.details?.[proof], `the case never ran: ${why}`);
    assert.deepEqual(result.shards?.map(shard => [shard.host, shard.cases]), [[build, 2], [build, 2]]);
    const record = line.record();
    assert.deepEqual(await runDiagnostics(line.ports(), record), []);
    assert.deepEqual(line.filed, [], 'no item for a part that timed out');
    assert.deepEqual(neverRanOf(record.diagnosticsRun!, why).sort(), firstPart);
  } finally { line.restore(); }
});

test(`${own} — a part that ended for any other reason still fails the catalog naming it`, { timeout: 60_000 }, async () => {
  // A remote part that cannot resolve a module is the catalog's own failure (GY-5140).
  const remote = await world('part-unresolved', four, 6);
  try {
    remote.hooks.remote = async part => { if (part === 1) throw new Error("Cannot find package 'not-installed-loader'"); return secondPart.map(passed); };
    const result = await remote.ports().diagnose(verified);
    assert.deepEqual(result.failed, ['e2e-catalog']);
    assert.equal(result.details?.['e2e-catalog'], `part 1 on ${build}: Cannot find package 'not-installed-loader'`);
    assert.deepEqual(casesPassed(result), secondPart);
  } finally { remote.restore(); }

  // A part's whole trial that crashed, or timed out before its tests, is the catalog's own failure too (GY-3779).
  for (const [label, error, detail] of [
    ['part-crashed', new Error('the checkout could not be prepared'), 'the checkout could not be prepared'],
    ['part-build-timeout', new TrialTimeoutError('build', gateLimitMs, 'the build ran out of its time'), `The trial timed out during its build after ${Math.round(gateLimitMs / 1000)}s`],
  ] as const) {
    const line = await world(label, ['needs-bwrap-1', 'needs-bwrap-2'], 6, { localOnly: ['needs-bwrap-1', 'needs-bwrap-2'] });
    try {
      line.hooks.trial = async (_proofs, item) => { if (!item.rerun) throw error; return runOf([]); };
      const result = await line.ports().diagnose(verified);
      assert.deepEqual(line.here, [{ host: build, proofs: line.cases }], 'the whole trial ran on the held slot');
      assert.deepEqual(result.failed, ['e2e-catalog']);
      assert.equal(result.details?.['e2e-catalog'], detail);
      assert.deepEqual(casesPassed(result), []);
    } finally { line.restore(); }
  }
});

test(`${own} — a superseded sweep still starts nothing more and names nothing never ran`, { timeout: 60_000 }, async () => {
  const line = await world('superseded', eight, 6);
  const stop = new AbortController();
  try {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    line.hooks.remote = async (_part, cases) => { await blocked; return cases.map(passed); };
    const run = line.ports().diagnose(verified, since, stop.signal);
    await until(() => line.parts.length === 1, 'the held slot starts the first part');
    stop.abort();
    release();
    const result = await run;
    assert.equal(line.parts.length, 1, 'no part starts after the sweep is superseded');
    assert.deepEqual(line.here, [], 'nothing runs on the held slot or here');
    assert.deepEqual(result.failed, [], 'the cases of the parts never started are not named');
    assert.deepEqual(result.shards, [{ host: build, cases: 3, ms: result.shards![0]!.ms }]);
  } finally { line.restore(); }
});
