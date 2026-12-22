import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannerPrompt } from '../src/daemon/planner.js';
import { flowNumbers, type FlowItem } from '../src/flow-numbers.js';

// GY-5603: the planner's flow line answers "does approval-to-live drop under 60 min p90" and "does the Lead stay under its cores".
const now = Date.parse('2026-12-09T18:00:00Z');
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
const merged = (key: string, mergedAgo: number, liveAgo: number | null): FlowItem => ({
  key, title: key, stage: 'done', stageEnteredAt: at(mergedAgo), mergedAt: at(mergedAgo), createdAt: at(mergedAgo + 60), deployedAt: liveAgo === null ? null : at(liveAgo),
  attempts: [{ claimedAt: at(mergedAgo + 30), endedAt: at(mergedAgo + 5), end: 'submitted' }],
  events: [{ kind: 'submit', at: at(mergedAgo + 5), stage: 'test' }, { kind: 'merge.trial', at: at(mergedAgo + 2), head: `${key}-h`, durationMs: 60_000 }, { kind: 'submit', at: at(mergedAgo), stage: 'done' }],
});
const flowLine = (prompt: string, hours: number) => prompt.split('\n').find(line => line.startsWith(`${hours}-hour flow:`))!;

test('unit:planner-flow-line-live-and-load — the flow line states approval-to-live median and p90 and the Lead peak load against its cores, with no trials count', () => {
  // Merge to live: 20, 40 and 100 minutes; the Lead peaked at 14 on 16 cores within 6 hours and at 30 a day ago.
  const items = [merged('GY-1', 120, 100), merged('GY-2', 200, 160), merged('GY-3', 300, 200)];
  const readings = [{ at: at(20 * 60), load: 30, cores: 16 }, { at: at(90), load: 6, cores: 16 }, { at: at(30), load: 14, cores: 16 }, { at: at(10), load: 4.5, cores: 16 }];
  const prompt = plannerPrompt({ brief: null, flow6h: flowNumbers(items, 6, now, [], readings), flow24h: flowNumbers(items, 24, now, [], readings), openTitles: [], now });
  const six = flowLine(prompt, 6), day = flowLine(prompt, 24);
  assert.match(six, /approval to live median 40 min, p90 100 min \(3 live\)/, six);
  assert.match(six, /Lead load peak 14 on 16 cores \(median 6\)/, six);
  assert.match(day, /Lead load peak 30 on 16 cores/, day);
  assert.doesNotMatch(prompt, /trials \d/, 'the always-zero trials count is gone');
});

test('unit:planner-flow-line-live-and-load — with no merge live in the window and no load reading the line says so instead of a number', () => {
  const items = [merged('GY-4', 60, null)];
  const prompt = plannerPrompt({ brief: null, flow6h: flowNumbers(items, 6, now, [], []), openTitles: [], now });
  const six = flowLine(prompt, 6);
  assert.match(six, /no merge went live in 6 hours \(1 merged, not yet live\)/, six);
  assert.match(six, /Lead load unmeasured/, six);
  assert.doesNotMatch(six, /approval to live median/, six);
});
