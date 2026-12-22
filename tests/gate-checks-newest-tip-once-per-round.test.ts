import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGate } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import { sha, shaNumber } from './helpers/bisect-world.js';
import { gatePortsFixture, gateRecord } from './helpers/gate-world.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5607: a bisecting round re-checked its failing case on newest main after every halving step.
// With main gaining landings all day, each step added a full case run and the round ran past its
// bound. The case now runs on newest main once a round.

test('unit:gate-checks-newest-tip-once-per-round — main gaining a landing on every fetch: the round runs the failing case on newest main once, bisects the batch and reverts its culprit', async () => {
  let top = 9;
  const runs: string[] = [], reverts: string[] = [];
  const landing = (n: number): ServeLanding => ({ sha: sha(n), before: sha(n - 1), subject: `Merge GY-${n}`, item: workFixture({ id: `work-${n}`, key: `GY-${n}`, title: `GY-${n}` }) });
  let fetches = 0;
  const ports = gatePortsFixture({
    fetch: async () => { if (fetches++) top += 1; return sha(top); },
    landings: async (from, to) => Array.from({ length: shaNumber(to) - shaNumber(from) }, (_, index) => landing(shaNumber(from) + index + 1)),
    catalog: async () => ['journey'], core: async () => ['journey'],
    run: async (commit, checks) => { runs.push(`${shaNumber(commit)} ${checks.join(' ')}`); return checks.filter(check => check === 'e2e:journey' && shaNumber(commit) >= 4); },
    revert: async target => { reverts.push(target.item.key); return { revertSha: 'f'.repeat(40) }; },
  });
  const outcome = await runGate(ports, gateRecord(sha(1)));
  const newest = runs.filter(entry => Number(entry.split(' ')[0]) > 9);
  assert.deepEqual(newest, ['10 e2e:journey'], `newest main ran the case once, not after each halving step: ${runs.join(', ')}`);
  assert.ok(runs.filter(entry => Number(entry.split(' ')[0]) < 9).length >= 3, 'the bisect took several halving steps');
  assert.deepEqual([outcome.outcome, reverts], ['reverted', ['GY-4']]);
});
