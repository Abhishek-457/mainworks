// GY-5388: when release is delayed, the Overview banner names what the release check is doing or what fails —
// reverting an item for a check, bisecting a check, a check failing on main, a hold's reason, or a wait for test
// slots — never the bare 'Release delayed' with a generic fix line. Read through /api/status and the Home page.
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Principal } from '../src/model.js';
import { bootstrapGate, gateRecordPath, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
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
const token = `overview-release-cause-${'x'.repeat(32)}`;
let url = '';
useTestStore('overview-release-delayed-names-cause', { credentials: [{ ...operator, token }] }, ctx => { url = ctx.url; });

const banner = (html: string) => /data-overview-alert[^>]*><span>([^<]*)<\/span>/.exec(html)?.[1] ?? null;

test('unit:overview-release-delayed-names-cause — the release-delay banner names the revert, bisect, failing check, hold or slot wait, never bare Release delayed', async () => {
  const base = await temporaryDirectory('overview-release-delayed-names-cause');
  const { root } = await gitRepo({ root: await temporaryDirectory('checkout', base) });
  const startedAt = new Date(Date.now() - 47 * minute).toISOString();
  const gate = { ...bootstrapGate(repository, a), verified: b, verifiedAt: startedAt };
  const restore = pointRepositoryRoot(root);
  const read = async (record: GateRecord) => {
    await writeGateRecord(gateRecordPath(root), record);
    const status = await apiOk(url, token, 'status');
    const html = renderToStaticMarkup(createElement(HomePage, dashboard({ work: [], status, observedAt: Date.now(), board: null })));
    return { title: status.bottleneck.title as string, next: status.bottleneck.next as string, banner: banner(html) ?? '' };
  };
  const failed = { [`${c} e2e:smoke test:a`]: ['e2e:smoke'] };
  try {
    const reverting = await read({ ...gate, inFlight: { tip: c, startedAt, results: failed, step: 'reverting GY-41 for e2e:smoke: pushing the revert' } });
    assert.equal(reverting.title, 'Release delayed: reverting GY-41 for e2e:smoke');
    assert.match(reverting.banner, /^Release delayed: reverting GY-41 for e2e:smoke · 4[78]m$/);
    assert.equal(reverting.next, 'e2e:smoke fails on main; the release check reverts GY-41 so finished work can go live');

    const added = await read({ ...gate, inFlight: { tip: c, startedAt, results: failed, step: 'reverting GY-41, which added e2e:smoke' } });
    assert.equal(added.title, 'Release delayed: reverting GY-41 for e2e:smoke');

    const bisecting = await read({ ...gate, inFlight: { tip: c, startedAt, results: failed, step: "bisecting e2e:smoke over the batch's prefixes" } });
    assert.equal(bisecting.title, 'Release delayed: bisecting e2e:smoke');
    assert.equal(bisecting.next, 'e2e:smoke fails on main; the release check is finding the merge that broke it');

    const failing = await read({ ...gate, inFlight: { tip: c, startedAt, waitedMs: 43 * minute, results: { ...failed, [`${b} test:a`]: ['test:a'] }, step: 're-running e2e:smoke' } });
    assert.equal(failing.title, 'Release delayed: e2e:smoke, test:a failing on main');
    assert.equal(failing.next, 'Fix e2e:smoke, test:a on main so finished work can go live');

    const held = await read({ ...gate, inFlight: null, held: { tip: c, reason: 'e2e:smoke failed on newest main and no batch merge caused it', at: startedAt } });
    assert.equal(held.title, 'Release delayed: release check held');
    assert.equal(held.next, 'e2e:smoke failed on newest main and no batch merge caused it');

    const slots = await read({ ...gate, inFlight: { tip: c, startedAt, waitedMs: 43 * minute, step: `running 3 check(s) on ${c.slice(0, 12)}` } });
    assert.equal(slots.title, 'Release delayed: waiting on test slots');
    assert.equal(slots.next, 'Release check waits for test slots: 43 min of 47; builder checks hold them');

    const running = await read({ ...gate, inFlight: { tip: c, startedAt, waitedMs: 5 * minute, step: `running 3 check(s) on ${c.slice(0, 12)}` } });
    assert.equal(running.title, 'Release delayed: release check still running');
    assert.equal(running.next, 'The release check is still running; finished work goes live once it passes');

    for (const read of [reverting, added, bisecting, failing, held, slots, running]) {
      assert.notEqual(read.title, 'Release delayed');
      assert.doesNotMatch(read.next, /Fix the release check on main/);
    }
  } finally { restore(); }
});
