import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { flowNumbers } from '../src/flow-numbers.js';
import { flowItems, readFlow, flowLedgerSql, flowKinds, forgetFlow } from '../src/server/flow.js';
import { useTestStore } from './helpers/test-store.js';
import type { Store } from '../src/store.js';
import type { Engine } from '../src/engine.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { mergeDelivered } from './helpers/merge-ledger.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { isHerdrCommand, herdrSubcommand } from '../src/master/herdr.js';
import { apiOk, measuredFlow } from './helpers/api.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
const now = Date.parse('2026-12-06T12:00:00Z');
const at = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const group = (items: number, attempts: number) => ({ items, attempts, attemptsPerMerge: items ? attempts / items : null });

test('unit:flow-unchanged-base-split — fixed cohorts count all attempts of merged items and distinguish base failures from flakes, host faults and holds', () => {
  const work = [1, 2, 3, 4, 5, 6].map(n => ({ id: String(n), key: `GY-${n}`, title: 'Change', stage: 'done', stageEnteredAt: at(1), observation: null,
    delivery: { mergedAt: at(n === 3 ? 12 : n === 6 ? 25 : 1) } })) as any;
  const attempts = new Map(work.map((w: any, i: number) => [w.id, Array.from({ length: i === 0 ? 3 : 1 }, (_, j) => ({ claimedAt: at(200 - j), endedAt: at(199 - j), end: 'submitted' }))])) as any;
  const trial = (id: string) => ({ work_id: id, kind: 'merge.trial', created_at: at(2), head: id, trial: { failed: ['tests/a.test.ts'] } });
  const refusal = (id: string, reason: string) => ({ work_id: id, kind: 'merge.refused', created_at: at(1.5), head: id, cause: 'host-fault', reason });
  const ledger = [trial('1'), refusal('1', `base failure: tests tests/a.test.ts fail on the base tip ${'b'.repeat(40)} too: unit:a`),
    { ...trial('2'), flaked: true, trial: { flaked: { files: ['tests/a.test.ts'] } } },
    { work_id: '3', kind: 'complete.base-failure', created_at: at(190), base_failure: true },
    trial('4'), refusal('4', 'Docker is unavailable'), refusal('5', `base failure: tests tests/a.test.ts fail on the base tip ${'b'.repeat(40)} too: unit:a`)];
  const items = flowItems(work, ledger, attempts);
  assert.deepEqual(flowNumbers(items, 6, now).unchangedBaseFailures, { affected: group(1, 3), unaffected: group(3, 3) });
  assert.deepEqual(flowNumbers(items, 24, now).unchangedBaseFailures, { affected: group(2, 4), unaffected: group(3, 3) });
  assert.deepEqual(flowNumbers([], 6, now).unchangedBaseFailures, { affected: group(0, 0), unaffected: group(0, 0) });
});

let store: Store, engine: Engine, url: string;
const operator = { id: 'operator', role: 'admin' } as const;
const worker = { id: 'worker', role: 'worker' } as const;
const token = 'operator-' + 't'.repeat(32);
useTestStore('flow-unchanged-base-split', { credentials: [{ ...operator, token }] }, ctx => { ({ store, engine, url } = ctx); });

test('unit:flow-unchanged-base-split — real submissions record failures, merges reach /api/flow and lead status, and unreconciled work stays out', async () => {
  const api = (path: string) => apiOk(url, token, path);
  assert.deepEqual((await measuredFlow(url, token))['6h'].unchangedBaseFailures, { affected: group(0, 0), unaffected: group(0, 0) });
  let since: Date;
  for (const [index, affected] of [true, false, true].entries()) {
    let work = await lifecycle(engine, operator, { type: 'chore', title: `Flow ${index}`, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:flow-unchanged-base-split', 'e2e:fixture'] }] }, { claim: worker, workspace: {} });
    if (index === 0) {
      await engine.execute(worker, 'release', work.id, { epoch: work.epoch, cause: 'Retry the build' }, randomUUID());
      work = await engine.execute(worker, 'claim', work.id, {}, randomUUID());
      work = await engine.execute(worker, 'workspace', work.id, { epoch: work.epoch, host: 'test', path: `/tmp/${work.key}`, branch: `mainworks/${work.key.toLowerCase()}-${work.epoch}` }, randomUUID());
    }
    const outcome = { case: 'unit:unrelated', file: 'tests/unrelated.test.ts', line: 1, durationMs: 10 };
    work = await engine.execute(worker, 'submit', work.id, { epoch: work.epoch, pr: index + 1, ...(affected ? { baseFailures: [outcome] } : { flaked: [outcome] }) }, randomUUID());
    work = await engine.observe(work.id, work.revision, itemObservation(work, String(index + 1).repeat(40), 'b'.repeat(40), { source: 'control-plane', files: ['src/app.ts'], scopeFiles: [{ path: 'src/app.ts', status: 'modified', sha: null, additions: 1, deletions: 0, binary: false }] }));
    if (index === 0) since = new Date();
    if (index < 2) await mergeDelivered(engine, work);
  }
  // Even when a submission predates the ledger window, its merged item's outcome is retained.
  const historical = await store.pool.query(flowLedgerSql, [since!, flowKinds]);
  assert.ok(historical.rows.some(row => row.kind === 'complete.base-failure' && row.created_at <= since! && row.base_failure));
  forgetFlow(store);
  const report = await measuredFlow(url, token);
  const expected = { affected: group(1, 2), unaffected: group(1, 1) };
  for (const window of ['6h', '24h']) assert.deepEqual(report[window].unchangedBaseFailures, expected);
  const { config } = await loopConfigWithToken('flow-base-status', { url, repository: 'owner/project', hostId: 'test', masterAgentName: 'master' });
  const { root } = await gitRepo({ label: 'flow-base-status' });
  const status = await masterStatusReport(root, config, api, async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
  for (const window of ['6h', '24h'] as const) assert.deepEqual(status.flow![window].unchangedBaseFailures, expected);
  // Moving the report clock beyond its windows removes both cohorts.
  const later = await readFlow(store.pool, await store.list(), Date.now() + 25 * 3_600_000);
  assert.deepEqual(later['24h'].unchangedBaseFailures, { affected: group(0, 0), unaffected: group(0, 0) });
});
