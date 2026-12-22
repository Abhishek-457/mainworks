import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapGate,runGate,type GatePorts } from '../src/batch-gate.js';
import { fileLoopFault,gateFiledItem,type FaultItem } from '../src/daemon/control-plane.js';
import type { HostReading } from '../src/hosts.js';
import type { Work } from '../src/model.js';
import { gatePortsFixture } from './helpers/gate-world.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4436: When a trial's rerun clears three or more failed checks together, the loop files at most
// one item for that trial naming every check, the trial, and each machine's load and reachability;
// one or two cleared checks are filed per check as today.


const burstChecks = [
  'tests/burst-1.test.cjs',
  'tests/burst-2.test.cjs',
  'tests/burst-3.test.cjs',
  'tests/burst-4.test.cjs',
  'tests/burst-5.test.cjs',
] as const;

const pairChecks = [
  'tests/pair-1.test.cjs',
  'tests/pair-2.test.cjs',
] as const;



const hostReadings: HostReading[] = [
  { host: 'build-host', local: true, away: false, cores: 24, busy: 24, celsius: 74, steal: 0, runs: 4 },
  { host: 'gy-compute@worker-east:2222', away: true, reason: 'worker-east is unreachable over SSH', cores: null, celsius: null, steal: null, runs: null },
];

const asWork = (item: FaultItem, key: string): Work => workFixture({
  id: `work-${key}`, key, title: item.title, description: item.description, type: item.type, priority: item.priority,
  faultKey: item.faultKey, criteria: item.criteria, stage: 'backlog', ready: false, revision: 1, epoch: 0,
  createdAt: '2026-11-30T22:07:00.000Z', updatedAt: '2026-11-30T22:07:00.000Z', stageEnteredAt: '2026-11-30T22:07:00.000Z',
} as never) as Work;

test('integration:flake-burst-files-once — batch gate rerun clearing five checks files one burst item naming trial, checks, and machine load/reachability; two checks file per check', async () => {
  const now = Date.parse('2026-11-30T22:07:00.000Z');
  const tip = '82daa74e1d510000000000000000000000000000';
  const verified = '71caa74e1d510000000000000000000000000000';

  const runGateCase = async (failingChecks: readonly string[]) => {
    const record = bootstrapGate('cryptob1/mainworks', verified);
    const created: FaultItem[] = [];
    const work: Work[] = [];
    let runs = 0;
    const file: GatePorts['file'] = async ({ refile, ...input }) => {
      const result = await fileLoopFault(
        {
          work, now,
          createWork: async item => {
            const key = `GY-${500 + created.length}`;
            created.push(item);
            work.push(asWork(item, key));
            return { key };
          },
          note: async () => {},
        },
        gateFiledItem(input, 'main', 'cryptob1/mainworks'),
        input.description,
        refile ? `${input.key}:${refile}` : input.key,
        !!refile,
      );
      return { item: result.action === 'unwired' ? null : result.item };
    };

    const ports = gatePortsFixture({
      now: () => now, fetch: async () => tip, files: async () => ['src/foo.ts'], run: async () => (++runs === 1 ? [...failingChecks] : []),
      revert: async () => ({ held: 'unexpected' }), file, machines: () => hostReadings,
      faultDedup: key => work.some(item => item.faultKey === key), open: key => work.some(item => item.key === key && item.stage !== 'done'),
    });

    const outcome = await runGate(ports, record);
    return { outcome, created };
  };

  // Five checks fail on first run and pass on rerun -> 1 burst item.
  const fiveChecks = burstChecks.map(file => `test:${file}`);
  const burst = await runGateCase(fiveChecks);
  assert.equal(burst.outcome.outcome, 'verified');
  assert.equal(burst.created.length, 1, `batch gate clearing 5 checks must file 1 burst item, got ${burst.created.length}`);
  assert.ok(burst.created[0]!.description.includes(tip.slice(0, 12)), 'burst item must name the gate trial commit');
  for (const check of fiveChecks) assert.ok(burst.created[0]!.description.includes(check), `burst item must name ${check}`);
  assert.match(burst.created[0]!.description, /build-host.*24 of 24 cores busy/i);
  assert.match(burst.created[0]!.description, /worker-east.*unreachable/i);

  // Two checks fail on first run and pass on rerun -> 2 per-check flaky items.
  const twoChecks = pairChecks.map(file => `test:${file}`);
  const pair = await runGateCase(twoChecks);
  assert.equal(pair.outcome.outcome, 'verified');
  assert.equal(pair.created.length, 2, 'batch gate clearing 2 checks files one flaky item per check');
  assert.deepEqual(pair.created.map(item => item.title), twoChecks.map(check => `Flaky check on main: ${check}`));
});
