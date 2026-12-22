import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withDatabase } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { until } from './helpers/until.js';
import { workFixture } from './helpers/work-fixture.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { recordLoggedOut } from '../src/master/environments.js';
import { probeRegistryAccount } from '../src/fleet.js';
import { isHerdrCommand, herdrSubcommand } from '../src/master/herdr.js';
import type { Principal, Work } from '../src/model.js';
import { readReviewLedger } from '../src/reviewer.js';
import { liveRun } from '../src/runner/registry.js';
import { spawnHeadless } from '../src/headless-session.js';
import { headlessInventory } from '../src/session-inventory.js';
import { runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState, writeDaemonState, type DaemonState } from '../src/daemon/state.js';
import { masterLaunchKey } from '../src/daemon/cycle-master.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { runDispatchTick, type DispatchTick } from '../src/dispatch/tick.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import { readDispatchCursor } from '../src/dispatch/cursor.js';
import type { Store } from '../src/store.js';

// GY-5262. On cortex, GY-16, GY-17, GY-18 and GY-21 sat "In review" with no reviewer session after
// their review leases ran out without a verdict, while the Lead's own launch kept failing. A lease
// that runs out is settled and relaunched at once on another reviewer profile, by the loop, in the
// cycle that saw it; when every reviewer profile refuses the launch, lead status names the cause in
// one line; and an item in review is never left without a live session or a queued launch.

const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const coordinatorToken = `${coordinator.id}-token-${'x'.repeat(32)}`;
const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const execFileAsync = promisify(execFile);
/** The loop's default cycle (masterRunSchema.intervalSeconds). */
const intervalMs = 20_000;
const profiles = ['claude-reviewer', 'codex-reviewer'] as const;
const trustPrompt = 'the claude runtime in pane w1V:pC1 shows a trust consent dialog, so its prompt is not submitted into it; the session is closed and relaunched rather than left idle; the pane showed: "Do you trust the files in this folder?"';
const signedOut = 'Not logged in · Please run /login';
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let store: Store, registry: AgentRegistry, config: MasterConfig;
let root: string, scratch: string, bin: string, base: string, head: string, url: string, hostId: string;
let closeHttp: (() => Promise<void>) | undefined;
const homes = new Map<string, string>();
/** The loop's clock: real time at the start, one interval on per cycle, and past a lease's end when one runs out. */
let clock = Date.now();
const iso = () => new Date(clock).toISOString();

before(async () => {
  store = await withDatabase('review-lease-expiry');
  try {
    await store.init();
    const engine = new Engine(store, 120, 'owner/project'); engine.gitRunner = null;
    ({ url, close: closeHttp } = await listen(server(engine, [{ ...coordinator, token: coordinatorToken }])));
    await mkdir(join(process.cwd(), '.mainworks'), { recursive: true });
    scratch = await temporaryDirectory('review-lease-expiry', join(process.cwd(), '.mainworks'));
    const repo = await gitRepo({ root: await temporaryDirectory('coordinator', scratch), files: { 'README.md': 'Named spec file.' } });
    root = repo.root; base = repo.head;
    bin = await temporaryDirectory('bin', scratch);
    repo.git('remote', 'add', 'origin', 'https://github.com/owner/project.git'); repo.git('update-ref', 'refs/remotes/origin/main', base);
    await writeFile(join(root, 'Dockerfile'), 'export const flag = "held";');
    repo.git('add', '.'); repo.git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'head');
    head = repo.git('rev-parse', 'HEAD'); repo.git('checkout', '-q', base);
    await setupMaster(root, { url, token: coordinatorToken, cliPath: launcher, credentialDirectory: await temporaryDirectory('credentials', scratch), herdrWorkspace: 'w', run: { worktreeRoot: await temporaryDirectory('checkouts', scratch) } });
    hostId = (await loadMasterConfig(root)).hostId!;
    const file = join(root, '.mainworks', 'master.json');
    const stored = JSON.parse(await readFile(file, 'utf8'));
    stored.reviewers = [
      { name: profiles[0], agentName: 'review-claude-1', kind: 'claude', agentArgs: [] },
      { name: profiles[1], agentName: 'review-codex-1', kind: 'codex', agentArgs: [] },
    ];
    // The claude profile answers automatic requests first; the codex one is the other reviewer profile.
    stored.run = { ...stored.run, reviewerProfile: profiles[0] };
    await writeFile(file, JSON.stringify(stored, null, 2), { mode: 0o600 });
    config = await loadMasterConfig(root);
    registry = new AgentRegistry(store);
    state = emptyDaemonState(config);
    clock = Date.now();
    await configure();
  } catch (error) { await closeHttp?.(); await store.close(); throw error; }
});
after(async () => { await closeHttp?.(); await store?.close(); });

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
/**
 * Two reviewer accounts, one per runtime. Each stands in for its runtime with the only substitute
 * being the model executable, which reads `$RUNTIME_HOME/mode`: `work` keeps printing to its log and
 * never answers until the loop stops it; `refuse` fails its live check and its run with the text in
 * `failure`; `approve` answers the verdict.
 */
async function configure() {
  const verdict = JSON.stringify({ verdict: 'APPROVE', body: `Reviewed head ${head} against base ${base}. AC-1 met.`, findings: [] });
  const accounts = (await registry.document(coordinator)).accounts.map(({ quota, quotaDecision, smoke, unjudged, ...account }) => ({ ...account, enabled: false }));
  const runtimes = [];
  for (const name of profiles) {
    const kind = name.split('-')[0], home = await temporaryDirectory(name, scratch); homes.set(name, home);
    await Promise.all([
      writeFile(join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-key' } })),
      writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-key', anthropic: { type: 'api', key: 'fixture-key' } })),
      mode(name, 'work'),
      writeFile(join(bin, kind), `#! /bin/sh
mode="$(cat "$RUNTIME_HOME/mode" 2>/dev/null)"
for a in "$@"; do
  case "$a" in
    *MAINWORKS_SHELL_CHECK*) [ "$mode" = refuse ] && { cat "$RUNTIME_HOME/failure" >&2; exit 1; }; printf '%s\\n' "$MAINWORKS_SHELL_CHECK"; exit 0 ;;
  esac
  if [ "$a" = "Reply with the single word OK." ]; then
    [ "$mode" = refuse ] && { cat "$RUNTIME_HOME/failure" >&2; exit 1; }
    printf 'OK\\n'; exit 0
  fi
done
printf '1' >> "$RUNTIME_HOME/starts"
case "$mode" in
  refuse) cat "$RUNTIME_HOME/failure" >&2; exit 1 ;;
  approve) printf '%s\\n' ${shellQuote(verdict)} ;;
  *) n=0; while :; do n=\$((n + 1)); printf 'reading the diff, pass %s\\n' "\$n"; sleep 0.05; done ;;
esac
`, { mode: 0o755 }),
    ]);
    runtimes.push({ name, launch: { kind, args: [], headlessArgs: ['one-task', '--prompt', '{request}'], environment: { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, homeVariable: 'RUNTIME_HOME', modelFlag: '--model', toolsFlag: '--tools' } });
    accounts.push({ enabled: true, maxSessions: null, name, runtime: name, model: 'fixture', credential: { host: hostId, home } } as never);
  }
  // One reviewer slot: the run-out session's has to be given back before its relaunch can take one.
  await registry.mutate(coordinator, 'apply', { runtimes, accounts, models: [{ name: 'fixture', id: 'fixture-model' }],
    roles: [{ name: 'reviewer', accounts: [...profiles], concurrency: 1, policy: { args: [], tools: ['read'] } }], reason: 'two reviewer profiles' }, randomUUID());
  await registry.observe(coordinator, { host: hostId, observations: profiles.map(account => ({ account, quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null } })) }, randomUUID());
}
const mode = (account: string, value: 'work' | 'refuse' | 'approve', failure = signedOut) => Promise.all([
  writeFile(join(homes.get(account)!, 'mode'), value), writeFile(join(homes.get(account)!, 'failure'), failure)]);
/** One account's live check now, outside the loop's 30-minute cache, its reading written to the registry: what `master registry account check NAME` does (cli/master-registry.ts). */
async function checkAccount(name: string) {
  const document = await registry.document(coordinator);
  const account = document.accounts.find(entry => entry.name === name && entry.credential.host === hostId)!;
  const quota = await probeRegistryAccount(document, account, document.runtimes.find(entry => entry.name === account.runtime)!);
  await registry.observe(coordinator, { host: hostId, observations: [{ account: name, quota }] }, randomUUID());
  return quota;
}

const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
/** An item in review whose head holds one live review request. */
async function insertReviewItem(key: string) {
  const candidate = { sha: head, baseSha: base, pr: 7, branch: 'mainworks/gy-7-1', author: 'mainworks-claude-1' };
  const request = { id: randomUUID(), kind: 'review' as const, provider: 'github' as const, reason: 'fixture needs independent review', pr: 7, sha: head, baseSha: base, policyRevision: 1, state: 'requested' as const, requestedAt: iso() };
  const work = workFixture({ id: randomUUID(), key, title: `Item ${key}`, priority: 1, criteria: [{ id: 'AC-1', text: 'The flag reads held', proofs: ['unit:works'] }],
    stage: 'review', revision: 3, createdAt: iso(), updatedAt: iso(), stageEnteredAt: iso(), epoch: 1,
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'mainworks-claude-1' }], candidate, submission: { epoch: 1, pr: 7 },
    gates: [], implementers: ['mainworks-claude-1'], autoDispatch: { review: request, producers: [], history: [] },
    observation: { source: 'control-plane', at: iso(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
      files: ['Dockerfile'], scopeFiles: [{ path: 'Dockerfile', status: 'added', sha: head, additions: 1, deletions: 0, binary: false }], baseTip: base, baseTipContained: true } as never });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  return work;
}

const mutate = (path: string, body: unknown) => apiOk(url, coordinatorToken, path, { body });
const run = (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => execFileAsync(command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env, timeout: 60_000 }).then(result => result.stdout);
const reviewsOf = async (key: string) => (await readReviewLedger(root)).reviews.filter(record => record.key === key);
const liveReview = async (key: string) => (await reviewsOf(key)).some(record => record.state === 'pending' && !!liveRun(record.agentName));
const attemptOf = (records: Awaited<ReturnType<typeof reviewsOf>>, attempt: number) => records.find(record => record.attempt === attempt)!;

/**
 * The loop as its cycle runs it (daemon/effects-production.ts): the real dispatch tick over the
 * real control plane, the real reviewer launches, and a Lead session whose every launch fails on
 * its runtime's trust prompt — all on the fake clock.
 */
const items: Work[] = [];
let state: DaemonState, masterLaunches = 0, ticking: Promise<DispatchTick> | undefined;
let cursor: Awaited<ReturnType<typeof readDispatchCursor>> | undefined;
const effects: DaemonEffects = {
  inventory: async () => headlessInventory(),
  agents: () => [],
  snapshot: async () => ({ work: await Promise.all(items.map(entry => stored(entry.id))), now: iso() }),
  credentials: async () => ({}),
  closeSession: () => {},
  dispatch: async () => { throw new Error('no worker is dispatched in this scenario'); },
  persist: current => writeDaemonState(config, current),
  dispatchTick: snapshot => {
    // One cursor for the loop's whole run, read once.
    ticking = (cursor ? Promise.resolve(cursor) : readDispatchCursor(root, config)).then(dispatchCursor => {
      cursor = dispatchCursor;
      const dispatch = dispatchEffects(root, config, { snapshot: async () => snapshot, mutate, run, headless: spawnHeadless, now: () => clock });
      dispatch.inventory = async () => headlessInventory();
      return runDispatchTick(config, dispatchCursor, dispatch, () => clock);
    });
    return ticking;
  },
  masterSession: { launch: async () => { masterLaunches++; throw new Error(trustPrompt); } },
};
/** One loop cycle on the fake clock, then the clock moves on one interval, as the loop's sleep does. */
async function cycle(): Promise<DispatchTick> {
  await runCycle(config, state, effects, () => clock, undefined, () => {});
  clock += intervalMs;
  return ticking!;
}
/** `mainworks lead status`, read from the real control plane and the loop's real cursor and daemon state. */
const status = async () => {
  await writeDaemonState(config, state);
  return masterStatusReport(root, config, path => apiOk(url, coordinatorToken, path, { signal: AbortSignal.timeout(30_000) }), async (command, args, options) => {
    if (isHerdrCommand(command)) return herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '';
    return run(command, args, options);
  });
};
const itemAttention = async (key: string) => (await status()).attention.filter(line => line.subject === key);
/**
 * An item in review is never left without a session or a launch: in this cycle a reviewer session
 * is live on it, the tick launched one, or the next launch is queued — a wait naming the next
 * attempt, or a refusal the loop retries at its `nextAt`.
 */
async function covered(tick: DispatchTick, key: string, what: string) {
  const queued = tick.launched.some(entry => entry.work === key) || tick.refused.some(entry => entry.work === key)
    || tick.waiting.some(entry => entry.work === key && entry.kind === 'review' && !/no further automatic attempt/.test(entry.reason));
  assert.ok(queued || await liveReview(key), `${what}: the item sat in review with no live session and no queued launch — ${JSON.stringify(tick.waiting)}`);
}

test('e2e:review-lease-expiry-relaunches — a review whose lease runs out with no verdict is relaunched on another reviewer profile in the next cycle while the Lead cannot launch; refused by every profile, lead status names the cause once; no item sits in review without a session or a queued launch', async () => {
  const item = await insertReviewItem('GY-9700'); items.push(item);
  const key = item.key;

  // Cycle 1: the loop launches the review; the Lead's launch fails on the trust prompt.
  const first = await cycle();
  assert.deepEqual(first.launched.map(entry => [entry.work, entry.profile]), [[key, profiles[0]]], JSON.stringify(first));
  assert.equal(masterLaunches, 1, 'the Lead was launched once and failed');
  assert.equal(state.actions[masterLaunchKey]!.state, 'failed');
  assert.match(state.actions[masterLaunchKey]!.detail, /trust consent dialog/);
  assert.ok(await liveReview(key), 'a reviewer session is live');
  const attempt1 = attemptOf(await reviewsOf(key), 1);
  assert.equal(attempt1.profile, profiles[0]);
  const requestId = attempt1.requestId!;
  const launch1 = (await stored(item.id)).reviewLaunch!;
  assert.equal(launch1.reviewer, 'review-claude-1', 'the control plane registered the launch');

  // The reviewer works on past its lease without a verdict: the lease runs out between cycles.
  clock = Date.parse(attempt1.tokenExpiresAt) + 1;
  // Cycle 2, the first after the lease ran out: the attempt is settled, and the review relaunched in this cycle on the other profile.
  const second = await cycle();
  const runOut = attemptOf(await reviewsOf(key), 1);
  assert.equal(runOut.state, 'expired', 'the attempt that outlived its lease is settled expired');
  assert.match(runOut.resolution ?? '', /the reviewer token expired at .* without a verdict/);
  assert.equal(liveRun(attempt1.agentName), null, 'its session is stopped');
  assert.ok((await registry.document(coordinator)).sessions.find(session => session.id === runOut.session)?.endedAt, 'and its reviewer slot is given back');
  assert.equal(liveRun(attempt1.agentName), null, 'its session is stopped');
  assert.deepEqual(second.launched.map(entry => [entry.work, entry.profile]), [[key, profiles[1]]], 'relaunched at once on another profile: ' + JSON.stringify(second.waiting));
  const attempt2 = attemptOf(await reviewsOf(key), 2);
  assert.deepEqual([attempt2.state, attempt2.requestId], ['pending', requestId], 'the relaunch is the request’s second attempt');
  assert.ok(Date.parse(attempt2.tokenExpiresAt) > clock, 'and holds a lease of its own');
  const launch2 = (await stored(item.id)).reviewLaunch!;
  assert.deepEqual([launch2.id !== launch1.id, launch2.reviewer], [true, 'review-codex-1'], 'the control plane registered the new launch over the run-out one');
  assert.equal(masterLaunches, 2, 'the Lead failed again this cycle');
  assert.deepEqual(await itemAttention(key), [], 'a live reviewer needs no attention line');

  // Cycle 3: the relaunched reviewer is live and left alone.
  const third = await cycle();
  assert.deepEqual(third.launched, [], JSON.stringify(third));
  await covered(third, key, 'cycle 3');

  // Cycles 4 to 7: every later lease that runs out is settled and relaunched in that same cycle on the other
  // profile, cycle after cycle — past the four run-out sessions that used to leave the request to the Lead.
  for (const attempt of [3, 4, 5, 6]) {
    clock = Date.parse(attemptOf(await reviewsOf(key), attempt - 1).tokenExpiresAt) + 1;
    const tick = await cycle();
    assert.equal(attemptOf(await reviewsOf(key), attempt - 1).state, 'expired', `attempt ${attempt - 1} ran out`);
    assert.deepEqual(tick.launched.map(entry => [entry.work, entry.profile]), [[key, profiles[(attempt - 1) % profiles.length]]], `attempt ${attempt} relaunched at once on the other profile: ${JSON.stringify(tick.waiting)}`);
    assert.deepEqual(tick.refused, []);
    await covered(tick, key, `attempt ${attempt}`);
  }
  assert.equal((await reviewsOf(key)).filter(record => record.state === 'expired').length, 5, 'five leases ran out');
  assert.equal((await readDispatchCursor(root, config)).abandoned[requestId], undefined, 'and the request was never abandoned to the Lead');
  assert.deepEqual(await itemAttention(key), [], 'a relaunched review raises no line');

  // Every reviewer account now loses its sign-in: the hold the loop itself places when a reviewer says so.
  await Promise.all(profiles.map(async name => { await mode(name, 'refuse'); await recordLoggedOut(config, name, signedOut); }));
  clock = Date.parse(attemptOf(await reviewsOf(key), 6).tokenExpiresAt) + 1;
  // Cycle 8: a lease runs out, and every reviewer profile refuses the relaunch.
  const refused = await cycle();
  assert.equal(attemptOf(await reviewsOf(key), 6).state, 'expired');
  assert.deepEqual(refused.launched, []);
  assert.deepEqual(refused.refused.map(entry => [entry.work, entry.attempts]), [[key, 1]]);
  for (const profile of profiles) assert.match(refused.refused[0]!.reason, new RegExp(`${profile}[^;]*${escaped(signedOut)}`), `${profile}'s refusal is named`);
  assert.equal(await liveReview(key), false, 'no reviewer session is live');
  await covered(refused, key, 'cycle 8');
  // Lead status names the cause in one line for the item; the Lead that would read it still cannot launch.
  const leadStatus = await status();
  const attention = leadStatus.attention.filter(line => line.subject === key);
  assert.equal(attention.length, 1, JSON.stringify(attention));
  assert.match(attention[0]!.text, new RegExp(`^${key}'s review of ${head.slice(0, 12)} has no reviewer: .*${profiles[0]}[^;]*${escaped(signedOut)}.*${profiles[1]}[^;]*${escaped(signedOut)}`));
  assert.equal(attention[0]!.next, `Make a reviewer account eligible — log it in, wait for its reset, or add one to the reviewer role (mainworks master registry role set reviewer ACCOUNT[,ACCOUNT…] --reason R) — then mainworks master review ${key}`);
  assert.equal(state.actions[masterLaunchKey]!.state, 'failed');
  assert.match(leadStatus.attention.find(line => line.subject === 'the master session')?.text ?? '', /trust consent dialog/, "the Lead's own failure is the line beside it");

  // Cycle 9: the retry is queued; nothing launches before it, and the line stands.
  const waiting = await cycle();
  assert.deepEqual(waiting.launched, []);
  assert.match(waiting.waiting.find(entry => entry.work === key)!.reason, /^launch refused 1 time\(s\): .*; next attempt at /);
  await covered(waiting, key, 'cycle 9');
  assert.equal((await itemAttention(key)).length, 1, 'still one line');

  // The reviewers are signed in again, and a live check confirms it as `mainworks master registry account check NAME` does.
  await Promise.all(profiles.map(name => mode(name, 'approve')));
  await Promise.all(profiles.map(checkAccount));
  // Cycle 10: the queued retry launches a reviewer, which posts its verdict through the real control plane.
  const recovered = await cycle();
  assert.deepEqual(recovered.launched.map(entry => entry.work), [key], JSON.stringify(recovered));
  await until(async () => (await stored(item.id)).reviewLaunch?.verdict?.state === 'APPROVED', 'the verdict to be recorded', 10_000, 25);
  // Cycle 11: the verdict completes the review and answers the request; the line is gone.
  await cycle();
  const settled = (await reviewsOf(key)).at(-1)!;
  assert.deepEqual([settled.state, settled.verdict?.state], ['completed', 'APPROVED']);
  const after = await stored(item.id);
  assert.equal(settled.verdict?.reviewId, after.reviewLaunch!.verdict!.reviewId, 'the control plane recorded the same verdict');
  const answered = after.autoDispatch!.history.at(-1)!;
  assert.deepEqual([after.autoDispatch!.review, answered.id, answered.state], [null, requestId, 'satisfied'], 'the request is answered');
  assert.equal(after.stage, 'test', 'the item left review for its trial');
  assert.deepEqual(await itemAttention(key), []);
  assert.equal(state.actions[masterLaunchKey]!.state, 'failed', 'the Lead never launched through all of it');
});
