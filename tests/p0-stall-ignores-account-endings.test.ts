import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import { stallAlarm } from '../src/daemon/stall-alarm.js';
import { coordinationSnapshot } from '../src/server/work-view.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-5504: on 12-09 GY-5471 woke the Lead about ten times as a 'looping P0 repair' though its first two
// attempts ended on account faults and its third had submitted a head that was in review.
let store: Store, engine: Engine;
useTestStore('p0-stall-ignores-account-endings', {}, ctx => { ({ store, engine } = ctx); });

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' } as Principal;
const worker: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' } as Principal;
const run = (actor: Principal, command: Parameters<Engine['execute']>[1], id: string | null, body: unknown = {}) => engine.execute(actor, command, id, body, randomUUID());

async function p0(title: string) {
  const work = await run(operator, 'create', null, { title, type: 'bug', priority: 0, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:p0-stall-ignores-account-endings', 'e2e:create-work-item'] }] });
  return run(operator, 'ready', work.id);
}
/** One attempt the watch supervisor ends with CAUSE, as session-watch writes it. */
async function supervisorEnds(id: string, cause: string) {
  const claimed = await run(worker, 'claim', id);
  return run(worker, 'release', id, { epoch: claimed.lease!.epoch, cause: `Watch supervisor ended attempt ${claimed.lease!.epoch}: ${cause}` });
}
let checkout = '';
/** One attempt that claims, commits on its own branch, registers its workspace and submits that head, as `complete --head` does. */
async function submits(item: Work) {
  let claimed = await run(worker, 'claim', item.id);
  const branch = `mainworks/${claimed.key.toLowerCase()}`;
  git(checkout, 'checkout', '-qB', branch, 'main');
  git(checkout, 'commit', '-q', '--allow-empty', '-m', `${claimed.key} attempt ${claimed.epoch}\n\nAC-1 — met: fixture head`);
  const head = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'checkout', '-q', 'main');
  claimed = await run(worker, 'workspace', item.id, { epoch: claimed.epoch, host: 'test', path: `${checkout}/.worktrees/${branch}-${claimed.epoch}`, branch });
  return run(worker, 'submit', item.id, { epoch: claimed.epoch, head });
}
const loginFault = 'the agent process exited (code 1) while its lease was live: Error: Authentication required. Please run \'agent login\' first.';
const quotaFault = 'the worker ran out of quota';

async function alarmNow() {
  const view = coordinationSnapshot({ work: await store.list(), now: new Date().toISOString() }).work;
  return stallAlarm({ now: Date.now(), work: view, open: view, ready: [], freeSlots: 0, state: { actions: {} } as never }) ?? '';
}

test('unit:p0-stall-ignores-account-endings — attempts ended on account or quota faults do not count toward a looping P0 repair, and a submitted head in review raises none; three attempts sent back by review or the merge trial still do', { timeout: 120_000 }, async () => {
  ({ root: checkout } = await gitRepo({ root: await temporaryDirectory('p0-stall-ignores-account-endings'), origin: true, files: { 'README.md': 'fixture\n' } }));
  engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  // Two attempts end on a lapsed login and a spent quota; the third submits and is in review.
  const inReview = await p0('Account faults, then in review');
  await supervisorEnds(inReview.id, loginFault);
  await supervisorEnds(inReview.id, quotaFault);
  const submitted = await submits(inReview);
  assert.equal(submitted.epoch, 3);
  assert.equal(submitted.stage, 'review');
  assert.doesNotMatch(await alarmNow(), /looping P0 repair/, 'no looping P0 repair while the third attempt\'s head is in review');

  // The same two account endings and a third attempt still building: one attempt on the item's own work.
  const building = await p0('Account faults, then building');
  await supervisorEnds(building.id, loginFault);
  await supervisorEnds(building.id, quotaFault);
  await run(worker, 'claim', building.id);
  assert.doesNotMatch(await alarmNow(), /looping P0 repair/, 'account endings are not attempts on the item\'s own work');

  // Three attempts sent back, by review twice and by the merge trial once: the stall stands.
  const looping = await p0('Sent back three times');
  for (const binding of ['review', 'trial', 'review']) {
    await submits(looping);
    await run(operator, 'rework', looping.id, { reason: `sent back by ${binding}`, previousWorkerStopped: true, binding });
  }
  assert.match(await alarmNow(), new RegExp(`open P0 item ${looping.key} reached attempt 3 without merging.*Cause: looping P0 repair`));
});
