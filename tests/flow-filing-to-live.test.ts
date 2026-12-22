import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { flowNumbers, flowTarget, flowWindows, namedFlowNumber, type FlowItem, type FlowWindow } from '../src/flow-numbers.js';
import { flowItems } from '../src/server/flow.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loopConfig } from './helpers/loop-fixture.js';

// GY-5032: flow numbers report median and p90 minutes from creation to live and from merge to live
// over items that went live in each window, naming the slowest item with its minutes; items merged
// in the window and not yet live are excluded and counted separately.
const now = Date.parse('2026-12-06T04:00:00Z');
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

const item = (
  key: string,
  title: string,
  { created, merged, deployed, stage = 'done' }: { created: number; merged: number | null; deployed?: number | null; stage?: string },
): FlowItem => ({
  key,
  title,
  stage,
  createdAt: at(created),
  stageEnteredAt: at(merged ?? created),
  mergedAt: merged === null ? null : at(merged),
  ...(deployed !== undefined ? { deployedAt: deployed === null ? null : at(deployed) } : {}),
  attempts: [],
  events: [],
});

const fixture: FlowItem[] = [
  // Went live in 6h window:
  // GY-101: creation->live 20 min, merge->live 5 min
  item('GY-101', 'Quick typo', { created: 50, merged: 35, deployed: 30 }),
  // GY-102: creation->live 80 min, merge->live 40 min (slowest merge->live in 6h)
  item('GY-102', 'Medium fix', { created: 120, merged: 80, deployed: 40 }),
  // GY-103: creation->live 200 min (slowest creation->live in 6h), merge->live 20 min
  item('GY-103', 'Slow fix', { created: 210, merged: 30, deployed: 10 }),
  // Merged in 6h window, not yet live: excluded from spreads, counted in notYetLive (6h, 24h, 7d)
  item('GY-104', 'Pending deploy', { created: 300, merged: 15, deployed: null }),
  // Still open (not merged): excluded from spreads and notYetLive
  item('GY-105', 'In review', { created: 400, merged: null, stage: 'review' }),
  // Went live 10h ago (outside 6h, inside 24h): creation->live 400 min, merge->live 50 min
  item('GY-106', 'Earlier today', { created: 1000, merged: 650, deployed: 600 }),
  // Merged 8h ago, still not live (outside 6h, inside 24h): counted in 24h/7d notYetLive
  item('GY-107', 'Stuck earlier', { created: 520, merged: 480, deployed: null }),
];

test('unit:flow-filing-to-live — computes creation-to-live and merge-to-live spreads, slowest item, and not-yet-live count per window', () => {
  const six = flowNumbers(fixture, 6, now);
  assert.deepEqual(six.filingToLive, {
    median: 80,
    p90: 200,
    samples: 3,
    slowest: { key: 'GY-103', title: 'Slow fix', minutes: 200 },
  });
  assert.deepEqual(six.mergeToLive, {
    median: 20,
    p90: 40,
    samples: 3,
    slowest: { key: 'GY-102', title: 'Medium fix', minutes: 40 },
  });
  assert.equal(six.notYetLive, 1);

  const day = flowNumbers(fixture, 24, now);
  assert.deepEqual(day.filingToLive, {
    median: 80,
    p90: 400,
    samples: 4,
    slowest: { key: 'GY-106', title: 'Earlier today', minutes: 400 },
  });
  assert.deepEqual(day.mergeToLive, {
    median: 20,
    p90: 50,
    samples: 4,
    slowest: { key: 'GY-106', title: 'Earlier today', minutes: 50 },
  });
  assert.equal(day.notYetLive, 2);

  // Empty window: no spreads, zero notYetLive
  const empty = flowNumbers(fixture, 1, now + 100 * 3_600_000);
  assert.equal(empty.filingToLive, null);
  assert.equal(empty.mergeToLive, null);
  assert.equal(empty.notYetLive, 0);
});

test('unit:flow-filing-to-live — flowItems carries createdAt and lead status shows these figures in its flow section', async () => {
  const work = [
    { id: 'w1', key: 'GY-201', title: 'Fast change', stage: 'done', createdAt: at(60), stageEnteredAt: at(40), delivery: { mergedAt: at(40), mergeSha: 'a'.repeat(40), authorizationRevision: 1 }, observation: null },
    { id: 'w2', key: 'GY-202', title: 'Slow change', stage: 'done', createdAt: at(180), stageEnteredAt: at(50), delivery: { mergedAt: at(50), mergeSha: 'b'.repeat(40), authorizationRevision: 1 }, observation: null },
    { id: 'w3', key: 'GY-203', title: 'Waiting deploy', stage: 'done', createdAt: at(90), stageEnteredAt: at(10), delivery: { mergedAt: at(10), mergeSha: 'c'.repeat(40), authorizationRevision: 1 }, observation: null },
  ];
  const deployed = new Map<string, string | null>([
    ['w1', at(30)], // creation->live 30m, merge->live 10m
    ['w2', at(20)], // creation->live 160m, merge->live 30m
    ['w3', null],   // merged, not yet live
  ]);
  const items = flowItems(work as any, [], new Map(), deployed, now);
  const windows = Object.fromEntries(
    Object.entries(flowWindows).map(([name, hours]) => [name, flowNumbers(items, hours, now)]),
  ) as Record<FlowWindow, ReturnType<typeof flowNumbers>>;
  const flowReport = { ...windows, attention: null, onboarding: [], asOf: new Date(now).toISOString(), ageSeconds: 0 };

  const root = await temporaryDirectory('flow-filing-to-live-status');
  const config = loopConfig({
    url: 'http://127.0.0.1:9',
    repository: 'owner/repo',
    credentialFile: join(root, 'coordinator.token'),
    cliPath: '/bin/mainworks',
    hostId: 'test-host',
    masterAgentName: 'master',
    run: { masterHeartbeatMinutes: 240 },
  });
  const report = await masterStatusReport(
    root,
    config,
    async (path: string) => {
      if (path === 'flow') return flowReport;
      if (path === 'not-moving') return { notMoving: [], waitingOnPerson: [], held: [] };
      return { work: [], now: new Date(now).toISOString() };
    },
    async () => '',
  );

  assert.ok(report.flow, 'lead status includes flow section');
  for (const win of ['6h', '24h', '7d'] as const) {
    assert.deepEqual(report.flow[win].filingToLive, {
      median: 30,
      p90: 160,
      samples: 2,
      slowest: { key: 'GY-202', title: 'Slow change', minutes: 160 },
    });
    assert.deepEqual(report.flow[win].mergeToLive, {
      median: 10,
      p90: 30,
      samples: 2,
      slowest: { key: 'GY-202', title: 'Slow change', minutes: 30 },
    });
    assert.equal(report.flow[win].notYetLive, 1);
  }
});

// GY-5252: 'small fix to live' is the median minutes from filing to live over reactive items (fault or repair)
// that went live in the window; lead status carries it and a goal whose target names it reads it.
test('unit:flow-filing-to-live — small fix to live reads reactive items only, in lead status and a goal target', async () => {
  const done = (id: string, key: string, title: string, created: number, merged: number, fields: Record<string, unknown> = {}) =>
    ({ id, key, title, stage: 'done', createdAt: at(created), stageEnteredAt: at(merged), delivery: { mergedAt: at(merged), mergeSha: id.padEnd(40, '0'), authorizationRevision: 1 }, observation: null, ...fields });
  const work = [
    done('f1', 'GY-301', 'Fix the red main', 40, 20, { faultKey: 'main-red' }),
    done('f2', 'GY-302', 'Fix the stuck lease', 70, 30, { faultKey: 'lease-stuck' }),
    done('f3', 'GY-303', 'Hotfix the deploy', 130, 60, { faultKey: 'deploy' }),
    done('n1', 'GY-304', 'New goals page', 900, 40),
    done('n2', 'GY-305', 'New map', 800, 50),
    done('n3', 'GY-306', 'New chat', 700, 60),
  ];
  // Each went live 10 minutes after its merge: fixes 30, 50 and 80 minutes from filing, features 870, 760 and 650.
  const deployed = new Map(work.map(w => [w.id, new Date(Date.parse(w.delivery.mergedAt) + 10 * 60_000).toISOString()]));
  const items = flowItems(work as any, [], new Map(), deployed, now);
  const six = flowNumbers(items, 6, now);
  assert.deepEqual(six.smallFixToLive, { median: 50, p90: 80, samples: 3, slowest: { key: 'GY-303', title: 'Hotfix the deploy', minutes: 80 } });
  assert.equal(six.filingToLive?.samples, 6);
  assert.equal(namedFlowNumber('Small fix to live (minutes)')!(six), 50);
  assert.equal(namedFlowNumber('Approval to live (minutes)')!(six), 10);
  const target = flowTarget('Small fix to live under 60 minutes');
  assert.ok(target, 'a target naming small fix to live is a flow target');
  assert.equal(target.read(six), 50);
  assert.equal(target.below, true);
  assert.equal(target.value, 60);
  assert.equal(flowNumbers(items.map(item => ({ ...item, reactive: false })), 6, now).smallFixToLive, null);

  const report = { ...Object.fromEntries(Object.entries(flowWindows).map(([name, hours]) => [name, flowNumbers(items, hours, now)])), attention: null, onboarding: [], asOf: new Date(now).toISOString(), ageSeconds: 0 };
  const root = await temporaryDirectory('flow-small-fix-status');
  const config = loopConfig({ url: 'http://127.0.0.1:9', repository: 'owner/repo', credentialFile: join(root, 'coordinator.token'), cliPath: '/bin/mainworks', hostId: 'test-host', masterAgentName: 'master', run: { masterHeartbeatMinutes: 240 } });
  const status = await masterStatusReport(root, config, async (path: string) => {
    if (path === 'flow') return report;
    if (path === 'not-moving') return { notMoving: [], waitingOnPerson: [], held: [] };
    return { work: [], now: new Date(now).toISOString() };
  }, async () => '');
  for (const win of ['6h', '24h', '7d'] as const) assert.equal(status.flow![win].smallFixToLive?.median, 50);
});
