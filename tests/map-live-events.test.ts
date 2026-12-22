import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTestStore } from './helpers/test-store.js';
import { gitRepo } from './helpers/git-repo.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { gatePortsFixture } from './helpers/gate-world.js';
import { bootstrapGate, runGate, type GateRecord } from '../src/batch-gate.js';
import { deliveryStatus } from '../src/model/delivery-status.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { gateAlarm, mergeArrival, type MergeTrain } from '../web/pages/map-live.js';
import { LiveLayer } from '../web/pages/map-parts.js';

// GY-5119 AC-2: a merge recorded while the Map is open plays the train to the Production depot and a
// banner naming the item on the next refresh of the Work snapshot; while the batch gate reports main
// red the storm and the gate alarm show, and they clear once the gate verifies main again. Merges are
// recorded through the merge writer's ledger and the gate's verdicts come from real gate runs on a git
// repository; the layer the Map draws over either view is rendered from what each refresh gives.

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const builder: Principal = { id: 'builder-ada', role: 'worker', displayName: 'Ada' };
let engine: Engine;
useTestStore('map-live-events', { repository: 'owner/project' }, ctx => { engine = ctx.engine; });

const layer = (train: MergeTrain | null, alarm: string | null) => renderToStaticMarkup(createElement(LiveLayer, { train, alarm, night: false, motion: true, insetRight: 0 }));
const merge = async (title: string, sha: string) => {
  const item = await lifecycle(engine, operator, { type: 'chore', title, criteria: [{ id: 'AC-1', text: title, proofs: ['e2e:fixture'] }] }, { claim: builder, submit: {} });
  const head = sha.replace(/^./, 'a'), base = 'b'.repeat(40);
  const observed = await engine.observe(item.id, item.revision, itemObservation(item, head, base, { reviews: [{ reviewer: 'reviewer', sha: head, state: 'APPROVED' }], files: [] }));
  return deliverThroughLedger(engine, observed.id, sha);
};
const snapshot = async (): Promise<Work[]> => engine.store.fleet();

test('unit:map-live-events — a merge recorded while the Map is open plays the train to the depot with a banner naming it on the next refresh', async () => {
  const before = await merge('Merged before the Map opened', '1'.repeat(40));
  // The Map opens: what had merged already plays nothing.
  const opened = mergeArrival(null, await snapshot());
  assert.equal(opened.train, null);
  assert.ok(opened.seen.has(before.key));
  assert.doesNotMatch(layer(opened.train, null), /data-map-train=|data-map-banner=/);
  assert.match(layer(opened.train, null), /data-map-depot="true">Production</, 'the railway ends at the Production depot');

  // A merge is recorded while it is open: the next refresh plays the train and names the item.
  const shipped = await merge('Teach the merge writer to retry pushes', '2'.repeat(40));
  assert.equal(shipped.stage, 'done');
  const refreshed = mergeArrival(opened.seen, await snapshot());
  assert.deepEqual(refreshed.train, { key: shipped.key, title: shipped.title, mergedAt: shipped.delivery!.mergedAt });
  const html = layer(refreshed.train, null);
  assert.match(html, new RegExp(`data-map-banner="${shipped.key}"[^>]*>${shipped.key} merged · Teach the merge writer to retry pushes<`));
  assert.match(html, new RegExp(`data-map-train="${shipped.key}"[^>]*></span><span class="map-depot"`), 'the train runs on the rail to the depot');

  // A refresh with nothing new merged plays no second train.
  assert.equal(mergeArrival(refreshed.seen, await snapshot()).train, null);
});

test('unit:map-live-events — while the batch gate reports main red the storm and the gate alarm show, and they clear when main is verified again', async () => {
  const repo = await gitRepo({ label: 'map-live-gate', files: { 'check.mjs': 'process.exit(0);\n' } });
  const commit = (message: string) => { repo.git('commit', '-q', '--allow-empty', '-m', message); return repo.git('rev-parse', 'HEAD'); };
  const record: GateRecord = bootstrapGate('owner/project', repo.head);
  const gate = (fail: string | null) => runGate(gatePortsFixture({
    fetch: async () => repo.git('rev-parse', 'HEAD'),
    landings: async (from, to) => repo.git('rev-list', '--reverse', '--first-parent', `${from}..${to}`).split('\n').filter(Boolean)
      .map(sha => ({ sha, before: repo.git('rev-parse', `${sha}^`), subject: repo.git('log', '-1', '--format=%s', sha), item: null })),
    files: async () => ['check.mjs'], catalog: async () => ['test:check.mjs'], core: async () => ['test:check.mjs'],
    run: async (at, checks) => fail && at === fail ? [...checks] : [],
    revert: async landing => ({ revertSha: commit(`Revert "${repo.git('log', '-1', '--format=%s', landing.sha)}"\n\nThis reverts commit ${landing.sha}.`) }),
  }), record);
  const check = () => deliveryStatus({ main: repo.git('rev-parse', 'HEAD'), pending: 0 } as never, null, record).check;

  // Main verified: no storm, no alarm.
  assert.equal(check().red, false);
  assert.equal(gateAlarm(check()), null);
  assert.doesNotMatch(layer(null, gateAlarm(check())), /data-map-storm|data-map-gate-alarm/);

  // A commit on main breaks the release check: no merge on it is an item's to revert, so the gate holds main red.
  const culprit = commit('Break the release check');
  assert.equal((await gate(culprit)).outcome, 'held');
  assert.equal(check().red, true);
  const alarm = gateAlarm(check());
  assert.ok(alarm?.startsWith('Main is red: '), alarm ?? 'no alarm');
  const red = layer(null, alarm);
  assert.match(red, /data-map-storm="true"/);
  assert.match(red, /data-map-gate-alarm="true"[^>]*>Main is red: /);

  // The gate runs again on main and verifies it: the storm and the alarm clear.
  commit('Merge GY-9002: a passing change');
  assert.equal((await gate(null)).outcome, 'verified');
  assert.equal(check().red, false);
  assert.equal(gateAlarm(check()), null);
  assert.doesNotMatch(layer(null, gateAlarm(check())), /data-map-storm|data-map-gate-alarm/);
});
