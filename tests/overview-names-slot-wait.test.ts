// GY-5250: when an in-flight release check spent most of its run waiting for test slots, the Overview's
// release line names that wait and what holds them instead of blaming main. A failing check or hold names itself (GY-5388).
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Principal } from '../src/model.js';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { bottleneckWake } from '../src/model/overview-bottleneck.js';
import HomePage from '../web/pages/home.js';
import { apiOk } from './helpers/api.js';
import { dashboard } from './helpers/dashboard-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { test } from './helpers/loop-state.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40), minute = 60_000, repository = 'owner/project';
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const token = `overview-slot-wait-${'x'.repeat(32)}`;
let url = '';
useTestStore('overview-names-slot-wait', { credentials: [{ ...operator, token }] }, ctx => { url = ctx.url; });


test('integration:overview-names-slot-wait — a release check waiting most of its run for test slots says so on the Overview and Lead wake; a failing, held or non-waiting check names its own cause', async () => {
  const base = await temporaryDirectory('overview-names-slot-wait');
  const { root } = await gitRepo({ root: await temporaryDirectory('checkout', base) });
  const startedAt = new Date(Date.now() - 47 * minute).toISOString();
  const baseGate = { ...bootstrapGate(repository, a), verified: b, verifiedAt: startedAt };
  const restore = pointRepositoryRoot(root);
  const overview = async () => {
    const status = await apiOk(url, token, 'status');
    return { status, html: renderToStaticMarkup(createElement(HomePage, dashboard({ work: [], status, observedAt: Date.now(), board: null }))) };
  };
  const next = async () => (await overview()).status.bottleneck.next;
  const expectedWait = 'Release check waits for test slots: 43 min of 47; builder checks hold them';
  try {
    // 1. In-flight check waiting 43 of 47 min for test slots: Overview and Lead wake name the wait.
    await writeGateRecord(gateRecordPath(root), { ...baseGate, inFlight: { tip: c, startedAt, waitedMs: 43 * minute } });
    const waited = await overview();
    assert.equal(waited.status.bottleneck.title, 'Release delayed: waiting on test slots');
    assert.equal(waited.status.bottleneck.next, expectedWait);
    assert.doesNotMatch(waited.html, /Fix the release check/);
    const wake = bottleneckWake(waited.status.bottleneck, Date.now());
    assert.ok(wake?.includes(`Next action: ${expectedWait}.`), wake ?? 'no wake');

    // 2. Failing check held on main: names the hold's reason.
    await writeGateRecord(gateRecordPath(root), { ...baseGate, inFlight: null, held: { tip: c, reason: 'the batch failed its test check', at: startedAt } });
    assert.equal(await next(), 'the batch failed its test check');

    // 3. In-flight check that already recorded a failing check result (bisecting/retrying): names the failing check.
    await writeGateRecord(gateRecordPath(root), { ...baseGate, inFlight: { tip: c, startedAt, waitedMs: 43 * minute, results: { [`${c} test:a`]: ['test:a'] } } });
    assert.equal(await next(), 'Fix test:a on main so finished work can go live');

    // 4. In-flight check that spent less than half its run waiting: says it is still running.
    await writeGateRecord(gateRecordPath(root), { ...baseGate, inFlight: { tip: c, startedAt, waitedMs: 10 * minute } });
    assert.equal(await next(), 'The release check is still running; finished work goes live once it passes');
  } finally { restore(); }
});
