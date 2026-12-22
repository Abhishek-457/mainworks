import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateOutcomeReason, gateRecordPath, readGateRecord, runGate, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import { gatePortsFixture, gateRecord } from './helpers/gate-world.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5592: from 10:25Z on 12-09 every release check finished its batch run and re-run, ran past
// its bound at a later step and lost both; the next check on the same tip ran them again and timed
// out the same way, and main went 11 hours without a release. A run that settles no verdict now
// keeps the steps it finished on its tip on the gate record, keyed by tip and verified commit. The
// next check on that tip reads each step's result before running it, starts at the first unfinished
// step and names what it reused.

const start = Date.parse('2030-01-01T00:00:00Z'), minute = 60_000;
const [verified, prefix, tip, later] = ['a', 'b', 'c', 'd'].map(letter => letter.repeat(40)) as [string, string, string, string];
const checks = ['build', 'e2e:journey'];
const landing = (sha: string, before: string, key: string): ServeLanding => ({ sha, before, subject: `Merge ${key}`, item: workFixture({ id: key, key, title: key }) });
const batchKey = `${tip} ${[...checks].sort().join(' ')}`, rerunKey = `${tip} e2e:journey`;
const keptSteps = { tip, verified, results: { [batchKey]: ['e2e:journey'], [rerunKey]: ['e2e:journey'] } };

/**
 * The gate over main past `verified` holding GY-1 and GY-2, its case `e2e:journey` red on the tip
 * and on the verified commit. Each check fetches the next of `tips` (the same tip by default). The
 * first `slowProbes` probes on the verified commit run past the bound; each later one fails there.
 */
async function world(label: string, tips: string[] = [], slowProbes = 1) {
  const file = gateRecordPath(await temporaryDirectory(label));
  let clock = start, probes = 0;
  /** Set to make the next check's read of the landings fail, before its batch starts. */
  let failing = false;
  const calls: { commit: string; run: readonly string[] }[] = [], filed: string[] = [];
  const ports = gatePortsFixture({
    now: () => clock, fetch: async () => tips.shift() ?? tip, files: async () => ['src/a.ts'], catalog: async () => ['journey'], core: async () => ['journey'],
    landings: async () => { if (failing) { failing = false; throw new Error('git log failed'); } return [landing(prefix, verified, 'GY-1'), landing(tip, prefix, 'GY-2')]; },
    run: async (commit, run) => {
      calls.push({ commit, run: [...run] });
      if (commit === tip) return ['e2e:journey'];
      if (++probes <= slowProbes) clock += 46 * minute;
      return ['e2e:journey'];
    },
    file: async input => { filed.push(input.key); return { item: null }; },
  });
  /** One release check over the record as it stands on disk, then the loop's checkpoint of it. */
  const gate = async (standing: GateRecord = readGateRecord(file)!) => { try { return await runGate(ports, standing); } finally { await writeGateRecord(file, standing); } };
  await writeGateRecord(file, gateRecord(verified));
  return { file, calls, filed, gate, failNext: () => { failing = true; }, record: () => readGateRecord(file)! };
}

test('unit:gate-resumes-finished-steps — a check that times out after its batch run and re-run finished keeps both on the record: the next check on the same tip starts at the probe, verifies, and names what it reused', async () => {
  const { calls, filed, gate, record } = await world('gate-resumes-finished-steps');

  const first = await gate();
  assert.deepEqual([first.outcome, gateOutcomeReason(first)], ['timeout', 'past 45 minutes']);
  assert.deepEqual(calls.map(call => [call.commit, call.run]), [[tip, checks], [tip, ['e2e:journey']], [verified, ['e2e:journey']]], 'the batch run and the re-run finished on the tip; the probe on the verified commit ran past the bound');
  assert.deepEqual([record().kept, record().inFlight], [keptSteps, null], 'the finished steps are on the gate record, keyed by tip and verified commit, and no batch is left in flight');

  calls.length = 0;
  const second = await gate();
  assert.deepEqual(calls.map(call => [call.commit, call.run]), [[verified, ['e2e:journey']]], 'the next check on the same tip ran the probe alone: neither finished step ran again');
  assert.deepEqual([second.outcome, gateOutcomeReason(second), second.resumed], ['verified', 'reused the batch run and the re-run from the previous check', 'the batch run and the re-run'], 'the outcome names the reused steps');
  assert.deepEqual([(second as { knownRed: string[] }).knownRed, filed], [['e2e:journey'], ['known-red:e2e:journey']], 'the case failing on both commits is filed once as known red');
  assert.deepEqual([record().verified, record().lastOutcome?.reason, record().kept, record().inFlight], [tip, 'reused the batch run and the re-run from the previous check', undefined, null], 'the verified outcome is on the record with what it reused, and ends the kept steps');
});

test('unit:gate-resumes-finished-steps — a check that times out again at the same step keeps the finished steps for the next one: each outcome names what it reused, and the third check verifies', async () => {
  const { calls, gate, record } = await world('gate-resumes-finished-steps-twice', [], 2);
  assert.equal((await gate()).outcome, 'timeout');

  calls.length = 0;
  const second = await gate();
  assert.deepEqual([second.outcome, gateOutcomeReason(second)], ['timeout', "past 45 minutes; reused the batch run and the re-run from the previous check"]);
  assert.deepEqual(calls.map(call => call.commit), [verified], 'the second check ran the probe alone');
  assert.deepEqual(record().kept, keptSteps, 'a second timeout keeps the finished steps still');

  calls.length = 0;
  const third = await gate();
  assert.deepEqual([third.outcome, third.resumed, calls.map(call => call.commit)], ['verified', 'the batch run and the re-run', [verified]], 'the third check resumed the same way and verified');
  assert.equal(record().kept, undefined, 'the verified outcome ends the kept steps');
});

test('unit:gate-resumes-finished-steps — a check on a newer tip runs its own batch: the kept steps belong to the tip and verified commit they finished on', async () => {
  const { calls, gate, record } = await world('gate-resumes-newer-tip', [tip, later]);
  assert.equal((await gate()).outcome, 'timeout');
  assert.equal(record().kept?.tip, tip);

  calls.length = 0;
  const second = await gate();
  assert.deepEqual(calls.map(call => [call.commit, call.run]), [[later, checks], [later, ['e2e:journey']], [verified, ['e2e:journey']]], 'the newer tip ran its batch run, its re-run and the probe');
  assert.equal(second.resumed, undefined, 'nothing was reused on another tip');
  assert.equal(record().verified, later);
});

test('unit:gate-resumes-finished-steps — a check that fails before its batch starts leaves the kept steps to the one after it', async () => {
  const { calls, gate, failNext, record } = await world('gate-resumes-after-error');
  assert.equal((await gate()).outcome, 'timeout');
  assert.deepEqual(Object.keys(record().kept!.results), [batchKey, rerunKey]);

  calls.length = 0;
  failNext();
  await assert.rejects(gate(), /git log failed/, 'the next check failed before it started anything');
  assert.deepEqual([calls.length, record().lastOutcome?.outcome, Object.keys(record().kept?.results ?? {})], [0, 'error', [batchKey, rerunKey]], 'no step ran, and the finished steps are still on the record');

  calls.length = 0;
  const third = await gate();
  assert.deepEqual([third.outcome, third.resumed, calls.map(call => call.commit)], ['verified', 'the batch run and the re-run', [verified]], 'the check after that resumed at the probe and verified');
  assert.equal(record().kept, undefined);
});
