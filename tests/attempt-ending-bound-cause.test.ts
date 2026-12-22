import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { apiOk, measuredFlow } from './helpers/api.js';
import { noFileChangeEnding } from '../src/model/attempt-bound.js';
import type { Principal, Work } from '../src/model.js';

// GY-5287: 36 of 85 attempts in 6 h read "the supervisor received SIGTERM". The close step's bound stop
// closes the pane first, so the supervisor's release lands before the bound's capacity record naming the
// bound, and the release's signal stood as the ending. A deploy restart and a Lead stop end the same way
// with no bound record, and keep their own causes.
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, worker].map(principal => ({ ...principal, token: `${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let url: string;
useTestStore('attempt-ending-bound-cause', { credentials }, ctx => { ({ url } = ctx); });
const ok = (principal: Principal, path: string, body?: unknown) => apiOk(url, token(principal), path, { method: body === undefined ? 'GET' : 'POST', body });

/** A claimed item whose attempt the watch supervisor ends on SIGNAL, as `assignmentSurrender` posts it. */
async function stopped(title: string, signal: string) {
  const filed = await ok(operator, 'work', { why: 'w', simplest: 's', title, type: 'chore', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['integration:attempt-ending-bound-cause', 'e2e:create-work-item'] }] }) as Work;
  await ok(operator, `work/${filed.id}/ready`, {});
  const claimed = await ok(worker, `work/${filed.id}/claim`, {}) as Work;
  await ok(worker, `work/${filed.id}/release`, { epoch: claimed.epoch, cause: `Watch supervisor ended attempt ${claimed.epoch}: the supervisor received ${signal}` });
  return claimed;
}

/** The capacity record the close step's bound stop writes after closing the pane (`endAttemptBound`). */
const bound = (item: Work, why: string) => ok(operator, `work/${item.id}/capacity`, {
  event: 'exhausted', role: 'worker', epoch: item.epoch, cause: 'interrupted', profile: worker.id, account: null, runtime: 'claude',
  reason: `stopped by the attempt bound: ${why}`, ending: why, resetsAt: null, partialWork: { state: 'clean' },
});

test('integration:attempt-ending-bound-cause — an attempt the bound stops ends with the bound, a deploy restart and a Lead stop keep their own causes', { timeout: 120_000 }, async () => {
  const ceiling = 'it ran past the 8h ceiling with no submission, however steadily it progressed';
  const idle = await stopped('Stopped after 20 minutes with no file change', 'SIGTERM');
  await bound(idle, noFileChangeEnding);
  const long = await stopped('Stopped at the ceiling', 'SIGTERM');
  await bound(long, ceiling);
  const deploy = await stopped('Stopped by a deploy restart', 'SIGTERM');
  const lead = await stopped('Stopped by the Lead', 'SIGINT');

  const flow = await measuredFlow(url, token(operator)) as { '6h': { endings: { reason: string; count: number; keys: string[] }[] } };
  assert.deepEqual(flow['6h'].endings.map(({ reason, keys }) => ({ reason, keys })).sort((a, b) => a.reason.localeCompare(b.reason)), [
    { reason: ceiling, keys: [long.key] },
    { reason: noFileChangeEnding, keys: [idle.key] },
    { reason: 'the supervisor received SIGINT', keys: [lead.key] },
    { reason: 'the supervisor received SIGTERM', keys: [deploy.key] },
  ]);
});
