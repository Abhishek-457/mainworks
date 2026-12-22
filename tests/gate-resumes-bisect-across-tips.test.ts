import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bisectWorld, check } from './helpers/bisect-world.js';

// GY-5607: on 12-09 main stayed unverified 15 hours. Each release check ran past its bound mid-bisect,
// and the next one, on a main that had gained a landing, threw the bisect away and started over. The
// kept steps now belong to the verified commit: a check on a newer tip reads every case the last one
// judged on each commit, so the bisect resumes; a new verified commit drops them.

/** The commit-and-case pairs `ran` ran, without the batch runs and re-runs on `tip`. */
const offTip = (ran: string[], tip: number) => ran.filter(entry => !entry.startsWith(`${tip} `));

test('unit:gate-resumes-bisect-across-tips — a check that times out mid-bisect leaves its judged commits to the next check on a newer tip, which resumes the bisect and runs no case again', async () => {
  const world = await bisectWorld('gate-resumes-bisect-mid', { tip: 9, breaks: 7 });
  world.slowAt(n => n === 6);
  const first = await world.gate();
  assert.equal(first.outcome.outcome, 'timeout');
  assert.deepEqual(offTip(first.ran, 9), ['1 e2e:journey', '5 e2e:journey', '7 e2e:journey', '6 e2e:journey'], 'the probe and three bisect steps ran; the last ran past the bound');

  world.land();
  const second = await world.gate();
  assert.deepEqual(offTip(second.ran, 10), ['6 e2e:journey'], 'on newer main the bisect read GY-5 and GY-7 and the probe, and ran only the step that timed out');
  assert.deepEqual([second.outcome.outcome, world.reverts], ['reverted', ['GY-7']]);
  assert.equal(second.outcome.resumed, 'bisect steps');
  const pairs = [...first.ran.slice(0, -1), ...second.ran];
  assert.equal(new Set(pairs).size, pairs.length, `no case ran twice on a commit: ${pairs.join(', ')}`);
  assert.equal(world.record().kept, undefined, 'the revert ends the kept steps');
});

test('unit:gate-resumes-bisect-across-tips — a check that times out during its re-run leaves the batch run to the next check on a newer tip, whose bisect reads that commit instead of running it', async () => {
  const world = await bisectWorld('gate-resumes-bisect-rerun', { tip: 9, breaks: 9 });
  world.slowAt((n, checks) => n === 9 && checks.length === 1);
  const first = await world.gate();
  assert.deepEqual([first.outcome.outcome, first.ran.length], ['timeout', 2], 'the batch run finished and the re-run ran past the bound');

  world.land();
  const second = await world.gate();
  assert.ok(!second.ran.some(entry => entry.startsWith('9 ')), `the bisect read GY-9's case from the batch run instead of running it: ${second.ran.join(', ')}`);
  assert.deepEqual([second.outcome.outcome, world.reverts, second.outcome.resumed], ['reverted', ['GY-9'], 'bisect steps']);
});

test('unit:gate-resumes-bisect-across-tips — a new verified commit drops the kept steps: the check after it judges its own batch afresh', async () => {
  const world = await bisectWorld('gate-resumes-bisect-verified', { tip: 9, breaks: 7, fixed: 10 });
  world.slowAt(n => n === 6);
  assert.equal((await world.gate()).outcome.outcome, 'timeout');
  assert.ok(world.record().kept, 'the timed-out bisect kept its steps');

  world.land();
  const fixed = await world.gate();
  assert.deepEqual([fixed.outcome.outcome, fixed.ran], ['verified', [`10 build ${check}`]], 'the fix on newer main passed its batch run and was verified');
  assert.deepEqual([world.record().verified?.slice(0, 3), world.record().kept], ['c10', undefined], 'the new verified commit dropped the kept steps');

  world.land();
  const next = await world.gate();
  assert.deepEqual([next.outcome.outcome, next.outcome.resumed, next.ran], ['verified', undefined, [`11 build ${check}`]], 'the next check reused nothing');
});
