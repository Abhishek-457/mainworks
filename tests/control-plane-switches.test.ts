import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateLandability } from '../src/model-boundary/landability.js';
import { landabilityRefusals } from '../src/model/landability.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import type { Work } from '../src/model/work.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { workFixture } from './helpers/work-fixture.js';
import { base,iso,ledgerOf,sha } from './helpers/merge-writer-cycle.js';

// GY-1528: the control-plane merger switches off the gates the decided model retired — producer
// sessions and budget blockers — while github mode keeps each
// exactly as before.

const start = Date.parse('2030-05-01T00:00:00Z');
const head = sha('head');

const scoped = (path: string) => ({ path, status: 'modified' as const, sha: sha(path), baseSha: sha(`base:${path}`), additions: 1, deletions: 1, binary: false });
const observation = (source: 'control-plane' | null, paths: string[]) => observationFixture({ sha: head, baseSha: base, pr: 7, branch: 'mainworks/gy-1-1', author: 'worker' },
  { ...(source ? { source } : {}), files: paths, at: iso(start), scopeFiles: paths.map(scoped) });
const item = (source: 'control-plane' | null, paths: string[], fields: Record<string, unknown> = {}): Work => workFixture({
  id: 'w1', title: 'switch fixture', priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works', 'integration:item-holds', 'manual:item-looks', 'e2e:item-ships'] }],
  stage: 'build', epoch: 1, workspaces: [{ host: 'h', path: '/w', branch: 'mainworks/gy-1-1', epoch: 1, owner: 'worker' }], submission: { epoch: 1, pr: 7 },
  candidate: { sha: head, baseSha: base, pr: 7, branch: 'mainworks/gy-1-1', author: 'worker' },
  observation: observation(source, paths), gates: [], createdAt: iso(start), updatedAt: iso(start), stageEnteredAt: iso(start), ...fields,
});
const trialLedger = (proofs: Record<string, { executed: number; failed: number }>, tried = head) => ledgerOf('GY-1', [
  { kind: 'intent', head: tried, baseTip: base, mergeSha: sha('merge'), risk: 'normal', at: iso(start) },
  { kind: 'trial', head: tried, baseTip: base, mergeSha: sha('merge'), build: 'pass', tests: { passed: 1, failed: [], files: 1 }, files: [], proofs, durationMs: 1 } as never,
]);

test('unit:landability-control-plane-ledger-proofs — a control-plane candidate\'s acceptance before merge requires only its declared manual: proofs, at every risk: unit:/integration:/e2e: proofs are judged by the batch gate on main after the landing, so no trial count and no producer evidence is read', () => {
  const acceptance = (work: Work) => landabilityRefusals(evaluateLandability(work, [work], new Date(start)), 'acceptance');
  const manualOnly = ['AC-1: manual:item-looks needs trusted passing evidence, with skipped = 0, for this candidate and policy'];
  assert.deepEqual(acceptance(item('control-plane', ['src/app.ts'])), manualOnly, 'an untried head owes only its manual attestation');
  const failing = item('control-plane', ['src/app.ts'], { mergeLedger: trialLedger({ 'unit:item-works': { executed: 2, failed: 1 } }) });
  assert.deepEqual(acceptance(failing), manualOnly, 'a legacy trial record on the ledger is not read');
  // Sensitive: the manual attestation is still required; trusted producer evidence changes nothing.
  const evidence = [{ id: 'e1', proof: 'unit:item-works', result: 'pass', trusted: true, executed: 5, skipped: 0, failed: 0, producer: 'producer', sha: head, baseSha: base, policyRevision: 1, at: iso(start) }];
  const sensitive = item('control-plane', ['src/store/schema.ts'], { evidence });
  assert.deepEqual(acceptance(sensitive), manualOnly);
  // A producer's judged failure of a proof nothing requires refuses no control-plane build.
  const strayFail = item('control-plane', ['src/app.ts'], { evidence: [{ ...evidence[0], id: 'e2', proof: 'unit:stray', result: 'fail', failed: 1 }] });
  assert.ok(!landabilityRefusals(evaluateLandability(strayFail, [strayFail], new Date(start)), 'build').some(reason => /no criterion requires/.test(reason)));
});

test('unit:no-producer-requests-control-plane — reconcileAutoDispatch opens no producer request for a control-plane candidate and withdraws one standing from before', () => {
  const standing = { id: 'p1', kind: 'producer', group: 'unit', proofs: ['unit:item-works'], sha: head, baseSha: base, policyRevision: 1, requestedAt: iso(start), state: 'requested', reason: 'prove it' };
  const work = item('control-plane', ['src/app.ts'], { autoDispatch: { review: null, producers: [standing], history: [] } });
  const transitions = reconcileAutoDispatch(work, [work], new Date(start));
  assert.deepEqual(work.autoDispatch!.producers, []);
  assert.ok(!transitions.some(entry => entry.event === 'dispatch.requested' && entry.request.kind === 'producer'));
  assert.deepEqual(transitions.filter(entry => entry.request.kind === 'producer').map(entry => [entry.event, entry.request.resolution]), [['dispatch.cancelled', 'the control plane is the merge writer: its trial judges the proofs, so no producer is asked']]);
  const again = reconcileAutoDispatch(work, [work], new Date(start + 1000));
  assert.ok(!again.some(entry => entry.request.kind === 'producer'), 'nothing is asked on the next pass either');
});

test('unit:landability-github-snapshot — a github-observed candidate keeps the producer-evidence acceptance rule word for word', () => {
  // Every change asks every declared proof, the manual attestation included (GY-2876: no lane waives one).
  const work = item(null, ['src/app.ts']);
  const reasons = landabilityRefusals(evaluateLandability(work, [work], new Date(start)), 'acceptance');
  assert.deepEqual(reasons, [
    'AC-1: unit:item-works needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy',
    'AC-1: integration:item-holds needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy',
    'AC-1: manual:item-looks needs trusted passing evidence, with skipped = 0, for this candidate and policy',
    'AC-1: e2e:item-ships needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy',
  ]);
  // The trial counts on the ledger are no evidence in github mode.
  const tried = item(null, ['src/store/schema.ts'], { mergeLedger: trialLedger({ 'unit:item-works': { executed: 1, failed: 0 }, 'integration:item-holds': { executed: 1, failed: 0 } }) });
  assert.deepEqual(landabilityRefusals(evaluateLandability(tried, [tried], new Date(start)), 'acceptance'), reasons);
});
