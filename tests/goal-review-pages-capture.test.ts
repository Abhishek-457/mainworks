import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { defaultChildRun } from '../src/child-runner.js';
import { goalReviewViewports } from '../src/model/goal-review.js';
import { goalShotsTool } from '../src/master/goal-review.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import type { Principal, Work } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5104: the goal review's capture, for real. scripts/goal-review-pages.mjs signs in to the control
// plane's own served dashboard with the loop's credential, opens the goal on the Goals page — past the
// list's fifth row, where this goal sits — and the page its outcome names, and writes each full page at
// 1280x800 and 390x844: Playwright's chromium on the built dashboard, as the loop runs it.

const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const token = `mainworks-master-token-${'x'.repeat(32)}`;
let store: Store, url: string;
useTestStore('goal-review-pages-capture', { repository: 'owner/project', credentials: [{ ...coordinator, token }] }, ctx => { ({ store, url } = ctx); });

const goal = 'Readable map of Mainworks', target = 'The owner reads the whole Map of Mainworks at a glance.';

test('integration:goal-review-pages-capture — the capture opens the goal on the install\'s running dashboard and writes each of its pages at 1280x800 and 390x844', { timeout: 240_000 }, async () => {
  const merged = { mergedAt: new Date().toISOString(), mergeSha: 'a'.repeat(40), authorizationRevision: 1 };
  const insert = (work: Work) => store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  await insert(workFixture({ id: randomUUID(), key: 'GY-500', title: goal, goal, why: target, description: 'The Map is the owner\'s view of the system.', stage: 'done', delivery: merged }));
  await insert(workFixture({ id: randomUUID(), key: 'GY-501', title: 'Map columns fit 390 px', goal, stage: 'done', delivery: merged }));
  // Five open goals sort ahead of this one, so its row sits behind the list's "Show 1 more".
  for (const name of ['Alerts that wait', 'Board that fills itself', 'Clear deploys', 'Drafts that plan', 'Fast search']) await insert(workFixture({ id: randomUUID(), key: `GY-${510 + name.length}`, title: name, goal: name, stage: 'ready' }));

  const scratch = await temporaryDirectory('goal-review-capture');
  const tokenFile = join(scratch, 'coordinator.token'), out = join(scratch, 'shots');
  await writeFile(tokenFile, token, { mode: 0o600 });
  const stdout = await defaultChildRun(process.execPath, [goalShotsTool, '--url', url, '--token-file', tokenFile, '--goal', goal, '--pages', 'goals,map', '--out', out], { cwd: process.cwd(), timeoutMs: 180_000 });

  const report = JSON.parse(stdout.trim().split('\n').at(-1)!) as { shots: string[]; notes: Record<string, string> };
  assert.deepEqual(report.shots, goalReviewViewports.flatMap(({ width }) => [`goal-review-goals-${width}.png`, `goal-review-map-${width}.png`]));
  for (const [name, bytes] of await Promise.all(report.shots.map(async name => [name, await readFile(join(out, name))] as const))) {
    const width = Number(/-(\d+)\.png$/.exec(name)![1]), viewport = goalReviewViewports.find(entry => entry.width === width)!;
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `${name} is a PNG`);
    assert.equal(bytes.readUInt32BE(16), viewport.width, `${name} is ${viewport.width} px wide`);
    assert.ok(bytes.readUInt32BE(20) >= viewport.height && bytes.readUInt32BE(20) <= viewport.height * 3, `${name} is the whole page up to three screens tall`);
    assert.match(await readFile(join(out, name.replace(/\.png$/, '.txt')), 'utf8'), /Overview[\s\S]*Settings/, `${name} has the page's text beside it`);
  }
  for (const { width } of goalReviewViewports) {
    const goals = await readFile(join(out, `goal-review-goals-${width}.txt`), 'utf8');
    assert.match(goals, new RegExp(target), `the goal is opened on the Goals page at ${width} px`);
    assert.match(goals, /Milestone review waits for the deploy/, 'a goal with no review yet says it waits for one');
  }
  assert.match(await readFile(join(out, 'goal-review-map-390.txt'), 'utf8'), /Map/, 'the page the outcome names is opened');
});
