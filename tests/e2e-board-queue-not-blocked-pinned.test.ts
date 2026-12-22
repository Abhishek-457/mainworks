import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildBoard } from '../src/model/board.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { Store } from '../src/store.js';
import WorkPage from '../web/pages/work.js';
import WorkDetails from '../web/pages/work-details.js';
import { dashboard as baseDashboard } from './helpers/dashboard-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { databaseUrl } from './helpers/postgres.js';
import { withEnv } from './helpers/env.js';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-3968: the daily catalog failed e2e:board-queue-not-blocked at its browser step on a test machine.
// A remote catalog shard runs scripts/e2e-shard.mjs over a fresh clone of the commit, and never built
// it, so the e2e serve had no dist/ and the dashboard answered 500 while /api/board still answered.
// A trial builds before its cases; the shard now runs the same build first.

const repo = fileURLToPath(new URL('..', import.meta.url));
const plainText = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('unit:e2e-board-queue-not-blocked-pinned — a catalog shard builds the commit before its cases run, as a trial does, so a served dashboard exists', { timeout: 120_000 }, async () => {
  const { root } = await gitRepo({ label: 'e2e-shard-builds', message: 'fixture', files: {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { build: `node -e "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.html','built')"` } }),
    'mainworks.json': JSON.stringify({ delivery: { mode: 'local', applications: [{ id: 'site', kind: 'static', directory: 'site' }], cases: { 'needs-build': 'site' } } }),
    'site/index.html': '<h1>fixture</h1>\n',
    'e2e/cases/needs-build.json': JSON.stringify({ id: 'needs-build', title: 'The case reads the built dashboard', tags: ['api'], target: 'any', required: false,
      steps: [{ kind: 'command', name: 'the build ran', run: 'test -f dist/index.html', timeoutSeconds: 30 }] }),
  } });
  await writeFile(join(root, 'list'), 'e2e/cases/needs-build.json\n');
  try {
    execFileSync(process.execPath, ['--import', join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs'), join(repo, 'scripts', 'e2e-shard.mjs'), 'list', 'records', '60000'], { cwd: root, stdio: 'pipe' });
  } catch { /* the records say which case failed */ }
  const records = (await readFile(join(root, 'records'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(entry => [entry.proof, entry.executed, entry.failed, entry.failingStep ?? null]), [['e2e:needs-build', 1, 0, null]],
    `the shard built the commit before its case: ${JSON.stringify(records)}`);
});

// GY-4998: e2e:board-queue-not-blocked failed after GY-4949 moved the queue sentence off Work rows
// onto the queued item's own task page, and after mergeHeads was deleted in favor of mergeOne.
test('unit:e2e-board-queue-not-blocked-pinned — seed script populates the merge queue and browser steps match Work and task details', { timeout: 60_000 }, async () => {
  const url = await databaseUrl('e2e-board-queue-not-blocked', { migrated: true });
  const dir = await temporaryDirectory('e2e-board-queue-not-blocked');
  const store = new Store(url);
  try {
    await store.init();
    await mkdir(join(dir, '.mainworks'), { recursive: true });
    await writeFile(join(dir, '.mainworks', 'e2e-serve-4391.json'), JSON.stringify({ databaseUrl: url }));
    execFileSync(process.execPath, ['--import', join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs'), join(repo, 'scripts', 'e2e-seed-merge-queue.mjs')], {
      cwd: dir,
      env: { ...process.env, TARGET_URL: 'http://127.0.0.1:4391' },
      stdio: 'pipe',
    });

    const work = await store.list();
    const now = Date.now();
    const board = buildBoard(work, now);
    const queued1 = board.groups.moving.find(entry => entry.key === 'GY-QUEUED-1');
    assert.deepEqual({ position: queued1?.queue?.position, ahead: queued1?.queue?.ahead, step: queued1?.queue?.step }, { position: 1, ahead: 'GY-QFLIGHT', step: 'tests' });
    assert.equal(board.groups.moving.find(entry => entry.key === 'GY-QUEUED-2')?.queue?.position, 2);
    assert.ok(board.groups.blocked.some(entry => entry.key === 'GY-QBLOCKED'));

    const dashboard = baseDashboard({
      token: 'test', work, board, status: null, lastUpdated: null, observedAt: now, api: async () => ({}),
    });
    const workText = plainText(renderToStaticMarkup(createElement(WorkPage, dashboard)));
    const queuedItem = work.find(item => item.key === 'GY-QUEUED-1')!;
    const detailsText = plainText(renderToStaticMarkup(createElement(WorkDetails, { ...dashboard, item: queuedItem })));

    assert.ok(workText.includes('Queued for testing'), `Work page must show Queued for testing: ${workText}`);
    assert.ok(!workText.includes('behind GY-QFLIGHT (tests)'), 'Work page rows stay short without the queue sentence');
    assert.ok(detailsText.includes('behind GY-QFLIGHT (tests)'), `Task page must name the queue place: ${detailsText}`);

    const definition = JSON.parse(await readFile(join(repo, 'e2e', 'cases', 'board-queue-not-blocked.json'), 'utf8')) as {
      steps: Array<{ kind: string; name?: string; action?: string; path?: string; text?: string }>;
    };
    let page: 'none' | 'work' | 'details' = 'none';
    let sawQueueSentence = false;
    for (const step of definition.steps) {
      if (step.kind !== 'browser') continue;
      if (step.action === 'open') {
        if (step.path === '/#work') page = 'work';
        else if (step.path === '/#GY-QUEUED-1') page = 'details';
        else assert.fail(`unexpected browser open path: ${step.path}`);
      } else if (step.action === 'click') {
        assert.equal(page, 'work', `click step "${step.name ?? step.text}" must run from the Work page`);
        assert.ok(step.text && workText.includes(step.text), `click target "${step.text}" is not on the Work page`);
        if (step.text === queuedItem.title || step.text === queuedItem.key) page = 'details';
      } else if (step.action === 'expectText') {
        const rendered = page === 'work' ? workText : page === 'details' ? detailsText : '';
        assert.ok(step.text && rendered.includes(step.text), `step "${step.name ?? step.text}" expects "${step.text}" on the ${page} page, which does not render it`);
        if (step.text.includes('behind GY-QFLIGHT (tests)')) sawQueueSentence = true;
      }
    }
    assert.ok(sawQueueSentence, 'board-queue-not-blocked must still assert the queued head place behind GY-QFLIGHT (tests)');
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// GY-5821: the post-verify sweep failed e2e:board-queue-not-blocked at its board step with the queued heads
// missing from groups.moving. The case's seed writes the work straight into the serve's database, as every e2e
// seed does, while /api/board answered the fleet read shared within the 5 s status-refresh tick. A reader (or
// startup's measureFlowAtStart / status refresh) that had taken the fleet just before the seed kept its empty
// fleet for the rest of the tick, so the seed was invisible. This takes the real entrypoint — the HTTP server
// with the refresher on — primes that read, tests reuse while unchanged, a single-row direct insert, the real
// scripts/e2e-seed-merge-queue.mjs seed, an in-place SQL update, a direct delete, and transient version-read failure.
test('unit:e2e-board-queue-not-blocked-pinned — the board sees direct database writes, updates and deletes at once while reusing unchanged fleet reads', { timeout: 60_000 }, async () => {
  await withEnv({ MAINWORKS_STATUS_REFRESH: undefined }, async () => {
    const url = await databaseUrl('e2e-board-queue-not-blocked-fresh', { migrated: true });
    const dir = await temporaryDirectory('e2e-board-queue-not-blocked-fresh');
    const store = new Store(url);
    const token = 'operator-' + 't'.repeat(32);
    let close: (() => Promise<void>) | undefined;
    try {
      await store.init();
      await mkdir(join(dir, '.mainworks'), { recursive: true });
      await writeFile(join(dir, '.mainworks', 'e2e-serve-4391.json'), JSON.stringify({ databaseUrl: url }));
      const serving = await listen(server(new Engine(store), [{ id: 'operator', role: 'admin', token }]));
      close = serving.close;
      const headers = { Authorization: `Bearer ${token}` };
      type BoardReply = { groups: { moving: Array<{ key: string; title: string; queue?: unknown }>; blocked: Array<{ key: string; title: string }>; backlog: Array<{ key: string; title: string }> } };
      const board = async () => (await (await fetch(`${serving.url}/api/board`, { headers })).json()) as BoardReply;

      let fleetReads = 0;
      const realFleet = store.fleet.bind(store);
      store.fleet = ((...args: Parameters<Store['fleet']>) => { fleetReads++; return realFleet(...args); }) as Store['fleet'];

      // Prime the shared fleet read through /api/status (as startup or another tab does), then confirm /api/board reuses it while nothing changed.
      const statusResponse = await fetch(`${serving.url}/api/status`, { headers });
      assert.equal(statusResponse.status, 200);
      assert.equal(fleetReads, 1, 'priming status takes one fleet read');
      assert.equal((await board()).groups.moving.find(entry => entry.key === 'GY-QUEUED-1'), undefined, 'the board starts with no queued head');
      assert.equal(fleetReads, 1, 'an unchanged board read within the tick reuses the shared fleet read');

      // A single-row direct insert on an empty database is visible at once.
      const singleId = '5821a000-0000-4000-8000-000000000001';
      const filed = '2026-01-01T00:00:00.000Z';
      const single = {
        id: singleId, key: 'GY-SINGLE', title: 'Single seeded item', description: 'Direct single-row insert.',
        type: 'chore', priority: 2, dependencies: [], criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }],
        policy: { checks: ['test'], review: true }, policyRevision: 1, revision: 1, stage: 'intake', stageEnteredAt: filed,
        ready: false, epoch: 0, lease: null, workspaces: [], evidence: [], violations: [], blocker: null, reworkRequested: false,
        nextAction: null, createdAt: filed, updatedAt: filed, gates: [],
      };
      await store.pool.query('INSERT INTO work_items(id, document) VALUES($1, $2)', [singleId, JSON.stringify(single)]);
      assert.equal((await board()).groups.backlog.find(entry => entry.key === 'GY-SINGLE')?.title, 'Single seeded item', 'a single direct insert is seen immediately');

      // Running the real merge-queue seed script is visible on /api/board immediately.
      execFileSync(process.execPath, ['--import', join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs'), join(repo, 'scripts', 'e2e-seed-merge-queue.mjs')], {
        cwd: dir,
        env: { ...process.env, TARGET_URL: 'http://127.0.0.1:4391' },
        stdio: 'pipe',
      });
      const afterSeed = await board();
      const queued1 = afterSeed.groups.moving.find(entry => entry.key === 'GY-QUEUED-1');
      assert.deepEqual(queued1?.queue, { position: 1, of: 3, ahead: 'GY-QFLIGHT', step: 'tests' });
      assert.equal((afterSeed.groups.moving.find(entry => entry.key === 'GY-QUEUED-2')?.queue as { position?: number } | undefined)?.position, 2);
      assert.ok(afterSeed.groups.blocked.some(entry => entry.key === 'GY-QBLOCKED'));

      // An in-place direct SQL update (same row count) and a direct delete (inverse action) are both seen immediately.
      await store.pool.query("UPDATE work_items SET document = jsonb_set(document, '{title}', '\"Updated single item\"'::jsonb) WHERE id = $1", [singleId]);
      assert.equal((await board()).groups.backlog.find(entry => entry.key === 'GY-SINGLE')?.title, 'Updated single item', 'an in-place direct update is seen immediately');
      await store.pool.query('DELETE FROM work_items WHERE id = $1', [singleId]);
      assert.equal((await board()).groups.backlog.find(entry => entry.key === 'GY-SINGLE'), undefined, 'a direct delete is seen immediately');

      // A transient failure reading the work version does not poison the shared fleet read for the next caller.
      const realQuery = store.pool.query.bind(store.pool);
      let failOnce = true;
      (store.pool as any).query = (text: any, ...rest: any[]) => {
        if (failOnce && typeof text === 'string' && text.includes('work_index')) { failOnce = false; return Promise.reject(new Error('transient version read error')); }
        return (realQuery as any)(text, ...rest);
      };
      try {
        const failed = await fetch(`${serving.url}/api/board`, { headers });
        assert.equal(failed.status, 500, 'a failed version check surfaces as an error instead of returning a stale board');
      } finally {
        (store.pool as any).query = realQuery;
      }
      const recovered = await board();
      assert.deepEqual(recovered.groups.moving.find(entry => entry.key === 'GY-QUEUED-1')?.queue, { position: 1, of: 3, ahead: 'GY-QFLIGHT', step: 'tests' });
    } finally {
      await close?.();
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
