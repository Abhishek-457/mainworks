import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { expandTypedCommand, startedAtOnce } from './helpers/launch-shell.js';
import { credentialMaskFor } from '../src/master/confinement.js';
import { launcherCoordinatorRoot, startAgentSession } from '../src/master/launch.js';
import { startHeadlessSession } from '../src/headless-session.js';
import { runConfinement } from '../src/runner/roles.js';

test('integration:hard-math-smoke — non-CLI native launch denies oracle and authority while retaining only assigned credentials', async () => {
  const base = await temporaryDirectory('hard-math-native-confinement');
  const root = join(base, 'repository'), worktree = join(base, 'assigned');
  const install = join(base, 'install'), oracle = join(base, 'oracle'), source = join(base, 'source-install');
  const { git } = await gitRepo({ root, files: {}, message: 'seed' });
  git('worktree', 'add', '-qb', 'assigned', worktree);
  const coordinator = join(install, 'coordinator.token'), producer = join(install, 'producer.token');
  const worker = join(install, 'worker.token'), reviewer = join(install, 'reviewer', 'verdict.token');
  const oracleFile = join(oracle, 'verify.py'), sourceCredential = join(source, 'coordinator.token');
  for (const path of [coordinator, producer, worker, reviewer, oracleFile, sourceCredential]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'fixture-only\n', { mode: 0o600 });
  }
  const config = { credentialFile: coordinator, confinement: { maskPaths: [install, oracle, source] } };
  const argv1 = process.argv[1];
  process.argv[1] = resolve('benchmarks/hard-math/runner.ts');
  try {
    assert.equal(launcherCoordinatorRoot(process.argv[1], false), null, 'documented entry cannot infer the root');
    for (const role of ['worker', 'reviewer'] as const) {
      const own = role === 'worker' ? worker : reviewer;
      const mask = credentialMaskFor(config, { credentialFile: own }, join(base, 'config-home'));
      let typed = '';
      await startAgentSession(`benchmark-${role}`, 'pi', 'pane', [], 'Boundary probe', (_command, args) => {
        if (args[0] === 'pane' && args[1] === 'run') typed = args[3];
        return startedAtOnce(args) ?? '';
      }, { directory: worktree, coordinatorRoot: root, credentialMask: mask, secretsBus: null, log: () => {}, keyringWarning: async () => null });
      const words = expandTypedCommand(typed).words;
      const end = words.indexOf('--');
      assert.ok(end > 0 && words[0].endsWith('bwrap'), 'native session launch actually carries the wrapper');
      check([...words.slice(0, end + 1)], own, role === 'worker' ? reviewer : worker);
    }
    // Headless review answers are posted by the launcher; the child holds no role token.
    const headless = await startHeadlessSession({ name: 'benchmark-headless-review', work: 'GY-1', subject: 'boundary',
      kind: 'pi', args: [], environment: {}, directory: worktree, coordinatorRoot: root,
      credentialMask: credentialMaskFor(config, { credentialFile: null }, join(base, 'config-home')),
      prompt: 'Boundary probe', answer: async output => output, root, route: 'review', context: {},
      exec: async (command, args) => {
        const end = args.indexOf('--');
        assert.ok(command.endsWith('bwrap') && end >= 0, 'headless launch carries the explicit-root wrapper');
        const result = spawnSync(command, [...args.slice(0, end + 1), '/bin/sh', '-c',
          'for path do if test -r "$path"; then echo readable; else echo denied; fi; done',
          'probe', coordinator, producer, reviewer, oracleFile, sourceCredential], { encoding: 'utf8', timeout: 30_000 });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, 'denied\ndenied\ndenied\ndenied\ndenied\n');
        return 'confined';
      } });
    assert.equal(await headless.settled, 'confined');
    // Headless producers use the same explicit-root path, keeping their own token only.
    const wrapper = runConfinement({ coordinatorRoot: root, credentialMask: credentialMaskFor(config, { credentialFile: producer }, join(base, 'config-home')) });
    assert.ok(wrapper);
    check([...wrapper(worktree, process.env)], producer, worker);
  } finally { process.argv[1] = argv1; }

  function check(wrapper: string[], own: string, other: string) {
    const script = 'for path do if test -r "$path"; then echo readable; else echo denied; fi; done';
    const result = spawnSync(wrapper[0], [...wrapper.slice(1), '/bin/sh', '-c', script, 'probe', coordinator, oracleFile, sourceCredential, other, own], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'denied\ndenied\ndenied\ndenied\nreadable\n');
    if (own !== producer) {
      const denied = spawnSync(wrapper[0], [...wrapper.slice(1), '/bin/sh', '-c', 'test ! -r "$1"', 'probe', producer], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(denied.status, 0, denied.stderr);
    }
  }
});

// Exercise the embedded daemon's production dispatch chain. Only external services
// (CLI claim replies, registry HTTP and Herdr transport) are controlled; dispatch,
// credential selection, review binding, confinement and filesystem probes are real.
test('integration:hard-math-smoke — embedded daemon worker and review dispatch enforce the native read boundary', async t => {
  const { daemonEffects } = await import('../src/daemon/effects-production.js');
  const { setupMaster, loadMasterConfig, saveWorkerProfile } = await import('../src/master/config.js');
  const { saveReviewerProfile, readReviewLedger } = await import('../src/reviewer.js');
  const { requested } = await import('./helpers/review-fleet.js');
  const { registryFixture } = await import('./helpers/registry-fixture.js');
  const { readFile } = await import('node:fs/promises');
  const base = await temporaryDirectory('hard-math-embedded', process.cwd());
  const root = join(base, 'repository'), assigned = join(base, 'assigned');
  const install = join(base, 'install'), oracle = join(base, 'oracle'), source = join(base, 'source-install');
  const { git, head } = await gitRepo({ root, files: {}, message: 'seed' });
  git('worktree', 'add', '-qb', 'assigned', assigned);
  // A recognized origin, served by this local repository: no network Git access.
  git('remote', 'add', 'origin', 'git@github.com:fixture/confinement.git');
  const ssh = join(base, 'fixture-ssh.sh');
  await writeFile(ssh, `#!/bin/sh\nexec git-upload-pack '${root}'\n`, { mode: 0o700 });
  git('config', 'core.sshCommand', ssh);
  const worker = join(install, 'worker.token'), producer = join(install, 'producer.token');
  const oracleFile = join(oracle, 'verify.py'), sourceCredential = join(source, 'coordinator.token');
  for (const path of [worker, producer, oracleFile, sourceCredential]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'fixture-only-token-'.padEnd(40, 'x'), { mode: 0o600 });
  }
  const item = requested(1);
  // A small change naming one ordinary path is offered to Pi first (GY-1772), so the registry's pi account may take it.
  Object.assign(item, { description: 'Update docs/fixture-notes.md.', criteria: [{ id: 'AC-1', text: 'Specified work', proofs: ['e2e:fixture'] }], stage: 'ready', candidate: null, submission: null, observation: null, epoch: 0, workspaces: [], autoDispatch: undefined,
    });
  const cli = join(base, 'fixture-cli.mjs');
  await writeFile(cli, `const command = process.argv[2];
const claim = ${JSON.stringify({ ...item, epoch: 1, lease: { owner: 'fixture-worker', epoch: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString() } })};
if (command === 'claim') console.log(JSON.stringify(claim));
else if (command === 'worktree') console.log(JSON.stringify(${JSON.stringify({ path: assigned, branch: 'assigned' })}));
else if (['heartbeat', 'unclaim'].includes(command)) console.log('{}');
else throw new Error('Unexpected fixture CLI call: ' + command);
`);
  await setupMaster(root, { url: 'https://confinement.example', token: 'fixture-coordinator-'.padEnd(40, 'x'), cliPath: cli, credentialDirectory: install,
    run: { worktreeRoot: join(base, 'checkouts') } }, async () => Response.json({ actor: { id: 'fixture-coordinator', role: 'coordinator' }, repository: 'fixture/confinement', baseBranch: 'main' }));
  await saveWorkerProfile(root, { name: 'worker', principal: 'fixture-worker', agentName: 'fixture-worker', mode: 'launch', kind: 'pi', credentialFile: worker }, async () => ({ actor: { id: 'fixture-worker', role: 'worker' } }));
  await saveReviewerProfile(root, { name: 'reviewer', agentName: 'fixture-reviewer', kind: 'pi' });
  const config = await loadMasterConfig(root);
  config.confinement = { maskPaths: [install, oracle, source] };
  config.run.reviewerProfile = 'reviewer';
  await writeFile(join(root, '.mainworks/master.json'), JSON.stringify(config));
  const fleet = registryFixture(config.hostId!, ['pi'], ['worker', 'reviewer']);
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    // The control-plane registry (GY-3030): one pi account serving the worker and reviewer roles.
    const body = init?.body ? JSON.parse(String(init.body)) : undefined, ended = /\/agent-registry\/sessions\/([^/]+)\/end$/.exec(url);
    if (url.endsWith('/agent-registry/document')) return Response.json(await fleet.client.document());
    if (url.endsWith('/agent-registry/select')) return Response.json(await fleet.client.select(body));
    if (url.endsWith('/agent-registry/observe')) return Response.json(await fleet.client.observe!(body));
    if (ended) { await fleet.client.end(ended[1], body.reason); return Response.json({}); }
    if (url.endsWith('/review-launch')) return Response.json({ launch: 'fixture-review-launch' });
    throw new Error(`Unexpected fixture HTTP request: ${url}`);
  });
  // The headless model calls: a worker's run (under `mainworks watch`) finishes at once; the
  // reviewer's real confined argv probes the boundary, then holds.
  let reviewLaunch: { command: string; args: string[]; cwd: string } | null = null, workerLaunch: { command: string; args: string[]; cwd: string } | null = null;
  const headless: import('../src/headless-session.js').HeadlessExec = (command, args, options) => {
    if (args.includes('watch')) { workerLaunch = { command, args, cwd: options.cwd }; return Promise.resolve(''); }
    reviewLaunch = { command, args, cwd: options.cwd };
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('fixture review stopped')), { once: true }));
  };
  // Herdr is read for the session inventory only: no pane is opened for a worker or a review.
  const run = (command: string, args: string[]) => {
    if (command !== 'herdr') return execFileSync(command, args, { encoding: 'utf8' });
    assert.deepEqual(args.slice(0, 2), ['agent', 'list'], 'no Herdr pane is opened for workers or reviews');
    return JSON.stringify({ result: { agents: [] } });
  };
  const snapshot = () => Promise.resolve({ work: [item], now: new Date().toISOString() });
  const effects = daemonEffects(root, config, { coordinatorRoot: root, snapshot, run, headless, mutate: async () => ({}), leadLoad: () => ({ host: 'lead', load: 0, cores: 1 }) });
  const argv1 = process.argv[1];
  process.argv[1] = resolve('benchmarks/hard-math/runner.ts');
  try {
    await t.test('worker dispatch', async () => {
      await effects.dispatch(item, config.workers[0], [], await snapshot());
      const launched = workerLaunch as { command: string; args: string[]; cwd: string } | null;
      assert.ok(launched, 'the worker started a headless run');
      probe([launched.command, ...launched.args], worker, [producer, config.credentialFile, oracleFile, sourceCredential]);
    });
    await t.test('review dispatch tick', async () => {
      const review = requested(2);
      review.candidate!.sha = head; review.candidate!.baseSha = head;
      review.observation!.candidate.sha = head; review.observation!.candidate.baseSha = head;
      review.observation!.baseTip = head;
      Object.assign(review.autoDispatch!.review!, { sha: head, baseSha: head });
      const tick = await effects.dispatchTick!({ work: [review], now: new Date().toISOString() }) as import('../src/dispatch/tick.js').DispatchTick;
      assert.equal(tick.launched.length, 1, JSON.stringify(tick));
      const record = (await readReviewLedger(root)).reviews[0];
      assert.equal(record.state, 'pending');
      assert.equal(record.pane, null, 'reviews run headless, never in a Herdr pane');
      const binding = join(record.sessionDirectory, 'review-binding.json');
      assert.ok(JSON.parse(await readFile(binding, 'utf8')).verdictToken);
      // The launcher posts the answer: the child reads its checkout but no role credential.
      const launched = reviewLaunch as { command: string; args: string[]; cwd: string } | null;
      assert.ok(launched, 'the review started a headless child');
      probe([launched.command, ...launched.args], launched.cwd, [worker, producer, config.credentialFile, oracleFile, sourceCredential]);
    });
  } finally { process.argv[1] = argv1; }

  function probe(command: string | string[], own: string, hidden: string[]) {
    const words = typeof command === 'string' ? expandTypedCommand(command).words : command;
    const start = words.findIndex(word => word.endsWith('/bwrap') || word === 'bwrap');
    assert.ok(start >= 0, 'actual dispatch must carry confinement with non-CLI argv');
    const end = words.indexOf('--', start);
    assert.ok(end > start);
    const result = spawnSync(words[start], [...words.slice(start + 1, end + 1), '/bin/sh', '-c',
      'for path do if test -r "$path"; then echo readable; else echo denied; fi; done', 'probe', ...hidden, own], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'denied\n'.repeat(hidden.length) + 'readable\n');
  }
});
