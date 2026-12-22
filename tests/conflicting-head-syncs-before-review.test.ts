import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { measuredFlow } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { workFixture } from './helpers/work-fixture.js';
import { dispatchEffectsFixture } from './helpers/dispatch-fixture.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';

// GY-5765: before a code or product reviewer launches, the loop dry-run merges the submitted head
// onto main's tip. A head that conflicts goes back to its Builder as a sync naming the conflicting
// paths, with no reviewer launched, and the flow counts it under 'base moved', not as a review
// refusal. A head that merges cleanly launches its reviewer as before.

const repository = 'owner/project';
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const operator: Principal = { id: 'mainworks-master-operator', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: [repository], workItems: ['*'] } } as Principal;
const tokens = { coordinator: `coordinator-${'c'.repeat(32)}`, operator: `operator-${'o'.repeat(32)}` };
let store: Store, engine: Engine, url: string;
useTestStore('conflicting-head-syncs-before-review', { repository, credentials: [{ ...coordinator, token: tokens.coordinator }, { ...operator, token: tokens.operator }] }, ctx => {
  ({ store, engine, url } = ctx);
  engine.operatorAuthorizer = async (_db, _now, actor) => actor;
});

const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;

test('e2e:conflicting-head-syncs-before-review — a head conflicting with main goes back as a sync naming its paths before code or product review, counted as base moved; a clean head launches its reviewer', async () => {
  // A real repository: main moves after both heads are cut; one head edits the same line main did.
  const { root, git } = await gitRepo({ label: 'conflicting-head-root', files: { 'src/worker-check.ts': 'export const check = 1;\n', 'README.md': 'readme\n' } });
  const commit = (message: string) => { git('add', '.'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  const base = git('rev-parse', 'HEAD');
  await writeFile(join(root, 'src/worker-check.ts'), 'export const check = 2;\n');
  const mainTip = commit('main changes the check');
  git('checkout', '-q', base);
  await writeFile(join(root, 'src/worker-check.ts'), 'export const check = 3;\n');
  const conflicting = commit('the head changes the check too');
  git('checkout', '-q', base);
  await writeFile(join(root, 'README.md'), 'readme, edited\n');
  const clean = commit('the head changes the readme');
  git('checkout', '-q', mainTip);
  git('update-ref', 'refs/remotes/origin/main', mainTip);

  const secrets = await temporaryDirectory('conflicting-head-secrets');
  const credential = async (name: keyof typeof tokens) => { const file = join(secrets, `${name}.token`); await writeFile(file, tokens[name], { mode: 0o600 }); return file; };
  const config = loopConfig({ url, repository, credentialFile: await credential('coordinator'), herdrWorkspace: 'wA',
    operatorAgent: { id: operator.id, credentialFile: await credential('operator') },
    reviewer: { appId: 4242, installationId: 99, slug: 'mainworks-reviewer', credentialFile: '/outside/reviewer.json', boundAt: '2026-09-01T00:00:00.000Z' },
    reviewers: [{ name: 'claude-reviewer', agentName: 'review-claude', kind: 'claude', approvals: 'auto' }], run: { reviewerProfile: 'claude-reviewer' } });
  await mkdir(join(root, '.mainworks'), { recursive: true });
  await writeFile(join(root, '.mainworks/master.json'), JSON.stringify(config), { mode: 0o600 });

  // Submitted items whose code or product review is requested. Their last observation still names the base they
  // were cut from, which both merge onto cleanly (GY-5799's shape): only main's current tip, fetched at dispatch,
  // shows the conflict. The product request is on the same conflicting head, which code review already approved.
  const item = async (key: string, head: string, kind: 'review' | 'product' = 'review') => {
    const candidate = { sha: head, baseSha: base, pr: 7, branch: `mainworks/${key.toLowerCase()}-1`, author: 'mainworks-claude-1' };
    const at = new Date().toISOString();
    const request = { id: randomUUID(), kind, provider: 'github', sha: head, baseSha: base, policyRevision: 1, pr: 7, state: 'requested', requestedAt: at,
      reason: kind === 'product' ? 'product review is required before this user-facing change merges' : 'the head needs a review' };
    const work = workFixture({ id: randomUUID(), key, stage: 'review', epoch: 1, candidate, submission: { epoch: 1, pr: 7 }, implementers: ['mainworks-claude-1'],
      workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'mainworks-claude-1' }],
      observation: { source: 'control-plane', at, candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false, files: [], baseTip: base, baseTipContained: true } as never,
      autoDispatch: kind === 'product'
        ? { review: null, product: request, producers: [], history: [] } as never
        : { review: request, producers: [], history: [] } as never });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
    return work;
  };
  const conflictingItem = await item('GY-9701', conflicting), cleanItem = await item('GY-9702', clean);
  const conflictingProductItem = await item('GY-9703', conflicting, 'product');

  // The loop's real dispatch tick and effects, over the real repository and control plane; only the reviewer runtime is a stub.
  const launched: string[] = [];
  const mutate = async (path: string, body: unknown) => { const [, id, command] = path.split('/'); return engine.execute(coordinator, command as never, decodeURIComponent(id!), body, randomUUID()); };
  const production = dispatchEffects(root, () => config, { snapshot: async () => ({ work: [await stored(conflictingItem.id), await stored(cleanItem.id), await stored(conflictingProductItem.id)], now: new Date().toISOString() }), mutate });
  const tick = await runDispatchTick(config, emptyDispatchCursor(config), { ...production, ...dispatchEffectsFixture({
    snapshot: production.snapshot, inventory: undefined, credentials: async () => ({}), recordSession: async () => ({}),
    launchReview: async work => { launched.push(work.key); return { pane: 'wA:p1' }; },
    launchProductReview: async work => { launched.push(`product:${work.key}`); return { pane: 'wA:p2' }; } }) });

  // AC-1: the conflicting head returns to its Builder as a sync naming the conflicting path; no reviewer launches on it.
  assert.ok(!launched.includes('GY-9701'), 'no reviewer is launched on the conflicting head');
  const returned = await stored(conflictingItem.id);
  assert.equal(returned.reworkRequested, true, `the conflicting head goes back to a worker; the tick ${JSON.stringify([tick.waiting, tick.refused])}`);
  assert.match(returned.lastRework!.reason, /conflicts with main tip [0-9a-f]{12} in src\/worker-check\.ts\. The base moved: run sync GY-9701/);
  assert.equal(returned.lastRework!.binding, `${conflicting}:sync:${mainTip}`);
  assert.ok(tick.waiting.some(entry => entry.work === 'GY-9701' && /returned to its Builder before review/.test(entry.reason)));
  assert.ok(!tick.refused.some(entry => entry.work === 'GY-9701'), 'the sync is not a launch refusal');

  // AC-3: the clean head launches its reviewer as today and is not sent back.
  assert.deepEqual(launched, ['GY-9702'], `the clean head launched its reviewer; the tick ${JSON.stringify([tick.waiting, tick.refused])}`);
  assert.equal((await stored(cleanItem.id)).reworkRequested, false);

  // AC-1: a product review runs the same dry-run before its reviewer launches, even though code review approved
  // the head; a head main has since moved under goes back as a sync and no product reviewer launches on it.
  assert.ok(!launched.includes('product:GY-9703'), 'no product reviewer is launched on the conflicting head');
  const returnedProduct = await stored(conflictingProductItem.id);
  assert.equal(returnedProduct.reworkRequested, true, `the conflicting product head goes back to a worker; the tick ${JSON.stringify([tick.waiting, tick.refused])}`);
  assert.match(returnedProduct.lastRework!.reason, /conflicts with main tip [0-9a-f]{12} in src\/worker-check\.ts\. The base moved: run sync GY-9703/);
  assert.equal(returnedProduct.lastRework!.binding, `${conflicting}:sync:${mainTip}`);
  assert.ok(tick.waiting.some(entry => entry.work === 'GY-9703' && /returned to its Builder before review/.test(entry.reason)));
  assert.ok(!tick.refused.some(entry => entry.work === 'GY-9703'), 'the product sync is not a launch refusal');

  // AC-2: lead status flow rework counts each return under 'base moved', not as a review refusal.
  const flow = (await measuredFlow(url, tokens.coordinator))['6h'];
  assert.equal(flow.rework['base moved'], 2, JSON.stringify(flow.rework));
  assert.equal(flow.rework.review, 0, JSON.stringify(flow.rework));
});
