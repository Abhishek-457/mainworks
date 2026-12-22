import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { runCycle } from '../src/daemon/cycle.js';
import type { ArchitectureEffects, GraphPost } from '../src/daemon/architecture-step.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loop, repository, token, useArchitectureWorld } from './helpers/architecture-world.js';

// GY-4981 AC-2: the loop's real cycle follows the fixture's tip from growth along the branch: the
// dependency change posts the packing → storage edge with its evidence at its revision, the docs-only
// commit and the merge that brings both post same_as, and the map answers the edge at each.
const w = useArchitectureWorld('architecture-world-dependency');
const start = Date.parse('2030-04-01T00:00:00Z');

test('e2e:architecture-dependency-vs-unrelated-merge — on the fixture, the dependency change posts the new edge with its revision and the docs-only commit is answered as same_as', async () => {
  const tip = 'refs/heads/loop-tip';
  const move = (name: string) => execFileSync('git', ['-C', w.world.root, 'update-ref', tip, w.sha(name)]);
  const posts: GraphPost[] = [];
  const effects: ArchitectureEffects = {
    repo: w.world.root, ref: tip, repository, cacheDir: await temporaryDirectory('architecture-world-cache'),
    postGraph: async body => { posts.push(structuredClone(body)); await apiOk(w.url, token(loop), 'architecture/graphs', { body }); },
    postOverlays: async () => {},
  };
  const state = loopState(loopConfig());
  const cycle = () => runCycle(loopConfig(), state, loopEffects({ snapshot: async () => ({ work: [], now: new Date(start).toISOString() }), architecture: effects }), () => start, undefined, () => {});

  move('growth'); await cycle();
  move('dependency change'); await cycle();
  move('docs-only commit'); await cycle();
  move('dependency change and docs-only commit'); await cycle();
  const [growth, change, docs, merge] = posts as [any, any, any, any];
  assert.equal(posts.length, 4);
  assert.equal(growth.revision, w.sha('growth'));
  const id = (name: string) => growth.document.components.find((entry: { name: string }) => entry.name === name).id;
  const edge = (edges: { from: string; to: string; kind: string }[]) => edges.filter(entry => entry.kind === 'import' && entry.from === id('src/packing') && entry.to === id('src/storage'));
  assert.deepEqual(edge(growth.document.edges), [], 'growth has no packing → storage edge');
  assert.equal(change.revision, w.sha('dependency change'));
  assert.equal(change.document.revision, w.sha('dependency change'));
  assert.equal(change.document.previous_revision, w.sha('growth'));
  assert.deepEqual(edge(change.document.edges), [{ from: id('src/packing'), to: id('src/storage'), kind: 'import', confidence: 'observed',
    evidence: [{ path: 'src/packing/index.ts', line: 2, text: "import { bins } from '../storage/index.js';" }] }], 'the new edge with its evidence');
  assert.deepEqual(docs, { repository, revision: w.sha('docs-only commit'), sameAs: w.sha('dependency change') }, 'the docs-only commit is the same map');
  assert.deepEqual(merge, { repository, revision: w.sha('dependency change and docs-only commit'), sameAs: w.sha('dependency change') }, 'the merge bringing both changes no link');

  await w.serve('growth');
  assert.deepEqual(edge((await w.read()).knowledge.edges), [], 'served growth shows no new edge');
  await w.serve('dependency change');
  const changed = await w.read();
  assert.deepEqual([changed.shown, changed.sameAs, changed.knowledge.revision], [w.sha('dependency change'), null, w.sha('dependency change')]);
  assert.equal(edge(changed.knowledge.edges).length, 1, 'the map shows the new edge at its revision');
  await w.serve('docs-only commit');
  const same = await w.read();
  assert.deepEqual([same.shown, same.pending, same.sameAs, same.knowledge.revision], [w.sha('docs-only commit'), null, w.sha('dependency change'), w.sha('dependency change')], 'the docs-only commit answers same_as the dependency change');
  assert.deepEqual(same.knowledge.edges, changed.knowledge.edges);
});
