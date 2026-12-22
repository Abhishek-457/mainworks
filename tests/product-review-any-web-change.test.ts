import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { needsProductReview, touchesWeb } from '../src/model/product-review.js';
import { productReviewNeed, reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { productReviewRefusal } from '../src/model-boundary/product-review.js';
import { reviewPrompt } from '../src/reviewer.js';
import { reviewStandards, uxPageRules } from '../src/review-prompt.js';
import { dashboardPages, pageShotNames, touchedPages } from '../src/review-page-shots.js';
import type { Work } from '../src/model.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';

// GY-4790: the product review is owed by any head that changes the dashboard (web/), whatever the
// item's type — a bug or a chore that breaks a page is judged like a feature — and an item that
// changes no web/ file is judged as before. The product review's request carries the four page
// rules the reviewer checks on every whole-page screenshot.

const H = 'a'.repeat(40), B = 'b'.repeat(40), at = '2026-12-03T12:00:00.000Z';

/** A submitted head the control plane observed, changing exactly `files`. */
function item(key: string, type: Work['type'], files: string[], criteria: Work['criteria'] = [{ id: 'AC-1', text: 'Works end to end', proofs: ['unit:works'] }]): Work {
  const candidate = { sha: H, baseSha: B, pr: 0, branch: `mainworks/${key.toLowerCase()}-1`, author: 'worker-1' };
  return workFixture({
    id: randomUUID(), key, title: `Item ${key}`, type, priority: 1, criteria, stage: 'review', revision: 3,
    createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1, workspaces: [{ host: 'h', path: `/w/${key}`, branch: candidate.branch, epoch: 1, owner: 'worker-1' }],
    candidate, submission: { epoch: 1, pr: 0 }, gates: [], implementers: ['worker-1'],
    observation: observationFixture(candidate, { source: 'control-plane', at, protected: false, mergeBase: B, files, reviews: [{ id: 1, reviewer: 'code-reviewer', state: 'APPROVED', sha: H, submittedAt: at }], scopeFiles: files.map(path => ({ path, status: 'added', sha: 'c'.repeat(40), additions: 1, deletions: 0, binary: false })) }),
  });
}

test('unit:product-review-any-web-change — a bug and a chore that change a file under web/ need a product review; one that changes only src/ does not, as before', () => {
  assert.equal(touchesWeb(['web/pages/work.tsx']), true);
  assert.equal(touchesWeb(['src/model/work.ts', 'tests/work.test.ts']), false);
  assert.equal(touchesWeb(undefined), false, 'a head with no read files touches nothing');

  const bug = item('GY-1', 'bug', ['web/pages/lead.tsx']);
  const chore = item('GY-2', 'chore', ['web/style.css']);
  assert.equal(needsProductReview(bug), true, 'a bug that changes the dashboard owes a product review');
  assert.equal(needsProductReview(chore), true, 'a chore that changes the dashboard owes a product review');
  // Through the gate and the dispatcher, as the loop reads it.
  assert.equal(productReviewRefusal(bug), 'Product review of the current commit is required');
  assert.equal(productReviewRefusal(chore), 'Product review of the current commit is required');
  assert.deepEqual([productReviewNeed(bug).needed, productReviewNeed(chore).needed], [true, true]);
  reconcileAutoDispatch(bug, [bug], new Date(at));
  assert.equal(bug.autoDispatch?.product?.state, 'requested', 'the loop requests the product review of a web/ bug');

  // Items that change no web/ file are unchanged: a feature carrying an e2e: proof owes one (GY-3037), everything else owes none.
  assert.equal(needsProductReview(item('GY-3', 'bug', ['src/model/work.ts'])), false, 'a bug touching only src/ owes none');
  assert.equal(needsProductReview(item('GY-4', 'chore', ['src/daemon/rework.ts', 'tests/rework.test.ts'])), false, 'a chore touching only src/ owes none');
  assert.equal(needsProductReview(item('GY-5', 'feature', ['src/model/work.ts'])), false, 'a feature without an e2e: proof and no web/ file owes none, as before');
  assert.equal(needsProductReview(item('GY-6', 'feature', ['src/model/work.ts'], [{ id: 'AC-1', text: 'Works', proofs: ['e2e:works'] }])), true, 'a feature carrying an e2e: proof owes one, as before');
  const srcOnly = item('GY-7', 'bug', ['src/model/work.ts']);
  assert.equal(productReviewRefusal(srcOnly), null);
  assert.equal(productReviewNeed(srcOnly).needed, false);
  reconcileAutoDispatch(srcOnly, [srcOnly], new Date(at));
  assert.ok(!srcOnly.autoDispatch?.product, 'no product review is requested for it');
  // A web/ change without an observation of this head owes nothing until the control plane reads the head.
  assert.equal(needsProductReview({ ...chore, observation: null } as Work), false);
});

test('unit:product-review-any-web-change — the dashboard pages a diff touches are named: a page file names its page, anything else under web/ is every page, and the page list is the registry', async () => {
  const registry = await readFile(new URL('../web/pages/index.tsx', import.meta.url), 'utf8');
  const views = registry.slice(registry.indexOf('export const views')).split(/\n\];/)[0]!;
  assert.deepEqual([...dashboardPages], [...views.matchAll(/\{ id: '([a-z-]+)'/g)].map(([, id]) => id), 'the capture list is the dashboard registry, in its order');
  assert.deepEqual(touchedPages(['web/pages/home.tsx', 'src/model/home.ts']), ['home']);
  assert.deepEqual(touchedPages(['web/pages/work-details.tsx']), ['work'], 'the item page is the Work page\'s');
  assert.deepEqual(touchedPages(['web/pages/home.tsx', 'web/pages/goals.tsx']), ['home', 'milestones']);
  assert.deepEqual(touchedPages(['web/pages/home.tsx', 'web/components/top-bar.tsx']), [...dashboardPages], 'the shell is on every page');
  assert.deepEqual(touchedPages(['web/style.css']), [...dashboardPages]);
  assert.equal(touchedPages(['src/a.ts', 'tests/a.test.ts']), null, 'a change outside web/ captures no page');
  assert.deepEqual(pageShotNames(['home']), ['before-home-1280.png', 'after-home-1280.png', 'before-home-1140.png', 'after-home-1140.png', 'before-home-390.png', 'after-home-390.png']);
});

test('unit:product-review-any-web-change — the product review request carries the four page rules, and a change that breaks one is changes-requested', () => {
  const prompt = reviewPrompt({ repository: 'owner/project', cliPath: '/bin/mainworks' }, { key: 'GY-8', pr: 0, sha: H, baseSha: B, policyRevision: 1 },
    undefined, undefined, [], undefined, undefined, undefined, undefined, undefined, { product: true, head: H, baseTip: B, noApp: true });
  assert.ok(prompt.includes(uxPageRules), 'the request carries the page rules verbatim');
  assert.equal(reviewStandards({ key: 'GY-8' }).pages, uxPageRules);
  assert.match(prompt, /primary content \(for example the Lead conversation\) is visible above the fold at 1280x800/);
  assert.match(prompt, /at most one banner per page/);
  assert.match(prompt, /any list over 5 rows shows 5 and a count that expands/);
  assert.match(prompt, /no fact appears twice on a page/);
  assert.match(prompt, /A change that breaks one is changes-requested/);
  // The code review and the worker brief keep the UX standard alone: the page rules are the product reviewer's to check.
  const code = reviewPrompt({ repository: 'owner/project', cliPath: '/bin/mainworks' }, { key: 'GY-8', pr: 0, sha: H, baseSha: B, policyRevision: 1 },
    undefined, undefined, [], undefined, ['web/pages/work.tsx'], undefined, undefined, undefined, { head: H, baseTip: B });
  assert.ok(!code.includes(uxPageRules));
  assert.match(code, /UX standard: write for the owner first/);
});
