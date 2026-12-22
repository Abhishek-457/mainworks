import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate, type GatePorts } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import type { Work } from '../src/model.js';
import { gatePortsFixture, gateRecord } from './helpers/gate-world.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5429: while a batch's culprit is in main, newest main fails its check on every re-check. The
// gate keeps bisecting and reverts the culprit; it ends without one only when nothing is left to
// revert or the check fails on the verified commit.

const item = (key: string): Work =>
  workFixture({ id: `work-${key}`, key, title: `${key} change`, description: `${key} change`, criteria: [{ id: 'AC-1', text: `${key} works`, proofs: ['unit:works'] }], mergeLedger: null });
const sha = (n: number) => `${n}`.repeat(40).slice(0, 40);
const landing = (n: number, owned = true): ServeLanding => ({ sha: sha(n), before: sha(n - 1), subject: `Merge GY-${n}`, item: owned ? item(`GY-${n}`) : null });

/**
 * Main past verified sha(1) is the batch sha(2..4); `breaks` is the first commit failing `check`, which
 * stays in main, so every later commit fails it too unless `newestPasses`. Every fetch after the first
 * finds main moved on by one more merge.
 */
function world(check: string, breaks: number, options: { newestPasses?: boolean; owned?: boolean; verifiedFails?: boolean } = {}) {
  const batch = [2, 3, 4].map(n => landing(n, options.owned ?? true));
  let fetches = 0;
  const main: ServeLanding[] = [...batch], runs: { commit: string; checks: string[] }[] = [], reverts: string[] = [], logs: string[] = [];
  const steps: Record<string, string | null> = {}, filed: string[] = [];
  const failing = (commit: string) => {
    const n = Number(commit[0]);
    if (n === 1) return !!options.verifiedFails;
    if (n > 4) return !options.newestPasses;
    return n >= breaks;
  };
  const ports: GatePorts = gatePortsFixture({
    fetch: async () => {
      if (fetches++ > 0) main.push(landing(4 + fetches));
      return main.at(-1)!.sha;
    },
    landings: async (_from, to) => main.slice(0, main.findIndex(entry => entry.sha === to) + 1),
    catalog: async () => ['create-work-item', 'smoke'],
    core: async () => ['create-work-item', 'smoke'],
    run: async (commit, checks) => {
      runs.push({ commit, checks: [...checks] });
      const failed = checks.filter(entry => entry === check && failing(commit));
      for (const entry of checks) if (entry === 'e2e:smoke') steps[`${commit} ${entry}`] = failed.includes(entry) ? 'step 2 smoke-second: exit 1' : null;
      return failed;
    },
    seen: { assertions: {}, flaked: new Set(), steps },
    revert: async target => { reverts.push(target.item.key); return { revertSha: 'a'.repeat(40) }; },
    file: async input => { filed.push(input.key); return { item: 'GY-900' }; },
    log: line => { logs.push(line); },
  });
  return { ports, runs, reverts, logs, filed, record: gateRecord(sha(1), { repository: 'acme/app' }) };
}

test('unit:batch-gate-reverts-culprit-while-newest-main-fails — newest main failing on every re-check keeps the bisect going to the culprit and reverts it; a passing newest main or a bisect that cannot advance still ends at once', async () => {
  // AC-1: an E2E case and smoke (at a step that passes on the verified commit) each newly fail at GY-3.
  for (const check of ['e2e:create-work-item', 'e2e:smoke']) {
    const gate = world(check, 3);
    const outcome = await runGate(gate.ports, gate.record);
    const newest = gate.runs.filter(entry => Number(entry.commit[0]) > 4);
    assert.equal(newest.length, 1, `${check}: newest main was re-checked once, not after each bisect step: ${JSON.stringify(gate.runs)}`);
    assert.deepEqual(gate.reverts, ['GY-3'], `${check}: the bisect reached the merge that introduced it: ${JSON.stringify(outcome)} ${gate.logs.join(' | ')}`);
    assert.equal(outcome.outcome, 'reverted', check);
    assert.equal((outcome as { culprit: string }).culprit, 'GY-3');
    assert.equal(gate.record.verified, sha(1), `${check}: the failing batch is never verified`);
    assert.equal(gate.record.inFlight, null, `${check}: the run frees its trial slots`);
    assert.deepEqual(gate.filed, [], `${check}: a culprit's failure is never filed as flaky`);
  }

  // AC-2: a check that passes on newest main switches the gate to newest main, which it verifies.
  {
    const gate = world('e2e:create-work-item', 3, { newestPasses: true });
    const outcome = await runGate(gate.ports, gate.record);
    assert.deepEqual(gate.reverts, []);
    assert.equal(outcome.outcome, 'verified');
    assert.ok(Number(outcome.tip![0]) > 4, `it verified newest main, not the batch: ${outcome.tip}`);
  }

  // AC-2: with no merged item in the batch left to revert, the gate holds in this one run.
  {
    const gate = world('e2e:create-work-item', 3, { owned: false });
    const outcome = await runGate(gate.ports, gate.record);
    assert.deepEqual(gate.reverts, []);
    assert.equal(outcome.outcome, 'held');
    assert.match((outcome as { reason: string }).reason, /no merged item in the batch is left to revert/);
  }

  // AC-2: a check that also fails on the verified commit is a known red: nothing is bisected or reverted.
  {
    const gate = world('e2e:create-work-item', 2, { verifiedFails: true });
    const outcome = await runGate(gate.ports, gate.record);
    assert.deepEqual(gate.reverts, []);
    assert.equal(outcome.outcome, 'verified');
    assert.deepEqual((outcome as { knownRed: string[] }).knownRed, ['e2e:create-work-item']);
  }
});
