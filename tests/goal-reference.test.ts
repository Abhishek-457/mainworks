import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { main } from '../src/cli/index.js';
import type { Principal } from '../src/model.js';
import { referencePath, referenceSlug, referenceState, type GoalReference, type ReferenceEntry } from '../src/model/goal-reference.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { api, apiOk } from './helpers/api.js';
import { plannerMasterConfig } from './helpers/planner-fixture.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5107: a goal's reference design is one HTML file in the repository at docs/references/<goal>.html.
// The control plane reads it at the base branch's tip, the Goals page frames it, and the owner's and
// the Lead's decisions are appended to the goal's history on the ledger.

const goal = 'Star base', path = 'docs/references/star-base.html', repository = 'owner/goal-reference';
const reference = '<!doctype html><html><body><h1>Star base</h1><p>Seen from above.</p></body></html>';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const operator: Principal = { id: 'operator', role: 'admin' };
const master: Principal = { id: 'master', role: 'coordinator' };
const reader: Principal = { id: 'reader', role: 'reader' };
const worker: Principal = { id: 'worker', role: 'worker' };
const principals = [operator, master, reader, worker];
const token = (actor: Principal) => `${actor.id}-${'t'.repeat(32)}`;
const entry = (decision: ReferenceEntry['decision'], sha = 'a', note = ''): ReferenceEntry => ({ at: '2026-12-06T10:00:00.000Z', by: 'operator', decision, note, sha });

let store: Store, engine: Engine, url: string;
useTestStore('goal-reference', { repository, credentials: principals.map(actor => ({ ...actor, token: token(actor) })) }, ctx => { store = ctx.store; engine = ctx.engine; url = ctx.url; });

test('unit:goal-reference-name — a goal names its reference file by its goal name in lower case joined with dashes, and a decision stands only while the file it judged is unchanged', () => {
  assert.equal(referenceSlug('Faster trials'), 'faster-trials');
  assert.equal(referenceSlug('Open Question 1 / Bet 3: Cut rework at the source'), 'cut-rework-at-the-source', 'the prefixes the Goals page drops are dropped here too');
  assert.equal(referenceSlug('  Map (draft 2) '), 'map-draft-2');
  assert.equal(referenceSlug('Déjà vu'), 'deja-vu');
  assert.equal(referencePath(referenceSlug(goal)), 'docs/references/star-base.html');
  assert.deepEqual([
    referenceState([], 'a'), referenceState([entry('approved')], 'a'), referenceState([entry('approved', 'old')], 'a'),
    referenceState([entry('approved', 'old'), entry('changes-requested')], 'a'), referenceState([entry('changes-requested')], 'a'),
  ], ['draft', 'approved', 'draft', 'changes-requested', 'changes-requested'], 'a file edited after its last decision is a draft again');
});

/** A checkout on main holding a goal's reference file, which this server reads as its repository. */
async function checkoutWith(file = path, referenceText = reference) {
  const checkout = await gitRepo({ label: 'goal-reference', files: { 'README.md': 'Named spec file.\n', [file]: referenceText }, origin: true });
  engine.gitRunner = gitRunnerFor(checkout.root);
  return checkout;
}
const read = (suffix = '') => apiOk(url, token(reader), `goal-references${suffix}`) as Promise<{ references: GoalReference[] }>;
const decide = (actor: Principal, body: unknown) => api(url, token(actor), 'goal-references', { body });
const ledgerRows = async (slug = 'star-base') => (await store.pool.query(`SELECT actor, work_id, payload FROM events WHERE kind='goal-reference.decided' AND payload->>'slug'=$1 ORDER BY seq`, [slug])).rows as { actor: string; work_id: string | null; payload: { slug: string; goal: string; decision: string; note: string; sha: string } }[];

test('integration:goal-reference-history — the owner and the Lead record decisions on a goal\'s reference; each is appended to its history on the ledger, an approval outlives only the file it judged, and the file serves framed as a sandboxed picture', async () => {
  const checkout = await checkoutWith();
  const sha = hash(reference);

  // Before any decision the reference is a draft of the file on the base branch.
  assert.deepEqual(await read(`?goal=${encodeURIComponent(goal)}`), { references: [{ goal, path, sha, state: 'draft', history: [] }] });
  assert.deepEqual((await read()).references.map(item => [item.goal, item.state]), [['star-base', 'draft']], 'the list names each file by its goal');
  assert.deepEqual(await read('?goal=No%20such%20goal'), { references: [] }, 'a goal with no file carries no reference');

  // Who may decide, and what a decision needs.
  for (const refused of [reader, worker]) {
    const denied = await decide(refused, { goal, decision: 'approved', note: '' });
    assert.equal(denied.status, 403, `${refused.id} cannot decide`);
    assert.match(JSON.stringify(denied.body), /Only the owner or the Lead decides a reference design/);
  }
  const nameless = await decide(operator, { goal, decision: 'changes-requested', note: '   ' });
  assert.equal(nameless.status, 400, 'requesting changes says what should change');
  assert.match(JSON.stringify(nameless.body), /Say what should change in the note/);
  const missing = await decide(operator, { goal: 'No such goal', decision: 'approved', note: '' });
  assert.equal(missing.status, 404);
  assert.match(JSON.stringify(missing.body), /docs\/references\/no-such-goal\.html is not on main/);
  assert.deepEqual(await ledgerRows(), [], 'a refused decision appends nothing');

  // The owner approves; the same decision again appends nothing; changes requested follows.
  const approved = await apiOk(url, token(operator), 'goal-references', { body: { goal, decision: 'approved', note: 'The base as I want it' } }) as GoalReference & { recorded: boolean };
  assert.deepEqual({ ...approved, history: approved.history.map(item => ({ ...item, at: typeof item.at })) }, { recorded: true, goal, path, sha, state: 'approved', history: [{ at: 'string', by: 'operator', decision: 'approved', note: 'The base as I want it', sha }] });
  assert.equal(((await decide(operator, { goal, decision: 'approved', note: 'The base as I want it' })).body as { recorded: boolean }).recorded, false, 'the same decision on the same file appends nothing');
  const requested = (await decide(operator, { goal, decision: 'changes-requested', note: 'Make the base bigger' }).then(result => { assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body; })) as GoalReference;
  assert.equal(requested.state, 'changes-requested');
  assert.deepEqual(requested.history.map(item => [item.by, item.decision, item.note]), [['operator', 'approved', 'The base as I want it'], ['operator', 'changes-requested', 'Make the base bigger']]);
  assert.deepEqual((await ledgerRows()).map(row => [row.actor, row.work_id, row.payload.goal, row.payload.decision, row.payload.note, row.payload.sha]), [['operator', null, goal, 'approved', 'The base as I want it', sha], ['operator', null, goal, 'changes-requested', 'Make the base bigger', sha]], 'one ledger row per decision, with who decided and no item');

  // The file serves as a picture: its own content, sandboxed, framable only by the dashboard.
  const served = await fetch(`${url}/reference/star-base.html`);
  assert.equal(served.status, 200);
  assert.match(served.headers.get('content-type')!, /text\/html/);
  assert.match(served.headers.get('content-security-policy')!, /sandbox allow-scripts; frame-ancestors 'self'/);
  assert.doesNotMatch(served.headers.get('content-security-policy')!, /allow-same-origin/);
  assert.equal(await served.text(), reference);
  assert.equal((await fetch(`${url}/reference/missing.html`)).status, 404, 'a goal without a reference file serves none');
  assert.equal((await fetch(`${url}/reference/star-base.html`, { method: 'POST' })).status, 405);

  // The file changes on main: the earlier decisions stand in history, and the reference is a draft again until it is decided on.
  writeFileSync(join(checkout.root, path), reference.replace('Seen from above.', 'Seen from the air.'));
  checkout.git('add', '.'); checkout.git('commit', '-qm', 'reference: a new draft'); checkout.git('push', '-q', 'origin', 'main');
  const edited = (await read(`?goal=${encodeURIComponent(goal)}`)).references[0]!;
  assert.equal(edited.sha, hash(reference.replace('Seen from above.', 'Seen from the air.')));
  assert.equal(edited.state, 'draft', 'an edited reference waits for a new decision');
  assert.equal(edited.history.length, 2, 'the history keeps the decisions on the earlier file');
  const again = (await decide(operator, { goal, decision: 'approved', note: 'The air view is right' }).then(result => result.body)) as GoalReference;
  assert.equal(again.state, 'approved');
  assert.equal(again.history.length, 3);
  assert.equal(again.history.at(-1)!.sha, edited.sha);
});

test('integration:lead-reference-command — the Lead records the owner\'s decision given in chat with lead reference approve and changes, writing the history entry the page writes', async () => {
  // A second goal, so this history is its own.
  const goal = 'Moon base', path = 'docs/references/moon-base.html';
  await checkoutWith(path);
  const scratch = await temporaryDirectory('lead-reference');
  const root = join(scratch, 'repo');
  mkdirSync(join(root, '.mainworks'), { recursive: true });
  await gitRepo({ root });
  const credentialFile = join(scratch, 'coordinator.token');
  writeFileSync(credentialFile, token(master)); chmodSync(credentialFile, 0o600);
  writeFileSync(join(root, '.mainworks', 'master.json'), JSON.stringify(plannerMasterConfig(root, { url, repository, credentialFile, cliPath: resolve('bin/mainworks.mjs') }), null, 2));

  const approved = JSON.parse(await runCliIn(root, ['lead', 'reference', 'approve', goal, '--note', 'The owner said in chat: the base is right'])) as GoalReference;
  assert.equal(approved.state, 'approved');
  assert.deepEqual(approved.history.map(item => [item.by, item.decision, item.note]), [['master', 'approved', 'The owner said in chat: the base is right']]);
  await assert.rejects(runCliIn(root, ['lead', 'reference', 'changes', goal]), /Say what should change: lead reference changes GOAL --note TEXT/);
  const requested = JSON.parse(await runCliIn(root, ['lead', 'reference', 'changes', goal, '--note', 'Owner: wider stage'])) as GoalReference;
  assert.equal(requested.state, 'changes-requested');
  const listed = JSON.parse(await runCliIn(root, ['lead', 'reference', 'list'])) as { references: GoalReference[] };
  assert.deepEqual(listed.references.map(item => [item.path, item.state, item.history.length]), [[path, 'changes-requested', 2]]);
  await assert.rejects(runCliIn(root, ['lead', 'reference', 'approve']), /Use lead reference list/);
  // The same rows the page writes, each with who recorded it.
  assert.deepEqual((await ledgerRows('moon-base')).map(row => [row.actor, row.payload.decision, row.payload.note]), [['master', 'approved', 'The owner said in chat: the base is right'], ['master', 'changes-requested', 'Owner: wider stage']]);
});

async function runCliIn(root: string, argv: string[]) {
  const previous = process.cwd(), lines: string[] = [], log = console.log;
  process.chdir(root);
  console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
  try { await main(argv); } finally { console.log = log; process.chdir(previous); }
  return lines.join('\n');
}
