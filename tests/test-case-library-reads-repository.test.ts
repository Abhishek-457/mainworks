import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { patchEnv } from './helpers/env.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { parseCase, scenarioDefinition } from '../src/e2e/case.js';
import type { Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';

const token = `operator-${'d'.repeat(32)}`;
const repository = 'owner/factory';
let store: Store, engine: Engine, url: string, restoreEnv: (() => void) | undefined;

const alpha = { id: 'alpha', title: 'Alpha works', target: 'any', tags: ['core'], steps: [{ kind: 'command', run: 'echo alpha' }] };
const beta = { id: 'beta', title: 'Beta answers', target: 'uat', tags: ['api'], steps: [{ kind: 'http', method: 'GET', path: '/healthz', status: 200, expect: [] }] };
const files = (alphaRun: string) => ({
  'e2e/cases/alpha.json': JSON.stringify({ ...alpha, steps: [{ kind: 'command', run: alphaRun }] }),
  'e2e/cases/beta.json': JSON.stringify(beta),
  'e2e/cases/beta.d/more.json': JSON.stringify([{ kind: 'command', run: 'echo more' }]),
  'e2e/cases/broken.json': '{ not json',
});
let checkout: Awaited<ReturnType<typeof gitRepo>>;

useTestStore('test-case-library-reads-repository', { repository, credentials: [{ id: 'operator', role: 'admin', token }] }, async ctx => {
  ({ store, engine, url } = ctx);
  checkout = await gitRepo({ label: 'library-checkout', files: files('echo alpha'), message: 'cases' });
  checkout.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  engine.gitRunner = gitRunnerFor(checkout.root);
  restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: checkout.root });
});
after(() => restoreEnv?.());

const rows = async () => Number((await store.pool.query('SELECT count(*) FROM scenarios')).rows[0].count);

test('unit:test-case-library-reads-repository — the library lists every case file on main with no registration step, and a changed file shows without a new revision', async () => {
  // One case registered exactly as its file defines it, and one defined by hand only here.
  const registered = scenarioDefinition({ file: 'e2e/cases/alpha.json', definition: parseCase('e2e/cases/alpha.json', files('echo alpha')['e2e/cases/alpha.json']) });
  await apiOk(url, token, 'scenarios', { method: 'POST', body: { ...registered, expectedRevision: 0 } });
  await apiOk(url, token, 'scenarios', { method: 'POST', body: { id: 'by-hand', title: 'By hand', purpose: 'Defined here', steps: ['click'], expected: ['done'], environment: 'staging', runner: 'Playwright', testPath: 'tests/hand.spec.ts', expectedRevision: 0 } });
  const before = await rows();

  const library = await apiOk(url, token, 'scenarios/library') as any;
  assert.equal(library.commit, checkout.git('rev-parse', 'HEAD'));
  assert.deepEqual(library.cases.map((entry: any) => [entry.id, entry.source, entry.revision]), [['alpha', 'repository', 1], ['beta', 'repository', null], ['by-hand', 'registry', 1]]);
  const listedBeta = library.cases.find((entry: any) => entry.id === 'beta');
  assert.equal(listedBeta.steps.length, 2, 'a case lists its <case>.d/ steps too');
  assert.deepEqual(listedBeta.runs, { count: 0, latest: null, flaky: false, flakyReason: null });
  assert.deepEqual(library.invalid.map((entry: any) => entry.file), ['e2e/cases/broken.json'], 'a malformed file is named, not hidden');
  assert.equal(await rows(), before, 'reading the library registers nothing');

  // Main moves on with alpha edited: the library shows the new definition, unregistered, and still writes no revision.
  await writeFile(join(checkout.root, 'e2e/cases/alpha.json'), files('echo alpha v2')['e2e/cases/alpha.json']);
  checkout.git('commit', '-qam', 'edit alpha'); checkout.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const moved = await apiOk(url, token, 'scenarios/library') as any;
  const edited = moved.cases.find((entry: any) => entry.id === 'alpha');
  assert.equal(moved.commit, checkout.git('rev-parse', 'HEAD'));
  assert.match(edited.steps[0], /echo alpha v2/);
  assert.equal(edited.revision, null, 'no registered revision is this definition yet');
  assert.deepEqual(edited.revisions.map((entry: any) => entry.revision), [1], 'the earlier revision stays as history');
  assert.equal(await rows(), before);
});
