import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hostsFile } from '../src/hosts.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { recordWhere, recordingCase, trialE2eHosts } from './helpers/trial-e2e-hosts.js';

// GY-5542: the batch gate's trial — its first run, the re-run of a failing case and the base probe, each an
// e2e trial under the gate's key on the machine's recorded build machines — places every browser e2e case,
// smoke among them, on a ready build machine while the Lead's one-minute load is at or over its cores, and the
// run's [cpu] line names that machine. With no build machine ready the cases still run on the Lead.

const proof = 'unit:gate-e2e-avoids-overloaded-lead';
const proofs = ['e2e:smoke', 'e2e:pages'];
let fixture: Awaited<ReturnType<typeof trialE2eHosts>>, restoreEnv: () => void;

before(async () => {
  const home = await temporaryDirectory('gy-5542-config');
  await mkdir(dirname(hostsFile(home)), { recursive: true });
  await writeFile(hostsFile(home), JSON.stringify([{ target: 'gy-compute@a' }]));
  restoreEnv = patchEnv({ MAINWORKS_CONFIG_HOME: home });
  // Each case's one step names a browser spec, as the repository's smoke and page cases do.
  fixture = await trialE2eHosts('gy-5542-gate-lead', { a: null }, (_port, ranLog) => Object.fromEntries(proofs.map(id => id.slice(4)).map(id =>
    [`e2e/cases/${id}.json`, recordingCase(id, ranLog, {}, `${recordWhere(id)} ${ranLog} browser-tests/seeded`)])));
});
after(() => { fixture.restore(); restoreEnv(); });

const where = (ran: Awaited<ReturnType<typeof fixture.trial>>) => Object.fromEntries(proofs.map(id => [id, ran.where(id.slice(4))]));

test(`${proof} — with the Lead at or over its cores and a ready build machine, the gate's run, re-run and base probe place each browser case on the build machine and the [cpu] line names it`, { timeout: 300_000 }, async () => {
  for (const [run, options] of [
    ['first run, Lead at its cores', { key: gateTrialKey, e2eOnly: true, thisMachine: { busy: 2 } }],
    ['re-run, Lead over its cores', { key: gateTrialKey, e2eOnly: true, thisMachine: { busy: 5 } }],
    ['base probe, Lead at its cores', { key: gateTrialKey, e2eOnly: true, thisMachine: { busy: 2 } }],
  ] as const) {
    const ran = await fixture.trial(undefined, [...proofs], () => ({}), options);
    assert.deepEqual(where(ran), { 'e2e:smoke': ['a'], 'e2e:pages': ['a'] }, `${run}: each case ran once, on the build machine\n${JSON.stringify(ran.result.e2e)}\n${ran.result.logTail}`);
    for (const id of proofs) {
      const entry = ran.result.e2e?.find(item => item.case === id.slice(4));
      assert.deepEqual([entry?.executed, entry?.failed, entry?.host], [1, 0, 'gy-compute@a'], `${run}: ${id}'s record names the build machine: ${JSON.stringify(entry)}`);
    }
    assert.match(ran.result.logTail ?? '', /\[cpu\] \[gy-compute@a\] e2e: load [\d.]+ \/ \d+ cores \([^)]*smoke/, `${run}: the [cpu] line names the build machine\n${ran.result.logTail}`);
  }
});

test(`${proof} — with no build machine ready, the gate's browser cases still run on the Lead`, { timeout: 300_000 }, async () => {
  for (const adjust of [() => ({ away: true }), () => ({ busy: 9 })]) {
    const ran = await fixture.trial(undefined, [...proofs], adjust, { key: gateTrialKey, e2eOnly: true, thisMachine: { busy: 3 } });
    assert.deepEqual(where(ran), { 'e2e:smoke': ['here'], 'e2e:pages': ['here'] }, `each case ran on the Lead\n${ran.result.logTail}`);
    assert.ok(ran.result.e2e?.every(item => item.executed === 1 && item.failed === 0 && item.host === undefined), JSON.stringify(ran.result.e2e));
  }
});

// GY-5679: the gate's test lane, with nothing to run, ended before its e2e lane and took the log's tail then, so a passing run's tail never
// held the e2e lane's [cpu] line. The tail is taken once both lanes ended.
test(`unit:gate-e2e-avoids-overloaded-lead-pinned — a passing gate run's log tail holds its e2e lane's [cpu] line and step`, { timeout: 300_000 }, async () => {
  const ran = await fixture.trial(undefined, [...proofs], () => ({ away: true }), { key: gateTrialKey, e2eOnly: true, thisMachine: { busy: 3 } });
  assert.deepEqual(where(ran), { 'e2e:smoke': ['here'], 'e2e:pages': ['here'] }, ran.result.logTail);
  assert.match(ran.result.logTail ?? '', /\[cpu\] e2e: load [\d.]+ \/ \d+ cores \(smoke\)/, ran.result.logTail);
  assert.match(ran.result.logTail ?? '', /\[step\] tests: e2e[^\n]* took/, ran.result.logTail);
});
