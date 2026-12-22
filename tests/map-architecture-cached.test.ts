import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { servingFixture } from './helpers/architecture-serve.js';
import { queueWorkspace } from './helpers/architecture-rulings-fixture.js';
import { listen } from './helpers/http-server.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { extractArchitecture } from '../src/architecture/extract.js';
import { startSeededPostgres } from '../src/e2e/realistic-seed.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Principal } from '../src/model.js';
import { defaultRepositoryPolicy } from '../src/model/repository-policy.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';

// GY-5659 AC-1/AC-2, over the real control plane on a full workload: this repository's own tree (the graph the
// live Map draws) plus a workspace with one inferred table queue, served by the real serve pass. A second read with
// nothing new answers from the cache in under 100 ms with the same body and ETag, If-None-Match gets 304, and the
// overlays answer from the same cache; a ruling, a brief and a new graph revision each change the body and ETag.

const repository = 'owner/project', host = 'cache-host';
const loop: Principal = { id: 'loop', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: [repository], workItems: ['*'] } } as Principal;
const owner: Principal = { id: 'owner', role: 'admin' };
const coordinator: Principal = { id: 'coord', role: 'coordinator' };
const token = (principal: Principal) => `${principal.id}-${'t'.repeat(32)}`;

let url = '', root = '', restoreEnv: (() => void) | undefined;
useTestStore('map-architecture-cached', { repository, credentials: [loop, owner, coordinator].map(principal => ({ ...principal, token: token(principal) })) }, async ctx => {
  root = await temporaryDirectory('map-architecture-cached');
  execFileSync('tar', ['-x', '-C', root], { input: execFileSync('git', ['archive', '--format=tar', 'HEAD'], { maxBuffer: 1 << 30 }), maxBuffer: 1 << 30 });
  const { 'package.json': _package, 'README.md': _readme, ...queue } = queueWorkspace('');
  await gitRepo({ root, files: queue });
  restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: root });
  ({ url } = ctx);
});
after(() => restoreEnv?.());

/** One GET, timed from the request to its headers (the server's time plus a local hop). */
async function get(path: string, etag?: string, base = url) {
  const started = performance.now();
  const response = await fetch(`${base}/api/${path}`, { headers: { Authorization: `Bearer ${token(owner)}`, ...(etag ? { 'If-None-Match': etag } : {}) } });
  const ms = performance.now() - started;
  return { status: response.status, etag: response.headers.get('etag'), body: await response.text(), ms };
}
const ok = (path: string, body: unknown, principal: Principal) => apiOk(url, token(principal), path, { body });
/** The host coordinator takes the open ask and answers it with `note`, as the host pump does. */
async function answer(note: { summary: string; evidence: string[] }) {
  const jobs = await ok('investigator-asks/take', { host }, coordinator) as { id: string }[];
  assert.equal(jobs.length, 1, 'one ask waits');
  await ok('investigator-asks/finish', { id: jobs[0]!.id, note }, coordinator);
}

test('e2e:map-architecture-cached — a repeat Map read answers from the cache with the same ETag, 304 on If-None-Match; a ruling, brief or new revision changes it', async () => {
  const serve = servingFixture(root);
  const a = git(root, 'rev-parse', 'HEAD');
  const docA = await extractArchitecture({ repo: root, revision: a });
  await ok('architecture/graphs', { repository, revision: a, document: docA }, loop);
  await serve(a);

  const first = await get('architecture');
  assert.equal(first.status, 200);
  assert.ok(first.body.length > 500_000, `the full graph is read (${first.body.length} bytes)`);
  assert.equal(JSON.parse(first.body).shown, a);
  assert.ok(first.etag, 'the read carries an ETag');
  const second = await get('architecture');
  assert.equal(second.status, 200);
  assert.ok(second.ms < 100, `the second read answers in ${second.ms.toFixed(0)} ms`);
  assert.equal(second.etag, first.etag);
  assert.equal(second.body, first.body);
  const unchanged = await get('architecture', first.etag!);
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.body, '');
  assert.ok(unchanged.ms < 100, `the conditional read answers in ${unchanged.ms.toFixed(0)} ms`);

  // AC-2: the overlays draw on the same cached graph.
  const overlays = await get('architecture/overlays');
  assert.equal(overlays.status, 200);
  assert.ok(overlays.ms < 100, `the overlays answer in ${overlays.ms.toFixed(0)} ms`);
  assert.equal(JSON.parse(overlays.body).revision, a);

  // A ruling: the loop asks about the inferred outbox link, the coordinator answers CONFIRMED.
  const link = docA.edges.find(edge => edge.confidence === 'inferred' && edge.table === 'outbox')!;
  await ok('architecture/investigate', { repository, revision: a, host, edge: { from: link.from, to: link.to, kind: link.kind, table: link.table } }, loop);
  const asked = await get('architecture', first.etag!);
  assert.equal(asked.status, 200, 'an open investigation changes the map');
  await answer({ summary: 'CONFIRMED: the api inserts and the worker polls the same table.', evidence: ['apps/api/src/server.ts:2'] });
  const ruled = await get('architecture', asked.etag!);
  assert.equal(ruled.status, 200, 'a ruling changes the map');
  assert.notEqual(ruled.etag, asked.etag);
  assert.equal(JSON.parse(ruled.body).knowledge.edges.find((edge: { from: string; to: string; table?: string }) => edge.from === link.from && edge.to === link.to && edge.table === 'outbox').confidence, 'confirmed');
  assert.equal((await get('architecture', ruled.etag!)).status, 304);

  // A brief: the loop files a brief ask for the worker, the coordinator answers it.
  const worker = docA.components.find(component => component.name === 'worker')!;
  await ok('architecture/brief', { repository, revision: a, host, component: worker.id }, loop);
  await answer({ summary: 'Name: Outbox Worker\nPurpose: Drains the outbox table.\nResponsibilities:\n- Poll the outbox\nGotchas:\n- None', evidence: ['apps/worker/src/poll.ts:3'] });
  const briefed = await get('architecture', ruled.etag!);
  assert.equal(briefed.status, 200, 'a brief changes the map');
  assert.notEqual(briefed.etag, ruled.etag);
  assert.equal(JSON.parse(briefed.body).knowledge.components.find((component: { id: string }) => component.id === worker.id).purpose, 'Drains the outbox table.');
  assert.equal((await get('architecture', briefed.etag!)).status, 304);

  // A new graph revision, served.
  await writeFile(join(root, 'apps/worker/src/drain.ts'), "export const drain = () => 'done';\n");
  git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'drain');
  const b = git(root, 'rev-parse', 'HEAD');
  await ok('architecture/graphs', { repository, revision: b, document: await extractArchitecture({ repo: root, revision: b, previous: docA }) }, loop);
  await serve(b);
  const moved = await get('architecture', briefed.etag!);
  assert.equal(moved.status, 200, 'a new revision changes the map');
  assert.notEqual(moved.etag, briefed.etag);
  assert.equal(JSON.parse(moved.body).shown, b);
  const again = await get('architecture', moved.etag!);
  assert.equal(again.status, 304);
  assert.ok(again.ms < 100, `the read after the new revision answers in ${again.ms.toFixed(0)} ms`);
});

// AC-2 on the live install's volumes: the realistic seed (5,000 closed and 48 open items) with a Builder at work. The overlays
// read with nothing changed answers from the cache in under 100 ms; a moved overlay or a newly claimed item shows on the next read.
test('e2e:map-architecture-cached — over the realistic seed the overlays read answers from the cache in under 100 ms and follows overlay and lease changes', { timeout: 600_000 }, async () => {
  const seedRepository = 'shopfloor/storefront-platform', builder: Principal = { id: 'builder', role: 'worker' };
  const repo = await gitRepo({ label: 'map-overlays-cached', files: queueWorkspace('') });
  const restoreRoot = patchEnv({ MAINWORKS_REPOSITORY_ROOT: repo.root }), policy = repositoryPolicy();
  // The seeded items carry e2e: proofs, so this process declares the serve a head would use.
  setRepositoryPolicy({ ...defaultRepositoryPolicy, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const postgres = await startSeededPostgres();
  let store: Store | undefined, close: (() => Promise<void>) | undefined;
  try {
    store = new Store(await postgres.restore('map_overlays_cached')); await store.init();
    const engine = new Engine(store, 3_600, seedRepository);
    const plane = await listen(server(engine, [owner, coordinator, builder].map(principal => ({ ...principal, token: token(principal) }))));
    close = plane.close;
    const post = (path: string, body: unknown, principal: Principal) => apiOk(plane.url, token(principal), path, { body });
    const document = await extractArchitecture({ repo: repo.root, revision: repo.head });
    await post('architecture/graphs', { repository: seedRepository, revision: repo.head, document }, coordinator);
    await servingFixture(repo.root)(repo.head);
    const worker = document.components.find(component => component.name === 'worker')!;
    const criteria = [{ id: 'AC-1', text: 'Proven', proofs: ['e2e:fixture'] }];
    const first = await lifecycle(engine, owner, { type: 'chore', title: 'Drain the outbox faster', criteria }, { claim: builder, workspace: { host } });
    const place = (paths: string[]) => post('architecture/overlays', { repository: seedRepository, host, overlays: [{ work: first.id, key: first.key, host, paths, components: paths.length ? [{ id: worker.id, name: worker.name }] : [] }] }, coordinator);
    await place(['apps/worker/src/poll.ts']);

    const cold = await get('architecture/overlays', undefined, plane.url);
    assert.equal(cold.status, 200);
    const figureAt = (body: string, key: string) => (JSON.parse(body) as { figures: { key: string; at: string }[] }).figures.find(figure => figure.key === key)?.at;
    assert.ok(figureAt(cold.body, first.key), 'the Builder stands at the building of its changed file');
    const warm = await get('architecture/overlays', undefined, plane.url);
    console.log(`map-architecture-cached: overlays over the seed: first ${cold.ms.toFixed(0)} ms, repeat ${warm.ms.toFixed(0)} ms`);
    assert.ok(warm.ms < 100, `the overlays read with nothing changed answers in ${warm.ms.toFixed(0)} ms over the seed`);
    assert.equal(warm.body, cold.body);

    await place([]);
    const moved = await get('architecture/overlays', undefined, plane.url);
    assert.equal(figureAt(moved.body, first.key), undefined, 'a worktree with no changes leaves the building');
    const second = await lifecycle(engine, owner, { type: 'chore', title: 'Retry the worker poll', criteria }, { claim: builder, workspace: { host } });
    const claimed = await get('architecture/overlays', undefined, plane.url);
    assert.ok((JSON.parse(claimed.body) as { items: { key: string }[] }).items.some(item => item.key === second.key), 'a newly claimed item shows on the next read');
    const again = await get('architecture/overlays', undefined, plane.url);
    assert.ok(again.ms < 100, `the overlays read after the change answers in ${again.ms.toFixed(0)} ms`);
  } finally { await close?.(); await store?.close(); await postgres.stop(); restoreRoot(); setRepositoryPolicy(policy); }
});
