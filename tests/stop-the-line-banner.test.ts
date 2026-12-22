// GY-5632 AC-2: while approved heads wait for a red main, lead status and the Overview banner show one line
// 'Merges paused: main red (CASE); N approved heads wait', naming the failing case and the count; the line
// disappears once main verifies. Read through /api/status, the Home page and lead status over the real server.
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Principal } from '../src/model.js';
import { bootstrapGate, gateRecordPath, writeGateRecord, type GateRecord } from '../src/batch-gate.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import type { Engine } from '../src/engine.js';
import HomePage from '../web/pages/home.js';
import { apiOk } from './helpers/api.js';
import { dashboard } from './helpers/dashboard-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import { test } from './helpers/loop-state.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';

const repository = 'owner/project', a = 'a'.repeat(40);
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'worker-1', role: 'worker', runtime: 'claude' };
const token = `stop-the-line-banner-${'x'.repeat(32)}`;
let url = '', engine: Engine;
useTestStore('stop-the-line-banner', { repository, principals: [operator, worker], credentials: [{ ...operator, token }] }, ctx => { url = ctx.url; engine = ctx.engine; });

const banner = (html: string) => /data-overview-alert[^>]*><span>([^<]*)<\/span>/.exec(html)?.[1] ?? null;

test('unit:stop-the-line-banner — lead status and the Overview banner show one line naming main\'s failing case and the approved heads waiting, gone once main verifies', async () => {
  const base = await temporaryDirectory('stop-the-line-banner');
  const { root, head } = await gitRepo({ root: await temporaryDirectory('checkout', base) });
  const { config } = await loopConfigWithToken('stop-the-line-banner-credentials', { url, repository, hostId: 'coord-a', masterAgentName: 'mainworks-master-stop-the-line' });
  // Three approved heads: the priority-0 one lands on a red main, so two wait.
  for (const [name, priority] of [['zero', 0], ['one', 1], ['two', 2]] as const) {
    const item = await lifecycle(engine, operator, { type: 'bug', priority, title: `Change ${name}`, criteria: [{ id: 'AC-1', text: `${name} works`, proofs: [`e2e:case-${name}`] }] }, { claim: worker, submit: {} });
    const sha = `${priority}`.repeat(40);
    await engine.observe(item.id, item.revision, itemObservation(item, sha, head, { source: 'control-plane', files: [`src/${name}.ts`],
      reviews: [{ id: 1, reviewer: 'reviewer-1', state: 'APPROVED', sha, baseSha: head, submittedAt: new Date().toISOString() }] }));
  }
  const restore = pointRepositoryRoot(root);
  const masterApi = (path: string, _token?: string, _timeout?: number, headers?: Record<string, string>) => apiOk(url, token, path, headers ? { headers } : {});
  const read = async (lastOutcome: GateRecord['lastOutcome']) => {
    await writeGateRecord(gateRecordPath(root), { ...bootstrapGate(repository, a), lastOutcome });
    const status = await apiOk(url, token, 'status');
    const html = renderToStaticMarkup(createElement(HomePage, dashboard({ work: [], status, observedAt: Date.now(), board: null })));
    const lead = await masterStatusReport(root, config, masterApi, async () => '') as { attention: { text: string }[] };
    return { status, banner: banner(html) ?? '', lead: lead.attention.filter(entry => entry.text.startsWith('Merges paused')).map(entry => entry.text) };
  };
  const line = 'Merges paused: main red (smoke); 2 approved heads wait';
  try {
    const red = await read({ tip: a, outcome: 'reverted', reason: 'reverted GY-9 for failing e2e:smoke', finishedAt: new Date().toISOString(), cases: { smoke: 'fail', other: 'pass' } });
    assert.equal(red.status.mergesPaused?.line, line);
    assert.equal(red.status.bottleneck.title, line);
    assert.match(red.banner, new RegExp(`^${line.replace(/[()]/g, '\\$&')}( · \\S+)?$`), 'the Overview banner shows the one line');
    assert.deepEqual(red.lead, [line], 'lead status shows the one line once');

    const held = await read({ tip: a, outcome: 'held', reason: 'e2e:smoke failed on newest main and no batch merge caused it', finishedAt: new Date().toISOString() });
    assert.equal(held.status.bottleneck.title, 'Merges paused: main red (release check held); 2 approved heads wait');

    const green = await read({ tip: a, outcome: 'verified', reason: null, finishedAt: new Date().toISOString(), cases: { smoke: 'pass' } });
    assert.equal(green.status.mergesPaused, null);
    assert.doesNotMatch(green.banner, /Merges paused/, 'the line disappears once main verifies');
    assert.deepEqual(green.lead, []);
  } finally { restore(); }
});
