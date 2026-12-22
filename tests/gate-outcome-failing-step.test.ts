import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { join } from 'node:path';
import { bootstrapGate, gateSummary, mainRed, mergesPaused, runGate, type GatePorts } from '../src/batch-gate.js';
import type { CaseFailure } from '../src/model/gate-steps.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { deliveryStatus } from '../src/model/delivery-status.js';
import { runTrialE2eGroup } from '../src/merge-writer/e2e-trial.js';
import { commandApplication } from '../src/merge-writer/serve-head.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import DeliveryPage from '../web/pages/delivery.js';
import type { Dashboard } from '../web/pages/dashboard.js';

// GY-5600: on 12-09 create-work-item failed the release check for 12 h and lead status showed only
// `'create-work-item': 'fail'`, so nobody could see which step failed. Each failing case now carries its
// failing step's index and name, its reason and up to 20 last output lines, credentials masked.

const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const caseFile = (id: string, title: string, steps: { name: string; run: string }[]) => JSON.stringify({
  id, title, target: 'any', required: false, steps: steps.map(step => ({ kind: 'command', name: step.name, run: step.run, timeoutSeconds: 60 })),
});
const redTitle = 'A case that fails at its second step', blueTitle = 'A case that fails at its first step';
/** The two cases as the verified commit holds them: every step passes. */
const redPassing = caseFile('red', redTitle, [{ name: 'set up', run: 'true' }, { name: 'release the item', run: 'true' }]);
const bluePassing = caseFile('blue', blueTitle, [{ name: 'check the queue', run: 'true' }]);
/** The same cases as the batch tip holds them: red's second step prints 42 lines and exits 1, blue's first exits 2. */
const redFailing = caseFile('red', redTitle, [{ name: 'set up', run: 'true' }, { name: 'release the item', run: `for i in $(seq 1 40); do echo "red line $i"; done; echo "token=${secret}"; echo "expected 200, received 500"; exit 1` }]);
const blueFailing = caseFile('blue', blueTitle, [{ name: 'check the queue', run: 'echo "queue is empty"; exit 2' }]);
const green = caseFile('green', 'A case that passes', [{ name: 'pass', run: 'true' }]);

/** A repository whose verified commit passes all three cases and whose batch tip (one landing of GY-1) fails red and blue, each at its own step. */
async function world() {
  const repo = await gitRepo({ label: 'gate-outcome-failing-step', files: { 'e2e/cases/red.json': redPassing, 'e2e/cases/blue.json': bluePassing, 'e2e/cases/green.json': green } });
  await writeFile(join(repo.root, 'e2e/cases/red.json'), redFailing);
  await writeFile(join(repo.root, 'e2e/cases/blue.json'), blueFailing);
  git(repo.root, 'commit', '-qam', 'GY-1 breaks red and blue');
  const tip = git(repo.root, 'rev-parse', 'HEAD');
  let clock = Date.parse('2026-12-09T12:00:00Z');
  const advance: { ms: number } = { ms: 0 };
  const reads = mergeWriterReadsFixture({
    now: () => clock, fetch: async () => tip, holds: async () => true,
    git: async args => git(repo.root, ...args),
    // The real e2e runner runs each case at the commit the gate asked for.
    trial: async (commit, _files, item) => {
      const worktree = join(await temporaryDirectory('gate-outcome-checkout'), 'checkout');
      git(repo.root, 'worktree', 'add', '-q', '--detach', worktree, commit);
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      const e2e = proofs.length ? await runTrialE2eGroup(commandApplication({ command: 'true', url: 'http://127.0.0.1:1', readySeconds: 1 }), proofs,
        { worktree, mergeSha: commit, proofs, env: { PATH: process.env.PATH ?? '' }, scratch: worktree, budgetMs: 60_000, holds: async () => true, log: () => {} }, 'http://127.0.0.1:1') : [];
      clock += advance.ms;
      return { build: 'pass', tests: { passed: 0, failed: [], files: 0 }, durationMs: 1, logTail: '', files: [], proofs: {}, e2e } as unknown as MergeTrialRun;
    },
  });
  const landing = { sha: tip, before: repo.head, subject: 'Merge GY-1: break red and blue', item: workFixture({ key: 'GY-1', criteria: [{ id: 'AC-1', text: 'Done', proofs: ['e2e:red', 'e2e:blue'] }] }) };
  const record = bootstrapGate('owner/project', repo.head);
  const inFlight: unknown[] = [];
  const ports: GatePorts = {
    ...batchGatePorts({ ...reads, git: reads.git! }, []),
    landings: async () => [landing], core: async () => ['green'], files: async () => ['e2e/cases/red.json', 'e2e/cases/blue.json'],
    revert: async () => ({ held: 'the revert trial could not run here' }),
    checkpoint: async () => { inFlight.push(gateSummary(record)?.inFlight); },
  };
  return { record, ports, tip, advance, inFlight, repoHead: repo.head };
}

/** Each failing case as the outcome shows it: its failing step by index and name, its reason, and [how many output lines, the first of them, the last]. */
const expected = {
  red: { step: { index: 1, name: 'release the item' }, reason: /exited 1/, output: [20, 'red line 23', 'expected 200, received 500'], masked: true },
  blue: { step: { index: 0, name: 'check the queue' }, reason: /exited 2/, output: [1, 'queue is empty', 'queue is empty'], masked: false },
};

/** `id`'s failing case as `where` shows it: its own failing step, why it failed, and its last output lines with the credential masked. */
function assertDetail(verdict: unknown, id: keyof typeof expected, where: string) {
  assert.ok(verdict && typeof verdict === 'object', `${where}: ${id} carries its detail, not a bare 'fail': ${JSON.stringify(verdict)}`);
  const failure = verdict as CaseFailure, want = expected[id];
  assert.deepEqual(failure.step, want.step, `${where}: ${id}'s failing step, by index and name`);
  assert.match(failure.reason ?? '', want.reason, `${where}: ${id}'s reason`);
  // The runner keeps a step's last 50 lines; the outcome keeps the last 20 of them, never more.
  assert.deepEqual([failure.output.length, failure.output[0], failure.output.at(-1)], want.output, `${where}: ${id}'s last output lines, at most 20`);
  assert.ok(!JSON.stringify(failure).includes(secret), `${where}: the credential is masked`);
  if (want.masked) assert.ok(failure.output.some(line => line.includes('[redacted]')), `${where}: the masked line stays`);
}

const failing = ['red', 'blue'] as const;

test('unit:gate-outcome-failing-step — each release check case that fails names its own failing step, reason and last 20 lines in lead status and on the Releases page; passing cases stay a bare pass', { timeout: 120_000 }, async () => {
  const { record, ports, tip, inFlight, repoHead } = await world();
  const outcome = await runGate(ports, record);
  assert.equal(outcome.outcome, 'held');
  const summary = gateSummary(record)!;
  assert.equal(summary.lastOutcome?.cases?.green, 'pass', 'a passing case stays a bare pass');
  for (const id of failing) assertDetail(summary.lastOutcome?.cases?.[id], id, 'lead status batchGate.lastOutcome');
  // The batch run, its re-run and the bisect probe each failed red and blue: while the check ran, lead status showed each at its own step.
  const running = inFlight.filter(entry => (entry as { cases?: Record<string, unknown> } | null)?.cases?.red);
  assert.ok(running.length, `inFlight carried the failures while the check ran: ${JSON.stringify(inFlight.at(-1))}`);
  const shown = (running.at(-1) as { cases: Record<string, unknown> }).cases;
  for (const id of failing) assertDetail(shown[id], id, 'lead status batchGate.inFlight');
  assert.equal(shown.green, 'pass');
  // The Releases page reads the same detail, and main reads red.
  const check = deliveryStatus({ main: tip, pending: 1 }, null, record).check;
  for (const id of failing) assertDetail(check.cases[id], id, 'Releases page');
  assert.equal(check.red, true);
  const page = renderToStaticMarkup(createElement(DeliveryPage, { status: { deliveryStatus: { check } }, view: 'releases', api: async () => ({}), work: [], observedAt: Date.now(), setView: () => {}, setSelected: () => {}, token: 't' } as unknown as Dashboard));
  assert.match(page, /red · Failed at step 2, release the item: the command exited 1/, 'the Releases page names red\'s failing step and why');
  assert.match(page, /blue · Failed at step 1, check the queue: the command exited 2/, 'and blue\'s own');
  assert.match(page, /expected 200, received 500<\/pre>/, 'with the last output lines');
  assert.match(page, /queue is empty<\/pre>/);
  assert.ok(!page.includes(secret), 'with the credential masked');
  assert.match(page, /green · Passed/);
  // A failing case that carries its detail still reads red (GY-5632): the line stops for it as for a bare 'fail'.
  const head = 'c'.repeat(40), observed = observationFixture({ sha: head, baseSha: repoHead }, { source: 'control-plane' });
  const waiting = workFixture({ key: 'GY-2', title: 'Change two', submission: { epoch: 1, pr: observed.candidate.pr }, candidate: observed.candidate, observation: observed,
    gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: true, reasons: [] }] });
  assert.deepEqual(mainRed(record)?.split(', ').sort(), [...failing].sort(), 'each case failing with its step detail names main red');
  assert.match(mergesPaused(record, [waiting])?.line ?? '', /^Merges paused: main red \((?:red, blue|blue, red)\); 1 approved heads wait$/, 'so approved heads still wait for main to verify');
});

test('unit:gate-outcome-failing-step — a run that times out keeps the failing-step detail of every case that had already failed before the timeout', { timeout: 120_000 }, async () => {
  const { record, ports, advance } = await world();
  // The batch run fails red and blue in its own time; red's own re-run then runs past the bound.
  const run = ports.run;
  let runs = 0;
  ports.run = async (...args) => { advance.ms = runs++ ? 3 * 60 * 60_000 : 0; return run(...args); };
  const outcome = await runGate(ports, record);
  assert.equal(outcome.outcome, 'timeout');
  assert.equal(record.lastOutcome?.cases?.green, 'pass');
  for (const id of failing) assertDetail(gateSummary(record)!.lastOutcome?.cases?.[id], id, 'a timed-out run');
});

test('unit:gate-outcome-failing-step — the next check, which reuses the steps a timed-out run finished, still names the failing step of each case that failed before the timeout', { timeout: 120_000 }, async () => {
  const { record, ports, advance } = await world();
  // The batch run fails red and blue and red's own re-run (GY-5699 re-runs each failing case alone, and ends the round once red repeats its step) fails again, each in its own time; the verified-commit probe then runs past the bound.
  const run = ports.run;
  let runs = 0;
  ports.run = async (...args) => { advance.ms = runs++ === 2 ? 3 * 60 * 60_000 : 0; return run(...args); };
  assert.equal((await runGate(ports, record)).outcome, 'timeout');
  for (const id of failing) assertDetail(record.kept?.failures?.[id], id, 'the gate record the timeout leaves for the next check');
  // The next check reads both finished steps instead of running red and blue again, then settles a verdict.
  advance.ms = 0;
  const resumed = await runGate(ports, record);
  assert.match(resumed.resumed ?? '', /the batch run and the re-run/, 'the next check reused the steps the timeout cut after');
  assert.equal(record.lastOutcome?.outcome, 'held');
  assert.equal(record.lastOutcome?.cases?.green, 'pass');
  for (const id of failing) assertDetail(gateSummary(record)!.lastOutcome?.cases?.[id], id, 'the check that resumed');
});
