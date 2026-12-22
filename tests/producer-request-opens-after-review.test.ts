import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { checkedSubmissions } from './helpers/builder-check.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { openProducerRequest, producerGroupDecisions } from '../src/model/dispatch.js';
import { actionAccount } from '../src/model-boundary/next-action.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'a').slice(0, 40);
const H = sha40('42434f58bcea'), B = sha40('297b4fb502c3');

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'mainworks-claude-2', role: 'worker' };

let store: Store, engine: Engine;
let pr = 5155;
useTestStore('producer-request-opens-after-review', {}, ctx => {
  ({ store, engine } = ctx);
  engine = new Engine(store, 120, 'owner/project');
  checkedSubmissions(engine);
  engine.principals = [operator, worker];
});

const reload = async (id: string) => (await store.list()).find(entry => entry.id === id)!;

test('integration:producer-request-opens-after-review — an approved candidate whose unit producer group has no open request does not stall in an indefinite wait after reconcile', async () => {
  // Exact GY-5155 shape: control-plane candidate with a unit proof and an unattested manual proof,
  // review approved, no producer request open.
  let item: Work = await lifecycle(engine, operator, {
    type: 'bug',
    title: 'Control-plane upgrade stuck at restart',
    criteria: [
      { id: 'AC-1', text: 'Pinned by unit test', proofs: ['unit:control-plane-upgrade-pinned'] },
      { id: 'AC-2', text: 'Verified live', proofs: ['manual:control-plane-current', 'e2e:fixture'] },
    ],
  }, { claim: worker, submit: { pr: ++pr } });

  // Inverse: before review approval, reconcile records no producer-unopened note.
  item = await engine.observe(item.id, item.revision, itemObservation(item, H, B, {
    source: 'control-plane',
    files: ['src/install/adapters.ts'],
    scopeFiles: [{ path: 'src/install/adapters.ts', status: 'modified', sha: sha40('11'), baseSha: sha40('22'), additions: 5, deletions: 1, binary: false }],
    reviews: [],
  }));
  await engine.reconcile();
  item = await reload(item.id);
  assert.equal((item.agentRequests ?? []).filter(entry => entry.type === 'note').length, 0, 'no note before review is approved');

  // Review approved on the exact head: unit producer group is in state `request` with no open request.
  item = await engine.observe(item.id, item.revision, itemObservation(item, H, B, {
    source: 'control-plane',
    files: ['src/install/adapters.ts'],
    scopeFiles: [{ path: 'src/install/adapters.ts', status: 'modified', sha: sha40('11'), baseSha: sha40('22'), additions: 5, deletions: 1, binary: false }],
    reviews: [{ reviewer: 'review-codex', sha: H, state: 'APPROVED' }],
  }));
  assert.ok(item.gates.find(gate => gate.name === 'review')?.passed, 'review gate passed');
  const decisions = producerGroupDecisions(item, [item], new Date());
  assert.equal(decisions.find(decision => decision.group === 'unit')?.state, 'request', 'unit group is in state request');

  await engine.reconcile();
  item = await reload(item.id);

  // Must not stall in an indefinite "no unit producer request is open yet" wait.
  const account = actionAccount(item, [item], new Date());
  assert.doesNotMatch(account.wait?.detail ?? '', /no unit producer request is open yet/i, 'must not wait indefinitely for a producer request reconcile will never open');
  assert.equal(account.gate, 'acceptance');
  assert.equal(account.wait?.on, 'master', 'control-plane candidate falls through to master attestation for its unproven manual proof');
  assert.match(account.wait?.detail ?? '', /manual:control-plane-current/);

  // Either an open producer request exists for (H, B), or one note names the item, group and reason it cannot.
  const open = openProducerRequest(item, 'unit');
  const notes = (item.agentRequests ?? []).filter(entry => entry.type === 'note');
  if (open) {
    assert.equal(open.sha, H);
    assert.equal(open.baseSha, B);
  } else {
    assert.equal(notes.length, 1, 'exactly one note recorded explaining why no producer request opened');
    assert.match(notes[0]!.reason, new RegExp(item.key));
    assert.match(notes[0]!.reason, /\bunit\b/);
    assert.match(notes[0]!.reason, /control plane|merge writer/i);
  }

  // Reconciling again is idempotent: no duplicate note.
  await engine.reconcile();
  item = await reload(item.id);
  assert.equal((item.agentRequests ?? []).filter(entry => entry.type === 'note').length, open ? 0 : 1, 'repeated reconcile does not duplicate the note');

  // Sibling path: GitHub-observed approved candidate with a unit proof also records one note
  // instead of claiming reconciliation will open the request.
  let gh: Work = await lifecycle(engine, operator, {
    type: 'chore',
    title: 'GitHub delivery unit proof',
    criteria: [{ id: 'AC-1', text: 'Unit proof', proofs: ['unit:github-unit-check', 'e2e:fixture'] }],
  }, { claim: worker, submit: { pr: ++pr } });
  gh = await engine.observe(gh.id, gh.revision, itemObservation(gh, H, B, {
    files: ['src/app.ts'],
    reviews: [{ reviewer: 'review-codex', sha: H, state: 'APPROVED' }],
  }));
  await engine.reconcile();
  gh = await reload(gh.id);
  const ghAccount = actionAccount(gh, [gh], new Date());
  assert.doesNotMatch(ghAccount.wait?.detail ?? '', /no unit producer request is open yet/i);
  const ghNotes = (gh.agentRequests ?? []).filter(entry => entry.type === 'note');
  assert.equal(ghNotes.length, 1, 'GitHub-observed item records one note');
  assert.match(ghNotes[0]!.reason, new RegExp(gh.key));
  assert.match(ghNotes[0]!.reason, /\bunit\b/);
  assert.match(ghNotes[0]!.reason, /GitHub delivery/i);
});
