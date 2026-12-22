import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { brokenShellAttention } from '../src/cli/master-status.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import type { MasterConfig } from '../src/master/profiles.js';
import type { Principal, Work } from '../src/model.js';
import { readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import { liveRun } from '../src/runner/registry.js';
import { spawnHeadless } from '../src/headless-session.js';
import { headlessInventory } from '../src/session-inventory.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import type { Store } from '../src/store.js';
import { workFixture } from './helpers/work-fixture.js';
import { stateDirectory } from '../src/install/layout.js';
import { apiOk } from './helpers/api.js';
import { until } from './helpers/until.js';

// GY-5260: every pi reviewer launch on a host failed in confinement with 'execvp .../mise/installs/pi/latest/pi:
// Permission denied', and each failure burned one of the item's review attempts. A runtime reached through
// mise's 'latest' symlink launches by its real folder inside the confinement; a binary the confinement cannot
// start is a launch failure of that runtime on that host, and the same dispatch moves the review to another
// reviewer account without charging the item.

const execFileAsync = promisify(execFile);
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const coordinatorToken = `${coordinator.id}-token-${'x'.repeat(32)}`;
const now = () => new Date().toISOString();
/** The registry's reason for a runtime the confinement could not start on a host (src/model/account-quota.ts). */
const launchFailurePrefix = 'runtime launch failed on this host: ';
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
let store: Store, registry: AgentRegistry, masterConfig: MasterConfig, url: string;
let root: string, scratch: string, bin: string, mise: string, elsewhere: string, pi: string, base: string, head: string;
const homes = new Map<string, string>();

useTestStore('confined-runtime-through-symlink', { credentials: [{ ...coordinator, token: coordinatorToken }], storeOptions: { migrated: true } }, async ctx => {
  ({ store, url } = ctx); ctx.engine.gitRunner = null;
  // Under the checkout: visible inside the confinement, which mounts its own temporary filesystem.
  await mkdir(join(process.cwd(), '.mainworks'), { recursive: true });
  scratch = await temporaryDirectory('confined-runtime-symlink', join(process.cwd(), '.mainworks'));
  const credentials = await temporaryDirectory('credentials', scratch), checkouts = await temporaryDirectory('checkouts', scratch);
  [root, bin, mise, elsewhere] = await Promise.all(['coordinator', 'bin', 'mise', 'elsewhere'].map(label => temporaryDirectory(label, scratch)));
  const { git, head: tip } = await gitRepo({ root, files: { 'README.md': 'Named spec file.' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  git('update-ref', 'refs/remotes/origin/main', tip);
  await writeFile(join(root, 'Dockerfile'), 'FROM scratch\n');
  git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'head');
  base = tip; head = git('rev-parse', 'HEAD'); git('checkout', '-q', tip);
  await setupMaster(root, { url, token: coordinatorToken, cliPath: launcher, credentialDirectory: credentials, herdrWorkspace: 'w', run: { worktreeRoot: checkouts } });
  registry = new AgentRegistry(store);
  await saveReviewerProfile(root, { name: 'reviewer', agentName: 'independent-reviewer', kind: 'claude', agentArgs: [] });
  masterConfig = await loadMasterConfig(root);
  // mise's layout on a host: shims that run the install through installs/pi/latest (a symlink into another directory),
  // a `mise` that cannot say which install is current, and the real binary in that other directory.
  await mkdir(join(mise, 'shims'));
  await mkdir(join(mise, 'installs', 'pi'), { recursive: true });
  await mkdir(join(elsewhere, '1.8.0', 'bin'), { recursive: true });
  await symlink(join(elsewhere, '1.8.0'), join(mise, 'installs', 'pi', 'latest'));
  await writeFile(join(mise, 'shims', 'pi'), `#!/bin/sh\nexec "${join(mise, 'installs', 'pi', 'latest', 'bin', 'pi')}" "$@"\n`, { mode: 0o755 });
  await writeFile(join(mise, 'shims', 'mise'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  pi = join(elsewhere, '1.8.0', 'bin', 'pi');
});

/** A runtime that answers a live check, records the path it was started by and its mount namespace, then `tail`. */
const stub = (tail: string) => `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "Reply with the single word OK." ]; then printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"OK"}]}}'; exit 0; fi
done
{ printf '%s\\n' "$0"; readlink /proc/self/ns/mnt; } > "$RUNTIME_HOME/started.tmp"
mv -f "$RUNTIME_HOME/started.tmp" "$RUNTIME_HOME/started"
${tail}
`;
const approving = () => `printf '%s\\n' '${JSON.stringify({ verdict: 'APPROVE', body: `Reviewed head ${head} against base ${base}. AC-1 met.`, findings: [] })}'`;

/** Registry reviewer accounts in order, each its own runtime: a `pi` one runs the binary behind mise's latest symlink, a `claude` one a plain binary on PATH. */
async function configure(entries: { name: string; kind: 'pi' | 'claude'; shares?: string; tail?: string }[]) {
  const accounts = (await registry.document(coordinator)).accounts.filter(account => !entries.some(entry => entry.name === account.name)).map(({ quota, quotaDecision, smoke, unjudged, ...account }) => ({ ...account, enabled: false }));
  const built = await Promise.all(entries.map(async entry => {
    const home = await temporaryDirectory(entry.name, scratch); homes.set(entry.name, home);
    await writeFile(join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-key' } }));
    // GY-5783: a Pi review starts with its model's key, so each Pi account names one in its login file as a
    // logged-in account does; the key is the launch's precondition, never what the case exercises.
    if (entry.kind === 'pi') await writeFile(join(home, 'auth.json'), JSON.stringify({ 'fixture-model': { type: 'api_key', key: 'fixture-key' } }), { mode: 0o600 });
    const runtime = entry.shares ?? entry.name;
    if (!entry.shares) await writeFile(entry.kind === 'pi' ? pi : join(bin, 'claude'), stub(entry.tail ?? approving()), { mode: 0o755 });
    const PATH = `${entry.kind === 'pi' ? join(mise, 'shims') : bin}:${process.env.PATH}`;
    return {
      runtime: { name: runtime, launch: { kind: entry.kind, args: [], headlessArgs: ['one-task', '--prompt', '{request}'], environment: { PATH, HOME: home, MISE_DATA_DIR: mise }, homeVariable: 'RUNTIME_HOME', modelFlag: '--model', toolsFlag: '--tools' } },
      account: { enabled: true, maxSessions: null, name: entry.name, runtime, model: 'fixture', credential: { host: masterConfig.hostId, home } },
    };
  }));
  accounts.push(...built.map(entry => entry.account));
  await registry.mutate(coordinator, 'apply', { runtimes: [...new Map(built.map(entry => [entry.runtime.name, entry.runtime])).values()], accounts, models: [{ name: 'fixture', id: 'fixture-model' }],
    roles: [{ name: 'reviewer', accounts: entries.map(entry => entry.name), concurrency: 4, policy: { args: [], tools: ['read'] } }], reason: 'confined runtime through symlink' }, randomUUID());
  await registry.observe(coordinator, { host: masterConfig.hostId, observations: entries.map(entry => ({ account: entry.name, quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null } })) }, randomUUID());
}

const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
function reviewItem(key: string): Work {
  const candidate = { sha: head, baseSha: base, pr: 7, branch: `mainworks/${key.toLowerCase()}-1`, author: 'mainworks-claude-1' };
  return workFixture({ id: randomUUID(), key, title: `Item ${key}`, priority: 1, criteria: [{ id: 'AC-1', text: 'The image builds', proofs: ['unit:works'] }],
    stage: 'review', revision: 3, createdAt: now(), updatedAt: now(), stageEnteredAt: now(), epoch: 1,
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'mainworks-claude-1' }], candidate, submission: { epoch: 1, pr: 7 }, gates: [], implementers: ['mainworks-claude-1'],
    observation: { source: 'control-plane', at: now(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
      files: ['Dockerfile'], scopeFiles: [{ path: 'Dockerfile', status: 'added', sha: head, additions: 1, deletions: 0, binary: false }], baseTip: base, baseTipContained: true } as never });
}

const run = async (command: string, args: string[], options?: { cwd?: string }) => {
  assert.notEqual(command, 'herdr', 'reviews must never call Herdr');
  return (await execFileAsync(command, args, { encoding: 'utf8', cwd: options?.cwd })).stdout;
};

/** One real dispatch cycle launching a confined headless review of `work`; returns its tick, cursor and ledger record. */
async function dispatch(work: Work, config: MasterConfig) {
  const request = { id: randomUUID(), kind: 'review' as const, provider: 'github' as const, reason: 'needs independent review', pr: 7, sha: head, baseSha: base, policyRevision: 1, state: 'requested' as const, requestedAt: now() };
  work.autoDispatch = { review: request, producers: [], history: [] };
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  const mutate = (path: string, body: unknown) => apiOk(url, coordinatorToken, path, { body });
  const effects = dispatchEffects(root, config, { snapshot: async () => ({ work: [await stored(work.id)], now: now() }), mutate, run, headless: spawnHeadless, coordinatorRoot: root });
  effects.inventory = async () => headlessInventory();
  const cursor = emptyDispatchCursor(config);
  const tick = await runDispatchTick(config, cursor, effects);
  const record = (await readReviewLedger(root)).reviews.find(entry => entry.key === work.key)!;
  assert.ok(record, `the dispatch recorded the review: ${JSON.stringify(tick)}`);
  return { tick, cursor, record, request };
}
const settled = (id: string) => until(async () => {
  const record = (await readReviewLedger(root)).reviews.find(entry => entry.id === id)!;
  return !liveRun(record.agentName) && (record.verdict || record.state !== 'pending') ? record : null;
}, 'review to settle', 20_000, 20);
const started = async (name: string) => { const [path, namespace] = (await readFile(join(homes.get(name)!, 'started'), 'utf8')).split('\n'); return { path, namespace }; };
const view = async (name: string) => (await registry.snapshot(masterConfig.hostId)).accounts.find(account => account.name === name)!;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The real binary unreadable inside the confinement, as a masked credential location is: the host still resolves and runs it, the confined launch cannot start it. */
async function maskTheBinary(t: { after: (fn: () => unknown) => void }) {
  const file = join(stateDirectory(root), 'master.json'), saved = await readFile(file, 'utf8');
  await writeFile(file, JSON.stringify({ ...JSON.parse(saved), confinement: { maskPaths: [pi] } }), { mode: 0o600 });
  t.after(() => writeFile(file, saved, { mode: 0o600 }));
}

test('e2e:confined-runtime-through-symlink — a runtime behind mise\'s latest symlink runs inside the confinement from its real folder', async () => {
  await configure([{ name: 'symlinked', kind: 'pi' }]);
  const { tick, record } = await dispatch(reviewItem('GY-9601'), masterConfig);
  assert.deepEqual(tick.launched.map(entry => entry.work), ['GY-9601'], 'one launch in the cycle');
  assert.equal((await settled(record.id)).verdict?.state, 'APPROVED', 'the review ran and posted its verdict');
  const child = await started('symlinked');
  assert.equal(child.path, pi, 'launched by its real folder, never through installs/pi/latest');
  assert.notEqual(child.namespace, await readlink('/proc/self/ns/mnt'), 'inside the confinement\'s own mount namespace');
});

test('e2e:confined-runtime-through-symlink — a binary the confinement cannot start is a launch failure of its runtime on that host; the same cycle launches another reviewer, the item is not charged, and only a newer live check returns the runtime', async t => {
  await configure([{ name: 'unstartable', kind: 'pi' }, { name: 'twin', kind: 'pi', shares: 'unstartable' }, { name: 'fallback', kind: 'claude' }]);
  await maskTheBinary(t);
  const work = reviewItem('GY-9602');
  const { tick, cursor, record } = await dispatch(work, await loadMasterConfig(root));
  assert.deepEqual(tick.launched.map(entry => entry.work), ['GY-9602'], 'one launch in the cycle');
  assert.deepEqual(tick.refused, [], 'the launch failure is never a refusal counted against the request');
  const done = await settled(record.id);
  assert.equal(done.verdict?.state, 'APPROVED', `another reviewer answered in the same cycle: ${JSON.stringify(done)}`);
  assert.equal(done.headless?.kind, 'claude', 'the review moved to the other reviewer');
  assert.equal(done.account, 'fallback');
  assert.equal(done.attempt, 1, 'the review is not relaunched as a new attempt');
  assert.ok(await started('fallback'));
  assert.deepEqual(cursor.failures, {}, 'no dispatch failure recorded');
  assert.equal((await stored(work.id)).epoch, 1, 'the item\'s attempt count does not grow');
  assert.equal((await readReviewLedger(root)).reviews.filter(entry => entry.key === 'GY-9602').length, 1, 'one review session, so the request spent no attempt');

  // Each account of the runtime was tried once under the confinement, and its registry session ended on the confinement's own line.
  const sessions = (await registry.snapshot(masterConfig.hostId)).sessions, pattern = (name: string) => new RegExp(`^${name}: Mainworks confinement: execvp ${escape(pi)}: (?:Permission denied|No such file or directory)$`);
  for (const name of ['unstartable', 'twin']) {
    await assert.rejects(readFile(join(homes.get(name)!, 'started')), /ENOENT/, `${name}'s launch never started its binary`);
    const tried = sessions.filter(session => session.account === name);
    assert.equal(tried.length, 1, `${name} was tried once`);
    assert.equal(tried[0].host, masterConfig.hostId, 'on this host');
    assert.ok(tried[0].endedAt, 'its registry session is ended');
    assert.match(tried[0].endReason ?? '', pattern(name), `recorded as a launch failure of the runtime, naming its binary: ${tried[0].endReason}`);
  }
  const line = `Mainworks confinement: execvp ${pi}: No such file or directory`;

  // The failure stands against the runtime on this host: both its accounts here are held under the line, the other reviewer is not, and the owner's status names it.
  const held = `${launchFailurePrefix}${line}`;
  for (const name of ['unstartable', 'twin']) {
    const account = await view(name);
    assert.equal(account.quota, 'broken', `${name} is held on this host`);
    assert.equal(account.reason, held);
    assert.equal(account.ineligible, `${name} is broken: its ${held}; checked again within 30 minutes`);
  }
  assert.notEqual((await view('fallback')).quota, 'broken', 'the other reviewer stays eligible');
  assert.deepEqual(brokenShellAttention(await registry.snapshot(masterConfig.hostId)).map(entry => [entry.subject, entry.text]), [['runtime unstartable', `The unstartable runtime cannot start on ${masterConfig.hostId}: ${line}`]]);

  // A pass read before the failure, or a reading that made no live request, never returns it; a newer live check does.
  const heldAccounts = ['unstartable', 'twin'], failedAt = Date.parse((await view('unstartable')).checkedLive!);
  const check = (state: 'available' | 'unknown', since?: string) =>
    registry.observe(coordinator, { host: masterConfig.hostId, observations: heldAccounts.map(account => ({ account, quota: { loggedIn: true, state, usage: [], resetsAt: null, ...(since ? { since } : {}) } })) }, randomUUID());
  const states = async () => (await Promise.all(heldAccounts.map(view))).map(account => account.quota);
  await check('available', new Date(failedAt - 60_000).toISOString());
  assert.deepEqual(await states(), ['broken', 'broken'], 'an older pass never returns the runtime');
  await check('unknown');
  assert.deepEqual(await states(), ['broken', 'broken'], 'a reading that made no live request never returns the runtime');
  await check('available', new Date(failedAt + 60_000).toISOString());
  assert.deepEqual(await states(), ['available', 'available'], 'a newer live check returns the runtime');
  assert.deepEqual((await registry.snapshot(masterConfig.hostId)).accounts.filter(account => heldAccounts.includes(account.name)).map(account => account.ineligible), [null, null]);
  assert.deepEqual(brokenShellAttention(await registry.snapshot(masterConfig.hostId)), [], 'the attention line is gone');
});

test('e2e:confined-runtime-through-symlink — a runtime that started and only printed the confinement\'s line is no launch failure: nothing is held and the review stays on its account', async () => {
  await configure([{ name: 'talker', kind: 'pi', tail: `printf '%s\\n' 'Mainworks confinement: execvp ${pi}: Permission denied'; exit 1` }, { name: 'fallback', kind: 'claude' }]);
  const { record } = await dispatch(reviewItem('GY-9603'), masterConfig);
  const done = await settled(record.id);
  assert.equal(done.state, 'failed');
  assert.equal(done.account, 'talker', 'the run moved nowhere: its runtime started');
  assert.match(done.resolution ?? '', /no answer accepted after 2 runs/);
  assert.ok(await started('talker'));
  await assert.rejects(readFile(join(homes.get('fallback')!, 'started')), /ENOENT/, 'the other reviewer was not spent');
  assert.notEqual((await view('talker')).quota, 'broken', 'a runtime that started is never held as unstartable');
  assert.deepEqual(brokenShellAttention(await registry.snapshot(masterConfig.hostId)), []);
});

test('e2e:confined-runtime-through-symlink — with no other reviewer to move to, the review stops naming the launch failure and the registry session records it', async t => {
  await configure([{ name: 'lonely', kind: 'pi' }]);
  await maskTheBinary(t);
  const { record } = await dispatch(reviewItem('GY-9604'), await loadMasterConfig(root));
  const done = await settled(record.id);
  assert.equal(done.state, 'failed', 'nothing else answered');
  const tried = (await registry.snapshot(masterConfig.hostId)).sessions.filter(session => session.account === 'lonely');
  assert.equal(tried.length, 1, 'the runtime was tried once, not twice on the same account');
  assert.ok(tried[0].endReason?.startsWith(`lonely: Mainworks confinement: execvp ${pi}: `), `recorded as a launch failure of the runtime: ${tried[0].endReason}`);
  const line = tried[0].endReason!.slice('lonely: '.length);
  assert.ok(done.resolution?.includes(`${line}; No healthy agent account for reviewer profile reviewer`), `the review names the launch failure and that no reviewer was left: ${done.resolution}`);
});
