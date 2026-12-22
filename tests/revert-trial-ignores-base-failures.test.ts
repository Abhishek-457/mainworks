import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate, type GateRecord } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { daemonStateSchema } from '../src/daemon/state.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Work } from '../src/model.js';
import { git } from './helpers/git-repo.js';
import { gateWorld, passingTrial } from './helpers/gate-world.js';

// GY-5058: twice on 12-06 the gate's revert failed its trial on browser specs that were already red
// on the verified commit, so the breaking merge stayed on main. A revert's trial now fails only on a
// check that passes on the verified commit, or on the check the revert was for; a check red on the
// verified commit too is reported beside the revert and filed once as a known-red item.

const bisected = 'build';
const knownRed = 'browser-tests/ui-shell-all-pages.spec.ts';
const culprit = { id: 'w2', key: 'GY-2', title: 'change', description: 'change', type: 'feature', priority: 2, criteria: [{ id: 'AC-1', text: 'works', proofs: ['unit:works'] }], mergeLedger: null } as unknown as Work;

const failingTrial = (files: string[], logTail: string) =>
  ({ ...passingTrial, tests: { passed: 3, failed: files, files: files.length + 3 }, failingCase: `${files[0]} › heading is empty`, logTail }) as unknown as MergeTrialRun;

/** A main whose verified base is followed by one `Merge GY-2` that breaks the build; `knownRed` fails on every commit. */
async function world(label: string, revertTrial: MergeTrialRun) {
  const yard = await gateWorld(label, { change: land => land.merge('gy-2', 'a.ts', 'broken\n', 'GY-2: change', 'Merge GY-2: change') });
  const { tip, verified, coordinator } = yard;
  const state = daemonStateSchema.parse({ version: 1, url: 'https://mainworks.example', repository: yard.repository });
  const filed: { key: string; title: string; description: string }[] = [];
  const pushes: string[] = [];
  const probed: { commit: string; checks: readonly string[] }[] = [];
  const reads = yard.reads({
    now: Date.now,
    trial: async () => revertTrial,
    push: async (sha, baseTip) => {
      git(coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${sha}:refs/heads/main`);
      pushes.push(sha);
      return 'pushed' as const;
    },
    createWork: async (input, key) => { filed.push({ key: key ?? '', title: (input as { title: string }).title, description: (input as { description: string }).description }); return { key: `GY-${10 + filed.length}` }; },
  }) as MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> };
  const record: GateRecord = yard.bootstrap();
  const ports = {
    ...batchGatePorts(reads, [culprit], () => null, state),
    checkpoint: async () => {},
    // The gate's own runs: the known-red spec fails everywhere; the build fails on the landing tip only.
    run: async (commit: string, checks: readonly string[]) => {
      probed.push({ commit, checks });
      const wanted = checks.flatMap(check => check === 'affected' ? [bisected] : [check]);
      return wanted.filter(check => check === `test:${knownRed}` || (check === bisected && commit === tip));
    },
  };
  return { tip, verified, record, filed, pushes, probed, origin: yard.origin, gate: () => runGate(ports, record) };
}

test('unit:revert-trial-ignores-base-failures — a revert whose trial fails only a spec that also fails on the verified commit lands, reports it beside the revert, and files it once as known red with its step and output', { timeout: 60_000 }, async () => {
  const yard = await world('revert-ignores-base-red', failingTrial([knownRed], 'ui-shell-all-pages › every page has a heading\nError: expected heading text, got ""'));
  const outcome = await yard.gate();
  assert.equal(outcome.outcome, 'reverted', `the revert lands: ${JSON.stringify(outcome)}`);
  assert.equal(yard.pushes.length, 1, 'the revert was pushed');
  assert.match(git(yard.origin, 'log', '-1', '--format=%s', 'main'), /^Revert "Merge GY-2: change"$/);
  assert.ok(yard.probed.some(run => run.commit === yard.verified && run.checks.includes(`test:${knownRed}`)), 'the spec was judged against the verified commit');
  assert.deepEqual((outcome as { knownRed?: string[] }).knownRed, [`test:${knownRed}`], 'the base failure is reported beside the revert');
  assert.match(yard.record.lastOutcome?.reason ?? '', /ui-shell-all-pages\.spec\.ts.*fails on the verified commit too/);
  const knownRedFilings = yard.filed.filter(entry => entry.key.startsWith(`known-red:test:${knownRed}`));
  assert.equal(knownRedFilings.length, 1, `filed once: ${JSON.stringify(yard.filed.map(entry => entry.key))}`);
  assert.match(knownRedFilings[0]!.title, /^Known red on main: test:browser-tests\/ui-shell-all-pages\.spec\.ts$/);
  assert.match(knownRedFilings[0]!.description, /heading is empty/, 'the filing names the failing step');
  assert.match(knownRedFilings[0]!.description, /expected heading text, got ""/, 'the filing carries the output');
  assert.deepEqual(yard.record.merges.filter(merge => merge.reverted).map(merge => merge.item), ['GY-2']);
});

test('unit:revert-trial-ignores-base-failures — a revert whose trial adds a failure that passes on the verified commit is held and never pushed', { timeout: 60_000 }, async () => {
  const yard = await world('revert-holds-new-failure', failingTrial([knownRed, 'tests/new.test.ts'], 'tests/new.test.ts › breaks\nAssertionError: 1 !== 2'));
  const outcome = await yard.gate();
  assert.equal(outcome.outcome, 'held', `a new failure holds the revert: ${JSON.stringify(outcome)}`);
  assert.match((outcome as { reason: string }).reason, /failed its trial/);
  assert.deepEqual(yard.pushes, [], 'nothing was pushed');
  assert.equal(git(yard.origin, 'rev-parse', 'main'), yard.tip, 'main still holds the breaking merge');
});

test('unit:revert-trial-ignores-base-failures — a revert whose trial fails the check it was for is held', { timeout: 60_000 }, async () => {
  const yard = await world('revert-holds-bisected', { ...passingTrial, build: 'fail', failingCase: 'tsc: error TS2304', logTail: 'error TS2304' } as unknown as MergeTrialRun);
  const outcome = await yard.gate();
  assert.equal(outcome.outcome, 'held', `the bisected check still failing holds the revert: ${JSON.stringify(outcome)}`);
  assert.deepEqual(yard.pushes, []);
});
