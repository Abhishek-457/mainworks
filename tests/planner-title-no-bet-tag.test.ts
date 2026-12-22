import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannerPrompt } from '../src/daemon/planner.js';
import { plannerCycleFixture } from './helpers/planner-fixture.js';

const proof = 'unit:planner-title-no-bet-tag';
const start = Date.parse('2026-12-03T09:00:00Z');
const brief = [
  '## Problem',
  'Idle builders between merges.',
  '',
  '## Users',
  'Owners steering the Lead from a laptop or phone.',
  '',
  '## What success looks like',
  '4 to 6 merged changes an hour, sustained.',
  '',
  '## Current bets',
  '- Bet 3: Keep first-pass yield above 70%.',
  '- Bet 5: Shrink the test fixtures.',
  '',
  '## Open questions',
  '- Which diagnostics failures recur after a deploy?',
].join('\n');

/** GY-4788: a draft names its bet, open question or growing source file in its why; its title describes only the change and carries no bet tag. */
function assertTitleAndWhyRules(prompt: string) {
  assert.match(
    prompt,
    /tie every other draft .*?current bet.*?open question.*?growing source file.*?naming .*?in its "why"/i,
    `the prompt must tie each non-speed draft to its bet, open question or growing source file by naming it in the why:\n${prompt}`,
  );
  assert.match(prompt, /"title": short imperative title that describes only the change/i, `the title field must say a title describes only the change:\n${prompt}`);
  assert.match(prompt, /"title": .*?no "\(Bet N\)" or similar tag/i, `the title field must refuse a "(Bet N)" or similar tag:\n${prompt}`);
  assert.match(prompt, /in its "why", never in its title/, 'the attribution rule must explicitly exclude the title');
  // The wording that put the bet in the title is gone.
  assert.doesNotMatch(prompt, /by name to a current bet/i, `the prompt must no longer tie a draft "by name" to a bet, which put "(Bet N)" in titles:\n${prompt}`);
}

test(`${proof} — plannerPrompt asks for the bet, open question or growing source file to be named in the why and keeps the title to the change`, () => {
  const prompt = plannerPrompt({ brief, flow6h: null, openTitles: ['GY-1: Existing item'], now: start });

  assertTitleAndWhyRules(prompt);

  // The one-test-speed-draft cap, the JSON shape and the sections a draft names its bet from stay.
  assert.match(prompt, /at most one test-speed or flake item per pass/i);
  assert.ok(prompt.includes('- "why": one sentence on how it helps users (max 300 chars)'));
  assert.ok(prompt.includes('Current bets from the product brief:'));
  assert.ok(prompt.includes('Bet 3: Keep first-pass yield above 70%.'));
  assert.ok(prompt.includes('Open questions from the product brief:'));
});

test(`${proof} — missing product brief keeps the same title and why rules`, () => {
  const prompt = plannerPrompt({ brief: null, flow6h: null, openTitles: [], now: start });

  assertTitleAndWhyRules(prompt);
  assert.ok(prompt.includes('(no product brief recorded)'));
});

test(`${proof} — the planner cycle hands the headless session that prompt and files a draft whose why names its bet`, async () => {
  const draft = {
    title: 'Share the heat sensor fixture across heat tests',
    why: 'Bet 5: Shrink the test fixtures — 14 heat tests repeat the sensor block, so one change reworks them together.',
    simplest: 'Extract one helper in tests/helpers.',
  };
  const fixture = await plannerCycleFixture({
    label: 'planner-title-no-bet-tag',
    repository: 'owner/planner-title-no-bet-tag',
    start,
    workers: 2,
    brief,
    plannerOutput: JSON.stringify([draft]),
  });

  await fixture.cycle();
  assert.equal(fixture.prompts.length, 1, 'launched one planner session');
  assertTitleAndWhyRules(fixture.prompts[0]!);
  assert.ok(fixture.prompts[0]!.includes('Bet 5: Shrink the test fixtures.'), 'the prompt lists the bet the why names');

  assert.deepEqual(
    fixture.createdPayloads.map(payload => [payload.title, payload.why, payload.simplest]),
    [[draft.title, draft.why, draft.simplest]],
    'the filed draft keeps its bet in the why and its plain title',
  );
});
