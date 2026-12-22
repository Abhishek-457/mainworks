import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Principal, Work } from '../src/model.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import type { WorkerProfile } from '../src/master/profiles.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { dispatchWork, workerPrompt } from '../src/master/dispatch.js';
import { neededRework } from '../src/daemon/rework.js';
import { launchReview, readReviewLedger, reviewPrompt, reviewRetryPrompt, saveReviewerProfile } from '../src/reviewer.js';
import { clearRuns } from '../src/runner/registry.js';
import { GoalSeam } from '../web/pages/goals.js';
import { apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { recordedRuns } from './helpers/headless-runs.js';
import { installedMaster } from './helpers/installed-master.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5234: a goal's first item carries a seam spec — where the code goes, what to reuse, what is out
// of scope. The loop's snapshot read attaches it to each of the goal's items; the builder's prompt and
// the reviewer's criteria quote it, the goal page lists it, and a review that names a broken seam line
// as BLOCKING sends the item back to rework. A goal without one changes nothing.

const repository = 'owner/seams';
const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const master: Principal = { id: 'mainworks-master-seams-operator', role: 'operator-agent', scope: { repositories: [repository], workItems: ['*'] } };
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'s'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
const launcher = new URL('../bin/mainworks.mjs', import.meta.url).pathname;
const reviewer = 'review-claude-1';

let store: Store, engine: Engine, url: string;
useTestStore('goal-seam-spec', { repository, credentials }, ctx => {
  ({ store, engine, url } = ctx);
  engine.operatorAuthorizer = async (_db, _now, actor) => actor;
});
after(() => clearRuns());

const goal = 'Faster trials';
const seam = 'Code goes in src/merge-writer/trial-cache.ts.\nReuse src/child-runner.ts for every process.\nOut of scope: the dashboard (web/).';
const create = (body: Record<string, unknown>) => apiOk(url, tokenOf(admin), 'work', { body: { reason: 'fixture', type: 'feature', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:goal-seam-spec'] }], ...body } }) as Promise<Work>;
const snapshot = async (view: string) => ((await apiOk(url, tokenOf(coordinator), `work-snapshot?view=${view}`)) as { work: Work[] }).work;
const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
const builderPrompt = (work: Work) => workerPrompt({ cliPath: launcher }, work, { principal: 'mainworks-claude-1' }, 1);
const plane = (work: Work, head: string, base: string) => ({ head, baseTip: base, ...(work.goalSeam ? { seam: work.goalSeam } : {}) });
const codeReview = (work: Work, head: string, base: string) => reviewPrompt({ repository, cliPath: launcher }, { key: work.key, pr: 1, sha: head, baseSha: base, policyRevision: work.policyRevision }, undefined, undefined, work.criteria, undefined, ['src/a.ts'], null, null, null, plane(work, head, base));
const productReview = (work: Work, head: string, base: string) => reviewPrompt({ repository, cliPath: launcher }, { key: work.key, pr: 1, sha: head, baseSha: base, policyRevision: work.policyRevision }, undefined, undefined, work.criteria, undefined, ['web/a.tsx'], null, null, null, { ...plane(work, head, base), product: true, noApp: true });

test('e2e:goal-seam-spec — a goal\'s seam spec reaches the builder and reviewer of each of its items, shows on the goal page, a BLOCKING seam line sends the item to rework, and a goal without one changes nothing', async () => {
  // The Lead files the goal's first item with its seam, then a second item under the goal, and an item of a goal with none.
  const first = await create({ title: goal, goal, why: 'Trials finish sooner, so changes land sooner.', simplest: 'Cache the trial checkout.', seam });
  const second = await create({ title: 'Reuse the trial checkout', goal, why: 'A trial skips the clone.', simplest: 'Keep one checkout per base.' });
  const plain = await create({ title: 'Plain change', goal: 'Plain goal', why: 'Something users want.', simplest: 'One small edit.' });
  assert.equal((await stored(first.id)).seam, seam, 'the seam is stored on the goal\'s first item');

  // Revising the seam on the goal's first item reaches every item of the goal on the next read.
  const spec = `${seam}\nKeep the cache under .mainworks/trial-cache/.`;
  const current = await stored(first.id);
  await apiOk(url, tokenOf(admin), `work/${first.id}/requirements`, { body: { reason: 'tighten the seam', expectedPolicyRevision: current.policyRevision, criteria: current.criteria, dependencies: [], exclusiveResources: [], producerProofs: [], seam: spec } });
  assert.deepEqual((await snapshot('coordination')).filter(item => item.goal === goal).map(item => item.goalSeam), [spec, spec]);
  const lines = spec.split('\n');
  // A later item of the goal carrying a seam of its own does not replace the first item's.
  await create({ title: 'Late item', goal, why: 'A third change lands.', simplest: 'One small edit.', seam: 'Code goes in late.ts.' });
  assert.deepEqual((await snapshot('coordination')).filter(item => item.goal === goal).map(item => item.goalSeam), [spec, spec, spec]);

  // The loop's reads attach the goal's seam to each of its items, and to none of the other goal's.
  for (const view of ['coordination', 'bounded']) {
    const items = await snapshot(view);
    const by = (id: string) => items.find(item => item.id === id)!;
    assert.deepEqual([by(first.id).goalSeam, by(second.id).goalSeam, by(plain.id).goalSeam], [spec, spec, undefined], `${view} view`);
  }
  const itemOf = async (created: Work) => (await snapshot('coordination')).find(item => item.id === created.id)!;
  const [firstItem, secondItem, plainItem] = await Promise.all([first, second, plain].map(itemOf));

  // The builder's prompt quotes every seam line, for each item of the goal.
  for (const work of [firstItem, secondItem]) {
    const prompt = builderPrompt(work);
    for (const line of lines) assert.ok(prompt.includes(`- ${line}\n`), `${work.key}'s builder prompt lists: ${line}`);
    assert.match(prompt, /Your goal's seam spec says where the code goes, what to reuse and what is out of scope; stay inside it/);
  }
  // The reviewer's request judges each seam line as a criterion, in the code review and the product review.
  for (const work of [firstItem, secondItem]) {
    for (const prompt of [codeReview(work, 'a'.repeat(40), 'b'.repeat(40)), productReview(work, 'a'.repeat(40), 'b'.repeat(40))]) {
      for (const line of lines) assert.ok(prompt.includes(`- ${line}\n`), `${work.key}'s review request lists: ${line}`);
      assert.match(prompt, /The goal's seam spec is a criterion too; a change that breaks one of its lines is REQUEST_CHANGES, with a BLOCKING: line naming the seam line it breaks:\n/s);
    }
  }

  // A goal without a seam changes nothing: the prompts are those of the same item with no goal at all.
  const { goal: _goal, ...goalless } = plainItem;
  assert.equal(builderPrompt(plainItem), builderPrompt(goalless as Work));
  assert.equal(codeReview(plainItem, 'a'.repeat(40), 'b'.repeat(40)), codeReview(goalless as Work, 'a'.repeat(40), 'b'.repeat(40)));
  assert.equal(productReview(plainItem, 'a'.repeat(40), 'b'.repeat(40)), productReview(goalless as Work, 'a'.repeat(40), 'b'.repeat(40)));
  assert.doesNotMatch(builderPrompt(plainItem) + codeReview(plainItem, 'a'.repeat(40), 'b'.repeat(40)), /seam spec/);

  // One item's read carries its goal's seam too: the goal page reads it from the goal's first item; the other goal's item reads none.
  const read = await apiOk(url, tokenOf(admin), `work/${first.key}`) as Work;
  assert.equal(read.goalSeam, spec);
  assert.equal(((await apiOk(url, tokenOf(admin), `work/${second.key}`)) as Work).goalSeam, spec);
  assert.equal(((await apiOk(url, tokenOf(admin), `work/${plain.key}`)) as Work).goalSeam, undefined);
  const page = renderToStaticMarkup(createElement(GoalSeam, { seam: read.goalSeam! }));
  assert.match(page, /<section class="panel goal-seam" aria-label="Seam spec"><h2>Seam spec<\/h2><ul>/);
  for (const line of lines) assert.ok(page.includes(`<li>${line}</li>`), `the goal page lists: ${line}`);

  // The loop's own launchers, over a master on a real repository bound to this control plane: the
  // launch registers on it and the verdict posts to it through the real routes.
  await mkdir(join(process.cwd(), '.mainworks'), { recursive: true });
  const checkout = await gitRepo({ label: 'goal-seam-master', files: { 'README.md': 'Seam spec.\n' } });
  checkout.git('remote', 'add', 'origin', `https://github.com/${repository}.git`);
  const { root, git, token } = await installedMaster('goal-seam-master', {
    root: checkout.root,
    fetcher: (async () => new Response(JSON.stringify({ actor: coordinator, repository, baseBranch: 'main', githubAppId: 1234 }))) as typeof fetch,
    input: { url, token: tokenOf(coordinator), herdrWorkspace: 'wE', run: { worktreeRoot: await temporaryDirectory('goal-seam-checkouts', join(process.cwd(), '.mainworks')) } },
  });
  await saveReviewerProfile(root, { name: 'reviewer-claude', agentName: reviewer, kind: 'claude', agentArgs: ['--setting-sources', 'user'] });
  const fleet = (role: 'worker' | 'reviewer', runtime: string) => registryFixture(hostname(), [runtime], [role]).probe;
  /** Git really runs, as the launcher's own child; a headless launch opens no pane, so Herdr is a refusal. */
  const run = (command: string, args: string[], options?: { cwd?: string }) => {
    if (command === 'git') return execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd });
    throw new Error(`no ${command} here: a headless launch opens no pane`);
  };

  // A builder the loop dispatches for an item of the goal reads every seam line; one for the other goal reads none.
  for (const item of [firstItem, plainItem]) await apiOk(url, tokenOf(admin), `work/${item.id}/ready`, { body: {} });
  const requests: string[] = [];
  for (const created of [first, plain]) {
    const item = await itemOf(created), worker = recordedRuns();
    const profile: WorkerProfile = { name: 'builder', principal: 'mainworks-claude-1', agentName: `builder-${item.key.toLowerCase()}`, mode: 'launch', kind: 'opencode', credentialFile: await token('worker'), agentArgs: [], approvals: 'auto', environment: {} };
    await dispatchWork(root, item, profile, { allWork: await snapshot('coordination'), prepare: async () => ({ epoch: 4, path: join(root, 'assigned'), base: 'c'.repeat(40) }), release: async () => {}, headless: worker.exec, probe: fleet('worker', 'opencode') });
    requests.push(worker.runs[0]!.request);
  }
  for (const line of lines) assert.ok(requests[0]!.includes(`- ${line}\n`), `the dispatched builder's request lists: ${line}`);
  assert.match(requests[0]!, /Your goal's seam spec says where the code goes/);
  assert.doesNotMatch(requests[1]!, /seam spec/, 'the other goal\'s builder reads no seam');

  // A reviewer the loop launches for an item of the goal judges the real diff by the seam: a change
  // outside it, named BLOCKING, returns the item to a builder. The base is the repository's first
  // commit and the head adds one file outside the seam.
  const base = git('rev-parse', 'HEAD');
  await mkdir(join(root, 'src/store'), { recursive: true });
  await writeFile(join(root, 'src/store/pools.ts'), 'export const pool = "cache lives here";\n');
  git('add', '-A'); git('commit', '-qm', 'head'); const head = git('rev-parse', 'HEAD'); git('checkout', '-q', base);
  git('update-ref', 'refs/remotes/origin/main', base);
  const submitted = async (item: Work, pr: number) => {
    const candidate = { sha: head, baseSha: base, pr, branch: `mainworks/${item.key.toLowerCase()}-1`, author: 'mainworks-claude-1' };
    await store.pool.query('UPDATE work_items SET document = document || $2::jsonb WHERE id=$1', [item.id, JSON.stringify({
      stage: 'review', ready: true, epoch: 1, candidate, submission: { epoch: 1, pr }, implementers: ['mainworks-claude-1'],
      // A submitted head carries the passing Builder trial check that let it reach review (GY-5609).
      passedTrialCheck: { head, host: 'fixture', at: new Date().toISOString() },
      workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'mainworks-claude-1' }],
      observation: observationFixture(candidate, { source: 'control-plane', protected: false, files: ['src/store/pools.ts'], scopeFiles: [{ path: 'src/store/pools.ts', status: 'added', sha: head, additions: 1, deletions: 0, binary: false }] }) })]);
    return itemOf(item);
  };
  /** A headless reviewer runtime: each run answers `answer`, recording the request it was started on. */
  const runtime = (answer: string) => {
    const requests: string[] = [];
    const exec: HeadlessExec = async (_command, args) => { requests.push(args.at(-1)!); return answer; };
    return { exec, requests };
  };
  const settled = async (id: string) => {
    let found: Awaited<ReturnType<typeof readReviewLedger>>['reviews'][number] | undefined;
    await until(async () => {
      found = (await readReviewLedger(root)).reviews.find(record => record.id === id && (record.verdict || record.state !== 'pending'));
      return !!found;
    }, 'the review run to end', 30_000, 20);
    return found!;
  };
  const breaking = `src/store/pools.ts:1 — breaks the seam line "Code goes in src/merge-writer/trial-cache.ts.": the cache lives in the pool module`;
  const verdict = (answer: { verdict: 'BLOCKING' | 'APPROVE'; findings: string[] }) => `Judged the diff.\n${JSON.stringify({ body: `Reviewed head ${head} against base ${base}. AC-1 met.`, ...answer })}`;
  const reviewed = runtime(verdict({ verdict: 'BLOCKING', findings: [breaking] }));
  const launch = await launchReview(root, await submitted(first, 7), 'reviewer-claude', [], new Date().toISOString(), { run, probe: fleet('reviewer', 'claude'), headless: reviewed.exec, requestId: randomUUID() });
  const record = await settled(launch.review);
  const request = reviewed.requests[0]!;
  assert.ok(request.includes(`git diff ${base} ${head}`) && request.includes('+export const pool = "cache lives here";'), 'the reviewer judges the real diff');
  for (const line of lines) assert.ok(request.includes(`- ${line}\n`), `the launched reviewer's request lists: ${line}`);
  assert.match(request, /The goal's seam spec is a criterion too; a change that breaks one of its lines is REQUEST_CHANGES/s);
  // The launch keeps the seam with its review inputs, so the launcher's re-prompt carries it too.
  assert.equal(record.reviewInputs?.seam, spec, 'the launch records the seam with its review inputs');
  assert.equal(record.verdict?.state, 'CHANGES_REQUESTED', 'the verdict reached the control plane under the reviewer identity');
  const retry = reviewRetryPrompt(repository, record, record.reviewInputs!.criteria, launcher);
  for (const line of lines) assert.ok(retry.includes(`- ${line}\n`), `the retry prompt lists: ${line}`);
  const rework = neededRework(await stored(first.id));
  assert.ok(rework, 'the standing change request calls for rework');
  assert.match(rework.reason, new RegExp(`BLOCKING: ${breaking.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  await engine.execute(master, 'rework', first.id, { previousWorkerStopped: true, binding: rework.binding, reason: rework.reason }, randomUUID());
  const returned = await stored(first.id);
  assert.equal(returned.reworkRequested, true, 'the item returns to a builder');
  assert.match(returned.lastRework?.reason ?? JSON.stringify(returned), /breaks the seam line/);

  // The other goal's item is reviewed as before: no seam in the request, in the launch's inputs or in the retry.
  const approving = runtime(verdict({ verdict: 'APPROVE', findings: [] }));
  const plainLaunch = await launchReview(root, await submitted(plain, 8), 'reviewer-claude', [], new Date().toISOString(), { run, probe: fleet('reviewer', 'claude'), headless: approving.exec, requestId: randomUUID() });
  const plainRecord = await settled(plainLaunch.review);
  assert.doesNotMatch(approving.requests[0]!, /seam spec/);
  assert.equal(plainRecord.reviewInputs?.seam, undefined);
  assert.doesNotMatch(reviewRetryPrompt(repository, plainRecord, plainRecord.reviewInputs!.criteria, launcher), /seam spec/);
  assert.equal(neededRework(await stored(plain.id)), null, 'an approved item is not reworked');
});
