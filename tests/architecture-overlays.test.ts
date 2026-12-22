import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { apiOk } from './helpers/api.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { adminToken, git, pipelineWorld, type World } from './helpers/pipeline-world.js';
import { extractArchitecture } from '../src/architecture/extract.js';
import type { Figure, Overlays } from '../src/architecture/overlays.js';
import type { Principal, Work } from '../src/model.js';

// GY-4979: GET /api/architecture/overlays places every agent at work on the map of the served
// revision (the graph the loop posted, which the Map draws). A real plane over a real checkout: each item is a real commit submitted and observed from
// the checkout's object store, reworked and claimed by a named account, and the loop's sessions are
// recorded through the session command, as the loop records them.

const proof = 'integration:architecture-overlays';
const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'coordinator', role: 'coordinator' };
const account = (id: string, displayName: string): Principal => ({ id, role: 'worker', displayName });
const ada = account('worker-ada', 'Ada Lovelace'), grace = account('worker-grace', 'Grace Hopper'), linus = account('worker-linus', 'Linus Torvalds'), edsger = account('worker-edsger', 'Edsger Dijkstra');
const source = (name: string) => `export const ${name} = '${name}';\n`;
// Three source directories: src/store is the largest building (4 modules), src/server has 3, src/merge-writer 2.
const files = {
  'src/store/a.ts': source('a'), 'src/store/b.ts': source('b'), 'src/store/c.ts': source('c'), 'src/store/d.ts': source('d'),
  'src/server/a.ts': source('a'), 'src/server/b.ts': source('b'), 'src/server/c.ts': source('c'),
  'src/merge-writer/a.ts': source('a'), 'src/merge-writer/b.ts': source('b'),
};

const run = (world: World, actor: Principal, command: string, item: Work, data: Record<string, unknown>) => world.engine.execute(actor, command as never, item.id, data, randomUUID());
/** The submitted item sent back for rework and claimed by `who`, whose implementation session the loop sees working. */
async function reworkedBy(world: World, item: Work, who: Principal) {
  await run(world, operator, 'rework', item, { reason: 'Picked up by another account', previousWorkerStopped: true });
  const claimed = await run(world, who, 'claim', item, {});
  await run(world, who, 'session', claimed, { id: `${who.id}:${claimed.epoch}`, kind: 'implementation', epoch: claimed.epoch, runtime: 'claude', host: 'fixture', subject: claimed.title });
  await run(world, coordinator, 'session', claimed, { id: `${who.id}:${claimed.epoch}`, kind: 'implementation', runtime: 'claude', host: 'fixture', subject: claimed.title, observed: 'working', observedAt: new Date().toISOString() });
  return claimed;
}
const overlays = (world: World) => apiOk(world.url, adminToken, 'architecture/overlays') as Promise<Overlays & { served: string | null }>;
const building = (map: Overlays, name: string) => { const found = map.buildings.find(entry => entry.name === name); assert.ok(found, `${name} is a building: ${map.buildings.map(entry => entry.name)}`); return found.id; };
const figuresOf = (map: Overlays, key: string) => map.figures.filter(figure => figure.key === key);

test(`${proof} — a Builder stands at the one building its observed files lie in under its display name; three buildings put it at the largest with every count; two items on one file are both contested; an item with no files waits in the lobby; a reviewer stands at the head's buildings`, { timeout: 180_000 }, async () => {
  const world = await pipelineWorld('architecture-overlays', files);
  const restore = pointRepositoryRoot(world.checkout);
  try {
    // The loop posts main's graph, as it does after a release; the Map and the overlays both read it.
    const revision = git(world.checkout, 'rev-parse', 'main');
    await apiOk(world.url, adminToken, 'architecture/graphs', { body: { repository: world.config.repository, revision, document: await extractArchitecture({ repo: world.checkout, revision }) } });
    const one = await reworkedBy(world, await world.submit('Merge writer retries a push', { 'src/merge-writer/a.ts': source('retry') }), ada);
    const three = await reworkedBy(world, await world.submit('Store, server and merge writer share a lease reader', { 'src/store/b.ts': source('lease'), 'src/store/c.ts': source('lease'), 'src/server/b.ts': source('lease'), 'src/merge-writer/b.ts': source('lease') }), grace);
    const same = await reworkedBy(world, await world.submit('Store reads leases in one query', { 'src/store/b.ts': source('query') }), linus);
    // Claimed, with nothing observed or planned: no head, no worktree diff, no planned files.
    let empty = await world.engine.execute(operator, 'create', null, { type: 'chore', title: 'Rename the lease reader', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:declared', 'e2e:fixture'] }] }, randomUUID());
    empty = await run(world, operator, 'ready', empty, {});
    empty = await run(world, edsger, 'claim', empty, {});
    // Submitted and under review: the reviewer's session is bound to the submitted head.
    const reviewed = await world.submit('Server answers the lease page', { 'src/server/a.ts': source('page') });
    await run(world, coordinator, 'session', reviewed, { id: `review-${reviewed.key}`, kind: 'review', principal: 'reviewer', runtime: 'codex', host: 'fixture', head: reviewed.candidate!.sha, subject: `Review ${reviewed.key}`, observed: 'working', observedAt: new Date().toISOString() });

    const map = await overlays(world);
    const store = building(map, 'src/store'), server = building(map, 'src/server'), mergeWriter = building(map, 'src/merge-writer');

    // AC-1: one component, one Builder figure, the account's display name.
    assert.deepEqual(figuresOf(map, one.key).map(({ role, name, at, counts, source: from }) => ({ role, name, at, counts, from })),
      [{ role: 'Builder', name: 'Ada Lovelace', at: mergeWriter, counts: [{ building: mergeWriter, files: 1 }], from: 'observed' }]);
    // AC-1: three components: the figure at the largest, the others as markers, all three with counts.
    const [wide, ...extra] = figuresOf(map, three.key);
    assert.equal(extra.length, 0, 'one figure for the item');
    assert.equal(wide.name, 'Grace Hopper');
    assert.equal(wide.at, store, 'the figure stands at the largest building it touches');
    assert.deepEqual(wide.counts, [{ building: store, files: 2 }, { building: server, files: 1 }, { building: mergeWriter, files: 1 }]);
    // AC-1: two items on one file: both figures, each contested naming the path.
    const shared = figuresOf(map, same.key)[0];
    assert.equal(shared.name, 'Linus Torvalds');
    assert.deepEqual(wide.contested, ['src/store/b.ts']);
    assert.deepEqual(shared.contested, ['src/store/b.ts']);
    assert.deepEqual(figuresOf(map, one.key)[0].contested, [], 'a file only one item touches is not contested');

    // AC-2: the lobby names the item and why it has no building.
    assert.deepEqual(map.lobby, [{ key: empty.key, title: 'Rename the lease reader', role: 'Builder', name: 'Edsger Dijkstra', reason: 'No files observed: it has not registered a worktree yet' }]);
    assert.equal(figuresOf(map, empty.key).length, 0);
    assert.equal(map.revision, revision, 'figures stand on the graph the map shows');
    // AC-2: the reviewer of a submitted head stands at the head's building; the item has no Builder.
    assert.deepEqual(figuresOf(map, reviewed.key).map(({ role, name, at }: Figure) => ({ role, name, at })), [{ role: 'Reviewer', name: 'reviewer', at: server }]);

    // AC-2: figures never move a building: the map's buildings are the same with and without them.
    const before = map.buildings;
    await run(world, operator, 'rework', reviewed, { reason: 'Another pass', previousWorkerStopped: true });
    await reworkedBy(world, await world.submit('Store keeps a second lease', { 'src/store/d.ts': source('second') }), ada);
    const after = await overlays(world);
    assert.deepEqual(after.buildings, before, 'buildings, their order and size are untouched by figures coming and going');
    assert.equal(figuresOf(after, reviewed.key).length, 0, 'the reviewer left once the head went back for rework');

    // The loop reads the lobby item's worktree (GY-4976): an uncommitted edit under src/server places it there; an empty reading sends it back with the reason.
    const reading = (paths: string[]) => apiOk(world.url, adminToken, 'architecture/overlays', { body: { repository: world.config.repository, host: 'fixture', overlays: [{ work: empty.id, key: empty.key, host: 'fixture', paths, components: [] }] } });
    await reading(['src/server/c.ts']);
    const placed = await overlays(world);
    assert.deepEqual(figuresOf(placed, empty.key).map(({ name, at, source: from }) => ({ name, at, from })), [{ name: 'Edsger Dijkstra', at: server, from: 'worktree' }]);
    assert.ok(!placed.lobby.some(entry => entry.key === empty.key));
    await reading([]);
    assert.deepEqual((await overlays(world)).lobby.find(entry => entry.key === empty.key)?.reason, 'Its worktree has no changes yet');
  } finally { restore(); await world.close(); }
});
