import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { withDatabase } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { until } from './helpers/until.js';
import { api, apiOk } from './helpers/api.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { runMergeTrial, type MergeTrialInput } from '../src/merge-writer/executor.js';
import { trialContainerLaunch, trialHarness } from '../src/merge-writer/trial-container.js';
import { gitRunnerFor, type GitRunner } from '../src/merge-writer/local-observation.js';
import { heldSlots, writeMachines } from '../src/master/verification-slots.js';
import { verificationQueue } from '../src/server/worker-verification-queue.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { completeCommand } from '../src/cli/complete.js';
import type { CliContext } from '../src/cli/context.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import type { Work } from '../src/model.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const buildHost = 'gy-compute@build-a';

/** Stand-in docker CLI for trialContainerLaunch: creates, runs in a new session, tracks live containers, and kills on rm. */
const containerStandIn = (stateDir: string) => `#!/usr/bin/python3
import json, os, signal, subprocess, sys, time
STATE = ${JSON.stringify(stateDir)}
os.makedirs(STATE, exist_ok=True)
args = sys.argv[1:]
if args[:1] == ['--host']:
    args = args[2:]
cmd = args[0] if args else ''
def log(line):
    with open(os.path.join(STATE, 'docker.log'), 'a') as f:
        f.write(line + '\\n')
if cmd == 'create':
    name = args[args.index('--name') + 1]
    workdir = args[args.index('--workdir') + 1]
    env = {}
    for flag, value in zip(args, args[1:]):
        if flag == '--env' and '=' in value:
            k, v = value.split('=', 1)
            env[k] = v
    ep = args.index('--entrypoint')
    command = args[ep + 3:]
    while len(command) >= 3 and command[0] in ('nice', 'ionice') and command[1] in ('-n', '-c'):
        command = command[3:]
    with open(os.path.join(STATE, name + '.json'), 'w') as f:
        json.dump({'name': name, 'workdir': workdir, 'env': env, 'command': command}, f)
    log('create ' + name)
    sys.exit(0)
if cmd == 'start':
    name = args[-1]
    meta_path = os.path.join(STATE, name + '.json')
    if not os.path.exists(meta_path):
        sys.exit(1)
    meta = json.load(open(meta_path))
    pid_path = os.path.join(STATE, name + '.pid')
    proc = subprocess.Popen(meta['command'], cwd=meta['workdir'], env=meta['env'], start_new_session=True)
    tmp = pid_path + '.tmp'
    with open(tmp, 'w') as f:
        f.write(str(proc.pid))
    os.replace(tmp, pid_path)
    log('start ' + name)
    try:
        code = proc.wait()
    finally:
        try: os.unlink(pid_path)
        except OSError: pass
    sys.exit(code if code >= 0 else 128 - code)
if cmd == 'rm':
    name = args[-1]
    log(' '.join(args))
    pid_path = os.path.join(STATE, name + '.pid')
    if os.path.exists(pid_path):
        try: pid = int(open(pid_path).read().strip())
        except (OSError, ValueError): pid = 0
        if pid > 0:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try: os.killpg(pid, sig)
                except OSError: pass
                try: os.kill(pid, sig)
                except OSError: pass
                for _ in range(20):
                    try: os.kill(pid, 0)
                    except OSError: break
                    time.sleep(0.01)
    for suffix in ('.pid', '.json'):
        try: os.unlink(os.path.join(STATE, name + suffix))
        except OSError: pass
    sys.exit(0)
sys.exit(0)
`;

const pidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** A check script that writes its PID to `startedFile` and exits 0 once `releaseFile` exists (or waits until stopped when absent). */
const gatedCheckScript = (startedFile: string, releaseFile?: string) => [
  "import { existsSync, writeFileSync } from 'node:fs';",
  `writeFileSync(${JSON.stringify(startedFile)}, String(process.pid));`,
  releaseFile
    ? `const check = () => { if (existsSync(${JSON.stringify(releaseFile)})) process.exit(0); setTimeout(check, 20); }; check();`
    : 'setTimeout(() => {}, 600_000);',
].join('\n') + '\n';

async function liveContainers(stateDir: string): Promise<{ name: string; pid: number; workdir: string }[]> {
  const entries = readdirSync(stateDir).filter(name => name.endsWith('.pid'));
  const running: { name: string; pid: number; workdir: string }[] = [];
  for (const file of entries) {
    const name = file.slice(0, -4);
    try {
      const pid = Number(readFileSync(join(stateDir, file), 'utf8').trim());
      if (!pid || !pidAlive(pid)) continue;
      const meta = JSON.parse(readFileSync(join(stateDir, `${name}.json`), 'utf8')) as { workdir: string };
      running.push({ name, pid, workdir: meta.workdir });
    } catch { /* removed concurrently */ }
  }
  return running;
}

const dockerLog = (stateDir: string) =>
  existsSync(join(stateDir, 'docker.log')) ? readFileSync(join(stateDir, 'docker.log'), 'utf8').split('\n').filter(Boolean) : [];

/** One build host with a single trial slot behind a stand-in Docker, the control plane and its host loop: what each case below runs on. `wrapGit` sees every Git read of the control plane's checkout. */
async function rig(t: TestContext, label: string, wrapGit: (git: GitRunner) => GitRunner = git => git) {
  const root = await temporaryDirectory(label, process.cwd());
  const slots = await temporaryDirectory('slots', root);
  const trialsBase = await temporaryDirectory('trials', root);
  const dockerState = await temporaryDirectory('docker-state', root);
  const dockerBin = await temporaryDirectory('docker-bin', root);
  const gates = await temporaryDirectory('gates', root);
  await writeFile(join(dockerBin, 'docker'), containerStandIn(dockerState));
  await chmod(join(dockerBin, 'docker'), 0o755);

  // One build machine with 1 trial slot (6 cores): A must stop and free that slot for B to run.
  writeMachines(slots, [
    { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
    { name: buildHost, away: false, cores: 6, busy: 0, celsius: 40 },
  ]);

  const coordinator = await temporaryDirectory('coordinator', root);
  await gitRepo({ root: coordinator, origin: true, files: { '.gitignore': '.mainworks/\n' } });

  const store = await withDatabase('verification-supersede');
  await store.init();

  const engine = new Engine(store, 600, 'owner/project');
  engine.gitRunner = wrapGit(gitRunnerFor(coordinator));
  engine.baseBranch = 'main';
  const operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
  const worker = { id: 'worker', role: 'worker' as const, token: 'worker-test-token' };
  const host = { id: 'host', role: 'coordinator' as const, token: 'host-test-token' };
  const master = { id: 'master', role: 'operator-agent' as const, token: 'master-test-token', scope: { workItems: ['*'], repositories: ['owner/project'] } };
  engine.principals = [operator, worker, host, master];

  let plane = await listen(server(engine, [worker, host, master]));
  const { url, port } = plane;
  /** A new control-plane process on the same database and port, as a deploy starts it. */
  const restart = async () => {
    await plane.close();
    const next = new Engine(store, 600, 'owner/project');
    next.gitRunner = wrapGit(gitRunnerFor(coordinator)); next.baseBranch = 'main'; next.principals = engine.principals;
    plane = await listen(server(next, [worker, host, master]), port);
  };
  const waitMs = verificationQueue.waitMs;
  verificationQueue.waitMs = 30_000;
  const stopRequests = new AbortController();
  // GY-5845: a trial result for a held head reaches the control plane only when the test delivers it, as a late delivery does.
  const heldHeads = new Set<string>();
  const held: { head: string; deliver: () => Promise<{ status: number; body: any }> }[] = [];
  const hostMutate = async (path: string, body?: unknown) => {
    const head = (body as { result?: { head?: string } } | undefined)?.result?.head;
    if (path !== 'worker-verifications/finish' || !head || !heldHeads.has(head)) return apiOk(url, host.token, path, body === undefined ? {} : { method: 'POST', body });
    const delivered = await new Promise<{ status: number; body: any }>(resolve => held.push({ head, deliver: async () => {
      const reply = await api(url, host.token, path, { method: 'POST', body });
      resolve(reply);
      return reply;
    } }));
    if (delivered.status !== 200) throw Object.assign(new Error(JSON.stringify(delivered.body)), { confirmedRefusal: true });
    return delivered.body;
  };
  const requestTrial = (work: Pick<Work, 'id'>, head: string, epoch: number) =>
    api(url, worker.token, `work/${work.id}/worker-verification`, { body: { mode: 'trial', head, epoch }, signal: stopRequests.signal });
  const readWork = async (id: string) => (await store.list()).find(item => item.id === id)!;
  const snapshotWork = () => store.list();

  const masterConfig = loopConfig({ url, hostId: 'test', repository: 'owner/project' });
  const leadStatus = () => masterStatusReport(coordinator, masterConfig, path => apiOk(url, master.token, path), async () => { throw new Error('no git needed'); });

  const placed: { key?: string; head: string; host?: string }[] = [];
  // Every trial check runs through the real trialContainerLaunch guardian against the stand-in Docker host,
  // so aborting a trial stops its container through the real SIGTERM -> guardian -> docker rm --force path.
  const run: ChildRun = async (command, args, options = {}) => {
    if (command === 'git') return defaultChildRun(command, args, options);
    const script = args.find(arg => arg.endsWith('.mjs') && !arg.includes('loader'));
    if (script?.includes('/e2e-')) writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, process.cwd()));
    const rewrittenArgs = args.map(arg => arg.replaceAll(trialHarness, process.cwd()));
    const wrapper = options.wrapper
      ? trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [], network: 'none' })
      : undefined;
    return defaultChildRun(command, rewrittenArgs, {
      ...options,
      wrapper,
      env: { ...options.env, PATH: `${dockerBin}:${process.env.PATH}` },
    });
  };
  const onBuildMachine = (input: MergeTrialInput) => {
    placed.push({ key: input.key, head: input.mergeSha, host: input.trialHost });
    return runMergeTrial({
      ...input,
      trialHost: undefined,
      run,
      environment: { PATH: process.env.PATH! },
      remote: { hosts: [] },
      e2eOrigins: { flow: 'http://127.0.0.1:1' },
    });
  };

  // AC-3 holds every build machine slot shut (trialCap 0) so requests are selected by the loop and wait, as on a busy install.
  const state = { trialCap: null as number | null };
  const pump = workerVerificationPump(
    coordinator,
    () => 'test',
    hostMutate,
    () => trialsBase,
    undefined,
    undefined,
    request => runBuilderTrial({ ...request, slots, pollMs: 20, trial: onBuildMachine, trialCap: () => state.trialCap }),
  );
  t.after(async () => {
    stopRequests.abort();
    await pump([]).catch(() => {});
    for (const container of await liveContainers(dockerState)) {
      await defaultChildRun(join(dockerBin, 'docker'), ['rm', '--force', '--volumes', container.name]).catch(() => {});
    }
    const leftover = await api(url, host.token, 'worker-verifications/take', { body: { host: 'test' } }).then(r => Array.isArray(r.body) ? r.body : [], () => []);
    for (const entry of leftover) await api(url, host.token, 'worker-verifications/finish', { body: { id: entry.id, error: 'cleanup' } }).catch(() => {});
    await api(url, host.token, 'worker-verifications/restart', { body: { host: 'test' } }).catch(() => {});
    await delay(100);
    await plane.close();
    await store.close();
    verificationQueue.waitMs = waitMs;
  });
  return { root, coordinator, store, engine, operator, worker, host, master, url, slots, dockerState, dockerBin, gates, stopRequests, heldHeads, held, hostMutate, requestTrial, readWork, snapshotWork, leadStatus, placed, pump, state, restart };
}

test('e2e:worker-verification-request-reuse — GY-5835: a newer head stops the older head trial, frees its container and slot, lets B pass and complete succeed, while same-head repeats join, an old epoch never stops a new epoch, and a stale selected or older head never runs after, cancels or replaces its replacement', { timeout: 240_000 }, async (t: TestContext) => {
  const { root, coordinator, store, engine, operator, worker, url, slots, dockerState, gates, heldHeads, held, hostMutate, requestTrial, readWork, snapshotWork, leadStatus, placed, pump, state } = await rig(t, 'verification-supersede');
  // --- AC-1: Head A runs; head B under same lease epoch stops A within one loop cycle ---
  const work1 = await lifecycle(engine, operator, {
    type: 'bug',
    title: 'Supersede older Builder trial check',
    criteria: [{ id: 'AC-1', text: 'New head passes check trial', proofs: ['e2e:flow'] }],
  }, { claim: worker });
  const branch1 = `mainworks/${work1.key.toLowerCase()}-1`;
  const repo1 = join(root, 'worktree-1');
  git(coordinator, 'worktree', 'add', '-qb', branch1, repo1);
  writeFileSync(join(repo1, '.gitignore'), '.mainworks/\n');
  writeFileSync(join(repo1, 'mainworks.json'), mergeGateConfigFixture([{ check: 'trial', command: 'node check.mjs' }]));
  mkdirSync(join(repo1, 'e2e', 'cases'), { recursive: true });
  writeFileSync(join(repo1, 'e2e', 'cases', 'flow.json'), JSON.stringify({
    id: 'flow', title: 'Flow', tags: ['api'], target: 'any', required: false,
    steps: [{ kind: 'command', name: 'ok', run: 'node -e "0"', timeoutSeconds: 30 }],
  }));

  const aStarted = join(gates, 'a.started');
  writeFileSync(join(repo1, 'check.mjs'), gatedCheckScript(aStarted));
  git(repo1, 'add', '-A');
  git(repo1, 'commit', '-qm', 'head A\n\nAC-1 — met: head A');
  const headA = git(repo1, 'rev-parse', 'HEAD');
  await engine.execute(worker, 'workspace', work1.id, { epoch: 1, host: 'test', path: repo1, branch: branch1 }, randomUUID());

  // Start check trial on head A and pump until A's container is running on the host.
  const reqA = requestTrial(work1, headA, 1);
  await until(async () => (await leadStatus()).workerVerifications.length === 1, 'head A queued', 5_000, 20);
  await pump(await snapshotWork());
  await until(async () => existsSync(aStarted) && (await liveContainers(dockerState)).length === 1, 'head A trial container running', 20_000, 25);
  const pidA = Number(readFileSync(aStarted, 'utf8'));
  const containerA = (await liveContainers(dockerState))[0]!.name;
  assert.ok(pidAlive(pidA), 'head A check process is alive');
  assert.ok(heldSlots(slots).some(slot => slot.owner?.label === `builder trial check ${work1.key}` && slot.owner?.host === buildHost), 'head A holds the build machine slot');
  assert.deepEqual((await leadStatus()).workerVerifications.map(({ key, head, epoch, state }) => ({ key, head, epoch, state })),
    [{ key: work1.key, head: headA, epoch: 1, state: 'running' }]);

  // While A's trial runs, commit head B and request check trial on head B under the same lease epoch.
  const bStarted = join(gates, 'b.started'), bRelease = join(gates, 'b.release');
  writeFileSync(join(repo1, 'check.mjs'), gatedCheckScript(bStarted, bRelease));
  git(repo1, 'add', 'check.mjs');
  git(repo1, 'commit', '-qm', 'head B\n\nAC-1 — met: head B passes');
  const headB = git(repo1, 'rev-parse', 'HEAD');
  assert.notEqual(headA, headB);

  const reqB = requestTrial(work1, headB, 1);

  // A's caller gets a refusal naming B right away (bounded so the base tip fails promptly instead of hanging).
  const replyA = await Promise.race([
    reqA,
    delay(5_000).then(() => { throw new Error('timed out waiting for head A caller to be refused when head B arrived'); }),
  ]);
  assert.equal(replyA.status, 409, `expected 409 refusal for head A, got ${replyA.status}: ${JSON.stringify(replyA.body)}`);
  assert.match(String(replyA.body?.error ?? ''), new RegExp(`superseded by.*${headB}`, 'i'), `refusal must name head B: ${JSON.stringify(replyA.body)}`);

  // One loop cycle stops A's trial, frees its container and slot, and starts B's trial.
  await pump(await snapshotWork());
  await until(() => !pidAlive(pidA), 'head A trial process stops within one loop cycle', 10_000, 25);
  await until(async () => existsSync(bStarted) && (await liveContainers(dockerState)).length === 1, 'head B trial starts in its container on the freed slot', 20_000, 25);

  const containersWhileB = await liveContainers(dockerState);
  assert.equal(containersWhileB.length, 1, `only B's trial container remains on the host: ${JSON.stringify(containersWhileB)}`);
  assert.notEqual(containersWhileB[0]!.name, containerA, 'A\'s container is gone and replaced by B\'s');
  const containerB = containersWhileB[0]!.name;
  assert.ok(dockerLog(dockerState).some(line => line.startsWith('rm ') && line.endsWith(containerA)), `A's container ${containerA} was removed via docker rm`);

  const statusWhileB = await leadStatus();
  assert.deepEqual(statusWhileB.workerVerifications.map(({ key, head, epoch, state }) => ({ key, head, epoch, state })),
    [{ key: work1.key, head: headB, epoch: 1, state: 'running' }],
    'only B remains in lead status workerVerifications');
  assert.equal(heldSlots(slots).length, 1, 'only one trial slot is held');

  // --- AC-2 (part 1): A repeated request for the same head B and epoch 1 still joins the running check (GY-3525) ---
  const reqBRepeat = requestTrial(work1, headB, 1);
  await delay(150);
  await pump(await snapshotWork());
  const statusAfterRepeat = await leadStatus();
  assert.deepEqual(statusAfterRepeat.workerVerifications.map(({ key, head, epoch, state }) => ({ key, head, epoch, state })),
    [{ key: work1.key, head: headB, epoch: 1, state: 'running' }],
    'a repeat for the same head and epoch joins the running check');
  assert.deepEqual((await liveContainers(dockerState)).map(entry => entry.name), [containerB],
    'the repeat starts no second container and keeps B running');
  assert.equal(placed.filter(entry => entry.head === headB).length, 1, 'only one trial executes for head B');

  // Release B -> B passes, both callers receive the passing result, and complete on B succeeds.
  writeFileSync(bRelease, 'go');
  const [replyB, replyBRepeat] = await Promise.all([reqB, reqBRepeat]);
  assert.equal(replyB.status, 200, JSON.stringify(replyB.body));
  assert.equal(replyB.body.passed, true, JSON.stringify(replyB.body));
  assert.equal(replyB.body.head, headB);
  assert.equal(replyBRepeat.status, 200, JSON.stringify(replyBRepeat.body));
  assert.deepEqual(replyBRepeat.body, replyB.body, 'the repeated caller receives the exact same passing result');
  assert.deepEqual((await leadStatus()).workerVerifications, []);
  await until(async () => (await liveContainers(dockerState)).length === 0 && heldSlots(slots).length === 0, 'B cleans up container and slot', 5_000, 20);

  const freshWork1 = await readWork(work1.id);
  assert.equal(freshWork1.passedTrialCheck?.head, headB, 'control plane recorded B passing trial check');
  const printed: any[] = [];
  const workerContext = {
    args: ['1', '--head', headB],
    repositoryRoot: () => repo1,
    api: (path: string, body?: unknown, key?: string) => apiOk(url, worker.token, path, { body, key }),
    print: (value: any) => printed.push(value),
  } as unknown as CliContext;
  await completeCommand.run(workerContext, freshWork1);
  const submitted = await readWork(work1.id);
  assert.equal(submitted.candidate?.sha, headB, 'complete submitted head B');
  assert.equal(submitted.submission?.epoch, 1);
  assert.equal(submitted.lease, null);
  assert.deepEqual(submitted.gates.find(gate => gate.name === 'build')!.reasons.filter(reason => /trial check/.test(reason)), [], 'build gate accepts B\'s trial check');

  // --- AC-2 (part 2): A request under a new lease epoch is not stopped by one under the old epoch ---
  let work2 = await lifecycle(engine, operator, {
    type: 'bug',
    title: 'New lease epoch survives old epoch request',
    criteria: [{ id: 'AC-1', text: 'Epoch 2 passes', proofs: ['e2e:flow'] }],
  }, { claim: worker });
  const branch2Epoch1 = `mainworks/${work2.key.toLowerCase()}-1`;
  const repo2Epoch1 = join(root, 'worktree-2-1');
  git(coordinator, 'worktree', 'add', '-qb', branch2Epoch1, repo2Epoch1);
  writeFileSync(join(repo2Epoch1, '.gitignore'), '.mainworks/\n');
  writeFileSync(join(repo2Epoch1, 'mainworks.json'), mergeGateConfigFixture([{ check: 'trial', command: 'node check.mjs' }]));
  writeFileSync(join(repo2Epoch1, 'check.mjs'), 'process.exit(0);\n');
  git(repo2Epoch1, 'add', '-A');
  git(repo2Epoch1, 'commit', '-qm', 'epoch 1 head');
  const headOld = git(repo2Epoch1, 'rev-parse', 'HEAD');
  await engine.execute(worker, 'workspace', work2.id, { epoch: 1, host: 'test', path: repo2Epoch1, branch: branch2Epoch1 }, randomUUID());

  // Release epoch 1 and claim epoch 2 on a fresh worktree.
  await engine.execute(worker, 'release', work2.id, { epoch: 1 }, randomUUID());
  work2 = await engine.execute(worker, 'claim', work2.id, {}, randomUUID());
  assert.equal(work2.lease?.epoch, 2);
  const branch2Epoch2 = `mainworks/${work2.key.toLowerCase()}-2`;
  const repo2Epoch2 = join(root, 'worktree-2-2');
  git(coordinator, 'worktree', 'add', '-qb', branch2Epoch2, repo2Epoch2);
  writeFileSync(join(repo2Epoch2, '.gitignore'), '.mainworks/\n');
  writeFileSync(join(repo2Epoch2, 'mainworks.json'), mergeGateConfigFixture([{ check: 'trial', command: 'node check.mjs' }]));
  mkdirSync(join(repo2Epoch2, 'e2e', 'cases'), { recursive: true });
  writeFileSync(join(repo2Epoch2, 'e2e', 'cases', 'flow.json'), JSON.stringify({
    id: 'flow', title: 'Flow', tags: ['api'], target: 'any', required: false,
    steps: [{ kind: 'command', name: 'ok', run: 'node -e "0"', timeoutSeconds: 30 }],
  }));
  const cStarted = join(gates, 'c.started'), cRelease = join(gates, 'c.release');
  writeFileSync(join(repo2Epoch2, 'check.mjs'), gatedCheckScript(cStarted, cRelease));
  git(repo2Epoch2, 'add', '-A');
  git(repo2Epoch2, 'commit', '-qm', 'epoch 2 head\n\nAC-1 — met: epoch 2');
  const headC = git(repo2Epoch2, 'rev-parse', 'HEAD');
  await engine.execute(worker, 'workspace', work2.id, { epoch: 2, host: 'test', path: repo2Epoch2, branch: branch2Epoch2 }, randomUUID());

  const reqC = requestTrial(work2, headC, 2);
  await until(async () => (await leadStatus()).workerVerifications.length === 1, 'epoch 2 head C queued', 5_000, 20);
  await pump(await snapshotWork());
  await until(async () => existsSync(cStarted) && (await liveContainers(dockerState)).length === 1, 'epoch 2 head C container running', 20_000, 25);
  const pidC = Number(readFileSync(cStarted, 'utf8'));
  const containerC = (await liveContainers(dockerState))[0]!.name;

  // A request under the old lease epoch 1 arrives while epoch 2 runs: it is refused and does not stop epoch 2.
  const staleOldEpoch = await requestTrial(work2, headOld, 1);
  assert.equal(staleOldEpoch.status, 409);
  assert.match(String(staleOldEpoch.body?.error ?? ''), /lease epoch 1 has ended/);
  await pump(await snapshotWork());
  await delay(150);
  assert.ok(pidAlive(pidC), 'epoch 2 trial process is still alive after old-epoch request');
  assert.deepEqual((await liveContainers(dockerState)).map(entry => entry.name), [containerC], 'epoch 2 trial container is untouched');
  assert.deepEqual((await leadStatus()).workerVerifications.map(({ key, head, epoch, state }) => ({ key, head, epoch, state })),
    [{ key: work2.key, head: headC, epoch: 2, state: 'running' }]);

  writeFileSync(cRelease, 'go');
  const replyC = await reqC;
  assert.equal(replyC.status, 200, JSON.stringify(replyC.body));
  assert.equal(replyC.body.passed, true, JSON.stringify(replyC.body));
  assert.equal(replyC.body.head, headC);
  assert.deepEqual((await leadStatus()).workerVerifications, []);
  await until(async () => (await liveContainers(dockerState)).length === 0 && heldSlots(slots).length === 0, 'epoch 2 cleans up container and slot', 5_000, 20);

  // --- AC-3: A is requested first and selected by the loop, but waits for a build machine; B is requested under the same
  // lease epoch and starts first; then a slot frees and A would be eligible. A never runs and never stops B. ---
  const work3 = await lifecycle(engine, operator, {
    type: 'bug',
    title: 'Stale queued head never runs after its replacement',
    criteria: [{ id: 'AC-1', text: 'Replacement head passes check trial', proofs: ['e2e:flow'] }],
  }, { claim: worker });
  const branch3 = `mainworks/${work3.key.toLowerCase()}-1`;
  const repo3 = join(root, 'worktree-3');
  git(coordinator, 'worktree', 'add', '-qb', branch3, repo3);
  writeFileSync(join(repo3, '.gitignore'), '.mainworks/\n');
  writeFileSync(join(repo3, 'mainworks.json'), mergeGateConfigFixture([{ check: 'trial', command: 'node check.mjs' }]));
  mkdirSync(join(repo3, 'e2e', 'cases'), { recursive: true });
  writeFileSync(join(repo3, 'e2e', 'cases', 'flow.json'), JSON.stringify({
    id: 'flow', title: 'Flow', tags: ['api'], target: 'any', required: false,
    steps: [{ kind: 'command', name: 'ok', run: 'node -e "0"', timeoutSeconds: 30 }],
  }));
  const staleStarted = join(gates, 'stale.started');
  writeFileSync(join(repo3, 'check.mjs'), gatedCheckScript(staleStarted));
  git(repo3, 'add', '-A');
  git(repo3, 'commit', '-qm', 'stale head A\n\nAC-1 — met: head A');
  const staleA = git(repo3, 'rev-parse', 'HEAD');
  await engine.execute(worker, 'workspace', work3.id, { epoch: 1, host: 'test', path: repo3, branch: branch3 }, randomUUID());

  state.trialCap = 0;
  const reqStaleA = requestTrial(work3, staleA, 1);
  await until(async () => (await leadStatus()).workerVerifications.length === 1, 'stale head A queued', 5_000, 20);
  await pump(await snapshotWork());
  await until(async () => (await leadStatus()).workerVerifications.some(entry => entry.head === staleA && entry.state === 'running'
    && entry.progress.some(line => /waiting for a trial slot/.test(line))), 'the loop selected head A and it waits for a build machine', 5_000, 20);

  const freshStarted = join(gates, 'fresh.started'), freshRelease = join(gates, 'fresh.release');
  writeFileSync(join(repo3, 'check.mjs'), gatedCheckScript(freshStarted, freshRelease));
  git(repo3, 'add', 'check.mjs');
  git(repo3, 'commit', '-qm', 'replacement head B\n\nAC-1 — met: head B passes');
  const freshB = git(repo3, 'rev-parse', 'HEAD');
  const reqFreshB = requestTrial(work3, freshB, 1);
  const replyStaleA = await Promise.race([reqStaleA, delay(5_000).then(() => { throw new Error('timed out waiting for stale head A caller to be refused'); })]);
  assert.equal(replyStaleA.status, 409, JSON.stringify(replyStaleA.body));
  assert.match(String(replyStaleA.body?.error ?? ''), new RegExp(`superseded by ${freshB}`), 'the stale caller is refused naming B');

  // One loop cycle takes B and stops the selected A; then the slot frees and B starts first.
  await pump(await snapshotWork());
  state.trialCap = null;
  await until(async () => existsSync(freshStarted) && (await liveContainers(dockerState)).length === 1, 'replacement head B starts first', 20_000, 25);
  const containerFresh = (await liveContainers(dockerState))[0]!.name;
  const pidFresh = Number(readFileSync(freshStarted, 'utf8'));
  // A now becomes eligible: further loop cycles and a resent A request must neither run A nor stop B.
  const resentA = await requestTrial(work3, staleA, 1);
  assert.equal(resentA.status, 409, JSON.stringify(resentA.body));
  assert.match(String(resentA.body?.error ?? ''), new RegExp(freshB), 'a resent stale request is refused naming B');
  // AC-4: an older head never requested before, and a head the checkout cannot read, are refused naming B and end nothing.
  const unrecordedOlder = git(repo3, 'rev-parse', `${staleA}^`);
  const neverRequested = await requestTrial(work3, unrecordedOlder, 1);
  assert.equal(neverRequested.status, 409, JSON.stringify(neverRequested.body));
  assert.match(String(neverRequested.body?.error ?? ''), new RegExp(freshB), 'an unrecorded older head is refused naming B');
  const unreadable = await requestTrial(work3, 'f'.repeat(40), 1);
  assert.equal(unreadable.status, 409, JSON.stringify(unreadable.body));
  assert.match(String(unreadable.body?.error ?? ''), new RegExp(freshB), 'an unreadable head is refused naming B');
  assert.ok(pidAlive(pidFresh), 'B keeps running after the refused requests');
  for (let cycle = 0; cycle < 3; cycle++) { await pump(await snapshotWork()); await delay(100); }
  assert.equal(existsSync(staleStarted), false, 'stale head A never started its check');
  assert.equal(placed.filter(entry => entry.head === staleA).length, 0, 'stale head A never reached a build machine');
  assert.deepEqual((await liveContainers(dockerState)).map(entry => entry.name), [containerFresh], 'only B\'s trial container is on the host');
  assert.deepEqual((await leadStatus()).workerVerifications.map(({ key, head, epoch, state }) => ({ key, head, epoch, state })),
    [{ key: work3.key, head: freshB, epoch: 1, state: 'running' }], 'only B remains in lead status workerVerifications');

  writeFileSync(freshRelease, 'go');
  const replyFreshB = await reqFreshB;
  assert.equal(replyFreshB.status, 200, JSON.stringify(replyFreshB.body));
  assert.equal(replyFreshB.body.passed, true, JSON.stringify(replyFreshB.body));
  assert.equal(replyFreshB.body.head, freshB);
  await until(async () => (await liveContainers(dockerState)).length === 0 && heldSlots(slots).length === 0, 'B cleans up container and slot', 5_000, 20);
  const freshWork3 = await readWork(work3.id);
  assert.equal(freshWork3.passedTrialCheck?.head, freshB);
  await completeCommand.run({
    args: ['1', '--head', freshB],
    repositoryRoot: () => repo3,
    api: (path: string, body?: unknown, key?: string) => apiOk(url, worker.token, path, { body, key }),
    print: () => {},
  } as unknown as CliContext, freshWork3);
  assert.equal((await readWork(work3.id)).candidate?.sha, freshB, 'complete submitted replacement head B');

  // --- GY-5845: a trial result delivered late never replaces the authoritative pass of the current Builder. ---
  const worktreeFor = (work: Work, epoch: number, name: string, message: string) => {
    const branch = `mainworks/${work.key.toLowerCase()}-${epoch}`, repo = join(root, name);
    git(coordinator, 'worktree', 'add', '-qb', branch, repo);
    writeFileSync(join(repo, '.gitignore'), '.mainworks/\n');
    writeFileSync(join(repo, 'mainworks.json'), mergeGateConfigFixture([{ check: 'trial', command: 'node check.mjs' }]));
    writeFileSync(join(repo, 'check.mjs'), 'process.exit(0);\n');
    mkdirSync(join(repo, 'e2e', 'cases'), { recursive: true });
    writeFileSync(join(repo, 'e2e', 'cases', 'flow.json'), JSON.stringify({
      id: 'flow', title: 'Flow', tags: ['api'], target: 'any', required: false,
      steps: [{ kind: 'command', name: 'ok', run: 'node -e "0"', timeoutSeconds: 30 }],
    }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', `${message}\n\nAC-1 — met: ${message}`);
    return { branch, repo, head: git(repo, 'rev-parse', 'HEAD') };
  };
  const trialOf = async (work: Work, head: string, epoch: number) => {
    const reply = requestTrial(work, head, epoch);
    await until(async () => (await leadStatus()).workerVerifications.some(entry => entry.head === head), `head ${head.slice(0, 12)} queued`, 5_000, 20);
    await pump(await snapshotWork());
    return { reply };
  };
  /** Head `head` passes on the build machine while its result is held back from the control plane. */
  const passDelayed = async (work: Work, head: string, epoch: number) => {
    heldHeads.add(head);
    const { reply } = await trialOf(work, head, epoch);
    await until(async () => held.some(entry => entry.head === head), `head ${head.slice(0, 12)} passed and its result is delayed`, 20_000, 25);
    return { reply, deliver: () => held.find(entry => entry.head === head)!.deliver() };
  };
  const trialGateReasons = (work: Work) => work.gates.find(gate => gate.name === 'build')!.reasons.filter(reason => /trial check/.test(reason));

  // AC-1: head A under epoch 1 is delayed; epoch 2 starts and head B passes and is submitted; then A's success arrives.
  const work4 = await lifecycle(engine, operator, {
    type: 'bug', title: 'Late trial result across epochs',
    criteria: [{ id: 'AC-1', text: 'The current Builder keeps its pass', proofs: ['e2e:flow'] }],
  }, { claim: worker });
  const lateA = worktreeFor(work4, 1, 'worktree-4-1', 'epoch 1 head A');
  await engine.execute(worker, 'workspace', work4.id, { epoch: 1, host: 'test', path: lateA.repo, branch: lateA.branch }, randomUUID());
  const delayedA = await passDelayed(work4, lateA.head, 1);
  await engine.execute(worker, 'release', work4.id, { epoch: 1 }, randomUUID());
  assert.equal((await engine.execute(worker, 'claim', work4.id, {}, randomUUID())).lease?.epoch, 2);
  const currentB = worktreeFor(work4, 2, 'worktree-4-2', 'epoch 2 head B');
  await engine.execute(worker, 'workspace', work4.id, { epoch: 2, host: 'test', path: currentB.repo, branch: currentB.branch }, randomUUID());
  const replyCurrentB = await (await trialOf(work4, currentB.head, 2)).reply;
  assert.equal(replyCurrentB.status, 200, JSON.stringify(replyCurrentB.body));
  assert.equal(replyCurrentB.body.passed, true, JSON.stringify(replyCurrentB.body));
  const passB = (await readWork(work4.id)).passedTrialCheck;
  assert.equal(passB?.head, currentB.head, 'epoch 2 records B passing trial check');
  // Valid current-epoch completion: B submits on its own pass.
  await completeCommand.run({
    args: ['2', '--head', currentB.head],
    repositoryRoot: () => currentB.repo,
    api: (path: string, body?: unknown, key?: string) => apiOk(url, worker.token, path, { body, key }),
    print: () => {},
  } as unknown as CliContext, (await readWork(work4.id)));
  assert.equal((await readWork(work4.id)).candidate?.sha, currentB.head, 'complete submitted B under epoch 2');
  assert.deepEqual(trialGateReasons(await readWork(work4.id)), [], 'build gate accepts B\'s trial check');

  // A's success arrives: its caller still receives its own result, but B stays the authoritative pass.
  assert.equal((await delayedA.deliver()).status, 200, 'the control plane accepts the runner\'s late result');
  const replyLateA = await delayedA.reply;
  assert.equal(replyLateA.status, 200, JSON.stringify(replyLateA.body));
  assert.equal(replyLateA.body.passed, true, 'the late caller receives its own historical result');
  assert.equal(replyLateA.body.head, lateA.head);
  const afterLateA = await readWork(work4.id);
  assert.deepEqual(afterLateA.passedTrialCheck, passB, 'B remains the authoritative passedTrialCheck after A\'s late success');
  assert.equal(afterLateA.candidate?.sha, currentB.head);
  assert.deepEqual(trialGateReasons(afterLateA), [], 'A\'s late success does not take the build gate away from B');
  // A cannot enable its own submission under the ended epoch.
  const completeA = await completeCommand.run({
    args: ['1', '--head', lateA.head],
    repositoryRoot: () => lateA.repo,
    api: (path: string, body?: unknown, key?: string) => apiOk(url, worker.token, path, { body, key }),
    print: () => {},
  } as unknown as CliContext, afterLateA).then(() => null, (error: Error) => error);
  assert.ok(completeA, 'complete on A under ended epoch 1 is refused');
  assert.equal((await readWork(work4.id)).candidate?.sha, currentB.head, 'B remains the submitted candidate');

  // AC-2: a late success for an item closed while its result was delayed is answered but records no pass.
  const work5 = await lifecycle(engine, operator, {
    type: 'bug', title: 'Late trial result after close',
    criteria: [{ id: 'AC-1', text: 'A closed item records no late pass', proofs: ['e2e:flow'] }],
  }, { claim: worker });
  const closedHead = worktreeFor(work5, 1, 'worktree-5', 'closed head');
  await engine.execute(worker, 'workspace', work5.id, { epoch: 1, host: 'test', path: closedHead.repo, branch: closedHead.branch }, randomUUID());
  const delayedClosed = await passDelayed(work5, closedHead.head, 1);
  await hostMutate(`work/${work5.id}/close`, { kind: 'obsolete', reason: 'No longer wanted' });
  assert.equal((await delayedClosed.deliver()).status, 200);
  const replyClosed = await delayedClosed.reply;
  assert.equal(replyClosed.status, 200, JSON.stringify(replyClosed.body));
  assert.equal(replyClosed.body.passed, true);
  assert.equal((await store.workItem(work5.id))?.passedTrialCheck ?? null, null, 'a closed item records no late pass');

  // AC-2: a same-epoch head superseded while its success is delayed never replaces the newer head's pass.
  const work6 = await lifecycle(engine, operator, {
    type: 'bug', title: 'Late trial result for a superseded head',
    criteria: [{ id: 'AC-1', text: 'The newer head keeps its pass', proofs: ['e2e:flow'] }],
  }, { claim: worker });
  const olderHead = worktreeFor(work6, 1, 'worktree-6', 'older head');
  await engine.execute(worker, 'workspace', work6.id, { epoch: 1, host: 'test', path: olderHead.repo, branch: olderHead.branch }, randomUUID());
  const delayedOlder = await passDelayed(work6, olderHead.head, 1);
  writeFileSync(join(olderHead.repo, 'newer.txt'), 'newer\n');
  git(olderHead.repo, 'add', 'newer.txt');
  git(olderHead.repo, 'commit', '-qm', 'newer head\n\nAC-1 — met: newer head');
  const newerHead = git(olderHead.repo, 'rev-parse', 'HEAD');
  const replyNewer = await (await trialOf(work6, newerHead, 1)).reply;
  assert.equal(replyNewer.status, 200, JSON.stringify(replyNewer.body));
  const replyOlder = await delayedOlder.reply;
  assert.equal(replyOlder.status, 409, 'the superseded caller is refused');
  assert.match(String(replyOlder.body?.error ?? ''), new RegExp(`superseded by ${newerHead}`));
  const passNewer = (await readWork(work6.id)).passedTrialCheck;
  assert.equal(passNewer?.head, newerHead);
  assert.equal((await delayedOlder.deliver()).status, 409, 'the superseded head\'s late result is refused');
  assert.deepEqual((await readWork(work6.id)).passedTrialCheck, passNewer, 'the newer head stays the authoritative pass');
});

test('e2e:worker-verification-request-reuse — GY-5840: two newer heads that each compare against the same check never both stay active, in either order: the survivor alone runs, passes and completes, and a restart adopts the same queue', { timeout: 240_000 }, async (t: TestContext) => {
  // GY-5840: the first ancestry comparison of each requested head waits here until the test releases it, so two requests both snapshot the check they replace.
  let comparisons: { older: string; newer: string; go: () => void }[] = [];
  const compared = new Set<string>();
  const r = await rig(t, 'verification-concurrent', git => async (args, options) => {
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor' && !compared.has(args[3]!)) {
      compared.add(args[3]!);
      await new Promise<void>(resolve => comparisons.push({ older: args[2]!, newer: args[3]!, go: resolve }));
    }
    return git(args, options);
  });
  const flow = { id: 'flow', title: 'Flow', tags: ['api'], target: 'any', required: false, steps: [{ kind: 'command', name: 'ok', run: 'node -e "0"', timeoutSeconds: 30 }] };
  /** One item whose heads A, B and C follow each other. A queues; then B and C both ask while A is the check each of them replaces, and `first` is let through first. */
  const scenario = async (name: string, first: 'B' | 'C') => {
    comparisons = [];
    const work = await lifecycle(r.engine, r.operator, {
      type: 'bug', title: `Concurrent supersede, ${first} first`, criteria: [{ id: 'AC-1', text: 'The newest head passes check trial', proofs: ['e2e:flow'] }],
    }, { claim: r.worker });
    const branch = `mainworks/${work.key.toLowerCase()}-1`, repo = join(r.root, `worktree-${name}`);
    git(r.coordinator, 'worktree', 'add', '-qb', branch, repo);
    writeFileSync(join(repo, '.gitignore'), '.mainworks/\n');
    writeFileSync(join(repo, 'mainworks.json'), mergeGateConfigFixture([{ check: 'trial', command: 'node check.mjs' }]));
    mkdirSync(join(repo, 'e2e', 'cases'), { recursive: true });
    writeFileSync(join(repo, 'e2e', 'cases', 'flow.json'), JSON.stringify(flow));
    const aStarted = join(r.gates, `${name}-a.started`), cStarted = join(r.gates, `${name}-c.started`), cRelease = join(r.gates, `${name}-c.release`);
    const commit = (message: string, script: string) => {
      writeFileSync(join(repo, 'check.mjs'), script);
      git(repo, 'add', '-A'); git(repo, 'commit', '-qm', `${message}\n\nAC-1 — met: ${message}`);
      return git(repo, 'rev-parse', 'HEAD');
    };
    // A's check never ends and B's fails: neither may ever run.
    const headA = commit('head A', gatedCheckScript(aStarted)), headB = commit('head B', 'process.exit(1);\n'), headC = commit('head C', gatedCheckScript(cStarted, cRelease));
    await r.engine.execute(r.worker, 'workspace', work.id, { epoch: 1, host: 'test', path: repo, branch }, randomUUID());
    const checks = async () => (await r.leadStatus()).workerVerifications.filter(entry => entry.key === work.key).map(({ head, epoch, state }) => ({ head, epoch, state }));
    /** What the records hold for this item, oldest first: the head, whether the check ended, and how. */
    const records = async () => (await r.store.pool.query(`SELECT job->'input'->>'head' AS head, ended_at IS NOT NULL AS ended, outcome, error FROM worker_checks WHERE work_id = $1 ORDER BY requested_at`, [work.id])).rows;
    /** A Builder's request, resent while the control plane restarts, as the CLI resends it. */
    const ask = (head: string): Promise<{ status: number; body: any }> => {
      const send = (): Promise<{ status: number; body: any }> => r.requestTrial(work, head, 1).catch(error => String(error).includes('fetch failed') ? until(() => r.leadStatus().catch(() => null), 'the control plane back', 10_000, 20).then(send) : Promise.reject(error));
      return send();
    };
    const waitingA = ask(headA);
    await until(async () => (await checks()).length === 1, 'head A queued', 5_000, 20);
    const waitingB = ask(headB), waitingC = ask(headC);
    await until(() => comparisons.length === 2, 'B and C each compared against A', 5_000, 20);
    assert.deepEqual(comparisons.map(entry => entry.older), [headA, headA], 'both snapshot A before either replacement exists');
    assert.deepEqual(comparisons.map(entry => entry.newer).sort(), [headB, headC].sort());
    const heads = { B: headB, C: headC }, second = first === 'B' ? 'C' : 'B';
    comparisons.find(entry => entry.newer === heads[first])!.go();
    await until(async () => (await checks()).some(entry => entry.head === heads[first]), `${first} replaced A`, 5_000, 20);
    comparisons.find(entry => entry.newer === heads[second])!.go();
    await until(async () => (await checks()).every(entry => entry.head === headC), `only C remains once ${first} went first`, 5_000, 20);
    // The late request never cancels or joins the survivor: it is refused naming C, and A was refused naming the head that replaced it.
    assert.deepEqual(await checks(), [{ head: headC, epoch: 1, state: 'queued' }], 'only the newest head is an active check');
    const replyA = await waitingA, replyB = await waitingB;
    assert.equal(replyA.status, 409, JSON.stringify(replyA.body));
    assert.match(String(replyA.body?.error ?? ''), new RegExp(`superseded by ${heads[first]}`));
    assert.equal(replyB.status, 409, JSON.stringify(replyB.body));
    assert.match(String(replyB.body?.error ?? ''), new RegExp(headC), `the ${second === 'B' ? 'late' : 'older'} request names the surviving head: ${JSON.stringify(replyB.body)}`);
    const rows = await records();
    assert.deepEqual(rows.filter(row => !row.ended).map(row => row.head), [headC], 'one open record, the survivor\'s');
    assert.match(String(rows.find(row => row.head === headA)!.error), new RegExp(`superseded by ${heads[first]}`));
    assert.ok(rows.filter(row => row.head === headB).every(row => row.ended), 'nothing of B stays open');
    // A restart adopts exactly that: the queue in memory and the records agree.
    await r.restart();
    await until(() => r.leadStatus().catch(() => null), 'the new control plane answers', 5_000, 20);
    assert.deepEqual(await checks(), [{ head: headC, epoch: 1, state: 'queued' }]);
    // The loop runs the survivor alone, in one container on the build machine; it passes and completes.
    await r.pump(await r.snapshotWork());
    await until(async () => existsSync(cStarted) && (await liveContainers(r.dockerState)).length === 1, 'head C trial starts in its container', 20_000, 25);
    assert.deepEqual(await checks(), [{ head: headC, epoch: 1, state: 'running' }]);
    assert.deepEqual(r.placed.filter(entry => entry.key === work.key).map(entry => entry.head), [headC], 'only head C reached a build machine');
    writeFileSync(cRelease, 'go');
    const replyC = await waitingC;
    assert.equal(replyC.status, 200, JSON.stringify(replyC.body));
    assert.equal(replyC.body.passed, true, JSON.stringify(replyC.body)); assert.equal(replyC.body.head, headC);
    assert.deepEqual(await checks(), []);
    await until(async () => (await liveContainers(r.dockerState)).length === 0 && heldSlots(r.slots).length === 0, 'C cleans up its container and slot', 5_000, 20);
    assert.equal(existsSync(aStarted), false, 'head A never ran');
    assert.equal((await r.readWork(work.id)).passedTrialCheck?.head, headC);
    await completeCommand.run({
      args: ['1', '--head', headC], repositoryRoot: () => repo,
      api: (path: string, body?: unknown, key?: string) => apiOk(r.url, r.worker.token, path, { body, key }), print: () => {},
    } as unknown as CliContext, await r.readWork(work.id));
    assert.equal((await r.readWork(work.id)).candidate?.sha, headC, 'complete submitted the surviving head');
    assert.deepEqual((await records()).filter(row => !row.ended), [], 'every record of the item has ended');
  };
  await scenario('b-first', 'B');
  await scenario('c-first', 'C');
});
