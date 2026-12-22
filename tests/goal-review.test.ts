import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { runGoalReview } from '../src/goal-review.js';
import { goalReviewPrompt } from '../src/model/goal-review.js';

// GY-5729: a milestone review files only defects a person meets on a captured page, titled 'Milestone review: …'.
// A missing screenshot, a failing outcome metric, the milestone's own Target text, or a page that shows no evidence
// the outcome holds is not a shortfall. Open findings still titled 'Goal review: …' are recognised as already filed.

const promptOf = (open: { key: string; title: string }[] = []) =>
  goalReviewPrompt({ goal: 'Quiet releases', outcome: 'Releases finish in 10 minutes', items: [], open, url: 'http://127.0.0.1:1', shots: [{ name: 'goal-review-goals-1280.png', path: '/tmp/x.png' }] });

test('unit:tests/goal-review.test.ts — the judge files only a defect a person meets on a captured page', () => {
  const prompt = promptOf();
  assert.match(prompt, /a shortfall is a defect a person meets on a captured page/i);
  for (const defect of ['unreadable', 'cut off', 'cramped', 'scrolls sideways', 'wrong or contradictory data', 'a broken control'])
    assert.ok(prompt.includes(defect), `a shortfall names: ${defect}`);
  assert.match(prompt, /none of these is a shortfall/i);
  for (const not of [/a page you have no screenshot of/, /an outcome metric that reads failing \(that goes in the reading\)/, /the milestone's own Target or outcome text/, /a page that does not display evidence the outcome holds/])
    assert.match(prompt, not);
  assert.doesNotMatch(prompt, /does not show what the outcome promises falls short/, 'a page missing evidence is no longer a shortfall');
  assert.doesNotMatch(prompt, /goal review/i, 'the prompt says milestone review');
});

test('unit:tests/goal-review.test.ts — the already-filed list holds open Milestone review and Goal review findings', () => {
  const prompt = promptOf([
    { key: 'GY-1', title: 'Milestone review: The Releases table is cut off at 390 px.' },
    { key: 'GY-2', title: 'Goal review: The map scrolls sideways at 390 px.' },
    { key: 'GY-3', title: 'Releases page hangs on sign-in' },
  ]);
  assert.match(prompt, /\n- GY-1 Milestone review: The Releases table is cut off at 390 px\.\n- GY-2 Goal review: The map scrolls sideways at 390 px\.\n/);
  assert.match(prompt, /\nOpen items already filed \(any goal\): GY-3 Releases page hangs on sign-in\.\n/);
});

test('unit:tests/goal-review.test.ts — a run files each finding titled Milestone review, and nothing it writes says goal review', async () => {
  const scratch = await temporaryDirectory('milestone-review-files');
  const shot = join(scratch, 'goal-review-goals-1280.png');
  await writeFile(shot, Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'));
  const goal = 'Readable map', anchor = workFixture({ key: 'GY-10', title: goal, stage: 'done' });
  const open = [{ id: 'id-2', key: 'GY-2', title: 'Goal review: The map scrolls sideways at 390 px.' }];
  const filed: Record<string, unknown>[] = [], notes: string[] = [], records: unknown[] = [];
  let prompt = '';
  const result = await runGoalReview({ goal, anchor, items: [anchor], open }, {
    url: 'http://127.0.0.1:4000', capture: async () => [{ name: 'goal-review-goals-1280.png', path: shot }],
    judge: async text => { prompt = text; return JSON.stringify({ reading: '3 of 5 releases under 10 min', shortfalls: [
      { finding: 'The map legend is cut off at 390 px.', screenshot: 'goal-review-goals-1280.png' },
      { finding: 'The map scrolls sideways at 390 px.', screenshot: 'goal-review-goals-1280.png', repeats: 'GY-2' },
    ] }); },
    createWork: async body => { filed.push(body); return { key: 'GY-11' }; },
    served: () => 'abc', record: async (_anchor, body) => { records.push(body); },
    note: async (_item, text) => { notes.push(text); },
  });
  assert.equal(result.state, 'shortfalls');
  assert.match(prompt, /\n- GY-2 Goal review: The map scrolls sideways at 390 px\.\n/, 'the open Goal review finding is offered as already filed');
  assert.deepEqual(filed.map(body => body.title), ['Milestone review: The map legend is cut off at 390 px.']);
  assert.equal(notes.length, 1, 'the repeat is noted on the open item');
  const written = JSON.stringify([filed, notes, records]);
  assert.doesNotMatch(written, /goal review/i, 'no text the review writes says goal review');
  assert.match(written, /milestone review/i);
});

test('unit:tests/goal-review.test.ts — a run that cannot read the judge says milestone reviewer, not goal reviewer', async () => {
  const goal = 'Readable map', anchor = workFixture({ key: 'GY-10', title: goal, stage: 'done' });
  const scratch = await temporaryDirectory('milestone-review-unread');
  const shot = join(scratch, 'goal-review-goals-1280.png');
  await writeFile(shot, Buffer.from('89', 'hex'));
  const result = await runGoalReview({ goal, anchor, items: [anchor], open: [] }, {
    url: 'http://127.0.0.1:4000', capture: async () => [{ name: 'goal-review-goals-1280.png', path: shot }],
    judge: async () => '{"shortfalls": [', createWork: async () => ({ key: 'GY-11' }),
    served: () => 'abc', record: async () => {}, note: async () => {},
  });
  assert.equal(result.state, 'could-not-run');
  assert.match(result.reason!, /milestone reviewer/);
});
