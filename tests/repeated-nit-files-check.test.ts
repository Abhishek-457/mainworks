import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import type { ReviewRecord } from '../src/reviewer.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import { filePostMergeFollowUps } from '../src/dispatch/post-merge.js';
import { runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { readProjectMemory, recordedMasterMemory, writeProjectMemory } from '../src/project-memory.js';
import { api } from './helpers/api.js';
import { useTestStore } from './helpers/test-store.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const repository = 'owner/project';
const operatorAgent: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const credentials = [{ ...operatorAgent, token: `operator-agent-token-${'x'.repeat(32)}` }];
const operatorToken = credentials[0]!.token;

let store: Store, url: string;
useTestStore('repeated-nit-files-check', { repository, credentials }, ctx => { ({ store, url } = ctx); });

const deliveredWork = (key: string, sha: string, verdictBody: string, at: string): Work => ({
  id: `id-${key.toLowerCase()}`,
  key,
  title: `Delivered item ${key}`,
  stage: 'done',
  postMergeReview: 'reviewed',
  delivery: { mergedAt: at, mergeSha: sha },
  policy: { checks: ['test', 'typecheck'], review: true },
  reviewLaunch: {
    id: `launch-${key}`,
    reviewer: 'review-claude-1',
    requester: 'mainworks-master',
    head: sha,
    baseTip: '0'.repeat(40),
    tokenHash: 'h'.repeat(64),
    at,
    expiresAt: at,
    postMerge: true,
    verdict: {
      reviewer: 'review-claude-1',
      sha,
      state: 'APPROVED',
      body: verdictBody,
      submittedAt: at,
      source: 'control-plane',
      reviewId: 1,
      baseSha: '0'.repeat(40),
    },
  },
} as unknown as Work);

const reviewRecord = (work: Work, at: string): ReviewRecord => ({
  id: `rec-${work.key}`,
  key: work.key,
  sha: work.delivery!.mergeSha,
  postMerge: true,
  launch: work.reviewLaunch!.id,
  state: 'completed',
  verdict: { state: 'APPROVED', reviewer: 'review-claude-1', reviewId: 1, submittedAt: at },
} as unknown as ReviewRecord);

test('e2e:repeated-nit-files-check — same nit on three items files one check item in Postgres, fourth files nothing new, and after delivery the nit is no longer recorded', async () => {
  const root = await temporaryDirectory('repeated-nit-files-check');
  const clock = { at: Date.parse('2026-12-07T10:00:00Z') };
  const isoNow = () => new Date(clock.at).toISOString();
  const config = loopConfig({ cliPath: '/bin/mainworks', repository, masterAgentName: 'mainworks-master-project', url });
  const dispatch = dispatchEffects(root, config, {
    snapshot: async () => ({ work: [], now: isoNow() }),
    mutate: async () => ({}),
    now: () => clock.at,
  });

  const allWork = async (): Promise<Work[]> =>
    (await store.pool.query("SELECT document FROM work_items ORDER BY document->>'createdAt' ASC")).rows.map(row => row.document as Work);

  let writes = Promise.resolve();
  let written = '';
  const state = emptyDaemonState(config);
  written = JSON.stringify(state.projectMemory);

  const effects = loopEffects({
    snapshot: async () => ({ work: await allWork(), now: isoNow() }),
    dispatch: async () => ({ pane: 'p1', epoch: 1 }),
    mergeWriter: mergeWriterReadsFixture({
      createWork: async (input, key) => {
        const res = await api(url, operatorToken, 'work', { method: 'POST', body: input, key });
        assert.equal(res.status, 200, `POST /api/work failed: ${JSON.stringify(res.body)}`);
        return { key: res.body.key as string };
      },
    }),
    recordedMasterMemory: () => recordedMasterMemory(root),
    persist: async next => {
      const memory = JSON.stringify(next.projectMemory);
      if (memory !== written) {
        written = memory;
        writes = writes.then(() => writeProjectMemory(root, JSON.parse(memory)));
      }
      await writes;
    },
  });
  const cycle = () => runCycle(config, state, effects, () => clock.at, undefined, () => {}).then(() => writes);

  const recordVerdict = async (key: string, shaChar: string, body: string) => {
    clock.at += 10_000;
    const at = isoNow();
    const item = deliveredWork(key, shaChar.repeat(40), body, at);
    const outcome = await filePostMergeFollowUps(item, reviewRecord(item, at), { recordFindings: dispatch.recordFindings }, new Date(clock.at));
    assert.equal(outcome?.failure, undefined, `recordFindings failed for ${key}: ${outcome?.failure}`);
  };

  // Every verdict is written the way `guide review` asks: the event, one ruling per criterion, then
  // "Nit: PATH:LINE — FINDING (class: CATEGORY)" lines. Only the Nit lines are counted; a ruling or
  // the event word recurring on every approval is no nit and never files an item.
  const verdict = (...nits: string[]) => ['APPROVE', '', 'AC-1 met — The app still serves its smoke case.', '', ...nits].join('\n');
  const nit = (path: string, text = 'Avoid importing from src/server inside src/model.', suffix = '(substantive: behavior)') => `Nit: ${path} — ${text} ${suffix}`;

  // Item 1: nit in src/model + same nit repeated in same review (counts once for GY-101) + same text in another area, src/server.
  await recordVerdict('GY-101', 'a', verdict(
    nit('src/model/alpha.ts:12'),
    nit('src/model/alpha.ts:44', 'avoid importing from src/server inside src/model', '(mechanical: naming)'),
    nit('src/server/alpha.ts:12'),
  ));
  await cycle();
  assert.equal((await allWork()).length, 0, 'one item with the nit files nothing');

  // Item 2: second distinct item with the same nit in src/model (different file, line, punctuation, class).
  await recordVerdict('GY-102', 'b', verdict('- Nit: `src/model/beta.ts:88` - avoid importing from `src/server` inside `src/model`! (substantive: scope)'));
  await cycle();
  assert.equal((await allWork()).length, 0, 'two items with the nit file nothing');

  // Item 3: third distinct item with the same nit in src/model -> files exactly one check item in Postgres.
  await recordVerdict('GY-103', 'c', verdict(nit('src/model/gamma.ts:5')));
  await cycle();
  const afterThird = await allWork();
  assert.deepEqual(afterThird.map(item => item.title), ['Nit to check in src/model: Avoid importing from src/server inside src/model.'], 'third occurrence files exactly one item, for the nit and nothing else in the verdicts');
  const filedItem = afterThird[0]!;
  assert.equal(filedItem.type, 'chore');
  assert.match(filedItem.description, /npm test/i);
  assert.match(filedItem.description, /GY-101.*GY-102.*GY-103/);
  assert.ok(filedItem.criteria.some(c => c.proofs.some(p => p.startsWith('unit:nit-'))), 'filed item binds a unit proof for the check');

  // Another cycle files nothing new.
  clock.at += 60_000;
  await cycle();
  assert.equal((await allWork()).length, 1, 'repeated cycle files nothing new');

  // Item 4: fourth occurrence while check item is still open -> files nothing new, still recorded in memory.
  await recordVerdict('GY-104', 'd', verdict(nit('src/model/delta.ts:19')));
  await cycle();
  assert.equal((await allWork()).length, 1, 'fourth occurrence files nothing new');
  const beforeDeliveryNotes = (await readProjectMemory(root)).notes.filter(n => n.kind === 'post-merge-review');
  assert.ok(beforeDeliveryNotes.some(n => n.key === 'GY-104' && /importing from src\/server/i.test(n.text)), 'while the check item is open, the nit is still recorded');

  // Deliver the filed check item in Postgres, then run a cycle.
  clock.at += 60_000;
  const deliveredCheck: Work = {
    ...filedItem,
    stage: 'done',
    delivery: { mergedAt: isoNow(), mergeSha: 'f'.repeat(40), authorizationRevision: 1 },
  };
  await store.pool.query('UPDATE work_items SET document=$2 WHERE id=$1', [filedItem.id, JSON.stringify(deliveredCheck)]);
  const staleMemory = await readProjectMemory(root);
  await cycle();

  // Item 5: fifth occurrence after the check item is done -> the nit is no longer recorded, while an unrelated nit is.
  await recordVerdict('GY-105', 'e', verdict(
    nit('src/model/epsilon.ts:7'),
    nit('src/model/epsilon.ts:30', 'Prefer const over let when never reassigned.', '(mechanical: formatting)'),
  ));
  const memoryAfterFifth = await readProjectMemory(root);
  const gy105Note = memoryAfterFifth.notes.find(n => n.kind === 'post-merge-review' && n.key === 'GY-105');
  assert.ok(gy105Note, 'unrelated nit on GY-105 is still recorded');
  assert.ok(!/importing from src\/server/i.test(gy105Note!.text), 'delivered nit is no longer recorded');
  assert.match(gy105Note!.text, /Prefer const over let/i);

  // Item 6: a verdict whose only nit is the delivered one records that nit nowhere.
  await recordVerdict('GY-106', '9', verdict(nit('src/model/zeta.ts:2')));
  const notRecorded = (memory: Awaited<ReturnType<typeof readProjectMemory>>, key: string) =>
    !memory.notes.some(n => n.key === key && /importing from src\/server/i.test(n.text));
  assert.ok(notRecorded(await readProjectMemory(root), 'GY-106'), 'a verdict with only the enforced nit does not record it');

  // A stale memory write never un-enforces the nit or files another item.
  await writeProjectMemory(root, staleMemory);
  clock.at += 60_000;
  await cycle();
  assert.equal((await allWork()).length, 1, 'no duplicate check item is ever filed');
});
