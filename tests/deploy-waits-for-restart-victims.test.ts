// A deploy of the install's own gate-verified tip restarts the loop, which kills a product review's
// build and screenshots; the deploy waits for them, but never more than 30 minutes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { controlPlaneRecordPath, deployOnce, deployRecordPath, readControlPlaneRecord, readDeployRecord, writeControlPlaneRecord } from '../src/deploy-watch.js';
import { restartWouldKill } from '../src/cli/upgrade.js';
import { loopStateContext, type LoopStateKind } from '../src/loop-state.js';
import { mainworksRepository } from '../src/scenarios.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const a = 'a'.repeat(40), b = 'b'.repeat(40);

test('unit:deploy-waits-for-restart-victims — a gate-verified tip waits while a review is being launched, deploys once it settles, and never waits past 30 minutes', async () => {
  const root = await temporaryDirectory('deploy-restart-victims'), slots = await temporaryDirectory('deploy-restart-victims-slots');
  await mkdir(join(root, '.mainworks'), { recursive: true });
  await writeFile(join(root, '.mainworks', 'main-gate.json'), JSON.stringify({ repository: mainworksRepository, verified: b, verifiedAt: new Date().toISOString(), inFlight: null, attempt: { recuts: 0, timeouts: 0 }, held: null, lastOutcome: null, results: {}, merges: [], catalogMs: null, diagnosticsAt: null, at: new Date().toISOString() }));
  const review = { id: randomUUID(), key: 'GY-1', pr: 1, sha: a, baseSha: a, policyRevision: 1, profile: 'reviewer', agentName: 'reviewer-1', pane: null, sessionDirectory: root,
    requestedAt: new Date().toISOString(), tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), state: 'pending', launching: true, product: true } as Record<string, unknown>;
  const ledger: Record<LoopStateKind, Record<string, unknown>[]> = { reviews: [review], producers: [], dispatch: [] };
  const restarts: string[] = [];
  const ports = deployPorts(a, a, { settling: () => restartWouldKill(root, mainworksRepository, slots), restart: async commit => { restarts.push(commit); } });
  const pass = () => deployOnce(deployRecordPath(root), ports, () => {}, mainworksRepository);
  await loopStateContext.run(() => ({ read: async kind => ledger[kind].map(record => ({ ...record })), write: async () => {} }), async () => {
    assert.equal(await pass(), 'unchanged');
    assert.deepEqual(restarts, [], 'no restart while the product review builds');
    assert.match(readControlPlaneRecord(controlPlaneRecordPath(root))?.waiting?.reason ?? '', /waits up to 30 minutes: a review is being launched$/);

    // A wait older than 30 minutes deploys anyway.
    const record = readControlPlaneRecord(controlPlaneRecordPath(root))!;
    await writeControlPlaneRecord(controlPlaneRecordPath(root), { ...record, waiting: { ...record.waiting!, since: new Date(Date.now() - 31 * 60_000).toISOString() } });
    assert.equal(await pass(), 'deployed');
    assert.deepEqual(restarts, [b]);
    assert.equal(readControlPlaneRecord(controlPlaneRecordPath(root))?.waiting, null);

    // Once the launch settles, nothing holds a deploy.
    delete review.launching;
    assert.equal(await restartWouldKill(root, mainworksRepository, slots), null);
  });
  assert.equal(readDeployRecord(deployRecordPath(root))?.tip, b);
});
