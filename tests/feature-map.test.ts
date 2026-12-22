import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { goalName } from '../src/model/project-memory.js';
import { extractFeatureMap, type MapWork } from '../src/feature-map/extract.js';
import { concise, featureMapLimits, featureMapSchema, type FeatureMapDocument } from '../src/model/feature-map.js';
import { api, apiOk } from './helpers/api.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import { patchEnv } from './helpers/env.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';

// GY-5392: GET /api/feature-map answers the bounded pillar → feature → capability tree derived from
// goals, delivered work, the repository's declared application features and E2E proofs.

const admin: Principal = { id: 'operator', role: 'admin' };
const reader: Principal = { id: 'viewer', role: 'reader' };
const worker: Principal = { id: 'implementer', role: 'worker' };
const ci: Principal = { id: 'ci', role: 'producer', proofs: ['integration:feature-map'] };
const principals = [admin, reader, worker, ci];
const token = (actor: Principal) => `${actor.id}-token-${'x'.repeat(32)}`;
const head = 'a'.repeat(40), base = 'b'.repeat(40);
let engine: Engine, url: string, serial = 0;
useTestStore('feature-map', { repository: 'test/feature-map', credentials: principals.map(actor => ({ ...actor, token: token(actor) })) }, ctx => { ({ engine, url } = ctx); });

/** Every budget the criterion names, checked on a whole document. */
function assertBounded(map: FeatureMapDocument) {
  assert.equal(map.schema, featureMapSchema);
  assert.ok(map.pillars.length <= 8, `${map.pillars.length} pillars`);
  const features = map.pillars.flatMap(pillar => pillar.features);
  assert.ok(features.length <= 60, `${features.length} features`);
  for (const feature of features) {
    assert.ok(feature.capabilities.length <= 5 && feature.recentChanges.length <= 3, feature.name);
    assert.ok(feature.summary.length <= 90, feature.summary);
    for (const capability of feature.capabilities) assert.ok(capability.label.length <= 50, capability.label);
  }
}

/** Filed, released, claimed, proven, approved and delivered through the merge writer's ledger, as production delivers. */
async function delivered(input: Record<string, unknown>) {
  const n = ++serial;
  let w = await lifecycle(engine, admin, { type: 'feature', why: 'Owners see what shipped.', simplest: 'One read.', ...input,
    criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['integration:feature-map', 'e2e:fixture'] }] },
  { claim: worker, workspace: { path: `/tmp/feature-map-${n}`, branch: `mainworks/feature-map-${n}` }, submit: { pr: n } });
  const observe = async () => engine.observe(w.id, (await engine.store.workItem(w.id))!.revision, itemObservation(w, head, base, { reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }], files: [] }));
  w = await observe();
  w = await engine.execute(ci, 'evidence', w.id, { proof: 'integration:feature-map', sha: head, baseSha: base, policyRevision: 1, result: 'pass', executed: 1, skipped: 0, exercise: { behaviour: 'the change under test', result: 'fail', executed: 1 } }, randomUUID());
  w = await observe();
  w = await deliverThroughLedger(engine, w.id, `${n.toString(16)}`.padStart(40, 'e'));
  assert.equal(w.stage, 'done');
  return w;
}

test('unit:feature-map-extract-and-api — GET /api/feature-map answers signed-in viewers and admins a bounded map built from goals, delivered work, declared application features and E2E proofs', async t => {
  // The pure builder holds every budget on a ledger far past them.
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();
  const many: MapWork[] = Array.from({ length: 900 }, (_, i) => ({
    key: `GY-${i + 1}`, goal: `Goal ${i % 90} ${'with a very long name '.repeat(i % 3)}`, title: `Goal ${i % 90} ${i % 10}/10: ${'a capability with a long title '.repeat(3)}`,
    why: 'w'.repeat(400), stage: i % 7 === 0 ? 'build' : 'done', ready: true, slice: (['product', 'infrastructure', 'docs-experience'] as const)[i % 3],
    createdAt: at(i), updatedAt: at(i), delivery: i % 7 === 0 ? undefined : { mergedAt: at(i), mergeSha: 'e'.repeat(40), authorizationRevision: 1 },
    criteria: [{ id: 'AC-1', text: 'x', proofs: ['e2e:board'] }],
  } as MapWork));
  const big = extractFeatureMap({ work: many, appFeatures: Array.from({ length: 20 }, (_, i) => ({ name: `App ${i}`, url: `/page/${i}` })), now: new Date(at(1000)) });
  assertBounded(big);
  assert.equal(big.pillars.flatMap(pillar => pillar.features).length, featureMapLimits.features);
  assert.equal(big.omittedFeatures, 90 + 20 - 60, 'what the budget leaves out is counted');
  const bigApps = big.pillars.find(pillar => pillar.name === 'Application')?.features ?? [];
  assert.deepEqual(bigApps.map(feature => feature.name), Array.from({ length: 20 }, (_, i) => `App ${i}`), 'declared onboarding features survive the 60-feature budget even when goals exceed 60');
  const newest = big.pillars.flatMap(pillar => pillar.features).sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0]!;
  assert.deepEqual(newest.recentChanges.map(change => change.key), ['GY-900', 'GY-810', 'GY-720'], 'newest delivered changes first');
  assert.equal(newest.capabilities[0]!.e2e, 'board', 'a capability names the E2E case that proves it');
  // A feature carries its whole goal, so work filed from its card lands in it even when the card's name is cut short.
  const whole = new Set(many.map(item => goalName(item.goal!)));
  for (const feature of big.pillars.flatMap(pillar => pillar.features)) {
    if (bigApps.includes(feature)) { assert.equal(feature.goal, feature.name, `a declared feature files under its own name: ${feature.name}`); continue; }
    assert.ok(whole.has(feature.goal), `${feature.name} carries its whole goal`);
    assert.equal(feature.name, concise(feature.goal, featureMapLimits.label));
  }
  assert.equal(concise('one two three four', 10), 'one two…');

  // The served route, over a ledger the real lifecycle wrote, with the served checkout's declared features.
  const root = await temporaryDirectory('feature-map-root');
  writeFileSync(join(root, 'mainworks.json'), JSON.stringify({ e2e: { serve: { command: 'npm run serve', url: 'http://127.0.0.1:4000', readySeconds: 30 } },
    featureMap: [{ name: 'Board', url: '/board', traps: [] }, { name: 'Command line', command: 'mainworks status', traps: [] }] }));
  // An empty ledger in a checkout that declares no features answers an empty map, not an error.
  patchEnv({ MAINWORKS_REPOSITORY_ROOT: await temporaryDirectory('feature-map-empty') }, t);
  const empty = await apiOk(url, token(reader), 'feature-map') as FeatureMapDocument;
  assert.deepEqual([empty.schema, empty.pillars, empty.omittedFeatures], [featureMapSchema, [], 0]);
  process.env.MAINWORKS_REPOSITORY_ROOT = root;
  const first = await delivered({ goal: 'Bet 2: Feature Map', title: 'Feature Map 1/3: Build the living Feature Map model and the bounded endpoint that serves it', slice: 'product' });
  const second = await delivered({ goal: 'Feature Map', title: 'Feature Map 2/3: Draw the map', slice: 'product' });
  const filed = (await api(url, token(admin), 'work', { body: { why: 'Owners see infra.', simplest: 'One item.', title: 'Map the machines', goal: 'Fleet view', slice: 'infrastructure', type: 'chore', criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['e2e:fixture'] }] } })) as { status: number; body: Work };
  assert.equal(filed.status, 200, JSON.stringify(filed.body));
  await lifecycle(engine, admin, { title: 'Closed without delivery', goal: 'Feature Map', why: 'x', simplest: 'y', criteria: [{ id: 'AC-1', text: 'x', proofs: ['e2e:fixture'] }] })
    .then(w => apiOk(url, token(admin), `work/${w.key}/close`, { body: { kind: 'obsolete', reason: 'No longer wanted.' } }));

  for (const actor of [reader, admin]) {
    const map = await apiOk(url, token(actor), 'feature-map') as FeatureMapDocument;
    assertBounded(map);
    assert.deepEqual(map.pillars.map(pillar => pillar.name), ['Application', 'Infrastructure', 'Product']);
    const product = map.pillars.find(pillar => pillar.name === 'Product')!.features;
    assert.equal(product.length, 1, 'a goal named as a bet and by its plain name is one feature');
    const feature = product[0]!;
    assert.equal(feature.name, 'Feature Map');
    assert.equal(feature.goal, 'Feature Map', 'a goal named as a bet and by its plain name files under the plain name');
    assert.equal(feature.status, 'live');
    assert.equal(feature.summary, 'Owners see what shipped.');
    assert.deepEqual(feature.capabilities, [
      { label: 'Draw the map', key: second.key, e2e: 'fixture' },
      { label: concise('Build the living Feature Map model and the bounded endpoint that serves it', 50), key: first.key, e2e: 'fixture' },
    ], 'delivered items are the capabilities, newest first; the closed item is not one');
    assert.deepEqual(feature.recentChanges.map(change => [change.key, change.at]), [[second.key, second.delivery!.mergedAt], [first.key, first.delivery!.mergedAt]]);
    assert.deepEqual(map.pillars.find(pillar => pillar.name === 'Infrastructure')!.features.map(f => [f.name, f.status, f.capabilities.length]), [['Fleet view', 'planned', 0]]);
    assert.deepEqual(map.pillars.find(pillar => pillar.name === 'Application')!.features.map(f => [f.name, f.status, f.capabilities[0]!.e2e]),
      [['Board', 'live', 'mainworks-feature-map'], ['Command line', 'live', 'mainworks-feature-map']]);
  }
  assert.equal((await api(url, 'forged-token-'.padEnd(44, 'z'), 'feature-map')).status, 401, 'a credential the plane does not know reads nothing');

  // A bare repository checkout (as on a live install) has no working-tree mainworks.json; GET /api/feature-map reads it from git main.
  const seed = await temporaryDirectory('feature-map-seed');
  const bare = await temporaryDirectory('feature-map-bare');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
  git(bare, 'init', '--bare');
  git(seed, 'init', '-b', 'main');
  git(seed, 'config', 'user.name', 'Test');
  git(seed, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(seed, 'mainworks.json'), JSON.stringify({
    e2e: { serve: { command: 'npm run serve', url: 'http://127.0.0.1:4000', readySeconds: 30 } },
    featureMap: [{ name: 'Dashboard', url: '/', traps: [] }, { name: 'Work', url: '/work', traps: [] }],
  }));
  git(seed, 'add', 'mainworks.json');
  git(seed, 'commit', '-m', 'Add onboarding config');
  git(seed, 'push', bare, 'main:refs/heads/main');
  process.env.MAINWORKS_REPOSITORY_ROOT = bare;
  engine.gitRunner = undefined;
  const bareMap = await apiOk(url, token(reader), 'feature-map') as FeatureMapDocument;
  assertBounded(bareMap);
  assert.deepEqual(
    bareMap.pillars.find(pillar => pillar.name === 'Application')?.features.map(f => [f.name, f.status, f.capabilities[0]!.e2e]),
    [['Dashboard', 'live', 'mainworks-feature-map'], ['Work', 'live', 'mainworks-feature-map']],
    'bare repository checkout reads declared onboarding features from git main',
  );
});
