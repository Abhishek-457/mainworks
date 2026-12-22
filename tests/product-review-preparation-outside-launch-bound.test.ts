import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { installedMaster } from './helpers/installed-master.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { evaluate } from '../src/model-boundary/gates.js';
import type { Work } from '../src/model.js';
import { loadMasterConfig } from '../src/master/config.js';
import { boundedLaunch } from '../src/master/launch-bound.js';
import { launchReview, saveReviewerProfile } from '../src/reviewer.js';
import { freePort } from '../src/serve-app.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { dispatchEffectsFixture } from './helpers/dispatch-fixture.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-5200: on 12-07 GY-5170 and GY-5172 product reviews failed as 'the codex runtime on build-host did
// not acknowledge the launch within 300 s' while the time went to serving the head and taking its
// screenshots. The launch bound now starts when the product review hands off to the runtime: slow
// preparation is bounded by its own steps and reported as itself, never as a dead runtime.

const H = '5200'.padEnd(40, 'a'), B = 'b'.repeat(40);
const at = '2026-12-07T09:00:00.000Z';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function owesProductReview(key: string): Work {
  const candidate = { sha: H, baseSha: B, pr: 0, branch: `mainworks/${key.toLowerCase()}-1`, author: 'worker-1' };
  const item = workFixture({
    id: randomUUID(), key, title: `Feature ${key}`, priority: 1, stage: 'review', revision: 3, epoch: 1,
    criteria: [{ id: 'AC-1', text: 'Works end to end', proofs: ['e2e:smoke'] }],
    createdAt: at, updatedAt: at, stageEnteredAt: at, candidate, submission: { epoch: 1, pr: 0 }, gates: [], implementers: ['worker-1'],
    workspaces: [{ host: 'h', path: `/w/${key}`, branch: candidate.branch, epoch: 1, owner: 'worker-1' }],
    evidence: [{ id: 'e1', proof: 'e2e:smoke', sha: H, baseSha: B, policyRevision: 1, producer: 'merge-trial', trusted: true, result: 'pass', executed: 1, skipped: 0, at }],
    observation: observationFixture(candidate, { source: 'control-plane', at, reviews: [{ id: 1, reviewer: 'review-codex', state: 'APPROVED', sha: H, submittedAt: at }],
      protected: false, files: ['web/feature.ts'], mergeBase: B,
      scopeFiles: [{ path: 'web/feature.ts', status: 'added', sha: createHash('sha1').update(key).digest('hex'), additions: 10, deletions: 0, binary: false }] }),
    productReview: null,
  });
  item.gates = evaluate(item, [item], new Date(at)).gates;
  reconcileAutoDispatch(item, [item], new Date(at));
  return item;
}

test('unit:product-review-preparation-outside-launch-bound — the dispatch tick bounds only the hand-off to the runtime: slow preparation launches, a silent runtime is dead, a failed serve is the serve\'s', async () => {
  const { root } = await installedMaster('product-review-preparation-outside-launch-bound', { input: { cliPath: '/bin/true', herdrWorkspace: 'wP' } });
  await saveReviewerProfile(root, { name: 'product-reviewer', agentName: 'product-reviewer', kind: 'codex' });
  const config = { ...await loadMasterConfig(root), hostId: 'build-host' };
  const bound = 100;
  const tickWith = async (launchProductReview: (...args: never[]) => Promise<unknown>) => {
    const item = owesProductReview('GY-5170');
    assert.equal(item.autoDispatch?.product?.state, 'requested');
    const effects = dispatchEffectsFixture({
      snapshot: async () => ({ work: [item], now: at }),
      credentials: async () => ({}),
      launchReview: async () => { throw new Error('code review is already approved'); },
      launchProducer: async () => { throw new Error('no producer is needed'); },
      launchProductReview: launchProductReview as never,
    });
    return runDispatchTick(config, emptyDispatchCursor(config), effects, () => Date.parse(at), undefined, bound);
  };
  type Handoff = <T>(start: () => Promise<T>) => Promise<T>;

  // Serving the head and its screenshots take three bounds; the runtime then starts at once.
  const slow = await tickWith((async (_w: Work, _r: unknown, _p: unknown, _a: unknown, _o: string, handoff: Handoff) => {
    await sleep(bound * 3);
    return handoff(async () => ({ agentName: 'product-reviewer', pane: null }));
  }) as never);
  assert.deepEqual(slow.refused.map(entry => entry.reason), [], 'slow preparation is no dead runtime');
  assert.deepEqual(slow.launched.map(entry => [entry.work, entry.reason]), [['GY-5170', 'product review']]);

  // The runtime never acknowledges the hand-off: it is still the dead runtime.
  const dead = await tickWith((async (_w: Work, _r: unknown, _p: unknown, _a: unknown, _o: string, handoff: Handoff) => handoff(() => new Promise(() => {}))) as never);
  assert.deepEqual(dead.launched, []);
  assert.match(dead.refused[0]?.reason ?? '', /^the codex runtime on build-host did not acknowledge the launch of GY-5170: product review 5200a+ within its 100 ms launch bound/);

  // The serve step fails after the bound has passed: the failure names the serve, not the runtime.
  const serveFailed = await tickWith((async () => { await sleep(bound * 2); throw new Error('the head\'s serve did not answer http://127.0.0.1:4000/healthz within 30 s'); }) as never);
  assert.deepEqual(serveFailed.launched, []);
  assert.match(serveFailed.refused[0]?.reason ?? '', /the head's serve did not answer/);
  assert.doesNotMatch(serveFailed.refused[0]?.reason ?? '', /did not acknowledge the launch/);
});

// The real launch: launchReview builds and serves the head, and only the runtime's start runs under the bound.
let servePort: number;
const fx = useProductReviewFixture('product-review-preparation-outside-launch-bound', {
  criterionText: 'The dashboard answers',
  file: 'build.mjs',
  worktreeRoot: () => temporaryDirectory('product-review-preparation-checkouts'),
  async setup({ root, commit }) {
    servePort = await freePort();
    await writeFile(join(root, '.gitignore'), 'node_modules/\ndist/\n');
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'project', version: '1.0.0', scripts: { build: 'node build.mjs' } }));
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ name: 'project', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'project', version: '1.0.0' } } }));
    await writeFile(join(root, 'serve-it.mjs'), `import { createServer } from 'node:http';
createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<h1>served</h1>'); }).listen(${servePort}, '127.0.0.1');
`);
    await writeFile(join(root, 'mainworks.json'), JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: `http://127.0.0.1:${servePort}/healthz`, readySeconds: 30 } } }, null, 2));
    await writeFile(join(root, 'build.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\nwriteFileSync('dist/index.html', 'base');\n`);
    const base = commit('base');
    // The head's build takes well past the launch bound, as a build at load 110 does.
    await writeFile(join(root, 'build.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';\nawait new Promise(resolve => setTimeout(resolve, 1500));\nmkdirSync('dist', { recursive: true });\nwriteFileSync('dist/index.html', 'head');\n`);
    const slow = commit('a slow build');
    await writeFile(join(root, 'serve-it.mjs'), `console.error('serve-marker: the head does not start'); process.exit(1);\n`);
    const broken = commit('a serve that exits');
    await mkdir(join(root, 'node_modules'), { recursive: true });
    return { base, slow, broken };
  },
});

const run = async (command: string, args: string[], options?: { cwd?: string }) => {
  if (command === 'git' || command === 'node') return runGitOrNode(command, args, options);
  if (command === 'npm' && args[0] === 'run') return await promisify(execFile)('npm', args, { cwd: options!.cwd, encoding: 'utf8' }).then(result => result.stdout);
  throw new Error(`no ${command} ${args.join(' ')} here`);
};
const handoff = (boundMs: number) => <T>(start: () => Promise<T>) => boundedLaunch(start, { runtime: 'codex', host: 'build-host', subject: 'product review', boundMs });

test('a real product review whose build and serve outlast the launch bound launches once the runtime starts', async () => {
  const work = await fx.insert('GY-9520', fx.commits.slow);
  let sessions = 0;
  const exec: HeadlessExec = async () => { sessions += 1; return `{"verdict": "APPROVE", "body": "Product reviewed head ${fx.commits.slow}.", "findings": []}`; };
  const started = Date.now();
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: exec, headlessStartupMs: 0, product: true, handoff: handoff(500) });
  assert.ok(Date.now() - started > 1_500, 'the slow build ran before the hand-off');
  await fx.settled(launched.review);
  assert.equal(sessions, 1, 'the reviewer session started');
  await until(async () => !(await fetch(`http://127.0.0.1:${servePort}/`).then(() => true, () => false)), 'the served head to stop', 10_000, 25);
});

test('a real product review whose runtime never acknowledges still fails as a dead runtime', async () => {
  const work = await fx.insert('GY-9521', fx.commits.base);
  const exec: HeadlessExec = (_command, _args, options) => new Promise((_, reject) => options.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
  const error = await launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: exec, headlessStartupMs: () => new Promise(() => {}), product: true, handoff: handoff(300) }).then(() => null, failure => failure);
  assert.match(String(error?.message), /the codex runtime on build-host did not acknowledge the launch of product review within its 300 ms launch bound/);
});

test('a real product review whose serve fails reports the serve failure', async () => {
  const work = await fx.insert('GY-9522', fx.commits.broken);
  const error = await launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: async () => '', product: true, handoff: handoff(100) }).then(() => null, failure => failure);
  assert.ok(error, 'the launch failed');
  assert.doesNotMatch(String(error.message), /did not acknowledge the launch/);
  assert.match(String(error.message), /the serve command ended[^]*serve-marker: the head does not start/);
});
