import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runCycle, standingStepFailures } from '../src/daemon/cycle.js';
import { mergeWriterIdle } from '../src/daemon/cycle-merge-writer.js';
import { defaultGit } from '../src/architecture/extract.js';
import { architectureWaitMs, type ArchitectureEffects, type GraphPost } from '../src/daemon/architecture-step.js';
import type { WorkerProfile } from '../src/master/profiles.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { workFixture } from './helpers/work-fixture.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { daemonEffects } from '../src/daemon/effects-production.js';
import type { Principal } from '../src/model.js';
import { queueWorkspace } from './helpers/architecture-rulings-fixture.js';

// GY-4976: the loop's architecture step maps the base tip after each merge: a new tip gets a graph,
// a merge touching only tests/ and docs/ maps to the previous revision's document without reading a
// blob, a new import between components is a new edge with its evidence, and a first extraction
// larger than one pass completes over the following cycles.

// The graphs go to the control plane's real route, under the loop's coordinator identity.
const loop: Principal = { id: 'loop-a', role: 'coordinator' };
const loopToken = `loop-a-${'x'.repeat(32)}`;
let url = '';
useTestStore('architecture-loop-step', { repository: 'owner/project', principals: [loop], credentials: [{ ...loop, token: loopToken }] }, ctx => { url = ctx.url; });

const start = Date.parse('2030-04-01T00:00:00Z');
const iso = (at: number) => new Date(at).toISOString();
const module = (name: string) => `export const ${name} = '${name}';\n`;

async function standIn(files: Record<string, string>) {
  const repo = await gitRepo({ label: 'architecture-loop', files });
  const commit = (changes: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(changes)) { mkdirSync(dirname(join(repo.root, path)), { recursive: true }); writeFileSync(join(repo.root, path), text); }
    repo.git('add', '-A'); repo.git('commit', '-qm', message);
    return repo.git('rev-parse', 'HEAD');
  };
  return { repo, commit };
}

async function architecture(root: string, overrides: Partial<ArchitectureEffects> = {}) {
  const posts: GraphPost[] = [], catFiles: string[] = [], answers: { stored: boolean; partial?: boolean }[] = [];
  const effects: ArchitectureEffects = {
    repo: root, ref: 'refs/heads/main', repository: 'owner/project', cacheDir: await temporaryDirectory('architecture-cache'),
    // Every git call the step makes, with the blob reads counted.
    git: repo => { const inner = defaultGit(repo); return (args, input) => { if (args[0] === 'cat-file') catFiles.push(input ?? ''); return inner(args, input); }; },
    postGraph: async body => { posts.push(structuredClone(body)); answers.push(await apiOk(url, loopToken, 'architecture/graphs', { body })); },
    postOverlays: async () => {},
    ...overrides,
  };
  return { effects, posts, catFiles, answers };
}

const cycle = async (effects: ArchitectureEffects, state = loopState(loopConfig())) => {
  const lines: string[] = [];
  const result = await runCycle(loopConfig(), state, loopEffects({ snapshot: async () => ({ work: [], now: iso(start) }), architecture: effects }), () => start, undefined, line => lines.push(line));
  return { result, lines, state };
};

test('integration:architecture-loop-step — the cycle that sees a new base tip posts its graph; a tests/docs-only merge posts same_as and reads no blob; a new import posts the new edge with its evidence', async () => {
  const { repo, commit } = await standIn({
    'package.json': `${JSON.stringify({ name: 'fixture', private: true })}\n`,
    'src/merge-writer/push.ts': module('push'),
    'src/merge-writer/trial.ts': module('trial'),
    'src/store/rows.ts': module('rows'),
    'src/store/tables.ts': module('tables'),
    'tests/push.test.ts': "import '../src/merge-writer/push.js';\n",
    'docs/guide.md': '# Guide\n',
  });
  const { effects, posts, catFiles, answers } = await architecture(repo.root);
  const state = loopState(loopConfig());

  const first = await cycle(effects, state);
  assert.deepEqual(first.result.metrics.steps, ['snapshot', 'close', 'dispatch', 'merge writer', 'architecture', 'persist']);
  assert.equal(posts.length, 1);
  const document = (posts[0] as { document: any }).document;
  assert.equal(posts[0]!.revision, repo.head);
  assert.equal(document.revision, repo.head);
  const id = (name: string) => document.components.find((entry: { name: string }) => entry.name === name)?.id;
  assert.ok(id('src/merge-writer') && id('src/store'), JSON.stringify(document.components.map((entry: { name: string }) => entry.name)));
  assert.equal(document.edges.length, 0, 'no component imports another yet');

  await cycle(effects, state);
  assert.equal(posts.length, 1, 'an unmoved tip posts nothing');

  const unrelated = commit({ 'tests/push.test.ts': "import '../src/merge-writer/push.js';\nimport '../src/store/rows.js';\n", 'docs/guide.md': '# Guide\n\nMore.\n' }, 'tests and docs');
  catFiles.length = 0;
  await cycle(effects, state);
  assert.deepEqual(posts[1], { repository: 'owner/project', revision: unrelated, sameAs: repo.head }, 'a tests/docs merge maps to the previous document');
  const reused = await apiOk(url, loopToken, 'architecture?repository=owner/project');
  assert.deepEqual([reused.shown, reused.sameAs, reused.knowledge.revision], [unrelated, repo.head, repo.head], 'the control plane answers the previous knowledge base for the unrelated merge');
  assert.equal(catFiles.length, 0, 'the same_as merge reads no blob');

  const linked = commit({ 'src/merge-writer/push.ts': "import { rows } from '../store/rows.js';\nexport const push = rows;\n" }, 'merge writer imports store');
  catFiles.length = 0;
  await cycle(effects, state);
  const next = posts[2] as { revision: string; document: any };
  assert.equal(next.revision, linked);
  assert.equal(next.document.previous_revision, repo.head);
  assert.equal(id('src/merge-writer'), next.document.components.find((entry: { name: string }) => entry.name === 'src/merge-writer').id, 'ids carry over');
  assert.deepEqual(next.document.edges, [{ from: id('src/merge-writer'), to: id('src/store'), kind: 'import', confidence: 'observed',
    evidence: [{ path: 'src/merge-writer/push.ts', line: 1, text: "import { rows } from '../store/rows.js';" }] }]);
  assert.equal(catFiles.join('').trim().split('\n').length, 1, 'only the changed blob is read; the rest come from the cache');
  assert.deepEqual(answers.map(answer => answer.stored), [true, true, true], 'the control plane stored each graph');
  const map = await apiOk(url, loopToken, 'architecture?repository=owner/project');
  assert.equal(map.shown, linked, 'the map shows the newest revision');
  assert.deepEqual(map.knowledge.edges, next.document.edges);
});

test('integration:architecture-loop-step — a first extraction past the pass bound posts partial=true with counts and completes over the following passes', async () => {
  const files = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`src/area${index % 3}/m${index}.ts`, module(`m${index}`)]));
  const { repo } = await standIn({ 'package.json': '{"name":"big"}\n', ...files });
  const { effects, posts, answers } = await architecture(repo.root, { maxReads: 4 });
  const state = loopState(loopConfig());
  for (let pass = 0; pass < 3; pass += 1) await cycle(effects, state);
  // Ten blobs (nine modules and the manifest), four per pass.
  assert.deepEqual(posts.map(post => 'partial' in post ? post.counts : 'document'), [{ blobs: 10, read: 4, remaining: 6 }, { blobs: 10, read: 8, remaining: 2 }, 'document']);
  assert.ok(posts.slice(0, 2).every(post => 'partial' in post && post.partial === true && post.revision === repo.head));
  const document = (posts[2] as { document: any }).document;
  assert.equal(document.components.length, 3);
  assert.equal(document.stats.blobs_read, 2);
  await cycle(effects, state);
  assert.equal(posts.length, 3, 'the completed revision is not posted again');
  assert.deepEqual(answers.map(answer => [answer.partial ?? false, answer.stored]), [[true, false], [true, false], [false, true]], 'partial passes are acknowledged and only the document stored');
});

const worker = { name: 'w1', principal: 'w1-principal', agentName: 'agent-w1', mode: 'launch', kind: 'claude', credentialFile: '/outside/w1.token', agentArgs: [], environment: {} } as unknown as WorkerProfile;
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const gates = (passed: string[]) => ['ready', 'build', 'review', 'test', 'merge'].map(name => ({ name, passed: passed.includes(name), reasons: passed.includes(name) ? [] : [`${name} refused`] }));
const item = (fields: Record<string, unknown>) => workFixture({ priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works'] }],
  createdAt: iso(start), updatedAt: iso(start), stageEnteredAt: iso(start - 60_000), sessions: [], gates: gates(['ready']), ...fields });

test('integration:architecture-loop-step — a failing architecture step is a step-failure line, and dispatch and the merge writer still run', async () => {
  const { repo } = await standIn({ 'src/app/main.ts': module('main') });
  const tip = sha('main-tip'), candidate = { sha: sha('head2'), baseSha: tip, pr: 2, branch: 'mainworks/gy-2-1', author: 'worker' };
  const work = () => [
    item({ id: 'w1', key: 'GY-1', title: 'Claimable' }),
    item({ id: 'w2', key: 'GY-2', title: 'Submitted', stage: 'build', epoch: 1, submission: { epoch: 1, pr: 2 }, candidate, gates: gates(['ready', 'build', 'review', 'test']),
      observation: { source: 'control-plane', candidate, files: ['src/app.ts'], checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false, baseTip: tip, baseTipContained: true, at: iso(start) } }),
  ];
  const config = loopConfig({ cliPath: '/bin/mainworks', workers: [worker], run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });
  const run = async (postGraph: ArchitectureEffects['postGraph']) => {
    const dispatched: string[] = [], merged: string[] = [], lines: string[] = [];
    const { effects } = await architecture(repo.root, { postGraph });
    const state = loopState(config);
    const running = runCycle(config, state, loopEffects({
      snapshot: async () => ({ work: work(), now: iso(start) }),
      credentials: async () => ({ w1: { available: true, reason: null } }),
      dispatch: async target => { dispatched.push(target.key); return { pane: 'p1', epoch: 1 }; },
      mergeWriter: mergeWriterReadsFixture({ now: () => start, fetch: async () => tip, record: async (target, event) => { merged.push(`${target.key}:${event.kind}`); },
        trial: async () => ({ build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 10, logTail: '', files: [], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } }) }),
      architecture: effects,
    }), () => start, undefined, line => lines.push(line));
    const result = await running;
    await mergeWriterIdle(state);
    return { result, state, dispatched, merged, lines };
  };

  const failed = await run(async () => { throw new Error('Mainworks refused architecture/graphs (500): disk full'); });
  assert.deepEqual(failed.result.metrics.steps, ['snapshot', 'close', 'dispatch', 'merge writer', 'architecture', 'persist']);
  assert.deepEqual(failed.dispatched, ['GY-1'], 'dispatch ran');
  assert.ok(failed.merged.includes('GY-2:reconciled'), `the merge writer ran: ${failed.merged.join(', ')}`);
  assert.ok(failed.lines.some(line => line.includes('the architecture step failed and runs again next cycle: Mainworks refused architecture/graphs (500): disk full')), failed.lines.join('\n'));
  assert.equal(failed.state.stepFailures.architecture?.count, 1);
});

test('integration:architecture-loop-step — the production step on an install with no operator-agent identity posts the graph under the loop\'s own identity', async () => {
  const { repo } = await standIn({ 'src/a/index.ts': module('a') });
  const posted: { path: string; key?: string }[] = [];
  const mutate = async (path: string, data: unknown, key?: string) => { posted.push({ path, key }); return apiOk(url, loopToken, path, { body: data }); };
  const real = daemonEffects(repo.root, loopConfig(), { snapshot: async () => ({ work: [], now: iso(start) }), mutate });
  assert.equal(loopConfig().operatorAgent, undefined, 'a supervised or unpromoted install carries no operator agent');
  const { effects } = await architecture(repo.root, { postGraph: real.architecture!.postGraph });
  const { lines } = await cycle(effects);
  assert.ok(!lines.some(line => line.includes('architecture step failed')), lines.join('\n'));
  assert.deepEqual(posted.map(entry => entry.path), ['architecture/graphs']);
  assert.match(posted[0].key ?? '', /^architecture:owner\/project:[0-9a-f]{40}:whole$/);
});

test('integration:architecture-loop-step — a failing investigate pass still runs overlays and reports the step failure, and once a revision files no asks the loop stops repeating it', async () => {
  const { repo } = await standIn(queueWorkspace('rev 1\n'));
  let overlays = 0, investigateCalls = 0, shouldThrow = true;
  const { effects } = await architecture(repo.root, {
    postOverlays: async () => { overlays += 1; },
    investigate: async () => {
      investigateCalls += 1;
      if (shouldThrow) throw new Error('Mainworks refused architecture/investigate (404): No architecture map');
      return { asks: [] };
    },
  });
  const state = loopState(loopConfig());
  const work = [item({ id: 'w1', key: 'GY-1', lease: { epoch: 1, owner: 'w1', expiresAt: iso(start + 60_000) }, workspaces: [{ epoch: 1, host: loopConfig().hostId, path: repo.root }] })];
  const lines: string[] = [];
  await runCycle(loopConfig(), state, loopEffects({ snapshot: async () => ({ work, now: iso(start) }), architecture: effects }), () => start, undefined, line => lines.push(line));
  assert.equal(investigateCalls, 1);
  assert.equal(overlays, 1, 'overlayPass still ran after investigate threw');
  assert.ok(lines.some(line => line.includes('No architecture map')), lines.join('\n'));
  shouldThrow = false;
  await runCycle(loopConfig(), state, loopEffects({ snapshot: async () => ({ work, now: iso(start) }), architecture: effects }), () => start);
  await runCycle(loopConfig(), state, loopEffects({ snapshot: async () => ({ work, now: iso(start) }), architecture: effects }), () => start);
  assert.equal(investigateCalls, 2, 'once investigate returns no asks for the revision, subsequent cycles stop calling it');
});

test('unit:loop-step-bounded — a slow architecture upload does not hold the cycle, duplicate the pass, or lose a late failure and retry', async t => {
  const { repo } = await standIn({ 'src/app/main.ts': module('main') });
  let release!: () => void, reached!: () => void;
  const uploading = new Promise<void>(resolve => { reached = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let attempts = 0, fail = false;
  const { effects, posts } = await architecture(repo.root);
  const post = effects.postGraph;
  effects.postGraph = async body => {
    attempts++;
    if (attempts === 1) { reached(); await held; }
    if (fail) throw new Error('architecture upload refused');
    await post(body);
  };
  const state = loopState(loopConfig());
  let finished = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = cycle(effects, state).then(result => { finished = true; return result; });
  await uploading;
  t.mock.timers.tick(architectureWaitMs);
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  try {
    assert.ok(finished, 'the cycle finishes within the architecture wait, before the step timeout');
    const first = await running;
    assert.ok(first.result.metrics.steps?.includes('persist'));
    assert.equal(first.state.stepFailures.architecture, undefined);
    assert.equal(first.state.actions['step-running:architecture'], undefined, 'the architecture step settled; it is not left running beside the cycle');
    await cycle(effects, state);
    assert.equal(attempts, 1, 'a pending pass is not duplicated');
    assert.equal(standingStepFailures(state).length, 0, 'a normal slow pass does not raise a standing step-running alert');
    assert.equal(state.actions['loop-step-stall:architecture'], undefined, 'a pass finishing beside the cycle is not a loop-step stall');
    fail = true;
    release();
    await settle();
    const failed = await cycle(effects, state);
    assert.ok(failed.lines.some(line => line.includes('architecture upload refused')), failed.lines.join('\n'));
    assert.equal(posts.length, 0, 'a refused upload is never recorded as posted');
    fail = false;
    t.mock.timers.reset();
    await cycle(effects, state);
    assert.equal(posts.length, 1, 'the next pass retries and really stores the graph');
    const stored = await apiOk(url, loopToken, 'architecture?repository=owner/project');
    assert.ok(JSON.stringify(stored).includes(repo.head));
    await cycle(effects, state);
    assert.equal(posts.length, 1, 'a successful upload is cached');
    assert.equal(state.stepFailures.architecture, undefined);
  } finally { release(); t.mock.timers.reset(); }
});
