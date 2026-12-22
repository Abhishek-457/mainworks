import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { api, apiOk } from './helpers/api.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { dispatchEffectsFixture } from './helpers/dispatch-fixture.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { productReviewNeed, reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { nextAction } from '../src/model-boundary/next-action.js';
import { reviewedAfterMerge } from '../src/dispatch/post-merge.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import type { BuilderTrialResult } from '../src/merge-writer/worker-check.js';

// GY-5812: product review starts only after code review approves the head and its Builder trial
// check has passed on that exact head. On 12-11, 27 of 50 product reviews were cancelled because
// code review returned changes-requested while a heavy product review was already running.

const proof = 'unit:tests/product-review-after-code-review.test.ts';
const repository = 'owner/project';
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const worker: Principal = { id: 'worker-1', role: 'worker' };
const credentials = [
  { ...operator, token: 'operator-token-'.padEnd(40, 'x') },
  { ...coordinator, token: 'coordinator-token-'.padEnd(40, 'x') },
  { ...worker, token: 'worker-token-'.padEnd(40, 'x') },
];
const tokenOf = (principal: Principal) => credentials.find(entry => entry.id === principal.id)!.token;
const hashOf = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');
const freshToken = () => randomBytes(32).toString('hex');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC';

let engine: Engine, url = '', checkout = '', baseSha = '';
useTestStore('product-review-after-code-review', {
  leaseSeconds: 600, repository, principals: [operator, coordinator, worker], credentials, builderCheck: 'required',
}, async ctx => {
  ({ engine, url } = ctx);
  checkout = join(await realpath(await temporaryDirectory('product-review-after-code-review')), 'checkout');
  const repo = await gitRepo({
    root: checkout,
    origin: true,
    files: {
      'web/pages/work-details.tsx': 'export const page = "v1";\n',
      'src/server/routes/work.ts': 'export const route = "v1";\n',
      'src/feature.ts': 'export const feature = "v1";\n',
    },
  });
  baseSha = repo.head;
  engine.gitRunner = gitRunnerFor(checkout);
  engine.baseBranch = 'main';
});

const post = (bearer: string, path: string, body?: unknown, key = randomUUID()) => api(url, bearer, path, { method: 'POST', body, key });
const read = async (id: string) => (await engine.store.list()).find(entry => entry.id === id)!;
const mutate = (path: string, body: unknown) => apiOk(url, tokenOf(coordinator), path, { method: 'POST', body });

async function assigned(n: number, type: 'feature' | 'bug', proofs: string[]) {
  const branch = `mainworks/gy-${n}-1`, worktree = join(checkout, '.mainworks', 'worktrees', `GY-${n}`);
  git(checkout, 'worktree', 'add', '-q', '-b', branch, worktree, 'main');
  const work = await lifecycle(engine, operator, {
    type, title: `Item ${n}`,
    criteria: [{ id: 'AC-1', text: 'Works cleanly', proofs }],
  }, { claim: worker, workspace: { host: 'test', path: worktree, branch } });
  const commit = async (files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(worktree, path)), { recursive: true });
      await writeFile(join(worktree, path), text);
    }
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-qm', message);
    return git(worktree, 'rev-parse', 'HEAD');
  };
  return { work, worktree, branch, commit };
}

async function checkTrial(work: Work, head: string, passed: boolean) {
  const trial = async (request: { head: string }): Promise<BuilderTrialResult> => ({
    head: request.head, host: 'build-a', passed, failures: passed ? [] : ['test tests/app.test.ts'], output: '',
  });
  const pump = workerVerificationPump(checkout, () => 'test', mutate, () => checkout, undefined, undefined, trial as never);
  const asking = api(url, tokenOf(worker), `work/${work.id}/worker-verification`, { body: { mode: 'trial', head, epoch: work.epoch } });
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  try { return await asking; } finally { clearInterval(pumping); }
}

const config = () => loopConfig({
  url, repository, hostId: 'test',
  reviewers: [{ name: 'reviewer-1', agentName: 'review-claude-1', kind: 'claude', concurrency: 4 }],
});

async function dispatchOnce(itemId: string) {
  const launched: { kind: 'code' | 'product'; sha: string; token: string }[] = [];
  const tick = await runDispatchTick(config(), emptyDispatchCursor(config()), dispatchEffectsFixture({
    snapshot: async () => ({ work: [await read(itemId)], now: new Date().toISOString() }),
    credentials: async () => ({}),
    launchReview: async (item: Work, request: { sha: string }) => {
      const token = freshToken();
      const baseTip = item.observation?.mergeBase ?? item.candidate!.baseSha;
      const res = await post(tokenOf(coordinator), `work/${item.id}/review-launch`, {
        reviewer: 'review-code-1', head: request.sha, baseTip, tokenHash: hashOf(token),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      launched.push({ kind: 'code', sha: request.sha, token });
      return { agentName: 'review-code-1', pane: null };
    },
    launchProductReview: async (item: Work, request: { sha: string }) => {
      const token = freshToken();
      const baseTip = item.observation?.mergeBase ?? item.candidate!.baseSha;
      const res = await post(tokenOf(coordinator), `work/${item.id}/review-launch`, {
        reviewer: 'review-product-1', head: request.sha, baseTip, tokenHash: hashOf(token),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(), product: true,
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      launched.push({ kind: 'product', sha: request.sha, token });
      return { agentName: 'review-product-1', pane: null };
    },
    launchProducer: async () => { throw new Error('no producer expected'); },
  }), Date.now);
  return { tick, launched };
}

test(`${proof} — sensitive head: product review waits for both approved code review and passing Builder trial check on the exact head, then launches on the next cycle and records its verdict`, { timeout: 120_000 }, async () => {
  const { work, commit, worktree, branch } = await assigned(1, 'feature', ['e2e:product-review-verdict-shown']);

  // 1. Submit H1 without a passing Builder trial check: neither review nor product review runs.
  const h1 = await commit({ 'web/pages/work-details.tsx': 'export const page = "v2";\n', 'src/server/routes/work.ts': 'export const route = "v2";\n' }, 'H1 unchecked');
  await engine.execute(worker, 'submit', work.id, { epoch: work.epoch, head: h1 }, randomUUID());
  const unchecked = await read(work.id);
  assert.equal(unchecked.passedTrialCheck, undefined);
  assert.equal(productReviewNeed(unchecked).needed, false, 'no product review without Builder check or code review');
  assert.equal(unchecked.autoDispatch?.product ?? null, null, 'no product review requested');
  assert.deepEqual((await dispatchOnce(work.id)).launched, [], 'nothing launches before Builder check passes');

  // Rework and reclaim so the Builder runs check trial on H1 and submits H1.
  await engine.execute(operator, 'rework', work.id, { reason: 'Run check trial on H1', previousWorkerStopped: true }, randomUUID());
  const claimed2 = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
  await engine.execute(worker, 'workspace', work.id, { epoch: claimed2.epoch, host: 'test', path: worktree, branch }, randomUUID());
  assert.equal((await checkTrial(claimed2, h1, true)).body.passed, true);
  await engine.execute(worker, 'submit', work.id, { epoch: claimed2.epoch, head: h1 }, randomUUID());

  // 2. H1 has passing Builder check, but code review has NOT approved yet: only code review opens and launches.
  const checkedUnapproved = await read(work.id);
  assert.equal(checkedUnapproved.passedTrialCheck?.head, h1);
  assert.equal(checkedUnapproved.autoDispatch?.review?.state, 'requested', 'code review is requested');
  assert.equal(checkedUnapproved.autoDispatch?.product ?? null, null, 'product review is NOT requested before code review approves');
  assert.equal(productReviewNeed(checkedUnapproved).needed, false);
  assert.equal(productReviewNeed(checkedUnapproved).state, 'waiting');

  const firstTick = await dispatchOnce(work.id);
  assert.deepEqual(firstTick.launched.map(entry => [entry.kind, entry.sha]), [['code', h1]], 'only code review launches while unapproved');

  // 3. Code review requests changes on H1: product review still never requested or running.
  const changesRes = await post(firstTick.launched[0]!.token, `work/${work.id}/review-verdict`, {
    event: 'REQUEST_CHANGES',
    body: 'AC-1 unmet.\nBLOCKING: web/pages/work-details.tsx:1 — missing label\nResolved threads: none\nFollow-up threads: none\nOverridden threads: none',
    sha: h1,
    token: firstTick.launched[0]!.token,
  });
  assert.equal(changesRes.status, 200, JSON.stringify(changesRes.body));
  const afterChanges = await read(work.id);
  assert.equal(afterChanges.autoDispatch?.product ?? null, null, 'a changes-requested head requests no product review');
  assert.deepEqual((await dispatchOnce(work.id)).launched, [], 'no product review launches after changes requested');

  // 4. Builder fixes on H2; passedTrialCheck still names H1 (earlier head), so even with an approved code review on H2 product review stays held until H2's Builder check passes.
  await engine.execute(operator, 'rework', work.id, { reason: 'Fix blocking finding', previousWorkerStopped: true }, randomUUID());
  const claimed3 = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
  await engine.execute(worker, 'workspace', work.id, { epoch: claimed3.epoch, host: 'test', path: worktree, branch }, randomUUID());
  const h2 = await commit({ 'web/pages/work-details.tsx': 'export const page = "v3";\n' }, 'H2 fixed');
  assert.equal((await checkTrial(claimed3, h2, true)).body.passed, true);
  await engine.execute(worker, 'submit', work.id, { epoch: claimed3.epoch, head: h2 }, randomUUID());

  // Code review approves H2; Builder check passed on H2 -> product review request opens immediately on evaluation.
  const secondTick = await dispatchOnce(work.id);
  assert.deepEqual(secondTick.launched.map(entry => [entry.kind, entry.sha]), [['code', h2]], 'code review runs first on H2');
  assert.equal((await read(work.id)).autoDispatch?.product ?? null, null, 'product review still not requested while code review runs');

  const approveRes = await post(secondTick.launched[0]!.token, `work/${work.id}/review-verdict`, {
    event: 'APPROVE',
    body: 'AC-1 met.\nResolved threads: none\nFollow-up threads: none\nOverridden threads: none',
    sha: h2,
    token: secondTick.launched[0]!.token,
  });
  assert.equal(approveRes.status, 200, JSON.stringify(approveRes.body));

  const readyForProduct = await read(work.id);
  assert.equal(readyForProduct.autoDispatch?.review ?? null, null, 'code review request is satisfied');
  assert.equal(readyForProduct.autoDispatch?.product?.state, 'requested', 'product review request opens once code review approves and Builder check passed');
  assert.equal(readyForProduct.autoDispatch?.product?.kind, 'product', 'no new review kind');
  assert.equal(readyForProduct.autoDispatch?.product?.sha, h2);

  // 5. Next dispatch cycle launches product review and records its verdict + screenshot as today.
  const productTick = await dispatchOnce(work.id);
  assert.deepEqual(productTick.launched.map(entry => [entry.kind, entry.sha]), [['product', h2]], 'product review launches on the next cycle');
  const productRes = await post(productTick.launched[0]!.token, `work/${work.id}/review-verdict`, {
    event: 'APPROVE',
    body: 'Walked the dashboard; AC-1 met.\nScreenshot: preview-work-1.png',
    sha: h2,
    token: productTick.launched[0]!.token,
    screenshots: [{ name: 'preview-work-1.png', mediaType: 'image/png', bytes: png }],
  });
  assert.equal(productRes.status, 200, JSON.stringify(productRes.body));

  const shown = await apiOk(url, tokenOf(operator), `work/${work.id}`);
  assert.equal(shown.productReview?.verdict, 'approved', 'verdict shown on GET /api/work/:id as today');
  assert.equal(shown.productReview?.sha, h2);
  assert.deepEqual(shown.productReview?.screenshots, ['preview-work-1.png']);
  assert.equal(shown.autoDispatch?.product ?? null, null, 'product request settled after verdict');
});

test(`${proof} — normal-risk web/ head never deadlocks: code review runs before product review instead of deferring to post-merge, clears postMergeReview on approval, and product review launches next`, { timeout: 120_000 }, async () => {
  const { work, commit } = await assigned(2, 'bug', ['unit:web-fix', 'e2e:work-item-intake']);
  const head = await commit({ 'web/pages/work-details.tsx': 'export const page = "normal-risk-fix";\n' }, 'normal-risk web fix');
  assert.equal((await checkTrial(work, head, true)).body.passed, true);
  await engine.execute(worker, 'submit', work.id, { epoch: work.epoch, head }, randomUUID());

  const submitted = await read(work.id);
  assert.equal(submitted.postMergeReview, 'owed', 'a web-only change classifies as normal risk');
  assert.equal(submitted.autoDispatch?.review?.state, 'requested', 'code review request is open');
  assert.equal(submitted.autoDispatch?.product ?? null, null, 'no product review requested before code review approves');
  assert.equal(reviewedAfterMerge(submitted), false, 'a normal-risk head waiting on code review before product review is NOT deferred to post-merge');
  const actionBefore = nextAction(submitted, [submitted], new Date());
  assert.equal(actionBefore?.kind, 'request-review');
  assert.equal(actionBefore?.inputs.kind === 'request-review' ? actionBefore.inputs.requestId : null, submitted.autoDispatch!.review!.id, 'nextAction binds the open code review request');

  const tick1 = await dispatchOnce(work.id);
  assert.deepEqual(tick1.launched.map(entry => [entry.kind, entry.sha]), [['code', head]], 'code review launches on the normal-risk web head without deadlocking');

  const approved = await post(tick1.launched[0]!.token, `work/${work.id}/review-verdict`, {
    event: 'APPROVE',
    body: 'AC-1 met.\nResolved threads: none\nFollow-up threads: none\nOverridden threads: none',
    sha: head,
    token: tick1.launched[0]!.token,
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));

  const afterCode = await read(work.id);
  assert.equal(afterCode.postMergeReview, null, 'pre-merge approval clears postMergeReview so no duplicate post-merge review runs');
  assert.equal(afterCode.autoDispatch?.product?.state, 'requested', 'product review opens once code review approves');
  const actionAfter = nextAction(afterCode, [afterCode], new Date());
  assert.equal(actionAfter?.inputs.kind === 'request-review' ? actionAfter.inputs.requestId : null, afterCode.autoDispatch!.product!.id, 'nextAction now binds the open product review request');

  const tick2 = await dispatchOnce(work.id);
  assert.deepEqual(tick2.launched.map(entry => [entry.kind, entry.sha]), [['product', head]], 'product review launches on the next cycle');

  // Contrast: a normal-risk non-UI head still defers code review to post-merge.
  const { work: nonUi, commit: commitNonUi } = await assigned(3, 'bug', ['unit:non-ui-fix', 'e2e:work-item-intake']);
  const nonUiHead = await commitNonUi({ 'src/feature.ts': 'export const feature = "v2";\n' }, 'normal-risk src fix');
  assert.equal((await checkTrial(nonUi, nonUiHead, true)).body.passed, true);
  await engine.execute(worker, 'submit', nonUi.id, { epoch: nonUi.epoch, head: nonUiHead }, randomUUID());
  const storedNonUi = await read(nonUi.id);
  assert.equal(storedNonUi.postMergeReview, 'owed');
  assert.equal(reviewedAfterMerge(storedNonUi), true, 'a normal-risk head that owes no product review still merges without pre-merge code review');
});

test(`${proof} — inverse and edge cases: missing or stale Builder check, non-independent or earlier-head approval, outstanding change request, stale product request cancellation, carried approval, and could-not-run`, () => {
  const H1 = '1'.repeat(40), H2 = '2'.repeat(40), B = baseSha || 'b'.repeat(40);
  const at = '2026-12-12T00:00:00.000Z';
  const makeItem = (overrides: Partial<Work> = {}, reviews: NonNullable<Work['observation']>['reviews'] = []): Work => {
    const candidate = { sha: H2, baseSha: B, pr: 0, branch: 'mainworks/gy-99-1', author: 'worker-1' };
    return workFixture({
      id: randomUUID(), key: 'GY-99', type: 'feature', stage: 'review', epoch: 1,
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:product-review-verdict-shown'] }],
      candidate, submission: { epoch: 1, pr: 0 }, implementers: ['worker-1'],
      workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'worker-1' }],
      gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }],
      observation: observationFixture(candidate, { source: 'control-plane', at, mergeBase: B, files: ['web/pages/work-details.tsx'], reviews }),
      ...overrides,
    });
  };
  const approval = (sha = H2, reviewer = 'reviewer-1') => ({ id: 1, reviewer, state: 'APPROVED' as const, sha, submittedAt: at, source: 'control-plane' as const });

  // Approved code review on H2, but passedTrialCheck missing or naming earlier head H1 -> waiting, no request.
  for (const passedTrialCheck of [undefined, null, { head: H1, host: 'b', at }]) {
    const item = makeItem({ passedTrialCheck }, [approval(H2)]);
    assert.deepEqual(productReviewNeed(item).needed, false, `passedTrialCheck=${JSON.stringify(passedTrialCheck)}`);
    assert.equal(productReviewNeed(item).state, 'waiting');
    reconcileAutoDispatch(item, [item], new Date(at));
    assert.equal(item.autoDispatch?.product ?? null, null);
  }

  // Passing Builder check on H2, but code approval is on earlier head H1 or by an implementer -> waiting, no request.
  for (const reviews of [[approval(H1)], [approval(H2, 'worker-1')]]) {
    const item = makeItem({ passedTrialCheck: { head: H2, host: 'b', at } }, reviews);
    assert.equal(productReviewNeed(item).needed, false);
    assert.equal(productReviewNeed(item).state, 'waiting');
  }

  // Passing Builder check + approval alongside an outstanding CHANGES_REQUESTED on H2 -> waiting, no request.
  const conflicted = makeItem({ passedTrialCheck: { head: H2, host: 'b', at } }, [
    approval(H2, 'reviewer-1'),
    { id: 2, reviewer: 'reviewer-2', state: 'CHANGES_REQUESTED', sha: H2, submittedAt: at },
  ]);
  assert.equal(productReviewNeed(conflicted).needed, false);
  assert.equal(productReviewNeed(conflicted).state, 'waiting');

  // Inverse action: a standing product request from before this rule is cancelled when preconditions do not hold.
  const stale = makeItem({
    passedTrialCheck: { head: H1, host: 'b', at },
    autoDispatch: {
      review: null,
      product: { id: 'stale-product-req', kind: 'product', sha: H2, baseSha: B, policyRevision: 1, pr: 0, requestedAt: at, reason: 'old', state: 'requested' },
      producers: [], history: [],
    },
  }, [approval(H2)]);
  const transitions = reconcileAutoDispatch(stale, [stale], new Date(at));
  assert.equal(stale.autoDispatch?.product, null, 'stale product request is withdrawn');
  assert.ok(transitions.some(t => t.event === 'dispatch.cancelled' && t.request.id === 'stale-product-req'), 'cancellation recorded');

  // Carried code review approval + matching Builder check -> product review requested.
  const carried = makeItem({
    passedTrialCheck: { head: H2, host: 'b', at },
    baseRefresh: {
      from: { sha: H1, baseSha: B }, base: B, baseTree: '7'.repeat(40), policyRevision: 1, at,
      head: H2, conflict: null,
      carry: {
        from: { sha: H1, baseSha: B }, to: { sha: H2, baseSha: B }, policyRevision: 1, at, predecessor: B,
        changedFiles: [], reviewedFiles: ['web/pages/work-details.tsx'],
        approval: { carried: true, provider: 'github', reviewer: 'reviewer-1', sha: H1, originalSha: H1, reason: 'diff unchanged' },
        evidence: [],
      },
    },
  }, []);
  assert.equal(productReviewNeed(carried).needed, true, 'carried code approval satisfies the code-review precondition');
  assert.equal(productReviewNeed(carried).state, 'required');

  // could-not-run: waits while code review / Builder check are missing, retries once both hold.
  const couldNotRun = { sha: H2, baseSha: B, verdict: 'could-not-run' as const, reviewer: 'product-1', findings: 'no browser', screenshots: [], at };
  assert.equal(productReviewNeed(makeItem({ passedTrialCheck: { head: H2, host: 'b', at }, productReview: couldNotRun }, [])).needed, false, 'could-not-run still waits for code approval');
  assert.equal(productReviewNeed(makeItem({ passedTrialCheck: null, productReview: couldNotRun }, [approval(H2)])).needed, false, 'could-not-run still waits for Builder check');
  assert.equal(productReviewNeed(makeItem({ passedTrialCheck: { head: H2, host: 'b', at }, productReview: couldNotRun }, [approval(H2)])).needed, true, 'could-not-run retries once both hold');
});
