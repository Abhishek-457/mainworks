import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { flowAttention, flowNumbers, flowWindows, type FlowItem } from '../src/flow-numbers.js';
import { sharedFlow, type FlowAnswer } from '../src/server/flow.js';
import { FlowLine } from '../web/pages/work.js';

// GY-3763: every reader — master status, Home and the loop — is served one stored flow result with
// its age. GY-5456: a read never waits for the computation — the first read after a restart waited 49 s
// on 12-08 — it answers `measured: false` until the first result is stored, then the stored numbers.
const t0 = Date.parse('2026-11-23T12:00:00Z');
const at = (minutesAgo: number) => new Date(t0 - minutesAgo * 60_000).toISOString();
const items: FlowItem[] = [
  { key: 'GY-1', title: 'First', stage: 'done', stageEnteredAt: at(30), mergedAt: at(30), attempts: [{ claimedAt: at(90), endedAt: at(60), end: 'submitted' }], events: [] },
  { key: 'GY-2', title: 'Sent back', stage: 'ready', stageEnteredAt: at(100), mergedAt: null, attempts: [{ claimedAt: at(200), endedAt: at(150), end: 'submitted' }],
    events: [{ kind: 'rework', at: at(100), reason: "GY-2: the merge writer's trial of candidate b failed: trial failed", binding: 'b:merge-writer-trial-failed' }] },
];
const work = items.map(item => ({ id: `id-${item.key}`, key: item.key, title: item.title, stage: item.stage, stageEnteredAt: item.stageEnteredAt, delivery: null, observation: null, reportedBy: item.key === 'GY-1' ? 'reporter' : 'operator' })) as any[];
const numbers = (list: FlowItem[], now: number) => {
  const windows = Object.fromEntries(Object.entries(flowWindows).map(([name, hours]) => [name, flowNumbers(list, hours, now)])) as any;
  return { ...windows, attention: flowAttention(windows['24h']) };
};

/** The report in a read's answer: a read that says the flow is not measured fails the test that expected numbers. */
const measured = (answer: FlowAnswer) => { assert.ok('asOf' in answer, 'the flow is not measured yet'); return answer; };

test('unit:flow-readers-share-one-result — concurrent readers start one computation and none waits for it; once it lands every reader gets the stored numbers with their age, and Home shows it', async () => {
  const key = {};
  let computations = 0, release!: () => void;
  const compute = async (now: number) => {
    computations++;
    if (computations === 2) await new Promise<void>(resolve => { release = resolve; });
    return { at: now, work, flow: { ...numbers(items, now), items } };
  };

  // Five readers at once start one computation, and none of them waits for it: each is answered at once.
  const first = await Promise.all(Array.from({ length: 5 }, () => sharedFlow(key, t0, compute)));
  assert.equal(computations, 1);
  assert.deepEqual([...new Set(first.map(answer => JSON.stringify(answer)))], [JSON.stringify({ measured: false, error: null })]);
  await new Promise(resolve => setImmediate(resolve));
  // It has landed: age 0, the same numbers as computing them directly.
  const landed = measured(await sharedFlow(key, t0, compute));
  const { attention, ...direct } = numbers(items, t0);
  assert.deepEqual({ '6h': landed['6h'], '24h': landed['24h'], '7d': landed['7d'] }, direct);
  assert.deepEqual(landed.attention, attention);
  assert.deepEqual([landed.asOf, landed.ageSeconds], [new Date(t0).toISOString(), 0]);
  assert.equal(landed['24h'].firstPassYield, 0.5);

  // Within the minute: no computation, the stored result with its age.
  const half = measured(await sharedFlow(key, t0 + 30_000, compute));
  assert.equal(computations, 1);
  assert.deepEqual([half.asOf, half.ageSeconds], [landed.asOf, 30]);

  // A minute on: one reader starts the next computation; it and every reader while it runs are served the stored result.
  const late = await Promise.all([sharedFlow(key, t0 + 61_000, compute), sharedFlow(key, t0 + 62_000, compute)].map(async read => measured(await read)));
  assert.equal(computations, 2);
  assert.deepEqual(late.map(answer => [answer.asOf, answer.ageSeconds]), [[landed.asOf, 61], [landed.asOf, 62]]);
  release(); await new Promise(resolve => setImmediate(resolve));
  const fresh = measured(await sharedFlow(key, t0 + 63_000, compute));
  assert.equal(computations, 2);
  assert.deepEqual([fresh.asOf, fresh.ageSeconds], [new Date(t0 + 61_000).toISOString(), 2]);

  // A reporter sees only its own items' numbers, from the stored histories: no new computation.
  const own = measured(await sharedFlow(key, t0 + 64_000, compute, list => list.filter(item => (item as any).reportedBy === 'reporter')));
  assert.equal(computations, 2);
  assert.deepEqual([own['24h'].attempts, own['24h'].firstPassYield], [1, 1]);

  // Home: the numbers and, beside them, how old they are.
  const html = renderToStaticMarkup(createElement(FlowLine, { flow: half }));
  assert.match(html, /data-flow-attempts="true">[^<]*changes started an hour/);
  assert.match(html, /data-flow-yield="true">50% passed first try/);
  assert.match(html, /data-flow-age="true">as of 30 s ago</);
});

// GY-5456: a computation that fails stores no report. No read waits on it or sees its error: reads say the flow is not measured, the
// failure is named in the server's log, and the next read starts a new computation.
test('unit:flow-readers-share-one-result — a computation that fails leaves no report: reads say the flow is not measured, the log names the failure, and the next read starts a new computation', async () => {
  const key = {};
  let computations = 0;
  const compute = async (now: number) => {
    computations++;
    if (computations === 1) throw new Error('canceling statement due to statement timeout');
    return { at: now, work, flow: { ...numbers(items, now), items } };
  };
  const errors: string[] = [], error = console.error;
  console.error = (line: string) => { errors.push(line); };
  try {
    assert.deepEqual(await sharedFlow(key, t0, compute), { measured: false, error: null });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await sharedFlow(key, t0 + 1, compute), { measured: false, error: 'canceling statement due to statement timeout' }, 'nothing is stored after a failed computation, and the read says why');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(computations, 2, 'the next read started a new computation');
    assert.deepEqual(errors, ['flow report failed: canceling statement due to statement timeout']);
  } finally { console.error = error; }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(measured(await sharedFlow(key, t0 + 2, compute)).ageSeconds, 0, 'the new computation\'s report is served');
});
