import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { withDatabase } from './helpers/postgres.js';
import { patchEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Principal } from '../src/model.js';
import { parseCase } from '../src/e2e/case.js';
import { requestedView } from '../src/model/setup-checklist.js';
import { allRouteIds, redirects, resolveViewId } from '../web/pages/index.js';

// GY-4997: e2e:served-app-verified failed at step 12 on 1aaa54bf. Step 11 reopened the dashboard at
// "/", and an address with no hash opens the Map (web/pages/setup.tsx initialView, GY-5120). The
// release line is drawn only on Work (PageHeader's onWork), so "failing fixture-home: step 2" never
// showed. Every page the case opens before it reads the release line must land on Work.
const file = 'e2e/cases/served-app-verified.json';

/** The view the dashboard opens at `path`, as initialView and resolveViewId choose it. */
const landsOn = (path: string) => resolveViewId(requestedView(new URL(path, 'http://dashboard.test').hash, [...allRouteIds, ...Object.keys(redirects)]).view ?? 'map');

test('unit:e2e-served-app-verified-pinned — every page served-app-verified opens before reading the release line lands on Work, where the line is drawn', () => {
  const { steps } = parseCase(file, readFileSync(file, 'utf8'));
  const reads: { open: string; text: string }[] = [];
  let open: string | null = null;
  for (const step of steps) {
    if (step.kind !== 'browser') continue;
    if (step.action === 'open') open = step.path!;
    if (step.action === 'expectText' && /^(Live:|failing )/.test(step.text!)) reads.push({ open: open!, text: step.text! });
  }
  assert.deepEqual(reads.map(read => read.text), ['Live: 12345678 · verified', 'failing fixture-home: step 2'], 'the case reads the verified line, then the failing one');
  for (const read of reads) assert.equal(landsOn(read.open), 'work', `"${read.text}" is read after opening ${read.open}, which must open Work`);
  assert.equal(landsOn('/'), 'map', 'an unhashed address opens the Map, which draws no release line');
});

// GY-5717: e2e:served-app-verified failed on 57f083cb at steps 2, 4 and 10, each reading the record
// before last. /api/status answers from the background refresher (GY-5660), so a serve record the
// pass writes was not in the serving block for up to 10 s. A changed record is read at once.
test('unit:e2e-served-app-verified-pinned — the serving block reads a serve record written, rewritten or cleared just before', { timeout: 60_000 }, async () => {
  const operator: Principal = { id: 'e2e-operator', role: 'admin' }, token = `trial-${randomUUID()}`;
  const { root } = await gitRepo({ label: 'served-app-verified-pinned', files: { 'served.txt': 'served\n' }, message: 'the fixture app' });
  const written = join(root, '.mainworks', 'served.json');
  const record = (verified: boolean) => ({ commit: '1234567890abcdef1234567890abcdef12345678', url: 'http://127.0.0.1:4399', failed: null, reason: null, pid: null, check: { verified, case: verified ? null : 'fixture-home', step: null, reason: null }, at: new Date().toISOString() });
  let close: (() => Promise<void>) | undefined, store: Store | null = null;
  const restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: root, MAINWORKS_STATUS_REFRESH: undefined });
  try {
    store = await withDatabase('served-app-verified-pinned'); await store.init();
    const listening = await listen(server(new Engine(store, 120, ''), [{ ...operator, token }], {})); close = listening.close;
    const url = listening.url;
    const serving = async () => (await apiOk(url, token, 'status')).serving.serve;
    assert.equal(await serving(), null, 'nothing declared: no serve block');
    await mkdir(join(root, '.mainworks'), { recursive: true });
    await writeFile(written, JSON.stringify(record(true)));
    assert.equal((await serving())?.check?.verified, true, 'the record just written is the one reported');
    await writeFile(written, JSON.stringify(record(false)));
    assert.equal((await serving())?.check?.case, 'fixture-home', 'the record just rewritten is the one reported');
    await rm(written);
    assert.equal(await serving(), null, 'the record just cleared is reported gone');
  } finally { restoreEnv(); await close?.(); if (store) await store.close(); }
});
