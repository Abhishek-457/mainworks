import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannerPrompt } from '../src/daemon/planner.js';
import { costPerMergeText, costSummary, type UsageRow } from '../src/model/token-costs.js';
import type { FlowNumbers } from '../src/flow-numbers.js';

// GY-5627: the planner's flow line reads cost per merged item from the Costs summary's per-shipped figure, today and over 7 days.
const now = Date.parse('2026-12-10T18:00:00Z'), day = 24 * 60 * 60_000;
const registry = { models: [{ name: 'opus', id: 'claude-opus-5-5', cost: { inputPerMTok: 4, outputPerMTok: 20 } }], accounts: [] } as unknown as Parameters<typeof costSummary>[1];
const row = (id: string, work: string, input: number, at: number, model = 'claude-opus-5-5'): UsageRow =>
  ({ id, work, role: 'worker', account: null, runtime: 'claude', model, reported: true, input, output: 0, cacheRead: 0, cacheWrite: 0, at: new Date(at).toISOString() });
const flow = { goalMergesPerDay: 0, goalChainLeadMinutes: null, hours: 6, attempts: 2, attemptsPerHour: 0.3, merges: 2, mergesPerHour: 0.3, firstPassYield: 1, rework: {}, reviewReasons: [], stations: {}, flakyChecks: [], trialFailures: [], trials: 2, flaky: 0, flakyRate: 0, reverts: 0, revertRate: 0 } as unknown as FlowNumbers;
const sixHourLine = (costPerMerge: string, flow6h: FlowNumbers | null = flow) =>
  plannerPrompt({ brief: null, flow6h, flow24h: flow6h && { ...flow6h, hours: 24 }, openTitles: [], now, costPerMerge }).split('\n').filter(line => /^\d+-hour flow:/.test(line));

test('unit:tests/planner-flow-cost.test.ts — the 6-hour flow line shows cost per merge today and over 7 days from the per-shipped figure', () => {
  // Today: GY-1 cost $4.00. Three days ago: GY-2 cost $2.00. GY-3 never shipped: its $8.00 is not a merge's cost.
  const summary = costSummary([row('a', 'GY-1', 1_000_000, now - 60_000), row('b', 'GY-2', 500_000, now - 3 * day), row('c', 'GY-3', 2_000_000, now - 60_000)], registry, new Set(['GY-1', 'GY-2']), now, 7);
  const text = costPerMergeText(summary.windows);
  assert.equal(text, 'cost per merge $4.00 today, $3.00 7 d');
  const [six, day24] = sixHourLine(text);
  assert.match(six!, /; cost per merge \$4\.00 today, \$3\.00 7 d\.$/, six);
  assert.doesNotMatch(day24!, /cost per merge/, 'shown once');
  assert.match(sixHourLine(text, null)[0]!, /^6-hour flow: unavailable; cost per merge \$4\.00 today, \$3\.00 7 d\.$/);
});

test('unit:tests/planner-flow-cost.test.ts — with no cost recorded the flow line says cost per merge is not measured', () => {
  for (const windows of [null, undefined, costSummary([], registry, new Set(), now, 7).windows,
    // A window with an unpriced session has no per-shipped figure: a part-priced figure would understate it.
    costSummary([row('a', 'GY-1', 1_000, now - 60_000, 'unknown-model')], registry, new Set(['GY-1']), now, 7).windows]) {
    const text = costPerMergeText(windows);
    assert.equal(text, 'cost per merge not measured');
    assert.match(sixHourLine(text)[0]!, /; cost per merge not measured\.$/);
  }
  // Merges older than today: today is not measured, the 7 days are.
  assert.equal(costPerMergeText(costSummary([row('b', 'GY-2', 500_000, now - 3 * day)], registry, new Set(['GY-2']), now, 7).windows), 'cost per merge not measured today, $2.00 7 d');
});
