// GY-5185 AC-2: creating a work item still works, and one may name source refs — branches or commits of the
// coordinator repository — which the stored item keeps and the list and snapshot show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import type { Principal } from '../src/model.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { api } from './helpers/api.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const proof = 'integration:create-work-item-names-source-refs';
const human: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const credentials = [{ ...human, token: `${human.id}-token-${'x'.repeat(32)}` }];
const token = credentials[0].token;

let url: string;
useTestStore('create-work-item-names-source-refs', { credentials }, ctx => { ({ url } = ctx); });

const post = (path: string, body: unknown) => api(url, token, path, { method: 'POST', body });
const get = (path: string) => api(url, token, path);
const body = (title: string, extra: Record<string, unknown> = {}) => ({
  why: 'The E2E case files work as a person would.', simplest: 'One item with the fields the case needs.',
  title, description: 'Created by the create-work-item case.', type: 'chore', priority: 3,
  criteria: [{ id: 'AC-1', text: 'The target accepts work created by an E2E case', proofs: ['e2e:create-work-item'] }],
  policy: { checks: ['test'], review: true }, ...extra,
});

test(`${proof} — an item created with source refs keeps them exactly, lists and snapshots them, and releases; one without them is created as before`, async () => {
  const sourceRefs = ['feat/android-bubble-feedback', 'refs/remotes/owner/android-cb0aa89', 'cb0aa89'];
  const created = await post('work', body('E2E case create-work-item with source refs', { sourceRefs }));
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual(created.body.sourceRefs, sourceRefs, 'the answer carries the source refs as named');
  const plain = await post('work', body('E2E case create-work-item without source refs'));
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal('sourceRefs' in plain.body, false, 'an item naming none carries no empty list');

  assert.ok(created.body.key, 'the item has a key');
  const read = await get(`work/${encodeURIComponent(created.body.key)}`);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual(read.body.sourceRefs, sourceRefs, 'the stored item keeps them');
  const list = await get('work');
  assert.equal(list.status, 200);
  for (const item of [created.body, plain.body]) assert.ok((list.body as { id: string }[]).some(entry => entry.id === item.id), `${item.key} is in the work list`);
  const snapshot = await api(url, token, 'work-snapshot', { headers: { 'X-Mainworks-View': 'coordination' } });
  assert.equal(snapshot.status, 200);
  assert.deepEqual((snapshot.body.work as { id: string; sourceRefs?: string[] }[]).find(item => item.id === created.body.id)?.sourceRefs, sourceRefs, 'the coordination snapshot keeps them');

  const released = await post(`work/${created.body.id}/ready`, { reason: 'Released by the case.' });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.equal(released.body.ready, true);
  assert.equal((await post('work', body('E2E case create-work-item with source refs', { sourceRefs }))).status, 409, 'a second open item of the same title is still refused');
});

test(`${proof} — a source ref that is not a short non-empty string is refused in one line, and nothing is stored`, async () => {
  const before = ((await get('work')).body as unknown[]).length;
  for (const [label, sourceRefs, message] of [
    ['a number', [42], /expected string/i],
    ['an empty name', ['  '], /too small/i],
    ['too many', Array.from({ length: 21 }, (_, index) => `branch-${index}`), /too big/i],
  ] as const) {
    const res = await post('work', body(`E2E case create-work-item with ${label}`, { sourceRefs }));
    assert.equal(res.status, 400, `${label}: ${res.status} ${JSON.stringify(res.body)}`);
    assert.match(String(res.body.issues?.[0]?.path?.join('.')), /^sourceRefs(\.0)?$/, `${label}: the refusal names the field: ${JSON.stringify(res.body)}`);
    assert.match(String(res.body.issues?.[0]?.message), message, label);
  }
  assert.equal(((await get('work')).body as unknown[]).length, before, 'a refused create stores nothing');
});
