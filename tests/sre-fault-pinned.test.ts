// GY-5435: a live account check must borrow through the login-home lease, not read the account home
// directly. Before the fix, checkAccountLive -> smokeRegistryAccount spawned `claude -p` with
// CLAUDE_CONFIG_DIR set to the real home; sessionsOutsideLease counted that process as a person's
// own sign-in and the login home answered 409 to every remote worker launch for the duration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHeadless, startHeadlessSession, type HeadlessExec } from '../src/headless-session.js';
import type { Work } from '../src/model.js';
import type { SessionHandle, SessionHandleInput } from '../src/model/sessions.js';
import { loadMasterConfig } from '../src/master/config.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { closureHandle, type SessionClosure } from '../src/dispatch/session-sweep.js';
import { headlessInventory } from '../src/session-inventory.js';
import { fleet, requested } from './helpers/review-fleet.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { checkAccountLive, type FleetLaunchAccount } from '../src/fleet.js';
import { hostAccountsVariable } from '../src/host-accounts.js';
import { createLoginHomeClient, ensureLoginHomeTokenFile, sessionsOutsideLease } from '../src/login-home.js';
import { startLoginHomeServer } from '../src/login-home-service.js';
import { loopStateContext, type LoopStateKind } from '../src/loop-state.js';
import { proposedRuntimes, type FleetAccount, type FleetRuntime } from '../src/model/registry.js';
import { launchReview, saveReviewerProfile } from '../src/reviewer.js';
import { endRun, liveRun } from '../src/runner/registry.js';
import { smokeRegistryAccount } from '../src/runner/roles.js';
import { patchEnv, withEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { piHome, piRegistryApply, writePiStub } from './helpers/pi-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { workFixture } from './helpers/work-fixture.js';
import { runGate, type GateRecord } from '../src/batch-gate.js';
import { deliveryStatus } from '../src/model/delivery-status.js';
import { gatePortsFixture, gateRecord } from './helpers/gate-world.js';

const proof = 'unit:sre-fault-pinned';

test(`${proof} — a live account check borrows through the login-home lease so a remote lend is not refused for a session outside the lease`, { timeout: 120_000 }, async () => {
  const dir = await temporaryDirectory('gy-5435-live-check-lease', join(process.cwd(), '.mainworks'));
  const accountHome = join(dir, 'claude-a');
  const bin = join(dir, 'bin');
  const tokenFile = join(dir, 'login-home.token');
  const readyFile = join(dir, 'ready');
  const doneFile = join(dir, 'done');
  const hostRecords = await temporaryDirectory('host-records', dir);
  await mkdir(accountHome, { recursive: true, mode: 0o700 });
  await mkdir(bin, { recursive: true, mode: 0o700 });
  await writeFile(join(accountHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'access-1', refreshToken: 'refresh-1' } }), { mode: 0o600 });

  // Holds open until `done` appears, printing the login folder it actually reads so the test can see the lease copy.
  const holdClaude = join(bin, 'claude');
  await writeFile(holdClaude, `#!/usr/bin/env node
import { writeFileSync, existsSync } from 'node:fs';
writeFileSync(process.env.READY_FILE, process.env.CLAUDE_CONFIG_DIR ?? '', { mode: 0o600 });
process.stdout.write('ready\\n');
const end = Date.now() + 60_000;
while (!existsSync(process.env.DONE_FILE) && Date.now() < end) await new Promise(r => setTimeout(r, 50));
process.stdout.write('OK\\n');
`);
  await chmod(holdClaude, 0o755);

  const { token } = ensureLoginHomeTokenFile(tokenFile);
  const loginHome = await startLoginHomeServer({ host: 'lead-a', token, allowedHomes: [accountHome], home: dir, leaseTtlMs: 60_000 });
  const client = createLoginHomeClient({ url: loginHome.url, host: 'lead-a', token });
  const runtime = structuredClone(proposedRuntimes.find(entry => entry.name === 'claude')!) as FleetRuntime;
  const account = {
    name: 'claude-a', runtime: 'claude', model: 'opus', enabled: true, maxSessions: 2,
    credential: { host: 'lead-a', home: accountHome },
    quota: { loggedIn: null, state: 'unknown', usage: [], resetsAt: null, reason: null },
  } as unknown as FleetAccount;

  try {
    await withEnv({
      MAINWORKS_LOGIN_HOME_URL: loginHome.url,
      MAINWORKS_LOGIN_HOME_TOKEN_FILE: tokenFile,
      [hostAccountsVariable]: hostRecords,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      READY_FILE: readyFile,
      DONE_FILE: doneFile,
    }, async () => {
      // Real entrypoint: checkAccountLive's default smoke path (caretaker probe, loop recheck, account check).
      const live = checkAccountLive(account, runtime, {
        smoke: (target, options) => smokeRegistryAccount(target, { command: holdClaude, timeoutMs: 60_000, ...options }),
        smokeTimeoutMs: 60_000,
      });

      const ready = await new Promise<string>((resolve, reject) => {
        const end = Date.now() + 30_000;
        const tick = async () => {
          try {
            if (existsSync(readyFile)) return resolve(await readFile(readyFile, 'utf8'));
            if (Date.now() > end) return reject(new Error('live check never started its runtime'));
            setTimeout(tick, 50);
          } catch (error) { reject(error); }
        };
        void tick();
      });

      assert.match(ready, /mainworks-login-/, `the live check must read a borrowed login copy, not the account home; saw ${ready}`);
      assert.deepEqual(sessionsOutsideLease(accountHome), [], 'the live check must not count as a session outside the lease');

      // Remote lend is the refusal the fault named: without the fix this is 409 while the check runs.
      await client.checkHome(accountHome, { remote: true, account: 'claude-a' });
      const lent = await client.lend({ account: 'claude-a', home: accountHome, sessionId: 'remote-worker', holder: 'build-1', remote: true });
      assert.equal(lent.ok, true, 'a remote host can borrow the account while its live check runs');
      if (lent.leaseId) await client.release({ account: 'claude-a', leaseId: lent.leaseId });

      await writeFile(doneFile, '1', { mode: 0o600 });
      const quota = await live;
      assert.equal(quota.state, 'available', `live check should pass: ${quota.reason}`);
    });
  } finally {
    await writeFile(doneFile, '1', { mode: 0o600 }).catch(() => {});
    await loginHome.close();
  }
});

// GY-5446: the caretaker brief listed `diagnose` with no argument, and the CLI then failed with
// "Unknown work item undefined". The brief names the argument and the CLI says how to call it.
test(`${proof} — diagnose with no work item prints its usage, and the caretaker brief names the item it needs`, async () => {
  const { main } = await import('../src/cli/index.js');
  const { caretakerPrompt } = await import('../src/master/caretaker-prompt.js');
  await assert.rejects(main(['diagnose']), { message: 'Usage: mainworks diagnose GY-N' });
  assert.match(caretakerPrompt('mainworks'), /mainworks diagnose GY-N/);
});

// GY-5464: the live probe resolves a Pi auth.json `!` key command into ZAI_API_KEY on the host, but
// reviewer prepareAccountLaunch used plain accountLaunch and started the confined session keyless —
// Pi then exits "No API key found for zai" while `caretaker registry account probe pi-a` still passes.
test(`${proof} — a reviewer launch on Pi resolves the auth.json ! key command into ZAI_API_KEY the same way the live probe does`, { timeout: 120_000 }, async () => {
  // Stubs must live on an executable filesystem; the sandbox's /tmp is noexec.
  const scratch = await temporaryDirectory('gy-5464-scratch', join(process.cwd(), '.mainworks'));
  const dir = await temporaryDirectory('gy-5464-reviewer-pi-key', scratch);
  const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
  const hostId = (await import('node:os')).hostname();
  const opencode = join(dir, 'opencode-a');
  await mkdir(opencode, { recursive: true, mode: 0o700 });
  await writeFile(join(opencode, 'key'), 'fixture-zai-key\n', { mode: 0o600 });
  const home = await piHome({ dir: join(dir, 'pi-a'), authKey: `!cat ${join(opencode, 'key')}` });
  const { binDir: bin, restore: restorePath } = await writePiStub({
    binDir: join(dir, 'bin'), expectedKey: 'fixture-zai-key', providerModel: ['zai', 'glm-5.4'], model: 'glm-5.4', record: true, emitSession: true, patchPath: true,
  });
  const repository = await gitRepo({ label: 'gy-5464-repo', root: join(dir, 'coordinator'), files: { 'README.md': 'spec\n' } });
  repository.git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  await writeFile(join(repository.root, 'feature.ts'), 'export const ok = true;\n');
  repository.git('add', 'feature.ts');
  repository.git('commit', '-qm', 'head');
  const head = repository.git('rev-parse', 'HEAD'), base = repository.git('rev-parse', 'HEAD~1');
  repository.git('update-ref', 'refs/remotes/origin/main', base);
  const token = join(dir, 'coordinator.token');
  await writeFile(token, `coordinator-${'t'.repeat(32)}\n`, { mode: 0o600 });
  await mkdir(join(repository.root, '.mainworks'), { recursive: true, mode: 0o700 });
  const worktreeRoot = await temporaryDirectory('gy-5464-checkouts', scratch);
  const master = {
    version: 1, url: 'http://127.0.0.1:1', hostId, masterAgentName: 'master-a', repository: 'owner/project', baseBranch: 'main',
    credentialFile: token, cliPath: launcher, workers: [], reviewers: [], producers: [],
    run: { intervalSeconds: 20, producerTimeoutMinutes: 120, worktreeRoot },
  } as unknown as MasterConfig;
  await writeFile(join(repository.root, '.mainworks', 'master.json'), JSON.stringify(master), { mode: 0o600 });
  const model = { name: 'glm', id: 'zai/glm-5.4' };
  const registry = memoryRegistry();
  registry.mutate('apply', piRegistryApply({
    host: hostId, binDir: bin, pathEnv: `${bin}:/usr/bin:/bin`, model,
    accounts: [{ name: 'pi-a', home }], role: 'reviewer', concurrency: 2, reason: 'GY-5464 fixture',
  }));
  await registry.client.observe!({
    host: hostId,
    observations: [{ account: 'pi-a', quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null } }],
  });
  // Mark the live check as already passed so select does not re-smoke before the launch under test.
  const held = registry.current().accounts.find(entry => entry.name === 'pi-a')!;
  held.smoke = { result: 'pass', reason: null, at: new Date().toISOString(), by: 'test' };
  const runtime = registry.current().runtimes.find(entry => entry.name === 'pi')!;
  const account = registry.current().accounts.find(entry => entry.name === 'pi-a')!;
  const launchAccount: FleetLaunchAccount = {
    name: 'pi-a', kind: 'pi', home,
    fleet: { runtime: 'pi', contract: runtime.launch, model: model.name, modelId: model.id, session: 'smoke', reason: 'live account check', role: 'reviewer' },
  };
  await saveReviewerProfile(repository.root, { name: 'reviewer-pi', agentName: 'review-pi-1', kind: 'pi', agentArgs: [] });
  const restore = patchEnv({ ZAI_API_KEY: undefined, PATH: `${bin}:${process.env.PATH ?? ''}` });
  const ledger: Record<LoopStateKind, Record<string, unknown>[]> = { reviews: [], producers: [], dispatch: [] };
  try {
    await loopStateContext.run(() => ({
      read: async kind => ledger[kind].map(record => ({ ...record })),
      write: async (kind, records, removed = []) => {
        const drop = new Set(removed);
        const byId = new Map(ledger[kind].filter(record => !drop.has(String(record.id))).map(record => [String(record.id), record]));
        for (const record of records) byId.set(String(record.id), { ...record });
        ledger[kind] = [...byId.values()];
      },
    }), async () => {
      // Real probe entrypoint: caretaker registry account probe / checkAccountLive default smoke.
      const smoke = await smokeRegistryAccount(launchAccount, { command: join(bin, 'pi') });
      assert.equal(smoke.ok, true, `live probe should pass with the resolved key: ${smoke.error}`);
      const quota = await checkAccountLive(account as FleetAccount, runtime as FleetRuntime, {
        smoke: (target, options) => smokeRegistryAccount(target, { command: join(bin, 'pi'), ...options }),
        smokeTimeoutMs: 30_000,
      }, model.id);
      assert.equal(quota.state, 'available', `live check should pass: ${quota.reason}`);

      const candidate = { sha: head, baseSha: base, pr: 5464, branch: 'mainworks/gy-5464-1', author: 'mainworks-claude-1' };
      const at = new Date().toISOString();
      const work = workFixture({
        id: 'w-5464', key: 'GY-5464', title: 'Reviewer Pi key', stage: 'review', revision: 1, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1,
        criteria: [{ id: 'AC-1', text: 'The reviewer session has the Z.AI key', proofs: ['unit:sre-fault-pinned'] }],
        candidate, submission: { epoch: 1, pr: 5464 }, implementers: ['mainworks-claude-1'],
        workspaces: [{ host: hostId, path: '/w', branch: candidate.branch, epoch: 1, owner: 'mainworks-claude-1' }],
        observation: observationFixture(candidate, { source: 'control-plane', at, protected: false, files: ['feature.ts'] }),
        autoDispatch: { producers: [], history: [], review: { id: 'req-5464', kind: 'review', provider: 'github', pr: 5464, sha: head, baseSha: base, policyRevision: 1, state: 'requested', requestedAt: at, reason: 'review required' } },
      } as never);

      let launchKey: string | undefined;
      let launchHome: string | undefined;
      // Hang after capturing env: throwing "No API key found for zai" would move accounts before launch returns.
      const headless: HeadlessExec = async (_command, _args, options) => {
        launchKey = options.env.ZAI_API_KEY;
        launchHome = options.env.PI_CODING_AGENT_DIR;
        return new Promise(() => {});
      };
      const launched = await launchReview(repository.root, work, 'reviewer-pi', [], at, {
        run: (command, args, options) => {
          if (command === 'git') return execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd });
          throw new Error(`no ${command} here`);
        },
        headless, registerLaunch: async () => ({ launch: 'launch-5464' }), requestId: 'req-5464',
        // Selection must not re-smoke during the launch; the probe assertion above already ran the live entrypoint.
        probe: { registry: registry.client, quota: false, cacheMs: 0, smoke: async () => ({ ok: true, error: null }) },
        sessionHost: async () => null,
        headlessStartupMs: 50,
      });
      const deadline = Date.now() + 5_000;
      while (launchKey === undefined && launchHome === undefined && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
      assert.equal(launched.account?.environment, 'pi-a');
      assert.equal(launchHome, home, 'the reviewer session runs on the Pi account home');
      // Without the fix, prepareAccountLaunch never resolves the ! command and this is undefined while the probe passed.
      assert.equal(launchKey, 'fixture-zai-key', 'reviewer prepareAccountLaunch must resolve the ! key command into ZAI_API_KEY before confinement');
      endRun(launched.agentName, { ok: false, reason: 'exit', detail: 'fixture done', startedAt: at, endedAt: at } as never);
    });
  } finally {
    restore();
    restorePath();
  }
});

// GY-5498: GY-5436 sat in review for 107 minutes. Its headless product review run wrote its exit file
// at 01:54Z with an empty stdout (a pi account on its limit), yet the item's session handle still said
// `running` at 02:12Z. The loop's own session inventory listed every registered headless run as
// `working` until the run's whole settle chain finished, whatever its exit file said, so a run that
// had exited while its settle was still under way read as a live reviewer and its request was never
// relaunched. The inventory now reports a run whose exit file is written as exited, and the next
// dispatch tick ends its handle.
const productId = '71ed0c34a61ed8d45ccfa452d5ca241f';
const runName = 'review-opencode-1-71ed0c34-3';

/** The control plane's session writes, applied to the in-memory item. */
function applyHandle(item: Work, input: SessionHandleInput) {
  const sessions = item.sessions ?? [], at = new Date().toISOString();
  const existing = sessions.find(handle => handle.id === input.id);
  const next = { ...existing, ...input, updatedAt: at, ...(input.state === 'finished' ? { endedAt: at } : {}) } as SessionHandle;
  item.sessions = existing ? sessions.map(handle => handle === existing ? next : handle) : [...sessions, next];
}

test(`${proof} — a headless product review run that exited is ended on the next dispatch tick, though its settle has not finished`, { timeout: 60_000 }, async () => {
  const host = await fleet({ name: 'opencode-reviewer', agentName: 'review-opencode-1', kind: 'opencode', concurrency: 2 }, 'opencode-reviewer');
  const config = await loadMasterConfig(host.root);
  const base = requested(1);
  const product = { ...base.autoDispatch!.review!, id: productId, kind: 'product' as const, reason: 'product review is required before this user-facing feature merges' };
  const startedAt = new Date(Date.now() - 18 * 60_000).toISOString();
  const handle = { id: productId, kind: 'review', principal: 'mainworks-master', epoch: null, runtime: 'opencode', host: config.hostId!, workspace: 'wC', tab: null, pane: null,
    agentName: runName, role: 'review:product', head: product.sha, attach: null, transcript: null, subject: `${base.key}: product review ${product.sha.slice(0, 12)}`,
    startedAt, updatedAt: startedAt, endedAt: null, state: 'running', outcome: null, observed: 'working', observedAt: startedAt } as SessionHandle;
  const item = { ...base, autoDispatch: { ...base.autoDispatch!, review: null, product }, sessions: [handle] } as Work;

  // The real headless review session: its runtime prints nothing and exits 1, as a spent account does.
  const scratch = await temporaryDirectory('gy-5498-exited-review', join(process.cwd(), '.mainworks'));
  const bin = join(scratch, 'bin'), directory = join(scratch, 'checkout');
  for (const path of [bin, directory]) await mkdir(path, { recursive: true });
  await writeFile(join(bin, 'opencode'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  let finishSettle!: () => void;
  const settling = new Promise<void>(resolve => { finishSettle = resolve; });
  const session = await startHeadlessSession({ name: runName, work: base.key, subject: productId, kind: 'opencode', account: 'opencode-a', args: [], environment: { PATH: `${bin}:/usr/bin:/bin` },
    directory, root: host.root, route: 'review', context: {}, prompt: `Review ${base.key}.`, exec: spawnHeadless, startupMs: 0,
    answer: async output => output,
    // The settle chain (ledger close, checkout removal, account release) is still under way.
    settle: () => settling });
  await assert.rejects(session.settled, /no answer accepted/);
  assert.ok(headlessInventory().sessions.some(entry => entry.name === runName), 'the exited run is still registered while its settle runs');

  const effects = { ...host.effects(() => [item], () => config),
    snapshot: async () => ({ work: [item], now: new Date().toISOString() }),
    inventory: async () => headlessInventory(),
    reconcileReviews: async () => ({ reviews: [], released: [], notLive: [] }),
    recordSession: async (work: Work, input: SessionHandleInput) => applyHandle(work, input),
    endSession: async (closure: SessionClosure) => applyHandle(item, closureHandle(closure)),
    launchProductReview: async () => ({ agentName: 'review-opencode-1-71ed0c34-4' }) };
  try {
    const tick = await runDispatchTick(config, emptyDispatchCursor(config), effects, Date.now);
    const closed = tick.closed.find(closure => closure.id === productId);
    assert.ok(closed, 'the exited product review session is closed on the first tick after its exit');
    assert.equal(closed!.report?.closed, 'ended');
    assert.match(closed!.outcome, new RegExp(`reports session ${runName} as exited`));
  } finally { finishSettle(); }
});

// GY-5452: agy answers a spent account with RESOURCE_EXHAUSTED 429 and its sentence on a glog line or before a
// trailing AGY_ERROR. The live probe kept only that last line, so the account read broken (AGY_ERROR, "check the
// sign-in") instead of exhausted with the reset the sentence names.
test(`${proof} — an agy live check that answers 429 RESOURCE_EXHAUSTED reads exhausted with the provider's sentence and its reset`, { timeout: 60_000 }, async () => {
  await mkdir(join(process.cwd(), '.mainworks'), { recursive: true });
  const dir = await temporaryDirectory('gy-5452-agy-quota', join(process.cwd(), '.mainworks'));
  const accountHome = join(dir, 'agy-home'), bin = join(dir, 'bin');
  await mkdir(accountHome, { recursive: true, mode: 0o700 });
  await mkdir(bin, { recursive: true, mode: 0o700 });
  await writeFile(join(accountHome, 'antigravity-oauth-token'), 'token');
  const sentence = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 101h10m.';
  const shapes: Record<string, string> = {
    glog: `process.stderr.write('E1208 16:41:49.123456 4242 agent.go:311] RESOURCE_EXHAUSTED (429): ${sentence}\\n'); process.stdout.write('AGY_ERROR\\n');`,
    plain: `process.stderr.write('RESOURCE_EXHAUSTED (429)\\n${sentence}\\nAGY_ERROR\\n');`,
    json: `process.stdout.write(JSON.stringify({ error: 'AGY_ERROR', message: 'RESOURCE_EXHAUSTED (429): ${sentence}' }) + '\\n');`,
  };
  const runtime = { name: 'agy', description: 'Antigravity CLI', launch: { kind: 'agy', args: [], environment: {}, homeVariable: 'AGY_CONFIG_DIR', modelFlag: '--model', login: null, loginFile: null } } as unknown as FleetRuntime;
  const now = Date.parse('2026-12-08T16:41:49Z');
  await withEnv({ [hostAccountsVariable]: join(dir, 'host-records') }, async () => {
    for (const [shape, body] of Object.entries(shapes)) {
      const command = join(bin, `agy-${shape}`);
      await writeFile(command, `#!/usr/bin/env node\n${body}\nprocess.exitCode = 1;\n`);
      await chmod(command, 0o755);
      const account = {
        name: `agy-${shape}`, runtime: 'agy', model: 'agy-default', enabled: true, maxSessions: 1,
        credential: { host: 'lead-a', home: accountHome },
        quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null },
      } as unknown as FleetAccount;
      const quota = await checkAccountLive(account, runtime, { now: () => now, smoke: target => smokeRegistryAccount(target, { command, timeoutMs: 20_000 }) });
      assert.equal(quota.state, 'exhausted', `${shape}: a 429 quota answer is exhausted, not broken; got ${JSON.stringify(quota)}`);
      assert.equal(quota.reason, sentence, `${shape}: the probe reports the provider's sentence`);
      assert.equal(quota.resetsAt, new Date(now + (101 * 60 + 10) * 60_000).toISOString(), `${shape}: the reset the sentence names`);
      assert.notEqual(quota.loggedIn, false, `${shape}: a spent account is still signed in`);
    }
  });
});

test(`${proof} — a master hold until a named item merges waits on that item, then on the master once it is done, never on a human`, async () => {
  const { evaluateWork } = await import('../src/engine/evaluate.js');
  const now = new Date('2026-12-09T05:16:00.000Z');
  const gates = [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: false, reasons: ['Worker has not submitted implementation for this attempt'] }];
  const criteria = [{ id: 'AC-1', text: 'Works', proofs: ['unit:x'] }];
  const submission = { epoch: 1, pr: 5335, sha: 'b'.repeat(40), at: '2026-12-09T03:00:00.000Z', by: 'worker-1' };
  const blocker = workFixture({ key: 'GY-5471', stage: 'build', ready: true, criteria, gates });
  const held = (key: string, extra: Partial<Work> = {}) => workFixture({ key, id: `id-${key}`, stage: 'build', ready: true, lease: null, criteria, submission, gates,
    hold: true, holdReason: 'Held until GY-5471 merges', heldBy: 'mainworks-master-mainworks-operator', heldAt: '2026-12-09T03:30:00.000Z', holdUntil: { kind: 'item', key: 'GY-5471' }, ...extra });
  const waitOf = (item: Work) => item.nextAction?.inputs.kind === 'wait' ? `${item.nextAction.inputs.wait}:${item.nextAction.inputs.on}` : String(item.nextAction?.kind);

  const before = held('GY-5390');
  evaluateWork(before, [before, blocker], now);
  assert.equal(waitOf(before), 'dependency:GY-5471');

  const merged = workFixture({ ...blocker, stage: 'done', delivery: { mergeSha: 'a'.repeat(40), mergedAt: '2026-12-09T04:45:00.000Z', authorizationRevision: 1 } as Work['delivery'] });
  const after = held('GY-5335');
  evaluateWork(after, [after, merged], now);
  assert.equal(waitOf(after), 'session:master');
  assert.match(after.nextAction!.reason, /GY-5471 is done.*mainworks master release GY-5335/);

  // A hold with no named item stays the holder's call.
  const plain = held('GY-1', { holdReason: 'Paused for an outage', holdUntil: undefined });
  evaluateWork(plain, [plain], now);
  assert.equal(waitOf(plain), 'human:mainworks-master-mainworks-operator');
});

// GY-5509: GY-5434's product review request sat 38 minutes with no reviewer while reviewer capacity was
// free. Its handle (keyed by the request id) still named the run of an earlier attempt,
// review-codex-8e53408c, while the request's live run was review-claude-1-8e53408c-2. The session report
// matched a headless product review by that stored name alone, so it read the live run as gone, closed
// the handle lost 9 s after launch and ended the item's product reviewer slot: no reviewer showed on the
// item while the live run's pending review blocked a relaunch. A headless product review is now matched
// by any run named for its request.
test(`${proof} — a headless product review is not lost while a run named for its request lives under a later attempt's name`, { timeout: 60_000 }, async () => {
  const requestId = '8e53408c110696aa0a8306154e5f6312', staleName = 'review-codex-8e53408c', liveName = 'review-claude-1-8e53408c-2';
  const host = await fleet({ name: 'claude-reviewer', agentName: 'review-claude-1', kind: 'claude', concurrency: 2 }, 'claude-reviewer');
  const config = await loadMasterConfig(host.root);
  const base = requested(1);
  const product = { ...base.autoDispatch!.review!, id: requestId, kind: 'product' as const, reason: 'product review is required before this user-facing change merges' };
  const startedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const handle = { id: requestId, kind: 'review', principal: 'mainworks-master', epoch: null, runtime: 'claude', host: config.hostId!, workspace: 'wC', tab: null, pane: null,
    agentName: staleName, role: 'review:product', head: product.sha, attach: null, transcript: null, subject: `${base.key}: product review ${product.sha.slice(0, 12)}`,
    startedAt, updatedAt: startedAt, endedAt: null, state: 'running', outcome: null, observed: 'working', observedAt: startedAt, missedReports: 1 } as SessionHandle;
  const item = { ...base, autoDispatch: { ...base.autoDispatch!, review: null, product }, sessions: [handle] } as Work;

  // The request's real headless run, still working under the later attempt's name.
  const scratch = await temporaryDirectory('gy-5509-live-review', join(process.cwd(), '.mainworks'));
  const bin = join(scratch, 'bin'), directory = join(scratch, 'checkout');
  for (const path of [bin, directory]) await mkdir(path, { recursive: true });
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
  const session = await startHeadlessSession({ name: liveName, work: base.key, subject: requestId, kind: 'claude', account: 'claude-a', args: [], environment: { PATH: `${bin}:/usr/bin:/bin` },
    directory, root: host.root, route: 'review', context: {}, prompt: `Review ${base.key}.`, exec: spawnHeadless, startupMs: 0,
    answer: async output => output, settle: async () => {} });
  const effects = { ...host.effects(() => [item], () => config),
    snapshot: async () => ({ work: [item], now: new Date().toISOString() }),
    // An earlier attempt's run that exited is still listed ahead of it while its settle runs (GY-5498).
    inventory: async () => ({ available: true, sessions: [{ name: 'review-opencode-1-8e53408c-1', runtime: 'opencode', state: 'exited', pane: null, workspace: null }, ...headlessInventory().sessions] }),
    reconcileReviews: async () => ({ reviews: [], released: [], notLive: [] }),
    recordSession: async (work: Work, input: SessionHandleInput) => applyHandle(work, input),
    endSession: async (closure: SessionClosure) => applyHandle(item, closureHandle(closure)),
    launchProductReview: async () => ({ agentName: 'review-claude-1-8e53408c-3' }) };
  try {
    assert.ok(headlessInventory().sessions.some(entry => entry.name === liveName && entry.state === 'working'), 'the request\'s run is live');
    // The previous report already missed the stored name once.
    const cursor = { ...emptyDispatchCursor(config), sessionMisses: { [`${item.id}/${requestId}`]: new Date(Date.now() - 5_000).toISOString() } };
    const tick = await runDispatchTick(config, cursor, effects, Date.now);
    assert.equal(tick.closed.find(closure => closure.id === requestId), undefined, `the live run ${liveName} answers for the request's product review handle; got ${JSON.stringify(tick.closed.map(closure => closure.outcome))}`);
    assert.equal(item.sessions!.find(entry => entry.id === requestId)!.state, 'running', 'the item still shows its product reviewer');
  } finally {
    liveRun(liveName)?.run.cancel('test done');
    await session.settled.catch(() => {});
  }
});

// GY-5543: at 10:19Z on 12-09 the caretaker read `status.releaseCheck` (Running on 65a4cc1f, step
// "re-running e2e:pages-seeded-review", failing [pages-seeded-review]) beside `deliveryStatus.check.cases`
// (pages-seeded-review: pass) and filed "the release check stalls re-running a passing case". The gate was
// working — its trial runs under .mainworks/trial-runs show the batch run failing that case at 10:17Z and
// the rerun passing at 10:24Z, the batch verifying at 10:25Z — but the pass it saw was the previous settled
// run's verdict (on another commit), shown under the running check's commit and start.
const sha = (seed: string) => `${seed}${'0'.repeat(40 - seed.length)}`;

/** Runs one gate over `gate` whose batch run on `tip` waits on `first` and then fails the seeded page case, whose rerun waits on `rerun` and then passes; answers with the flight once it is under way. */
async function reRunningGate(first: Promise<void>, rerun: Promise<void>, gate: GateRecord, served: string, tip: string) {
  const flight = runGate(gatePortsFixture({
    fetch: async () => tip,
    landings: async () => [{ sha: tip, before: served, subject: 'Merge GY-5335: seeded page', item: workFixture({ key: 'GY-5335', criteria: [{ id: 'AC-2', text: 'Seeded page', proofs: ['e2e:pages-seeded-review'] }] }) }],
    catalog: async () => ['pages-seeded-review'], core: async () => ['smoke'],
    run: async (_commit, checks) => { if (checks.length > 1) { await first; return ['e2e:pages-seeded-review']; } await rerun; return []; },
  }), gate);
  await until(() => !!gate.inFlight, 'the gate in flight');
  return { flight };
}

const settledAt = { tip: sha('00b23de41bc7'), outcome: 'verified' as const, reason: null, finishedAt: '2026-12-09T08:02:39.805Z', cases: { 'pages-seeded-review': 'pass' as const, smoke: 'pass' as const } };

test(`${proof} — while the release check re-runs a case its first run failed, Delivery shows that case failing under the running commit, never the previous run's pass`, { timeout: 30_000 }, async () => {
  const served = sha('00b23de41bc7'), tip = sha('65a4cc1f52ee');
  const gate = gateRecord(served, { lastOutcome: settledAt });
  let release!: () => void;
  const { flight } = await reRunningGate(Promise.resolve(), new Promise<void>(resolve => { release = resolve; }), gate, served, tip);
  await until(() => gate.inFlight?.step?.startsWith('re-running ') ?? false, 'the gate re-running the failed case');
  const serving = { main: tip, pending: 18 }, observed = { commit: served, at: '2026-12-09T08:37:00.000Z', stale: false };
  try {
    const running = deliveryStatus(serving, observed, gate).check;
    assert.equal(running.state, 'Running');
    assert.equal(running.commit, tip, 'the running check is named by its own commit');
    assert.equal(gate.inFlight!.step, 're-running e2e:pages-seeded-review');
    assert.equal(running.cases['pages-seeded-review'], 'fail', `the case the running check failed and is re-running reads as failing, not as the previous run's pass: ${JSON.stringify(running.cases)}`);
    assert.equal(running.cases.smoke, 'pass');
    assert.equal(running.red, false, 'a run in flight keeps the last verdict (GY-5119)');
  } finally { release(); }
  assert.equal((await flight).outcome, 'verified', 'the rerun passed, so the batch verifies');
  const passed = deliveryStatus(serving, { ...observed, commit: tip }, gate).check;
  assert.equal(passed.state, 'Passed');
  assert.equal(passed.cases['pages-seeded-review'], 'pass', 'once settled, the outcome carries the rerun\'s verdict');
});

test(`${proof} — a release check still in its first run shows no case results for its commit, not the previous run's`, { timeout: 30_000 }, async () => {
  const served = sha('00b23de41bc7'), tip = sha('65a4cc1f52ee');
  const gate = gateRecord(served, { lastOutcome: settledAt });
  let first!: () => void, release!: () => void;
  const { flight } = await reRunningGate(new Promise<void>(resolve => { first = resolve; }), new Promise<void>(resolve => { release = resolve; }), gate, served, tip);
  try {
    await until(() => gate.inFlight?.step?.startsWith('running ') ?? false, 'the gate\'s first run');
    const running = deliveryStatus({ main: tip, pending: 18 }, { commit: served, at: '2026-12-09T08:37:00.000Z', stale: false }, gate).check;
    assert.equal(running.state, 'Running');
    assert.equal(running.commit, tip);
    assert.deepEqual(running.cases, {}, `a first run has no verdict yet, so none is shown under its commit: ${JSON.stringify(running.cases)}`);
  } finally { first(); release(); await flight; }
});

// GY-5584: from 11:06Z on 12-09 every release check failed create-work-item, pages-seeded-review, ui-goals,
// ui-architecture and page-guard on its batch run, then ran past its 90-minute bound and started again on
// newest main. Each settled 'timeout' with those cases failing, yet Delivery read red: false, so for eight
// hours main never read red, no alarm rang and the served build fell 67 merges behind.
test(`${proof} — a release check that times out after its own runs failed cases reads main red until a later run verifies`, { timeout: 30_000 }, async () => {
  const served = sha('65a4cc1f52ee'), tip = sha('98723e57f5a3');
  let clock = Date.parse('2026-12-09T16:35:00.000Z');
  const failing = ['e2e:create-work-item', 'e2e:ui-goals'];
  const gate = gateRecord(served);
  const outcome = await runGate(gatePortsFixture({
    now: () => clock, fetch: async () => tip,
    landings: async () => [{ sha: tip, before: served, subject: 'Merge GY-5575: repository fallback', item: workFixture({ key: 'GY-5575', criteria: [{ id: 'AC-1', text: 'Done', proofs: ['e2e:create-work-item'] }] }) }],
    catalog: async () => ['create-work-item', 'ui-goals'], core: async () => ['smoke', 'ui-goals'],
    // The batch run fails two cases; their re-run runs past the bound.
    run: async (_commit, checks) => { if (checks.includes('e2e:smoke')) { clock += 40 * 60_000; return failing; } clock += 2 * 60 * 60_000; return failing; },
  }), gate);
  assert.equal(outcome.outcome, 'timeout');
  assert.deepEqual(gate.lastOutcome?.cases, { 'create-work-item': 'fail', smoke: 'pass', 'ui-goals': 'fail' }, 'the timed-out run recorded the cases it failed');
  const serving = { main: tip, pending: 67 }, observed = { commit: served, at: '2026-12-09T10:30:45.897Z', stale: false };
  const timedOut = deliveryStatus(serving, observed, gate).check;
  assert.equal(timedOut.state, 'Timed out');
  assert.equal(timedOut.red, true, `a check whose own runs failed cases before it timed out reads main red: ${JSON.stringify(timedOut)}`);
  gate.inFlight = { tip, startedAt: '2026-12-09T18:05:40.609Z' };
  assert.equal(deliveryStatus(serving, observed, gate).check.red, true, 'the next run in flight keeps the last verdict (GY-5119)');
  gate.inFlight = null;
  gate.lastOutcome = { tip, outcome: 'timeout', reason: 'past 90 minutes', finishedAt: '2026-12-09T18:05:40.000Z', cases: { 'create-work-item': 'pass', smoke: 'pass' } };
  assert.equal(deliveryStatus(serving, observed, gate).check.red, false, 'a timeout whose cases all passed is the host, not a red main');
});
