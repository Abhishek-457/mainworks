import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runRemoteSession } from '../src/remote-session.js';
import { readWorktreeState } from '../src/daemon/effects-session-endings.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { Principal, Work } from '../src/model.js';
import { Store } from '../src/store.js';
import { apiOk } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { remoteSessionFixture } from './helpers/fake-hosts.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { until } from './helpers/until.js';

// GY-5324: of the 45 attempts stopped for no file change in 20 minutes in the 6 h to 2026-12-08T03:50Z,
// 30 had committed and sat with a clean tree while their runtime still reported working: their last
// step, the build and test:affected. GY-5259 counts a live test run as progress, but reads it from the
// Lead's own /proc, and a Builder on a compute host runs its tests in a container there. Its helper now
// reports a live test run with its work sync, and the Lead marks the attempt's checkout while it lasts.
//
// Real here: the session helper script and the Lead's relay (runRemoteSession) behind a stand-in ssh
// that runs the helper in a separate checkout, `npm run test:affected` started by the session, the
// loop's own reading of the Lead's worktree (readWorktreeState) and the loop's close step (runCycle).

const repository = 'owner/remote-test-run';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
const ok = (principal: Principal, method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, token(principal), path, { method, body });
useTestStore('remote-test-run-keeps-attempt', { leaseSeconds: 40_000, repository, credentials }, ctx => { ({ store, url } = ctx); });

const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8' });

test('integration:tests/remote-test-run-keeps-attempt.test.ts — a Builder on a compute host running test:affected in its container is not stopped for no file change; once the run ends it is stopped 20 minutes after', { timeout: 180_000 }, async () => {
  await store.pool.query('TRUNCATE work_items, events, receipts, jobs CASCADE');
  const dir = await temporaryDirectory('remote-test-run');
  const signals = join(dir, 'signals');
  await mkdir(signals, { recursive: true });
  const go = join(signals, 'tests.go'), done = join(signals, 'session.go');
  // The session runs the item's test script, then stays at work with no test running until told to end.
  const runtime = `#!/bin/sh
set -e
npm run test:affected
touch ${JSON.stringify(`${go}.ended`)}
while [ ! -e ${JSON.stringify(done)} ]; do sleep 0.05; done
`;
  const mainRepo = join(dir, 'repo');
  await gitRepo({ root: mainRepo, files: {
    'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { 'test:affected': 'node wait.mjs' } }, null, 2),
    'wait.mjs': [
      "import { existsSync, writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(`${go}.started`)}, '');`,
      `for (const deadline = Date.now() + 120_000; !existsSync(${JSON.stringify(go)}) && Date.now() < deadline;) await new Promise(next => setTimeout(next, 20));`,
      '',
    ].join('\n'),
    'bin/codex': runtime,
  } });
  git(mainRepo, 'update-index', '--chmod=+x', 'bin/codex');
  git(mainRepo, 'commit', '-qm', 'runtime executable');
  const head = git(mainRepo, 'rev-parse', 'HEAD');
  git(mainRepo, 'update-ref', 'refs/remotes/origin/main', head);
  // The attempt's worktree on the Lead, which the loop reads, and the build machine's own checkout, where the session runs.
  const worktree = join(dir, 'worktrees', 'GY-91-1');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'mainworks/gy-91-1', worktree, head);
  const remoteCheckout = join(dir, 'remote-run', 'repo');
  git(dir, 'clone', '-q', '--local', '--no-hardlinks', '--no-checkout', mainRepo, remoteCheckout);
  git(remoteCheckout, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', head);

  const target = 'gy-compute@testhost', hostsFile = join(dir, 'hosts.json'), cli = join(dir, 'tools', 'mainworks.mjs');
  await mkdir(join(dir, 'tools'), { recursive: true });
  await writeFile(cli, 'process.exit(0);\n');
  await writeFile(hostsFile, JSON.stringify([{ target, sessions: 1, addedAt: new Date().toISOString() }]));
  const fakeBin = join(dir, 'bin'), sessionDir = join(dir, 'session');
  await mkdir(fakeBin, { recursive: true });
  // Stand-in ssh: `run-session` runs the helper the Lead sends in the build machine's checkout, as the container does.
  await writeFile(join(fakeBin, 'ssh'), `#!${process.execPath}
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2), cmd = args.at(-1) ?? '';
if (args.includes('-fNM') || args.includes('-O') || cmd.startsWith('clean ')) process.exit(0);
if (cmd.startsWith('prepare-run ')) { console.log('run trial-test01'); process.exit(0); }
if (!cmd.startsWith('run-session ')) process.exit(1);
const lines = [];
let child = null;
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  if (child) { child.stdin.write(line + '\\n'); return; }
  lines.push(line);
  if (lines.length < 2) return;
  const req = JSON.parse(lines[0]);
  req.argv = req.argv.map(word => word.replace('/tmp/mainworks-session', ${JSON.stringify(sessionDir)}));
  child = spawn(req.argv[0], req.argv.slice(1), { cwd: ${JSON.stringify(remoteCheckout)}, env: { ...process.env, ...req.env, HOME: ${JSON.stringify(join(dir, 'remote-home'))} }, stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.write(lines[1] + '\\n');
  child.on('close', code => process.exit(code ?? 1));
});
rl.on('close', () => { if (child) child.stdin.end(); });
`, { mode: 0o755 });
  const restoreEnv = patchEnv({ PATH: `${fakeBin}:${remoteCheckout}/bin:${join(process.execPath, '..')}:${process.env.PATH}` });

  // The attempt as the loop records it: its workspace and its session on this machine.
  const filed = await ok(operator, 'POST', 'work', { why: 'w', simplest: 's', title: 'GY-91', type: 'chore', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] }) as Work;
  await ok(operator, 'POST', `work/${filed.id}/ready`, {});
  const claimed = await ok(worker, 'POST', `work/${filed.id}/claim`, {}) as Work;
  await ok(worker, 'POST', `work/${filed.id}/workspace`, { epoch: claimed.epoch, host: 'loop-host', path: worktree, branch: 'mainworks/gy-91-1' });
  await ok(worker, 'POST', `work/${filed.id}/session`, { id: `${worker.id}:${claimed.epoch}`, kind: 'implementation', principal: worker.id, epoch: claimed.epoch, runtime: 'codex', host: 'loop-host', pane: 'pane-remote', subject: 'GY-91', state: 'running', initialHead: head });
  const now = Date.now(), minute = 60_000;

  const runChild: ChildRun = async (command, args, options) => {
    if (command === 'docker') return `sha256:${'5324'.repeat(16)}\n`;
    if (command === 'ssh' && args.includes('-G')) return 'hostname 127.0.0.1\nuser gy-compute\n';
    return defaultChildRun(command, args, options);
  };
  const { options, output } = remoteSessionFixture({ target, worktree, hostsFile, cli, argv: [join(remoteCheckout, 'bin', 'codex')], env: { PATH: process.env.PATH! }, image: 'mainworks-trial:remote-test', run: runChild, syncSeconds: 0.2 });
  const session = runRemoteSession(options);
  try {
    const config = loopConfig({ cliPath: '/bin/mainworks', repository, hostId: 'loop-host', masterAgentName: 'mainworks-master-remote-test', run: { attemptCeilingMinutes: 150 } });
    const herdr = [{ name: 'worker-a', pane_id: 'pane-remote', agent_status: 'working' }];
    const stops: { at: number; why: string }[] = [];
    let clockNow = now;
    const effects = loopEffects({
      snapshot: async () => ({ ...(await apiOk(url, token(coordinator), 'work-snapshot', { headers: { 'X-Mainworks-View': 'coordination' } }) as { work: Work[] }), now: new Date(clockNow).toISOString() }),
      agents: () => herdr as any, herdr: () => ({ agents: herdr as any[], available: true }),
      dispatch: async () => { throw new Error('the fixture launches nothing'); },
      recordSession: async (item, handle) => { await ok(coordinator, 'POST', `work/${item.id}/session`, handle); },
      worktreeState: space => readWorktreeState(space.path, run),
      endAttemptBound: async (item, handle, why) => {
        stops.push({ at: Math.round((clockNow - now) / minute), why });
        await ok(coordinator, 'POST', `work/${item.id}/capacity`, {
          event: 'exhausted', role: 'worker', epoch: handle.epoch, cause: 'interrupted', profile: handle.principal, account: null, runtime: handle.runtime,
          reason: `stopped by the attempt bound: ${why}`, ending: why, resetsAt: null, partialWork: { state: 'clean', detail: 'no uncommitted changes' },
        });
        return { state: 'clean', detail: 'no uncommitted changes' };
      },
    });
    const state = emptyDaemonState(config);
    const cycle = async (at: number) => { clockNow = now + at * minute; await runCycle(config, state, effects, () => clockNow, undefined, () => {}); };

    await until(() => existsSync(`${go}.started`), `the session started its test script\n${output.join('')}`);
    assert.equal(git(worktree, 'status', '--porcelain'), '', 'the run changes no file in the Lead\'s worktree');
    await until(async () => (await readWorktreeState(worktree, run))?.testing === true, `the Lead's reading of the attempt's worktree shows the test run live on the build machine\n${output.join('')}`, 20_000);
    await cycle(25);
    assert.deepEqual(stops, [], 'a test run live on the build machine keeps the attempt past 20 minutes with no file change');

    await writeFile(go, '');
    await until(() => existsSync(`${go}.ended`), 'the test script ended');
    await until(async () => (await readWorktreeState(worktree, run))?.testing === undefined, 'an ended run marks the worktree no longer', 20_000);
    await cycle(40);
    assert.deepEqual(stops, [], 'within 20 minutes of the run\'s last reading the attempt runs on');
    await cycle(45);
    assert.deepEqual(stops, [{ at: 45, why: 'no file change for 20 minutes' }], 'with no run and no file change for 20 minutes the attempt is stopped');
    assert.equal((await store.list()).find(item => item.id === filed.id)!.lease, null, 'the stop released the lease');
  } finally {
    await writeFile(go, '');
    await writeFile(done, '');
    const code = await Promise.race([session, new Promise(done => setTimeout(done, 30_000, 'still running'))]);
    restoreEnv();
    assert.equal(code, 0, output.join(''));
  }
  assert.equal((await readWorktreeState(worktree, run))?.testing, undefined, 'an ended session leaves no mark');
});
