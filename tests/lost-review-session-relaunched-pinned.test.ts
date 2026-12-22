import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listen } from './helpers/http-server.js';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { until } from './helpers/until.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import type { Principal, Work } from '../src/model.js';
import { readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import { liveRun } from '../src/runner/registry.js';
import { headlessAttempts, spawnHeadless } from '../src/headless-session.js';
import { headlessInventory } from '../src/session-inventory.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import type { Store } from '../src/store.js';
import { workFixture } from './helpers/work-fixture.js';
import { apiOk } from './helpers/api.js';

// GY-4647: pin the race in tests/lost-review-session-relaunched.test.ts.
// On the base tip, startHeadlessSession called endRun() as soon as the headless promise rejected,
// while launchReview's settlement (releasing the registry session and writing the ledger's
// "stopped without a verdict" failure) was still in flight. A dispatch tick running in that window
// saw !liveRun() and an ended registry session, so reconcileReviews overwrote the ledger resolution
// with "exited and its registry session ... is ended" and dropped the headless failure reason.

const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const coordinatorToken = `${coordinator.id}-token-${'x'.repeat(32)}`;
const now = () => new Date().toISOString();
let store: Store, registry: AgentRegistry;
let root: string, scratch: string, bin: string, home: string, base: string, head: string, url: string, hostId: string;
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));

useTestStore('lost-review-session-relaunched-pinned', { credentials: [{ ...coordinator, token: coordinatorToken }] }, async ctx => {
  ({ store, url } = ctx); ctx.engine.gitRunner = null;
  await mkdir(join(process.cwd(), '.mainworks'), { recursive: true });
  scratch = await temporaryDirectory('lost-review-session-pinned', join(process.cwd(), '.mainworks'));
  root = await temporaryDirectory('coordinator', scratch);
  bin = await temporaryDirectory('bin', scratch);
  home = await temporaryDirectory('stand-in', scratch);
  const { git, head: tip } = await gitRepo({ root, files: { 'README.md': 'Named spec file.' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  base = tip; git('update-ref', 'refs/remotes/origin/main', base);
  await writeFile(join(root, 'Dockerfile'), 'export const flag = "held";');
  git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'head');
  head = git('rev-parse', 'HEAD'); git('checkout', '-q', base);
  await writeFile(join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-key' } }));
  await writeFile(join(bin, 'claude'), `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('Reply with the single word OK.')) { console.log('OK'); process.exit(0); }
fs.appendFileSync(process.env.RUNTIME_HOME + '/starts', '1');
if (fs.readFileSync(process.env.RUNTIME_HOME + '/starts', 'utf8').length <= ${headlessAttempts}) process.exit(0);
(async () => {
while (!fs.existsSync(process.env.RUNTIME_HOME + '/release')) { process.stderr.write('reading the diff\\n'); await new Promise(resolve => setTimeout(resolve, 20)); }
console.log(JSON.stringify({ verdict: 'APPROVE', body: 'Reviewed head ${head} against base ${base}. AC-1 met.', findings: [] }));
})();
`, { mode: 0o755 });
  registry = new AgentRegistry(store);
});

const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;

function startProxy(upstream: string, gate: (method: string, path: string, body: string) => Promise<void>) {
  return listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    await gate(req.method ?? 'GET', req.url ?? '/', body);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (key === 'host' || value === undefined) continue;
      headers[key] = Array.isArray(value) ? value.join(', ') : value;
    }
    const response = await fetch(`${upstream}${req.url ?? '/'}`, {
      method: req.method,
      headers,
      ...(req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {}),
    });
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      if (key !== 'transfer-encoding' && key !== 'content-encoding') res.setHeader(key, value);
    });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
}

test('unit:lost-review-session-relaunched-pinned — liveRun stays active until settleHeadlessReview finishes writing the ledger, so a concurrent tick cannot overwrite the lost resolution', async () => {
  let markSettlementInFlight!: () => void;
  let releaseSettlement!: () => void;
  const settlementInFlight = new Promise<void>(resolve => { markSettlementInFlight = resolve; });
  const settlementReleased = new Promise<void>(resolve => { releaseSettlement = resolve; });
  let heldOnce = false;

  const proxy = await startProxy(url, async (method, path, body) => {
    if (!heldOnce && method === 'POST' && path.endsWith('/reviews') && body.includes('stopped without a verdict')) {
      heldOnce = true;
      markSettlementInFlight();
      await settlementReleased;
    }
  });

  try {
    await setupMaster(root, { url: proxy.url, token: coordinatorToken, cliPath: launcher, credentialDirectory: await temporaryDirectory('credentials', scratch), herdrWorkspace: 'w', run: { worktreeRoot: await temporaryDirectory('checkouts', scratch) } });
    hostId = (await loadMasterConfig(root)).hostId;
    await saveReviewerProfile(root, { name: 'first-reviewer', agentName: 'first-reviewer', kind: 'claude', agentArgs: [] });
    await saveReviewerProfile(root, { name: 'second-reviewer', agentName: 'second-reviewer', kind: 'claude', agentArgs: [] });
    await registry.mutate(coordinator, 'apply', {
      runtimes: [{ name: 'stand-in', launch: { kind: 'claude', args: [], headlessArgs: ['one-task', '--prompt', '{request}'], environment: { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, homeVariable: 'RUNTIME_HOME', modelFlag: '--model', toolsFlag: '--tools' } }],
      accounts: [{ enabled: true, maxSessions: null, name: 'stand-in', runtime: 'stand-in', model: 'fixture', credential: { host: hostId, home } }],
      models: [{ name: 'fixture', id: 'fixture-model' }],
      roles: [{ name: 'reviewer', accounts: ['stand-in'], concurrency: 4, policy: { args: [], tools: ['read'] } }], reason: 'fixture reviewer',
    }, randomUUID());
    await registry.observe(coordinator, { host: hostId, observations: [{ account: 'stand-in', quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null } }] }, randomUUID());

    const candidate = { sha: head, baseSha: base, pr: 7, branch: 'mainworks/gy-7-1', author: 'mainworks-claude-1' };
    const work = workFixture({
      id: randomUUID(), key: 'GY-9901', title: 'Lost reviewer race pinned', priority: 1,
      criteria: [{ id: 'AC-1', text: 'The flag reads held', proofs: ['unit:works'] }],
      stage: 'review', revision: 3, createdAt: now(), updatedAt: now(), stageEnteredAt: now(), epoch: 1,
      workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'mainworks-claude-1' }],
      candidate, submission: { epoch: 1, pr: 7 }, gates: [], implementers: ['mainworks-claude-1'],
      observation: {
        source: 'control-plane', at: now(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
        files: ['Dockerfile'], scopeFiles: [{ path: 'Dockerfile', status: 'added', sha: head, additions: 1, deletions: 0, binary: false }], baseTip: base, baseTipContained: true,
      } as never,
    });
    const request = { id: randomUUID(), kind: 'review' as const, provider: 'github' as const, reason: 'fixture needs independent review', pr: 7, sha: head, baseSha: base, policyRevision: 1, state: 'requested' as const, requestedAt: now(), requestedBy: 'mainworks', attempts: 0 };
    work.autoDispatch = { review: request, producers: [], history: [] };
    await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);

    const config = { ...await loadMasterConfig(root) };
    config.run = { ...config.run, reviewerProfile: 'first-reviewer' };
    const mutate = (path: string, body: unknown) => apiOk(proxy.url, coordinatorToken, path, { body });
    const run = (command: string, args: string[], options?: { cwd?: string }) => execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd });
    const effects = dispatchEffects(root, config, { snapshot: async () => ({ work: [await stored(work.id)], now: now() }), mutate, run, headless: spawnHeadless });
    effects.inventory = async () => headlessInventory();
    const cursor = emptyDispatchCursor(config);

    const first = await runDispatchTick(config, cursor, effects);
    assert.deepEqual(first.launched.map(entry => entry.profile), ['first-reviewer'], JSON.stringify(first));
    const lost = (await readReviewLedger(root)).reviews[0];

    // Wait until settleHeadlessReview's ledger write is in flight and held by the proxy seam.
    await settlementInFlight;

    // While settlement is in flight, the run must still appear live and a concurrent tick must not
    // overwrite its ledger record or relaunch it prematurely.
    const liveDuringSettlement = liveRun(lost.agentName);
    const during = await runDispatchTick(config, cursor, effects);

    // Release the held ledger write so settlement can complete cleanly even if assertions fail below.
    releaseSettlement();

    assert.ok(liveDuringSettlement, 'liveRun must stay active while settleHeadlessReview is writing the ledger');
    assert.deepEqual(during.launched, [], `a tick running during settlement must not relaunch: ${JSON.stringify(during)}`);

    await until(() => !liveRun(lost.agentName), 'the stand-in reviewer finishes settling', 10_000, 25);

    const second = await runDispatchTick(config, cursor, effects);
    assert.deepEqual(second.launched.map(entry => [entry.work, entry.profile]), [['GY-9901', 'second-reviewer']], JSON.stringify(second));
    const ledger = (await readReviewLedger(root)).reviews;
    assert.deepEqual(ledger.map(record => [record.profile, record.state]), [['first-reviewer', 'failed'], ['second-reviewer', 'pending']]);
    assert.match(ledger[0].resolution ?? '', /^lost: the reviewer headless run \(first-reviewer[^)]*\) stopped without a verdict/, ledger[0].resolution);

    const working = ledger[1];
    await writeFile(join(home, 'release'), '');
    await until(() => !liveRun(working.agentName), 'the relaunched reviewer exits', 10_000, 25);
  } finally {
    releaseSettlement();
    await writeFile(join(home, 'release'), '').catch(() => {});
    await proxy.close();
  }
});
