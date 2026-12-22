import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { withDatabase } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import type { ArchitectureDocument } from '../src/architecture/extract.js';
import type { Knowledge } from '../src/architecture/knowledge.js';
import { evidenceFingerprint } from '../src/architecture/rulings.js';
import { HOST, batchProducer, commit, edge, queue, queueWorkspace, registerStandIn, repository, rulingsClient } from './helpers/architecture-rulings-fixture.js';

// GY-4980: e2e:architecture-inferred-link-investigation. An engineer maps a workspace with
// `mainworks architecture`, sees its table-queue edge is only inferred, investigates it, and the
// investigator's verdict follows the edge across revisions until a new producer file changes the evidence.
const cli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const run = promisify(execFile);

test('e2e:architecture-inferred-link-investigation — the architecture command\'s inferred table-queue edge is investigated through the real launcher, server and host pump; CONFIRMED and DENIED follow the evidence across revisions', async () => {
  const store = await withDatabase('architecture-inferred-link');
  await store.init();
  const engine = new Engine(store, 120, repository);
  engine.gitRunner = null;
  const tokens = { operator: 'operator-' + 'a'.repeat(32), viewer: 'viewer-' + 'v'.repeat(32), coordinator: 'coord-' + 'c'.repeat(32) };
  const { url, close } = await listen(server(engine, [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: tokens.operator },
    { id: 'viewer', role: 'reader', sessionKind: 'human', token: tokens.viewer },
    { id: 'host-loop', role: 'coordinator', token: tokens.coordinator },
  ]));
  const scratch = await temporaryDirectory('architecture-inferred-link');
  const bin = join(scratch, 'bin'), home = join(scratch, 'home');
  mkdirSync(bin); mkdirSync(home);
  const record = join(home, 'record.jsonl');
  const { ok, asks, rulings, investigate, pass, runAsks } = rulingsClient(url, tokens);
  await registerStandIn(ok, bin, home, record);
  const repo = await gitRepo({ label: 'architecture-inferred-link-repo', files: queueWorkspace('revision one\n') });
  const { investigatorAskPump } = await import('../src/daemon/investigator-ask.js');
  const pump = investigatorAskPump(repo.root, () => HOST, (path, body) => ok(path, body, tokens.coordinator));
  const settle = () => runAsks(() => pump());
  /** The map of `revision`, extracted through the real launcher as an engineer does. */
  const map = async (revision: string, name: string) => {
    const out = join(scratch, `${name}.json`);
    const { stdout } = await run(process.execPath, [cli, 'architecture', '--repo', repo.root, '--rev', revision, '--out', out], { encoding: 'utf8', env: { ...process.env, MAINWORKS_URL: url } });
    assert.match(stdout, /components, \d+ edges at [0-9a-f]{12}/);
    return JSON.parse(readFileSync(out, 'utf8')) as ArchitectureDocument;
  };
  try {
    const one = await map('main', 'one');
    const outbox = queue(one, 'outbox')!;
    assert.ok(outbox, 'the launcher\'s map carries the inferred outbox queue edge');
    assert.equal(outbox.confidence, 'inferred');
    assert.deepEqual(outbox.evidence.map(entry => `${entry.path}:${entry.line}`), ['apps/api/src/server.ts:2', 'apps/worker/src/poll.ts:3']);

    // Post revision one's graph and verify GET /api/architecture shows the inferred edge before investigation.
    await ok('architecture/graphs', { repository, revision: one.revision, document: one }, tokens.coordinator);
    const initialMap = await ok(`architecture?repository=${repository}`, undefined, tokens.viewer) as { knowledge: Knowledge };
    assert.equal(queue(initialMap.knowledge, 'outbox')!.confidence, 'inferred');

    // A viewer sees no rulings and cannot investigate; the operator's Investigate (by revision, as the panel calls it) files one ask naming both components and the evidence.
    assert.deepEqual(await rulings(), []);
    assert.deepEqual(await asks(), []);
    const refused = await investigate({ repository, revision: one.revision, edge: edge(outbox) }, tokens.viewer);
    assert.equal(refused.status, 403);
    const filed = await investigate({ repository, revision: one.revision, edge: edge(outbox) });
    assert.equal(filed.status, 200, JSON.stringify(filed.body));
    const [ask] = filed.body.asks;
    assert.match(ask.question, /api links to worker through the outbox table as event/);
    assert.match(ask.question, /apps\/api\/src\/server\.ts:2 .*db\.insert\(outbox\)/);
    assert.match(ask.question, /apps\/worker\/src\/poll\.ts:3 .*SKIP LOCKED/);
    assert.deepEqual((await asks()).map(entry => [entry.id, entry.question]), [[ask.id, ask.question]], 'the ask is visible under /api/investigator-asks');

    // The host pump runs the investigator on the first revision's exported tree while the worktree has moved on; CONFIRMED becomes the ruling.
    const two_head = commit(repo, { 'README.md': 'revision two\n' }, 'revision two');
    const settled = await settle();
    const answered = settled.find(entry => entry.id === ask.id)!;
    assert.equal(answered.state, 'answered');
    assert.equal(answered.ruling, 'confirmed');
    const seen = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))[0];
    assert.equal(seen.readme, 'revision one\n');
    assert.equal(seen.git, false);
    assert.equal(seen.wrote, 'refused');
    const [ruling] = await rulings();
    assert.equal(ruling.ruling, 'confirmed');
    assert.equal(ruling.ask.id, ask.id);
    assert.equal(ruling.fingerprint, evidenceFingerprint(outbox.evidence));

    // The next revision with unchanged evidence keeps the ruling without a new ask: the panel shows the confirmed edge with its ask.
    const two = await map(two_head, 'two');
    await ok('architecture/graphs', { repository, revision: two.revision, document: two }, tokens.coordinator);
    const kept = await pass(two);
    assert.deepEqual(kept.asks, []);
    const mapAfterConfirm = await ok(`architecture?repository=${repository}`, undefined, tokens.viewer) as { knowledge: Knowledge };
    assert.equal(queue(mapAfterConfirm.knowledge, 'outbox')!.confidence, 'confirmed');
    assert.equal(queue(mapAfterConfirm.knowledge, 'outbox')!.ruling?.ask.id, ask.id);
    assert.deepEqual(mapAfterConfirm.knowledge.ruled_out, []);

    // A new producer file changes the evidence: the ruling lapses, the edge is inferred again, the loop files one ask and the verdict DENIED hides it under ruled out.
    const three_head = commit(repo, batchProducer, 'batch producer');
    const three = await map(three_head, 'three');
    await ok('architecture/graphs', { repository, revision: three.revision, document: three }, tokens.coordinator);
    assert.notEqual(evidenceFingerprint(queue(three, 'outbox')!.evidence), ruling.fingerprint);
    const lapsed = await pass(three);
    assert.equal(lapsed.asks.length, 1);
    const lapsedMap = await ok(`architecture?repository=${repository}`, undefined, tokens.viewer) as { knowledge: Knowledge };
    assert.equal(queue(lapsedMap.knowledge, 'outbox')!.confidence, 'inferred');
    await settle();
    const denied = (await asks()).find(entry => entry.id === lapsed.asks[0].id)!;
    assert.equal(denied.ruling, 'denied');
    const hidden = await pass(three);
    assert.deepEqual(hidden.asks, []);
    const hiddenMap = await ok(`architecture?repository=${repository}`, undefined, tokens.viewer) as { knowledge: Knowledge };
    assert.equal(queue(hiddenMap.knowledge, 'outbox'), undefined, 'the denied edge is hidden');
    assert.deepEqual(hiddenMap.knowledge.ruled_out.map(entry => [entry.table, entry.ruling.ruling, entry.ruling.ask.id]), [['outbox', 'denied', denied.id]]);
    assert.deepEqual((await rulings()).map(entry => entry.ruling), ['confirmed', 'denied']);
  } finally {
    await close();
    await store.close();
  }
});
