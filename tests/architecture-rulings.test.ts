import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { withDatabase } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { extractArchitecture } from '../src/architecture/extract.js';
import { evidenceFingerprint, type AskView } from '../src/architecture/rulings.js';
import { maxAsksPerPass } from '../src/server/architecture-rulings.js';
import { HOST, repository, batchProducer, commit, component, edge, evasive, queue, queueWorkspace, registerStandIn, rulingsClient, secondReceiptsPoller, sixQueues, tables, unparseable } from './helpers/architecture-rulings-fixture.js';

test('integration:architecture-rulings — Investigate files one read-only ask naming both components and the evidence; CONFIRMED and DENIED become rulings that stand while the evidence holds, lapse when it changes, and bound the loop to five asks a pass', async () => {
  const store = await withDatabase('architecture-rulings');
  await store.init();
  const engine = new Engine(store, 120, repository);
  engine.gitRunner = null;
  const tokens = {
    operator: 'operator-' + 'a'.repeat(32), viewer: 'viewer-' + 'v'.repeat(32), coordinator: 'coord-' + 'c'.repeat(32), master: 'master-' + 'm'.repeat(32),
  };
  const { url, close } = await listen(server(engine, [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: tokens.operator },
    { id: 'viewer', role: 'reader', sessionKind: 'human', token: tokens.viewer },
    { id: 'host-loop', role: 'coordinator', token: tokens.coordinator },
  ]));
  const bin = await temporaryDirectory('architecture-rulings-bin');
  const claudeHome = await temporaryDirectory('architecture-rulings-home');
  const record = join(claudeHome, 'record.jsonl');
  const { ok, asks, rulings, investigate, pass, view, runAsks } = rulingsClient(url, tokens);
  await ok('operator-agents', { id: 'master', displayName: 'Master', capabilities: [], scope: { repositories: [repository], workItems: ['*'] }, token: tokens.master, reason: 'Test master' });
  await registerStandIn(ok, bin, claudeHome, record);
  const repo = await gitRepo({ label: 'architecture-rulings-repo', files: queueWorkspace('revision one\n') });
  const { investigatorAskPump } = await import('../src/daemon/investigator-ask.js');
  const pump = investigatorAskPump(repo.root, () => HOST, (path, body) => ok(path, body, tokens.coordinator));
  const settle = () => runAsks(() => pump());
  const document = async (revision: string) => extractArchitecture({ repo: repo.root, revision, cacheDir: join(repo.root, '.git', 'architecture-cache') });

  try {
    const one = await document(repo.head);
    const outbox = queue(one, 'outbox');
    assert.ok(outbox, 'the outbox queue edge api -> worker is in the document');
    assert.equal(outbox.confidence, 'inferred');
    assert.deepEqual(outbox.evidence.map(entry => `${entry.path}:${entry.line}`), ['apps/api/src/server.ts:2', 'apps/worker/src/poll.ts:3']);
    assert.equal(one.edges.filter(entry => entry.confidence === 'inferred').length, 1);

    // AC-3: a viewer reads rulings and asks but cannot investigate; the operator, the master and the loop can.
    assert.deepEqual(await rulings(), []);
    assert.deepEqual(await asks(), []);
    const refused = await investigate({ repository, document: one, edge: edge(outbox) }, tokens.viewer);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /viewer reads rulings/);
    assert.deepEqual(await asks(), [], 'a refused investigation files nothing');
    const wrong = await investigate({ repository, document: one, edge: { from: component(one, '@huck/api').id, to: component(one, '@huck/db').id, kind: 'import', table: null } });
    assert.equal(wrong.status, 404, 'only an inferred link can be investigated');
    assert.match(wrong.body.error, /Only an inferred link/);
    const otherTable = await investigate({ repository, document: one, edge: { from: outbox.from, to: outbox.to, kind: outbox.kind, table: 'jobs' } });
    assert.equal(otherTable.status, 404, 'the table tells two queues between the same components apart');

    // AC-1: Investigate files one ask; the question names both components and the evidence.
    const first = await investigate({ repository, document: one, edge: edge(outbox) });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const filed = first.body.asks as AskView[];
    assert.equal(filed.length, 1);
    assert.deepEqual(await asks(), filed, 'the ask is visible under /api/investigator-asks');
    assert.equal(filed[0]!.state, 'pending');
    assert.equal(filed[0]!.by, 'operator');
    assert.equal(filed[0]!.revision, one.revision);
    assert.equal(filed[0]!.from_name, 'api');
    assert.equal(filed[0]!.to_name, 'worker');
    assert.equal(filed[0]!.table, 'outbox');
    assert.equal(filed[0]!.fingerprint, evidenceFingerprint(outbox.evidence));
    assert.match(filed[0]!.question, /api links to worker through the outbox table as event, and cannot see through it\. Evidence: apps\/api\/src\/server\.ts:2 .*db\.insert\(outbox\).*; apps\/worker\/src\/poll\.ts:3 .*SKIP LOCKED.*\. Read this revision and decide whether api really depends on worker this way at runtime\. Start your summary with CONFIRMED or DENIED/);
    const firstView = await view(one);
    assert.equal(queue(firstView, 'outbox')!.confidence, 'inferred', 'an open ask rules nothing yet');
    assert.equal(queue(firstView, 'outbox')!.ask?.id, filed[0]!.id, 'the panel sees the open ask on the edge');
    const again = await investigate({ repository, document: one, edge: edge(outbox) });
    assert.equal(again.status, 409);
    assert.match(again.body.error, /already has an open investigation/);
    assert.deepEqual(await asks(), filed, 'a second Investigate files no second ask');

    // AC-3: the ask runs read-only on the revision's exported tree, as investigator asks do today — the worktree has moved on to revision two before the pump runs.
    const two_head = commit(repo, { 'README.md': 'revision two\n' }, 'revision two');
    const [answered] = (await settle()).filter(ask => ask.id === filed[0]!.id) as AskView[];
    assert.equal(answered.state, 'answered');
    assert.equal(answered.ruling, 'confirmed');
    assert.equal(answered.host, HOST);
    assert.deepEqual(answered.note, { summary: 'CONFIRMED: the api inserts and the worker polls the same table.', evidence: ['apps/api/src/server.ts:2', 'apps/worker/src/poll.ts:3'] });
    const seen = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))[0];
    assert.equal(seen.git, false, 'the checkout is an exported tree, not the repository');
    assert.equal(seen.wrote, 'refused', 'the investigator cannot change its checkout');
    assert.equal(seen.readme, 'revision one\n', 'the tree is the ask\'s revision, not the worktree head');
    assert.match(seen.subject, new RegExp(`on a copy of repository ${repository} at ${one.revision}`));
    assert.equal(seen.question, filed[0]!.question);
    assert.ok(seen.argv.includes('-p'), 'headless');
    assert.equal(seen.argv[seen.argv.indexOf('--allowedTools') + 1], 'Read,Grep,Glob');

    // AC-1: the ruling turns the edge confirmed with the ask linked; the next revision keeps it without a new ask.
    const two = await document(two_head);
    assert.equal(queue(two, 'outbox')!.evidence.length, 2, 'revision two leaves the evidence unchanged');
    const [ruling] = await rulings();
    assert.equal(ruling!.ruling, 'confirmed');
    assert.equal(ruling!.reason, answered.note.summary);
    assert.equal(ruling!.ask.id, answered.id);
    assert.equal(ruling!.fingerprint, evidenceFingerprint(outbox.evidence));
    assert.equal(ruling!.by, 'host-loop');
    const nextPass = await pass(two);
    assert.deepEqual(nextPass.asks, [], 'the loop files no ask for an edge with a standing ruling');
    const confirmed = queue(await view(two), 'outbox')!;
    assert.equal(confirmed.confidence, 'confirmed');
    assert.equal(confirmed.ruling?.ask.id, answered.id, 'the confirmed edge links its ask');
    assert.equal(confirmed.ruling?.reason, answered.note.summary);
    const confirmedView = await view(two);
    assert.deepEqual(confirmedView.ruled_out, []);
    const { schema, edges, ruled_out, components, ...rest } = confirmedView;
    assert.deepEqual({ ...rest, schema: two.schema, edges: two.edges, components: two.components, ruled_out: undefined }, { ...two, ruled_out: undefined }, 'the knowledge base adds each component\'s district and purpose, the rulings on the edges and nothing else');
    assert.deepEqual(components.map(({ purpose, ...own }) => own), two.components, 'each component is the document\'s, plus its purpose');
    assert.deepEqual(components.map(entry => entry.purpose), two.components.map(entry => entry.responsibility.text));
    const standing = await investigate({ repository, document: two, edge: edge(outbox) });
    assert.equal(standing.status, 409);
    assert.match(standing.body.error, /already confirmed by an investigation/);

    // GET /api/architecture answers the knowledge base: the confirmed link carries the ruling and its ask.
    await ok('architecture/graphs', { repository, revision: two_head, document: two }, tokens.coordinator);
    const mapReply = await ok(`architecture?repository=${repository}`, undefined, tokens.viewer);
    assert.equal(queue(mapReply.knowledge, 'outbox')!.ruling!.ask.id, answered.id);
    assert.deepEqual([queue(mapReply.knowledge, 'outbox')!.confidence, mapReply.knowledge.schema], ['confirmed', 'mainworks.knowledge/1']);
    assert.equal((await asks()).length, 1);

    // AC-2: a new producer file changes the evidence; the ruling lapses, the edge is inferred again and the loop files one new ask.
    const three_head = commit(repo, batchProducer, 'batch producer');
    const three = await document(three_head);
    const changed = queue(three, 'outbox')!;
    assert.ok(changed.evidence.some(entry => entry.path === 'apps/api/src/batch.ts'), 'the new producer file is in the evidence');
    assert.notEqual(evidenceFingerprint(changed.evidence), ruling!.fingerprint);
    const lapsed = await pass(three);
    assert.equal(lapsed.asks.length, 1, 'the lapsed edge is inferred again and gets one new ask');
    assert.equal(lapsed.asks[0]!.fingerprint, evidenceFingerprint(changed.evidence));
    assert.equal(lapsed.asks[0]!.by, 'host-loop');
    const lapsedView = await view(three);
    assert.equal(queue(lapsedView, 'outbox')!.confidence, 'inferred');
    assert.equal(queue(lapsedView, 'outbox')!.ruling, undefined, 'the old ruling no longer applies');
    assert.equal(queue(lapsedView, 'outbox')!.ask?.id, lapsed.asks[0]!.id);
    const deniedAsk = (await settle()).find(ask => ask.id === lapsed.asks[0]!.id)!;
    assert.equal(deniedAsk.ruling, 'denied');
    assert.match((deniedAsk.note as { summary: string }).summary, /^DENIED: /);
    // AC-2: a DENIED ruling hides the edge and lists it under ruled out, and stands.
    const hidden = await pass(three);
    assert.deepEqual(hidden.asks, []);
    const hiddenView = await view(three);
    assert.equal(queue(hiddenView, 'outbox'), undefined, 'a denied edge is hidden');
    assert.equal(hiddenView.ruled_out.length, 1);
    assert.equal(hiddenView.ruled_out[0]!.table, 'outbox');
    assert.equal(hiddenView.ruled_out[0]!.ruling.ruling, 'denied');
    assert.equal(hiddenView.ruled_out[0]!.ruling.ask.id, deniedAsk.id);
    assert.deepEqual(hiddenView.ruled_out[0]!.evidence, changed.evidence);
    assert.deepEqual((await rulings()).map(entry => [entry.ruling, entry.ask.id]).sort(), [['confirmed', answered.id], ['denied', deniedAsk.id]].sort());

    // AC-2: the loop files at most five asks a pass and none for an edge with a standing ruling or an open ask; AC-3: the master investigates too.
    const four_head = commit(repo, sixQueues, 'six queues');
    const four = await document(four_head);
    assert.equal(four.edges.filter(entry => entry.confidence === 'inferred').length, 7, 'six new queue edges beside the denied outbox');
    const posts = queue(four, 'posts')!;
    assert.deepEqual(posts.evidence.map(entry => entry.path), ['apps/api/src/queues.ts', 'apps/worker/src/queues.ts']);
    const masters = await investigate({ repository, document: four, edge: edge(posts) }, tokens.master);
    assert.equal(masters.status, 200, JSON.stringify(masters.body));
    assert.equal(masters.body.asks.length, 1);
    assert.equal(masters.body.asks[0].by, 'master');
    assert.equal(masters.body.asks[0].table, 'posts');
    const firstPass = await pass(four);
    assert.equal(maxAsksPerPass, 5);
    assert.equal(firstPass.asks.length, 5, 'five asks a pass');
    assert.deepEqual(new Set(firstPass.asks.map(ask => ask.table)), new Set(tables.slice(0, 5)), 'five remaining queues filed');
    const secondPass = await pass(four);
    assert.deepEqual(secondPass.asks, [], 'the sixth queue has the master\'s open ask, so nothing is left to file');
    const secondPassView = await view(four);
    assert.equal(queue(secondPassView, 'posts')!.ask?.id, masters.body.asks[0].id);
    assert.equal(queue(secondPassView, 'tickets')!.ask?.id, firstPass.asks.find(a => a.table === 'tickets')!.id);
    assert.equal(queue(secondPassView, 'outbox'), undefined, 'the denied outbox edge is never filed nor shown');
    assert.equal((await asks()).length, 8, 'every ask is on record');

    // A failed investigator run records its failure and rules nothing; an answer without a verdict rules nothing:
    // neither is retried automatically on the same revision, and a later revision asks again.
    const settled = await settle();
    assert.deepEqual(settled.filter(ask => ask.table !== 'outbox').map(ask => ask.ruling), ['confirmed', 'confirmed', 'confirmed', 'confirmed', 'confirmed', 'confirmed'], 'the six queues are confirmed');
    assert.equal((await rulings()).length, 8);
    const five_head = commit(repo, { ...unparseable, ...secondReceiptsPoller }, 'second receipts poller');
    const five = await document(five_head);
    const receipts = queue(five, 'receipts')!;
    assert.ok(receipts.evidence.some(entry => entry.path === 'apps/worker/src/receipts.ts'), 'a new consumer file changes the evidence');
    const failedPass = await pass(five);
    assert.deepEqual(failedPass.asks.map(ask => ask.table), ['receipts']);
    assert.equal(queue(await view(five), 'receipts')!.ruling, undefined, 'the confirmed ruling on the old evidence lapsed');
    const failed = (await settle()).find(ask => ask.id === failedPass.asks[0]!.id)!;
    assert.equal(failed.state, 'failed');
    assert.equal(failed.ruling, null);
    assert.match((failed.note as { failure: string }).failure, /^The investigator's answer could not be read: /);
    const sameRevAfterFail = await pass(five);
    assert.deepEqual(sameRevAfterFail.asks, [], 'a failed ask is not retried automatically on the same revision');
    assert.equal(queue(await view(five), 'receipts')!.confidence, 'inferred', 'a failed ask rules nothing');
    const six_head = commit(repo, evasive, 'evasive', ['apps/api/src/unparseable.ts']);
    const six = await document(six_head);
    assert.deepEqual((await pass(six)).asks.map(ask => ask.table), ['receipts'], 'a later revision asks again after a failed ask');
    await settle();
    const evasiveAsk = (await asks()).filter(ask => ask.table === 'receipts').at(-1)!;
    assert.equal(evasiveAsk.state, 'answered');
    assert.equal(evasiveAsk.ruling, null, 'an answer without CONFIRMED or DENIED rules nothing');
    assert.deepEqual((await pass(six)).asks, [], 'a verdict-less answer is not retried automatically on the same revision');
    const seven_head = commit(repo, {}, 'plain', ['apps/api/src/evasive.ts']);
    const seven = await document(seven_head);
    assert.deepEqual((await pass(seven)).asks.map(ask => ask.table), ['receipts']);
    await settle();
    const last = (await asks()).filter(ask => ask.table === 'receipts').at(-1)!;
    assert.equal(last.ruling, 'confirmed');
    await pass(seven);
    const final = queue(await view(seven), 'receipts')!;
    assert.equal(final.confidence, 'confirmed');
    assert.equal(final.ruling?.ask.id, last.id);
    assert.equal((await asks()).length, 11);
    assert.deepEqual((await ok(`investigator-asks?repository=${repository}&id=${last.id}`, undefined, tokens.viewer)).ask.id, last.id, 'GET /api/investigator-asks?id returns the selected ask');
    assert.equal((await rulings()).length, 9, 'six queues, outbox twice and receipts once stand');
    assert.deepEqual((await rulings()).filter(entry => entry.table === 'receipts').map(entry => entry.fingerprint === evidenceFingerprint(receipts.evidence)), [false, true], 'the receipts ruling on the old evidence stays on record and the new evidence has its own');
  } finally {
    await close();
    await store.close();
  }
});
