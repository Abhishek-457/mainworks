import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { patchEnv } from './helpers/env.js';
import { servingFixture } from './helpers/architecture-serve.js';
import { extractArchitecture } from '../src/architecture/extract.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import { ProductionWatch } from '../src/production-watch.js';
import { buildIdentity } from '../src/protocol-version.js';
import { server } from '../src/server.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { ArchitectureEffects, GraphPost } from '../src/daemon/architecture-step.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { mapEmptyMessage, mapHeaderLabel, mapReadErrorDetail } from '../web/pages/map-labels.js';
import type { Principal } from '../src/model.js';

// GY-5057:
// AC-1: a connected repository's Map serves the graph for that repository's own revision (deployed app
// revision, else main's tip), never the Mainworks release the install runs.
// AC-2: the extractor finds components in Python services started from subdirectories (uvicorn, gunicorn,
// python -m, etc.), including cortex's api/railway.json startCommand `uvicorn app.main:app`.
// AC-3: when no graph exists for the repository at all, the Map's empty state names the reason (no loop
// has read it, or the read failed with its error) instead of 'update pending' forever.

const repoA = 'cryptob1/cortex';
const repoB = 'owner/other-app';
const mainworksSha = '0a820087c3ec'.padEnd(40, '1');
const loop: Principal = { id: 'loop', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: [repoA, repoB], workItems: ['*'] } } as Principal;
const owner: Principal = { id: 'owner', role: 'admin' };
const token = (principal: Principal) => `${principal.id}-${'t'.repeat(32)}`;
const credentials = [loop, owner].map(principal => ({ ...principal, token: token(principal) }));

let url = '', rootA = '', headA = '', rootB = '', headB = '';
let closeServer: (() => Promise<void>) | undefined;
let restoreEnv: (() => void) | undefined;

useTestStore('map-serves-repository-revision', { repository: repoA }, async ctx => {
  ({ root: rootA, head: headA } = await gitRepo({ label: 'cortex-fixture', files: {
    'api/railway.json': JSON.stringify({
      $schema: 'https://railway.com/railway.schema.json',
      build: { builder: 'NIXPACKS' },
      deploy: { startCommand: 'uvicorn app.main:app --host 0.0.0.0 --port $PORT', healthcheckPath: '/health' },
    }, null, 2) + '\n',
    'api/app/__init__.py': '',
    'api/app/main.py': '"""Cortex API entrypoint."""\nfrom fastapi import FastAPI\nfrom .routes import router\n\napp = FastAPI()\napp.include_router(router)\n',
    'api/app/routes.py': '"""HTTP routes for Cortex."""\nfrom app.service import answer\n\n@router.get("/health")\ndef health():\n    return answer()\n',
    'api/app/service.py': '"""Core service logic."""\ndef answer():\n    return {"ok": True}\n',
  } }));
  ({ root: rootB, head: headB } = await gitRepo({ label: 'other-fixture', files: {
    'package.json': '{"name":"other-app"}\n',
    'src/server/index.ts': '/** HTTP server. */\nexport const start = () => 1;\n',
  } }));
  restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: rootA });
  const production = new ProductionWatch(ctx.store, {
    provider: null,
    build: buildIdentity({ MAINWORKS_BUILD_SHA: mainworksSha }),
    baseBranch: 'main',
  });
  await production.tick(true);
  assert.equal(production.status().serving, mainworksSha, 'ProductionWatch observes the Mainworks release commit');
  const bound = await listen(server(ctx.engine, credentials, { production }));
  url = bound.url;
  closeServer = bound.close;
});
after(async () => { await closeServer?.(); restoreEnv?.(); });

test('unit:map-serves-repository-revision — AC-1: two repositories on one control plane with a different Mainworks served revision each serve their own graph, never the Mainworks commit', async () => {
  const docA = await extractArchitecture({ repo: rootA, revision: headA });
  const docB = await extractArchitecture({ repo: rootB, revision: headB });

  await apiOk(url, token(loop), 'architecture/graphs', { body: { repository: repoA, revision: headA, document: docA } });
  await apiOk(url, token(loop), 'architecture/graphs', { body: { repository: repoB, revision: headB, document: docB } });

  // Neither repoA nor repoB has a deployed app revision yet: repoA serves its main tip, repoB serves its own posted graph.
  const mapA = await apiOk(url, token(owner), `architecture?repository=${repoA}`);
  assert.equal(mapA.shown, headA, 'connected repository serves its own main revision graph');
  assert.equal(mapA.served, null, 'Mainworks release commit never leaks into connected repository served revision');
  assert.equal(mapA.pending, null, 'not stuck on update pending for a Mainworks commit');
  assert.notEqual(mapA.served, mainworksSha);
  assert.deepEqual(mapA.knowledge, knowledgeAt(docA, [], []));

  const mapB = await apiOk(url, token(owner), `architecture?repository=${repoB}`);
  assert.equal(mapB.shown, headB, 'second repository on the same control plane serves its own graph');
  assert.equal(mapB.served, null);
  assert.equal(mapB.pending, null);
  assert.deepEqual(mapB.knowledge, knowledgeAt(docB, [], []));

  // When repoA does have its own deployed app revision, it serves that revision.
  const serve = servingFixture(rootA);
  await serve(headA);
  const mapADeployed = await apiOk(url, token(owner), `architecture?repository=${repoA}`);
  assert.equal(mapADeployed.shown, headA);
  assert.equal(mapADeployed.served, headA);
  assert.equal(mapADeployed.pending, null);
});

test('unit:map-serves-repository-revision — AC-2: Python services started from subdirectories (uvicorn, gunicorn, python -m, fastapi) yield their components and modules', async () => {
  // Case 1: cortex-shaped fixture (api/railway.json running uvicorn app.main:app).
  const cortexDoc = await extractArchitecture({ repo: rootA, revision: headA });
  const apiComponent = cortexDoc.components.find(c => c.name === 'api' && c.rule === 'railway');
  assert.ok(apiComponent, `expected api component from api/railway.json, got: ${cortexDoc.components.map(c => `${c.kind}:${c.name}(${c.rule})`).join(', ')}`);
  assert.equal(apiComponent.kind, 'service');
  assert.deepEqual(apiComponent.deploy?.entries, ['api/app/main.py']);
  assert.ok(apiComponent.modules.includes('api/app/main.py'), 'api owns its entry module');
  assert.ok(apiComponent.modules.includes('api/app/routes.py'), 'api follows relative Python imports');
  assert.ok(apiComponent.modules.includes('api/app/service.py'), 'api follows dotted Python imports');
  assert.equal(cortexDoc.unknown.filter(u => u.subject === 'api').length, 0, 'api is not reported as naming no module');

  // Case 2 & 3: multi-service Python repo with gunicorn, python -m worker, and fastapi run.
  const multi = await gitRepo({ label: 'python-multi', files: {
    'web/railway.json': JSON.stringify({
      deploy: { startCommand: 'gunicorn -w 4 -k uvicorn.workers.UvicornWorker web_app.wsgi:app', healthcheckPath: '/ready' },
    }) + '\n',
    'web/web_app/__init__.py': '',
    'web/web_app/wsgi.py': '"""WSGI app."""\napp = object()\n',
    'worker/railway.json': JSON.stringify({
      deploy: { startCommand: 'python3 -m jobs.runner --concurrency 2' },
    }) + '\n',
    'worker/jobs/__init__.py': '',
    'worker/jobs/runner.py': '"""Background worker."""\n',
    'admin/railway.json': JSON.stringify({
      deploy: { startCommand: 'uv run fastapi run panel/server.py --port 8080', healthcheckPath: '/ping' },
    }) + '\n',
    'admin/panel/server.py': '"""Admin panel."""\n',
  } });
  const multiDoc = await extractArchitecture({ repo: multi.root, revision: multi.head });
  const byName = new Map(multiDoc.components.filter(c => c.rule === 'railway').map(c => [c.name, c]));
  assert.deepEqual(byName.get('web')?.deploy?.entries, ['web/web_app/wsgi.py']);
  assert.equal(byName.get('web')?.kind, 'service');
  assert.deepEqual(byName.get('worker')?.deploy?.entries, ['worker/jobs/runner.py']);
  assert.equal(byName.get('worker')?.kind, 'job');
  assert.deepEqual(byName.get('admin')?.deploy?.entries, ['admin/panel/server.py']);
  assert.equal(byName.get('admin')?.kind, 'service');
  assert.equal(multiDoc.unknown.length, 0, `no unknown python services: ${JSON.stringify(multiDoc.unknown)}`);
});

test('unit:map-serves-repository-revision — AC-3: empty state names why no map exists (unread or read error) instead of update pending forever', async () => {
  const unreadRepo = 'owner/never-read';
  const empty = await apiOk(url, token(owner), `architecture?repository=${unreadRepo}`);
  assert.equal(empty.knowledge, null);
  assert.equal(empty.shown, null);
  assert.equal(empty.pending, null, 'never shows update pending when no graph exists at all');
  assert.equal(mapHeaderLabel(empty), '', 'header never says update pending when no graph exists');
  assert.match(mapEmptyMessage(empty), /main branch has been read/i);

  // When the loop reports a read failure for the repository, the empty state gives one plain actionable line
  // and keeps the raw error shortened for Details.
  const longStderr = `git rev-parse --verify: fatal: origin/main not found — ${'x'.repeat(500)}`;
  await apiOk(url, token(loop), 'architecture/graphs', {
    body: { repository: unreadRepo, error: longStderr },
  });
  const failed = await apiOk(url, token(owner), `architecture?repository=${unreadRepo}`);
  assert.equal(failed.knowledge, null);
  assert.equal(failed.pending, null);
  assert.equal(failed.readError, longStderr);
  assert.equal(mapHeaderLabel(failed), '');
  const primary = mapEmptyMessage(failed);
  assert.doesNotMatch(primary, /git rev-parse|fatal:|xxxx/, 'primary view never dumps raw git stderr');
  assert.match(primary, /check that main exists/i, 'primary view gives a plain next action');
  assert.ok(!primary.includes('\n') && primary.length <= 120, 'primary error is one short plain line');
  assert.equal(failed.emptyReason, primary);
  const detail = mapReadErrorDetail(failed);
  assert.ok(detail && detail.includes('git rev-parse') && detail.length <= 240 && detail.endsWith('…'), 'Details holds the raw error cut to a short length');

  // A subsequent partial pass clears the stored read error so an in-progress read does not falsely show failed.
  await apiOk(url, token(loop), 'architecture/graphs', {
    body: { repository: unreadRepo, revision: headB, partial: true, counts: { blobs: 100, read: 40, remaining: 60 } },
  });
  const inProgress = await apiOk(url, token(owner), `architecture?repository=${unreadRepo}`);
  assert.equal(inProgress.knowledge, null);
  assert.equal(inProgress.readError, null, 'partial post clears prior read error');
  assert.equal(mapReadErrorDetail(inProgress), null);
  assert.match(mapEmptyMessage(inProgress), /main branch has been read/i);

  // Once a graph is posted for the repository, the error clears and the graph is served.
  const doc = await extractArchitecture({ repo: rootB, revision: headB });
  await apiOk(url, token(loop), 'architecture/graphs', { body: { repository: unreadRepo, revision: headB, document: doc } });
  const recovered = await apiOk(url, token(owner), `architecture?repository=${unreadRepo}`);
  assert.equal(recovered.shown, headB);
  assert.equal(recovered.readError, null);
  assert.equal(recovered.emptyReason, null);
});

test('unit:map-serves-repository-revision — AC-3: postGraph transport failures are not posted as failures to read main', async () => {
  const posts: GraphPost[] = [];
  const start = Date.parse('2030-04-01T00:00:00Z');
  const transportRepo = 'owner/transport-fail';
  const effects: ArchitectureEffects = {
    repo: rootB,
    ref: 'refs/heads/main',
    repository: transportRepo,
    cacheDir: await temporaryDirectory('arch-transport-fail'),
    postGraph: async body => {
      posts.push(structuredClone(body));
      if (!('error' in body)) throw new Error('Mainworks refused architecture/graphs (413): payload too large');
    },
    postOverlays: async () => {},
  };
  await runCycle(
    loopConfig(),
    loopState(loopConfig()),
    loopEffects({ snapshot: async () => ({ work: [], now: new Date(start).toISOString() }), architecture: effects }),
    () => start,
  );
  assert.equal(posts.length, 1, 'postGraph was attempted once with the extracted document');
  assert.ok('document' in posts[0]!, 'attempted post was the document');
  assert.equal(posts.filter(p => 'error' in p).length, 0, 'transport failure is never re-posted as a main-branch read error');

  // Contrast: a real read/extraction failure IS posted as a read error.
  const readPosts: GraphPost[] = [];
  const readEffects: ArchitectureEffects = {
    repo: rootB,
    ref: 'refs/heads/main',
    repository: transportRepo,
    cacheDir: await temporaryDirectory('arch-read-fail'),
    git: () => async args => {
      if (args[0] === 'rev-parse') return `${headB}\n`;
      throw new Error('git ls-tree: bad object');
    },
    postGraph: async body => { readPosts.push(structuredClone(body)); },
    postOverlays: async () => {},
  };
  await runCycle(
    loopConfig(),
    loopState(loopConfig()),
    loopEffects({ snapshot: async () => ({ work: [], now: new Date(start).toISOString() }), architecture: readEffects }),
    () => start,
  );
  assert.equal(readPosts.length, 1);
  assert.ok('error' in readPosts[0]! && /bad object/.test(readPosts[0]!.error), 'real extraction error is posted');
});
