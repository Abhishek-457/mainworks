// GY-5185: the dispatch hands an item's source refs to its Builder session on a build machine, and a source the
// coordinator repository lacks refuses before the claim spends an attempt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';
import { dispatchWorkItem, dispatchWorkerProfile, setupDispatchMaster } from './helpers/dispatch-fixture.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { loadMasterConfig } from '../src/master/config.js';
import { dispatchWork, workerPrompt } from '../src/master/dispatch.js';
import { clearRuns } from '../src/runner/registry.js';
import type { HeadlessExec } from '../src/headless-session.js';

const proof = 'unit:dispatch-hands-source-refs-to-remote-session';
const target = 'gy-compute@builder-1';

/** A coordinator repository whose owner's branch `feat/android-bubble-feedback` is pushed nowhere, and a master that can dispatch from it. */
async function fixture(label: string) {
  const scratch = await temporaryDirectory(label);
  const root = await temporaryDirectory('repo', scratch), credentials = await temporaryDirectory('credentials', scratch), clusterHome = await temporaryDirectory('cluster', scratch);
  const { git } = await gitRepo({ root, files: { 'README.md': 'Fixture.\n' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'feat/android-bubble-feedback', base);
  await writeFile(join(root, 'bubble.txt'), 'bubble feedback\n');
  git('add', '-A'); git('commit', '-qm', 'android bubble feedback');
  const tip = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  const workerCredential = await setupDispatchMaster(root, credentials);
  const config = await loadMasterConfig(root);
  const profile = dispatchWorkerProfile('w1', { principal: 'worker-1', agentName: `agent-${label}`, kind: 'codex', credentialFile: workerCredential });
  const { probe } = registryFixture(config.hostId!, ['codex']);
  return { root, clusterHome, base, tip, profile, probe };
}

test(`${proof} — an item's source refs ride its \`host session\` words as --source, and its prompt names the ref each is under`, async t => {
  t.after(() => { clearRuns(); });
  const fx = await fixture('dispatch-source-refs');
  await withEnv({ MAINWORKS_CLUSTER_HOME: fx.clusterHome }, async () => {
    const sources = ['feat/android-bubble-feedback', fx.tip, 'refs/heads/feat/android-bubble-feedback'];
    const work = dispatchWorkItem('GY-5185', { title: 'Land the owner branch', sourceRefs: sources });
    let argv: string[] = [];
    await dispatchWork(fx.root, work, fx.profile, { allWork: [work], observedAt: new Date().toISOString(), prepare: async () => ({ epoch: 1, path: fx.root, base: fx.base }), release: async () => {}, startupMs: 0, verificationMaps: async () => [], probe: fx.probe, remoteHost: async () => target,
      headless: async (_command, args) => { argv = args; return 'done'; } });
    const session = argv.indexOf('session');
    assert.ok(session > 0 && argv[session - 1] === 'host' && argv[session + 1] === target, `the worker starts as a host session on ${target}: ${argv.join(' ')}`);
    const flags = argv.slice(session + 2, argv.indexOf('--', session));
    assert.deepEqual(flags.slice(flags.indexOf('--source'), flags.indexOf('--source') + 2 * sources.length), sources.flatMap(source => ['--source', source]), 'each source ref, in the item\'s order and spelling, before --cli');
    const prompt = workerPrompt({ cliPath: 'node bin/mainworks.mjs' }, work, fx.profile, 1);
    assert.ok(prompt.includes(`Its source refs ${sources.join(', ')} are in your checkout with their commits; a build machine also holds each under refs/mainworks/source/ plus its name without the refs/heads/ or refs/remotes/ prefix.`), prompt);

    // GY-5865: a resumed item's kept commit, from the record its brief names, rides after its source refs; a discarded one does not.
    const keptWork = (state: 'committed' | 'discarded') => dispatchWorkItem('GY-5865', { title: 'Resume kept work', sourceRefs: sources, capacity: { spent: [], exhaustions: [{ cause: 'interrupted', role: 'worker', epoch: 1, profile: 'w1', account: null, runtime: 'codex', reason: 'stopped by the attempt bound', resetsAt: null, partialWork: { state, commit: fx.base }, at: new Date().toISOString(), owner: null, recordedBy: 'loop' }] } });
    for (const [state, expected] of [['committed', [...sources, fx.base]], ['discarded', sources]] as const) {
      const resumed = keptWork(state);
      argv = [];
      await dispatchWork(fx.root, resumed, fx.profile, { allWork: [resumed], observedAt: new Date().toISOString(), prepare: async () => ({ epoch: 1, path: fx.root, base: fx.base }), release: async () => {}, startupMs: 0, verificationMaps: async () => [], probe: fx.probe, remoteHost: async () => target,
        headless: async (_command, args) => { argv = args; return 'done'; } });
      const at = argv.indexOf('session');
      assert.deepEqual(argv.slice(at, argv.indexOf('--', at)).flatMap((word, index, words) => words[index - 1] === '--source' ? [word] : []), expected, `${state} partial work`);
    }

    // An item naming no source keeps its words and prompt as they were.
    const plain = dispatchWorkItem('GY-5186', { title: 'No source refs' });
    argv = [];
    await dispatchWork(fx.root, plain, fx.profile, { allWork: [plain], observedAt: new Date().toISOString(), prepare: async () => ({ epoch: 1, path: fx.root, base: fx.base }), release: async () => {}, startupMs: 0, verificationMaps: async () => [], probe: fx.probe, remoteHost: async () => target,
      headless: async (_command, args) => { argv = args; return 'done'; } });
    assert.equal(argv.includes('--source'), false);
    assert.equal(workerPrompt({ cliPath: 'node bin/mainworks.mjs' }, plain, fx.profile, 1).includes('refs/mainworks/source/'), false);
  });
});

test(`${proof} — a source the coordinator repository lacks refuses a build-machine launch in one line before the claim; the same item on the coordinator claims`, async t => {
  t.after(() => { clearRuns(); });
  const fx = await fixture('dispatch-source-ref-missing');
  await withEnv({ MAINWORKS_CLUSTER_HOME: fx.clusterHome }, async () => {
    const work = dispatchWorkItem('GY-5187', { title: 'Names a missing source', sourceRefs: ['feat/android-bubble-feedback', 'no-such-branch'] });
    const options = { allWork: [work], observedAt: new Date().toISOString(), startupMs: 0, verificationMaps: async () => [], probe: fx.probe };
    let claims = 0, launches = 0;
    const headless: HeadlessExec = async () => { launches++; return 'done'; };
    await assert.rejects(
      dispatchWork(fx.root, work, fx.profile, { ...options, remoteHost: async () => target, prepare: async () => { claims++; return { epoch: 1, path: fx.root, base: fx.base }; }, release: async () => {}, headless }),
      /source ref "no-such-branch" is not a branch or commit in the coordinator repository; name one it holds/);
    assert.deepEqual({ claims, launches }, { claims: 0, launches: 0 }, 'no attempt and no session was spent on it');
    // On the coordinator the session's checkout is the repository itself: nothing is handed over, so nothing is refused here.
    await dispatchWork(fx.root, work, fx.profile, { ...options, remoteHost: async () => null, prepare: async () => { claims++; return { epoch: 1, path: fx.root, base: fx.base }; }, release: async () => {}, headless });
    assert.deepEqual({ claims, launches }, { claims: 1, launches: 1 });
  });
});
