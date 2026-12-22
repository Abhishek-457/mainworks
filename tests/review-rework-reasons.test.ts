import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTestStore } from './helpers/test-store.js';
import { apiOk, measuredFlow } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { Engine } from '../src/engine.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { flowNumbers, type FlowItem } from '../src/flow-numbers.js';
import { FlowLine } from '../web/pages/work.js';
import type { Principal } from '../src/model.js';

// GY-3839: review and product-review rework (its prefix split on a hyphen, en or em dash, as headless reviewers write it) is grouped by a short label read from the first
// BLOCKING line of each verdict, and the top three labels show beside the rework causes.
const now = Date.parse('2026-11-25T12:00:00Z');
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
const tail = '. The verdict stands against the current head, so the item returns to a worker for the next round.';
const review = (key: string, minutesAgo: number, blocking: string[]) => ({ kind: 'rework', at: at(minutesAgo), binding: `abc${minutesAgo}:verdict:reviewer`,
  reason: `${key}: reviewer requested changes on abc${minutesAgo}: ${blocking.map(line => `BLOCKING: ${line}`).join('\n')}${tail}` });
const product = (key: string, minutesAgo: number, finding: string) => ({ kind: 'rework', at: at(minutesAgo), binding: `def${minutesAgo}:product-verdict:product`,
  reason: `${key}: the product review requested changes on def${minutesAgo}: BLOCKING: ${finding}${tail}` });
const item = (key: string, events: FlowItem['events']): FlowItem => ({ key, title: key, stage: 'build', stageEnteredAt: at(1), mergedAt: null, attempts: [], events });

test('integration:review-rework-reasons — review and product-review rework of the window is grouped by the label of its first BLOCKING line; the top three show in the flow and on Home', () => {
  const items = [
    item('GY-1', [
      review('GY-1', 30, ['tests/retry.test.ts:12 - no test covers the retry path', 'src/x.ts:4 - the page overflows at 390 px']),
      review('GY-1', 60, ['tests/flow.test.ts:40 — AC-2 is not met: master status never shows the label']),
    ]),
    item('GY-2', [
      review('GY-2', 90, ['src/a.ts:3 - missing test for the empty window']),
      product('GY-2', 120, 'Home — the flow table overflows the screen at 390 px'),
      product('GY-2', 150, 'Work page - the button no longer opens the item, a regression from GY-2000'),
    ]),
    item('GY-3', [
      review('GY-3', 200, ['tests/b.test.ts:9 – acceptance criterion AC-1 unmet: the count is never shown']),
      review('GY-3', 210, ['tests/b.test.ts:1 - the bound proof is missing']),
      // A merge trial's failure and an older verdict outside the window are not review reasons.
      { kind: 'rework', at: at(220), reason: "GY-3: the merge writer's trial of candidate abc failed: trial failed: tests/x.test.ts", binding: 'abc:merge-writer-trial-failed' },
      review('GY-3', 400, ['src/c.ts:1 - no test']),
    ]),
  ];
  const flow = flowNumbers(items, 6, now);
  assert.equal(flow.rework.review + flow.rework['product review'], 7);
  assert.deepEqual(flow.reviewReasons, [{ label: 'missing test', count: 3 }, { label: 'criterion unmet', count: 2 }, { label: 'UI defect', count: 1 }]);
  const html = renderToStaticMarkup(createElement(FlowLine, { flow: { '6h': flow, '24h': flow, '7d': flow, attention: null, onboarding: [], asOf: at(0), ageSeconds: 0 } }));
  assert.match(html, /data-review-reasons[^>]*>[^<]*Missing test 3/);
  assert.match(html, /Criterion unmet 2/);
  assert.match(html, /UI defect 1/);
  assert.doesNotMatch(html, /Regression 1/, 'only the top three labels show');
});

// GY-5229: the 8 of 26 review refusals of the 24 h to 2026-12-07T12:10Z that the base labeled 'other', as stored (first lines verbatim).
// Four name a state or input the change does not handle, the Builder miss the complete guide now names.
test('integration:review-rework-reasons — the 24 h of review refusals labeled other each get a concrete label', () => {
  const refusal = (key: string, minutesAgo: number, text: string) => ({ kind: 'rework', at: at(minutesAgo), binding: `abc${minutesAgo}:verdict:review-codex`, reason: `${key}: ${text}${tail}` });
  const cases: [FlowItem['events'][number], string][] = [
    [refusal('GY-5069', 10, 'review-codex requested changes on 1b5ccbee913a: BLOCKING: src/daemon/sessions.ts:101 - The cooled account is passed to the registry as `exclude`, and the registry reports every excluded account as `X already failed to start a session under this dispatch` (src/model/registry-sessions.ts:367). `capacityWaitOnly` (src/fleet.ts:54-60) does not read that reason'), 'unhandled case'],
    [refusal('GY-5075', 20, 'review-claude-1 requested changes on 460e9741f166: BLOCKING: src/merge-writer/local-observation.ts:112 — checksChanged compares an added mainworks.json with {} instead of with the mainworks.json it now overrides; a head adding a mainworks.json without checks/mergeGate/gate/risk sections beside an existing mainworks.json drops those preMerge checks and sensiti'), 'unhandled case'],
    [refusal('GY-5117', 30, 'review-codex requested changes on 23f9523dc060: BLOCKING: web/pages/map-3d.tsx:370 — `botBody` and `botHead` `InstancedMesh` instances are allocated with capacity `Math.max(1, figures.length)` when the scene mounts (typically 1 before `/api/architecture/overlays` resolves), so when 2+ builders are active `drawPeople` writes past the allocated buffer and se\nBLOCKING: web/pages/map-2d.tsx:168 — `const size = \'size\' in thing ? thing.size : thing;` shadows the component\'s viewport `size` state'), 'unhandled case'],
    [refusal('GY-5194', 40, 'review-codex requested changes on cd60046ed79c: BLOCKING: src/fleet.ts:59 - `capacityWaitOnly` filters out every `attendedElsewhere` entry (which includes `quota is exhausted` and `is broken: `) and then requires `usable.length > 0`. When every worker account is skipped because its quota is exhausted until a known reset (with none at its session limit), `u'), 'unhandled case'],
    [refusal('GY-5087', 50, 'review-codex requested changes on 1d9af3052d72: BLOCKING: src/master/herdr.ts:194 — herdrEnvironmentCause\'s /herdr.*not found/i (reached through src/dispatch/host-cause.ts:20) classifies any herdr refusal containing \'not found\' (e.g. \'herdr tab create ... exited 1: {"code":"workspace_not_found","message":"workspace w1V not found"}\', now on one line via for'), 'overbroad match'],
    [refusal('GY-5074', 60, 'the product review requested changes on 575db22fe5c8: Judged head 575db22fe5c896861c340c3f1cf1c03488e0b424.\n\nAC-1 MET.\nBLOCKING: Lead status, the waiting item\'s own line — an item held for machine load is reported as waiting for a worker slot, which is false. The head tags the load wait as roleAtCapacity (src/master/dispatch.ts:284)'), 'false status text'],
    [refusal('GY-5074', 70, 'the product review requested changes on 8aa2b131f816: Head 8aa2b131f816 conflicts with main 33e2925e1ec7 in src/cli/master-status.ts; merge main into the head and resolve them.'), 'merge conflict'],
    [refusal('GY-5170', 80, 'the product review requested changes on 253800672b3b: GY-5170 at head 253800672b3b4997a17c0de4aaecf348ba7f0b3f: REQUEST_CHANGES.\n\nBLOCKING findings\n1. Lead › Conversation, the SRE actions panel with five or more actions, at 1280x800, 1366x768 and 390x844. The collapsed panel needs about 242 px (heading, five 30 px rows, \'Show N more\').'), 'UI defect'],
  ];
  for (const [event, label] of cases) assert.equal(flowNumbers([item('GY-1', [event])], 6, now).reviewReasons[0]?.label, label, event.reason ?? undefined);
  assert.deepEqual(flowNumbers([item('GY-1', cases.map(([event]) => event))], 6, now).reviewReasons[0], { label: 'unhandled case', count: 4 });
});

// The e2e case: a running test install with one changes-requested review; master status shows its reason label.
const admin: Principal = { id: 'operator', role: 'admin' };
const adminToken = `operator-${'t'.repeat(32)}`;
const coordinatorToken = `coordinator-${'c'.repeat(32)}`;
let engine: Engine, url: string;
useTestStore('review-rework-reasons', { repository: 'owner/game', credentials: [{ ...admin, token: adminToken }, { id: 'master', role: 'coordinator', token: coordinatorToken }] }, ctx => {
  ({ engine, url } = ctx);
  engine.operatorAuthorizer = async (_db, _now, actor) => actor;
});

test('e2e:review-rework-reasons — with one changes-requested review, master status shows its reason label beside the rework causes', async () => {
  // GY-5456: the first flow read starts the computation and does not wait for it; this one has its report.
  const masterApi = (path: string) => path === 'flow' ? measuredFlow(url, coordinatorToken) : apiOk(url, coordinatorToken, path, { signal: AbortSignal.timeout(30_000) });
  const master: Principal = { id: 'mainworks-master-game-operator', role: 'operator-agent', scope: { repositories: ['owner/game'], workItems: ['*'] } };
  let work = await engine.execute(master, 'create', null, { reason: 'fixture', title: 'Reviewed change', type: 'chore', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:review-rework-reasons'] }] }, randomUUID());
  work = await engine.execute(master, 'ready', work.id, { reason: 'fixture', expectedRevision: work.revision }, randomUUID());
  await engine.execute(master, 'rework', work.id, { previousWorkerStopped: true, binding: `${'a'.repeat(40)}:verdict:reviewer`,
    reason: `${work.key}: reviewer requested changes on aaaaaaaaaaaa: BLOCKING: tests/retry.test.ts:12 - no test covers the retry path${tail}` }, randomUUID());

  const directory = await temporaryDirectory('review-rework-reasons');
  const config = loopConfig({ url, repository: 'owner/game', credentialFile: join(directory, 'coordinator.token'), cliPath: '/bin/mainworks', hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } });
  const { root } = await gitRepo({ label: 'review-rework-reasons-root' });
  const status = await masterStatusReport(root, config, masterApi, async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
  assert.ok(status.flow, `flow is shown (${status.flowError})`);
  assert.equal(status.flow['6h'].rework.review, 1);
  assert.deepEqual(status.flow['6h'].reviewReasons, [{ label: 'missing test', count: 1 }]);
});
