import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Principal, Work } from '../src/model.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import HomePage from '../web/pages/home.js';
import { apiOk } from './helpers/api.js';
import { dashboard } from './helpers/dashboard-fixture.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5123: on 12-06 the Overview showed 'Work blocked · 6h 40m' for hours over GY-5025, held behind
// GY-5075 but still carrying a stale blocker; the Lead's wakes never named it. The bottleneck is now
// computed once on the server: /api/status serves it to the banner, and the loop wakes the Lead with
// it once it has stood 30 minutes. A hold that waits on another item clears the item's blocker.

const minute = 60_000;
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'builder-1', role: 'worker' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `bottleneck-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(entry => entry.id === principal.id)!.token;
let url = '';
useTestStore('bottleneck-banner-wakes-lead', { leaseSeconds: 300, repository: 'owner/bottleneck', credentials }, ctx => { url = ctx.url; });

const call = (as: Principal, path: string, body?: unknown, headers: Record<string, string> = {}) => apiOk(url, token(as), path, { method: body === undefined ? 'GET' : 'POST', body, headers });
const visibleText = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const banner = (html: string) => /data-overview-alert[^>]*>(.*?)<\/button>/s.exec(html)?.[1] ?? null;

test('unit:bottleneck-banner-wakes-lead — a blocked item past 30 minutes shows the same bottleneck on the Overview as the Lead is woken with; holding it behind another item clears it', async () => {
  const criteria = [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }];
  const file = async (title: string) => {
    const item = await call(operator, 'work', { type: 'chore', title, why: 'The export fails', simplest: 'Fix the export', criteria, policy: { checks: ['test'], review: true } }) as Work;
    return call(operator, `work/${item.id}/ready`, { expectedRevision: item.revision, reason: 'Ready to build' }) as Promise<Work>;
  };
  const fix = await file('Fix the shared export helper');
  let item = await file('Export the monthly report');
  item = await call(worker, `work/${item.id}/claim`, {});
  item = await call(worker, `work/${item.id}/blocked`, { epoch: item.epoch, reason: 'The export helper throws on empty months' });
  assert.ok(item.blocker && item.blockedAt, 'the worker\'s blocker is recorded');
  const blockedAt = Date.parse(item.blockedAt!);

  // The loop as production wires it: its snapshot and its flow read (not-moving plus /api/status's bottleneck) from the control plane.
  const directory = await temporaryDirectory('bottleneck-banner-wakes-lead');
  const config = loopConfig({ credentialFile: join(directory, 'coordinator.token'), cliPath: '/bin/mainworks', hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } });
  const state = emptyDaemonState(config), wakes: string[] = [];
  let now = blockedAt;
  const effects = loopEffects({
    snapshot: async () => ({ work: (await call(coordinator, 'work-snapshot', undefined, { [coordinationViewHeader]: 'coordination' })).work as Work[], now: new Date(now).toISOString() }),
    flow: async () => ({ ...await call(coordinator, 'not-moving'), bottleneck: (await call(coordinator, 'status')).bottleneck ?? null }),
    herdr: () => ({ agents: [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }], available: true }),
    dispatch: async () => { throw new Error('no worker launches in this test'); },
    masterSession: { wake: async (_target, text) => { wakes.push(text); }, launch: async () => { assert.fail('the master is already visible'); } },
  });
  const bottleneckWakes = () => wakes.filter(text => text.includes('The Overview shows'));
  const overview = async () => {
    const status = await call(operator, 'status');
    const work = (await call(operator, 'work-snapshot', undefined, { [coordinationViewHeader]: 'dashboard' })).work as Work[];
    return { status, html: renderToStaticMarkup(createElement(HomePage, dashboard({ work, status, observedAt: now, board: null }))) };
  };

  // Ten minutes in: the banner stands, the Lead is not woken for the bottleneck yet.
  now = blockedAt + 10 * minute;
  await runCycle(config, state, effects, () => now);
  const early = await overview();
  assert.equal(early.status.bottleneck?.title, 'Work blocked');
  assert.equal(early.status.bottleneck?.item?.key, item.key);
  assert.match(visibleText(banner(early.html) ?? ''), /^Work blocked · 10m Lead · 1 affected ›$/);
  assert.equal(bottleneckWakes().length, 0, 'no bottleneck wake before 30 minutes');

  // Thirty-one minutes in: the Lead's wake names the banner's line, the item, its age and the next action.
  now = blockedAt + 31 * minute;
  await runCycle(config, state, effects, () => now);
  const late = await overview();
  const line = visibleText(banner(late.html) ?? '').replace(/ Lead · 1 affected ›$/, '');
  assert.equal(line, 'Work blocked · 31m');
  assert.equal(bottleneckWakes().length, 1, wakes.join('\n---\n'));
  const wake = bottleneckWakes()[0]!;
  assert.ok(wake.includes(`The Overview shows "${line}" for ${item.key} (Export the monthly report), 1 affected.`), wake);
  const next = late.status.bottleneck.next as string;
  assert.ok(wake.includes(`Next action: ${next}.`), wake);
  assert.match(next, new RegExp(`Clear the blocker on ${item.key}, or hold it until the item it waits for merges`));

  // Further cycles while it stands do not wake again within the hour.
  now = blockedAt + 40 * minute;
  await runCycle(config, state, effects, () => now);
  assert.equal(bottleneckWakes().length, 1);

  // AC-2: the Lead holds the blocked item until the fix merges. The hold clears its blocker and the banner is gone.
  const held = await call(operator, `work/${item.id}/hold`, { reason: `Waits for ${fix.key} to merge`, until: { kind: 'item', key: fix.key } }) as Work;
  assert.equal(held.hold, true);
  assert.deepEqual(held.holdUntil, { kind: 'item', key: fix.key });
  assert.equal(held.blocker, null, 'holding it behind another item clears its blocker');
  assert.equal(held.blockedAt, null);
  now = blockedAt + 120 * minute;
  const cleared = await overview();
  assert.equal(cleared.status.bottleneck, null, JSON.stringify(cleared.status.bottleneck));
  assert.equal(banner(cleared.html), null, 'no Work blocked banner for an item held behind another');
  await runCycle(config, state, effects, () => now);
  assert.equal(bottleneckWakes().length, 1, 'no further bottleneck wake once it is held');
});
