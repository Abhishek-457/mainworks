import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Engine } from '../../src/engine.js';
import { server } from '../../src/server/index.js';
import type { Principal } from '../../src/model.js';
import { withDatabase } from './postgres.js';
import { lifecycle } from './work-lifecycle.js';
import { itemObservation } from './observation-fixture.js';
import { mergeDelivered } from './merge-ledger.js';
import { listen } from './http-server.js';

// Build the busy day through production commands and the merge writer's ledger, not saved Work objects.
const store = await withDatabase('lead-viewport');
await store.init();
const engine = new Engine(store, 120, 'owner/project');
engine.gitRunner = null;
const owner: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'worker', role: 'worker' };
let first = '';
const doneCount = Math.max(0, Number(process.env.LEAD_VIEWPORT_DONE_COUNT ?? 4000));
const total = 30 + doneCount;
for (let n = 0; n < total; n++) {
  let work = await lifecycle(engine, owner, { type: 'chore', title: `Viewport task ${n + 1}`, criteria: [{ id: 'AC-1', text: 'Fixture delivery', proofs: ['e2e:fixture'] }] },
    n >= 30 ? { claim: worker, submit: {} } : n < 25 ? { claim: worker } : {});
  if (n === 0) first = work.id;
  if (n < 25) await engine.execute(worker, 'blocked', work.id, { epoch: work.epoch, reason: 'Release check needs repair' }, randomUUID());
  else if (n < 30) await engine.execute(owner, 'hold', work.id, { reason: 'After the release' }, randomUUID());
  else {
    work = await engine.observe(work.id, work.revision, itemObservation(work, 'a'.repeat(40), 'b'.repeat(40), { source: 'control-plane', files: ['src/app.ts'], scopeFiles: [{ path: 'src/app.ts', status: 'modified', sha: null, additions: 1, deletions: 0, binary: false }] }));
    work = await mergeDelivered(engine, work);
    assert.equal(work.stage, 'done');
  }
  if (n % 500 === 0) console.log(`viewport workload: ${n + 1}/${total}`);
}
await engine.execute(owner, 'message', first, { text: 'I am repairing the release check now.' }, randomUUID());
process.chdir(process.argv[2]!);
const { url, close } = await listen(server(engine, [{ ...owner, token: 'viewport-owner' }]));
process.send!({ url });
process.on('message', message => { if (message === 'stop') void close().then(() => store.close()).finally(() => process.exit(0)); });
