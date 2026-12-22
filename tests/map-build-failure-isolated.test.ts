import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runCycle } from '../src/daemon/cycle.js';
import type { ArchitectureEffects, GraphPost } from '../src/daemon/architecture-step.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import type { Principal } from '../src/model.js';
import { mapEmptyMessage, mapReadErrorDetail, mapRetryLabel } from '../web/pages/map-labels.js';
import { apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5121 AC-3: A knowledge build that fails for one repository shows the reason and the next retry
// on its Map, and every other page and repository works.

const healthyRepo = 'owner/healthy-app';
const brokenRepo = 'owner/broken-app';
const loop: Principal = { id: 'loop', role: 'coordinator' };
const owner: Principal = { id: 'owner', role: 'admin' };
const token = (principal: Principal) => `${principal.id}-${'t'.repeat(32)}`;
const credentials = [loop, owner].map(principal => ({ ...principal, token: token(principal) }));

let url = '';
useTestStore('map-build-failure-isolated', { repository: healthyRepo, principals: [loop, owner], credentials }, ctx => {
  url = ctx.url;
});

const start = Date.parse('2030-05-01T12:00:00Z');
const iso = (at: number) => new Date(at).toISOString();

test('unit:map-build-failure-isolated — a failed knowledge build shows its reason and next retry on its Map while other repositories and pages keep working, and recovers on retry', async () => {
  const healthy = await gitRepo({
    label: 'healthy-app',
    files: {
      'package.json': '{"name":"healthy-app"}\n',
      'src/api/server.ts': 'export const serve = () => true;\n',
      'src/store/db.ts': 'export const query = () => [];\n',
    },
  });
  const broken = await gitRepo({
    label: 'broken-app',
    files: {
      'package.json': '{"name":"broken-app"}\n',
      'src/worker/jobs.ts': 'export const run = () => 1;\n',
    },
  });

  // Create a real work item so we verify other pages (/api/work, /api/status) stay healthy.
  const created = await apiOk(url, token(owner), 'work', {
    body: {
      type: 'chore',
      title: 'Healthy work item',
      why: 'Verify Work stays responsive during a Map build failure.',
      simplest: 'Create one work item and read it back.',
      criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:healthy', 'e2e:fixture'] }],
    },
  });
  assert.ok(created.id, 'work item created');

  const config = loopConfig({ run: { intervalSeconds: 45 } });
  const runFor = async (effects: ArchitectureEffects, at: number, state = loopState(config)) => {
    await runCycle(config, state, loopEffects({ snapshot: async () => ({ work: [], now: iso(at) }), architecture: effects }), () => at);
    return state;
  };

  // 1. Healthy repository builds its knowledge base cleanly.
  const healthyPosts: GraphPost[] = [];
  const healthyEffects: ArchitectureEffects = {
    repo: healthy.root,
    ref: 'refs/heads/main',
    repository: healthyRepo,
    cacheDir: await temporaryDirectory('arch-healthy'),
    postGraph: async body => {
      healthyPosts.push(structuredClone(body));
      await apiOk(url, token(loop), 'architecture/graphs', { body });
    },
    postOverlays: async () => {},
  };
  await runFor(healthyEffects, start);
  assert.equal(healthyPosts.length, 1);
  assert.ok('document' in healthyPosts[0]!, 'healthy repository posted its document');

  // 2. Broken repository fails extraction: the loop reports error + nextRetryAt.
  const brokenPosts: GraphPost[] = [];
  let shouldFail = true;
  const brokenCache = await temporaryDirectory('arch-broken');
  const brokenEffects: ArchitectureEffects = {
    repo: broken.root,
    ref: 'refs/heads/main',
    repository: brokenRepo,
    cacheDir: brokenCache,
    git: repo => {
      if (!shouldFail) {
        return async (args, input) => {
          const { defaultGit } = await import('../src/architecture/extract.js');
          return defaultGit(repo)(args, input);
        };
      }
      return async args => {
        if (args[0] === 'rev-parse') return `${broken.head}\n`;
        throw new Error('git ls-tree: fatal: corrupt tree object');
      };
    },
    postGraph: async body => {
      brokenPosts.push(structuredClone(body));
      await apiOk(url, token(loop), 'architecture/graphs', { body });
    },
    postOverlays: async () => {},
  };
  const brokenState = await runFor(brokenEffects, start);
  assert.equal(brokenState.stepFailures.architecture?.count, 1, 'loop records the step failure for retry');
  assert.equal(brokenPosts.length, 1);
  assert.ok('error' in brokenPosts[0]!, 'broken repository posted its failure');
  const expectedRetry = iso(start + 45_000);
  assert.equal((brokenPosts[0] as { nextRetryAt?: string }).nextRetryAt, expectedRetry, 'posted error carries the next retry time');

  // 3. Broken repository's Map reports the failure reason and next retry.
  const brokenMap = await apiOk(url, token(owner), `architecture?repository=${brokenRepo}`);
  assert.equal(brokenMap.knowledge, null);
  assert.match(brokenMap.readError ?? '', /corrupt tree object/);
  assert.equal(brokenMap.nextRetryAt, expectedRetry);
  assert.match(mapEmptyMessage(brokenMap), /could not read/i);
  assert.match(mapReadErrorDetail(brokenMap) ?? '', /corrupt tree object/);
  const retryText = mapRetryLabel(brokenMap.nextRetryAt, start);
  assert.match(retryText, /next retry/i);
  assert.match(retryText, /45s|12:00:45/);

  // 4. Isolation: healthy repository's Map and other pages (/api/work, /api/status) still work normally.
  const healthyMap = await apiOk(url, token(owner), `architecture?repository=${healthyRepo}`);
  assert.equal(healthyMap.readError, null);
  assert.equal(healthyMap.nextRetryAt, null);
  assert.deepEqual(healthyMap.knowledge, knowledgeAt((healthyPosts[0] as { document: any }).document, [], []));

  const workList = await apiOk(url, token(owner), 'work');
  assert.ok(Array.isArray(workList) && workList.some((item: { id: string }) => item.id === created.id), 'Work page API still lists work items');
  const status = await apiOk(url, token(owner), 'status');
  assert.equal(status.repository, healthyRepo, 'Status API still answers normally');

  // 5. Recovery: when the fault clears, the next loop retry builds the Map and clears the error + nextRetryAt.
  shouldFail = false;
  await runFor(brokenEffects, start + 45_000, brokenState);
  assert.equal(brokenState.stepFailures.architecture, undefined, 'step failure clears after retry succeeds');
  const recoveredMap = await apiOk(url, token(owner), `architecture?repository=${brokenRepo}`);
  assert.equal(recoveredMap.readError, null);
  assert.equal(recoveredMap.nextRetryAt, null);
  assert.equal(recoveredMap.shown, broken.head);
  assert.ok(recoveredMap.knowledge.components.some((c: { name: string }) => c.name === 'src/worker'));

  // 6. Refresh failure after a graph already exists: Map keeps showing the last good knowledge AND reports reason + next retry.
  mkdirSync(dirname(join(broken.root, 'src/worker/extra.ts')), { recursive: true });
  writeFileSync(join(broken.root, 'src/worker/extra.ts'), 'export const extra = 2;\n');
  broken.git('add', '-A');
  broken.git('commit', '-qm', 'add extra worker module');
  const newHead = broken.git('rev-parse', 'HEAD');
  shouldFail = true;
  brokenEffects.git = () => async args => {
    if (args[0] === 'rev-parse') return `${newHead}\n`;
    throw new Error('git diff: fatal: missing blob');
  };
  await runFor(brokenEffects, start + 90_000, brokenState);
  const refreshFailed = await apiOk(url, token(owner), `architecture?repository=${brokenRepo}`);
  assert.equal(refreshFailed.shown, broken.head, 'last good revision is still shown');
  assert.ok(refreshFailed.knowledge, 'last good knowledge base is preserved');
  assert.match(refreshFailed.readError ?? '', /missing blob/, 'refresh failure reason is surfaced');
  assert.equal(refreshFailed.nextRetryAt, iso(start + 135_000), 'refresh failure next retry is surfaced');
});
