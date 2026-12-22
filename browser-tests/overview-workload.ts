import { randomUUID } from 'node:crypto';
import { Engine } from '../src/engine';
import type { Principal, Work } from '../src/model';
import { lifecycle } from '../tests/helpers/work-lifecycle';
import { itemObservation } from '../tests/helpers/observation-fixture';
import { deliverThroughLedger } from '../tests/helpers/ledger-delivery';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { withDatabase } from '../tests/helpers/postgres';
import { insertInto } from '../tests/helpers/locked-read-bench';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy';

export const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'builder', role: 'worker' };
export const head = 'a'.repeat(40), base = 'b'.repeat(40);
export async function overviewWorkload(engine: Engine) {
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const root = await temporaryDirectory('overview-workload');
  const input = (title: string) => ({ type: 'chore', title, goal: 'Reliable delivery', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] });
  const step = (command: Parameters<Engine['execute']>[1], item: Work, body: unknown) => engine.execute(operator, command, item.id, body, randomUUID());
  const held: Work[] = [], queued: Work[] = [];
  for (let n = 0; n < 30; n++) {
    let item = await lifecycle(engine, operator, input(`Change ${n + 1}`));
    if (n < 5) { item = await step('hold', item, { reason: 'Release recovery' }); held.push(item); }
    else queued.push(item);
  }
  async function delivered(target: Engine, n: number) {
    const path = await temporaryDirectory(`delivery-${n}`, root);
    let item = await lifecycle(target, operator, input(`Delivered change ${n}`), { claim: worker, workspace: { path }, submit: { pr: n + 1 } });
    item = await target.observe(item.id, item.revision, itemObservation(item, head, base, { files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED' }] }));
    return deliverThroughLedger(target, item.id, 'c'.repeat(40));
  }
  // Every historical row goes through the real lifecycle. Small databases avoid quadratic
  // setup scans; the existing workload loader copies their persisted documents unchanged.
  const recent = await delivered(engine, 4000);
  let batch = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (true) {
      const start = batch++ * 250;
      if (start >= 3999) return;
      const store = await withDatabase(`overview-deliveries-${start}`, { migrated: true });
      try {
        await store.init();
        await store.pool.query("SELECT setval(pg_get_serial_sequence('work_items','number'), $1, false)", [100 + start]);
        const target = new Engine(store, 120, 'fixture/shop');
        const documents: Work[] = [];
        for (let n = start; n < Math.min(start + 250, 3999); n++) documents.push(await delivered(target, n));
        await insertInto(engine.store, documents);
      } finally { await store.close(); }
    }
  }));
  await engine.store.pool.query("SELECT setval(pg_get_serial_sequence('work_items','number'), 5000, false)");
  const building = await lifecycle(engine, operator, input('Build the next change'), { claim: worker });
  return { held, queued, building, recent, step, heartbeat: () => engine.execute(worker, 'heartbeat', building.id, { epoch: building.epoch }, randomUUID()) };
}

import { Validation } from '../src/validation';
import { Delivery } from '../src/delivery';

/** Independent deployment identities report a real failed observation, then verified live. */
export async function verifyOverviewDelivery(engine: Engine, item: Work) {
  const builder: Principal = { id: 'release-builder', role: 'producer' };
  const observer: Principal = { id: 'release-observer', role: 'producer' };
  const validation = new Validation(engine, [operator, builder, observer], 'fixture/shop');
  const delivery = new Delivery(validation), environment = { id: 'production', revision: 1 };
  await validation.define(operator, { kind: 'environment', id: environment.id, expectedRevision: 0, repository: 'fixture/shop', url: 'https://production.example.test', instance: 'production', immutable: true, services: ['web'], resources: ['production'], delivery: { freshnessSeconds: 60, approvalRequired: false } }, randomUUID());
  for (const [principal, role] of [[builder, 'builder'], [observer, 'observer']] as const) await validation.define(operator, { kind: 'registration', id: principal.id, expectedRevision: 0, principalId: principal.id, role, environment, adapterVersion: 'test-v1', proofs: [], enabled: true, ...(role === 'observer' ? { services: ['web'] } : {}) }, randomUUID());
  const digest = `sha256:${'1'.repeat(64)}`;
  const build = await delivery.attestBuild(builder, { registration: { id: builder.id, revision: 1 }, sourceSha: head, buildInputsDigest: `sha256:${'2'.repeat(64)}`, artifacts: [{ service: 'web', digest }], provenanceUrl: 'https://ci.example.test/build/1' }, randomUUID());
  const release = await delivery.createRelease(operator, { id: 'overview-release', expectedRevision: 0, environment, sourceSha: head, buildId: build.id, manifest: build.artifacts, members: [{ workId: item.id, mergeSha: item.delivery!.mergeSha, included: true }] }, randomUUID());
  await delivery.select(operator, { environment, release: { id: release.id, revision: release.revision }, expectedGeneration: 0 }, randomUUID());
  const lease = await delivery.lease(observer, { registration: { id: observer.id, revision: 1 } });
  const observe = async (healthy: boolean) => {
    const now = Date.now();
    await delivery.observe(observer, { registration: { id: observer.id, revision: 1 }, epoch: lease.epoch, environment, expectedGeneration: 1, snapshotId: randomUUID(), observedAt: new Date(now).toISOString(), validFrom: new Date(now - 30_000).toISOString(), validTo: new Date(now).toISOString(), services: [{ service: 'web', complete: true, instances: [{ instance: 'web-1', digest, measurement: 'provider', healthy }], deployment: { id: 'deployment', status: healthy ? 'success' : 'failed', deployedAt: new Date(now - 60_000).toISOString() } }] }, randomUUID());
    await delivery.sweep();
    return (await delivery.status()).environments[0];
  };
  return { observe, delivery };
}
