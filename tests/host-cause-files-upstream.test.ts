// Bound proof for GY-5085 AC-1: a host cause the batch gate or its diagnostics hits on an install for
// another repository is Mainworks's to hear of, never that repository's work. With an upstream install
// configured, exactly one item reaches it and none is created in the managed install; without one,
// nothing is filed anywhere and lead status shows one attention line naming the cause and its fix. On
// Mainworks's own install the item is still filed locally.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gateRecordPath, readGateRecord } from '../src/batch-gate.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { emptyDaemonState, writeDaemonState, type DaemonState } from '../src/daemon/state.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { upstreamFiler, type FaultItem } from '../src/daemon/control-plane.js';
import { hostCausesClearPath } from '../src/dispatch/cursor.js';
import { Engine } from '../src/engine.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Work } from '../src/model.js';
import { mainworksRepository } from '../src/scenarios.js';
import { server } from '../src/server.js';
import { apiOk } from './helpers/api.js';
import { gateWorld, gitEnv } from './helpers/gate-world.js';
import { listen } from './helpers/http-server.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { mergeTrialRunFixture } from './helpers/merge-writer-cycle.js';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const managed = 'owner/game';
const key = 'host-cause:missing tool docker';
const cases = ['smoke', 'orders', 'invoices'];
const day = 24 * 60 * 60_000;
/** What the trial reports on a host without docker: each case's command cannot start. */
const enoent = (id: string) => `step 1 ${id}: the command could not start: spawn docker ENOENT`;
type Test = { after(fn: () => unknown): void };
type Attention = { subject: string; text: string; next: string };

/** A stub upstream install: it refuses the first `refuse` filings with a 503, as one restarting does, and answers each later one with a key of its own. */
async function upstreamStub(t: Test, refuse = 0) {
  const filed: { key: string; auth: string; item: FaultItem }[] = [], refused: string[] = [];
  const plane = await listen((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      if (refused.length < refuse) { refused.push(String(request.headers['idempotency-key'])); response.writeHead(503, { 'Content-Type': 'application/json' }).end('{"starting":true}'); return; }
      filed.push({ key: String(request.headers['idempotency-key']), auth: String(request.headers.authorization), item: JSON.parse(body) });
      response.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ key: `GY-${100 + filed.length}` }));
    });
  }, t);
  return { filed, refused, url: plane.url };
}

/**
 * One install for `repository`: its control plane on a real temporary Postgres behind the loop's HTTP server
 * (the loop files work there as production does), a repository whose three cases need docker, and the loop's
 * gate step over them. `upstream` names the upstream install the loop files Mainworks faults to.
 */
async function gateInstall(t: Test, label: string, repository: string, upstream?: { url: string; credentialFile: string }) {
  const store = await withDatabase(label, { migrated: true });
  await store.init();
  t.after(() => store.close());
  const token = `${label}-operator-`.padEnd(40, 'x');
  const plane = await listen(server(new Engine(store, 120, repository), [{ id: 'operator', role: 'admin', token }]), t);
  const caseFile = (id: string) => JSON.stringify({ id, title: id, target: 'any', required: false, steps: [{ kind: 'command', name: id, run: `docker run --rm ${label}-${id}` }] });
  // Nothing lands past the verified base, so the first step's gate is idle and only the day's scheduled run sees the cases.
  const world = await gateWorld(label, { repository, change: async () => {}, files: {
    'mainworks.json': JSON.stringify({ gate: { core: ['smoke'] } }),
    ...Object.fromEntries(cases.map(id => [`e2e/cases/${id}.json`, caseFile(id)])),
  } });
  world.advance(day);
  const config = loopConfig({ repository, url: plane.url, hostId: 'game-host', credentialFile: join(world.base, 'coordinator.token') });
  const state = emptyDaemonState(config);
  const lines: string[] = [];
  const trial = async (_commit: string, _files: readonly string[], item: { criteria: { proofs: string[] }[] }) => (mergeTrialRunFixture({
    build: 'pass', tests: { passed: 1, failed: [], files: 0 },
    e2e: item.criteria.flatMap(criterion => criterion.proofs).filter(proof => proof.startsWith('e2e:')).map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 1, failingStep: enoent(proof.slice(4)) })),
  }) as unknown as MergeTrialRun);
  const effects = {
    mergeWriter: world.reads({
      trial,
      createWork: (input, idempotencyKey) => apiOk(plane.url, token, 'work', { body: input, key: idempotencyKey }),
      note: (item, text, idempotencyKey) => apiOk(plane.url, token, `work/${item.id}/request`, { body: { type: 'note', reason: text }, key: idempotencyKey }),
    }),
    persist: (state: DaemonState) => writeDaemonState(config, state),
    ...(upstream ? { fileUpstream: upstreamFiler(upstream) } : {}),
  } as unknown as DaemonEffects;
  const items = () => store.list();
  return {
    world, config, state, lines, store, items,
    /** One loop cycle's gate step — the gate and the scheduled diagnostics — then the state persisted, as the cycle does. */
    step: async () => {
      const flights = await batchGateStep({ state, effects, snapshot: { work: await items(), now: new Date(world.now()).toISOString() }, now: world.now, log: line => lines.push(line), config });
      await Promise.all([flights!.gate, flights!.diagnostics]);
      await effects.persist!(state);
    },
    /** The attention lines lead status shows, read from the persisted state as the command reads it. */
    attention: async (): Promise<Attention[]> => (await masterStatusReport(world.coordinator, config, async () => ({ work: [], now: new Date().toISOString() }),
      async (command, args) => command === 'git' ? execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv }) : '')).attention,
    gate: () => readGateRecord(gateRecordPath(world.coordinator)),
  };
}

test('e2e:host-cause-files-upstream — with an upstream configured, three cases hitting spawn docker ENOENT file exactly one item to the upstream stub, none into the managed install, and later gate runs file nothing new', { timeout: 180_000 }, async t => {
  const upstream = await upstreamStub(t, 1);
  const credentialFile = join(await temporaryDirectory('host-cause-upstream-credential'), 'upstream.token');
  await writeFile(credentialFile, 'u'.repeat(40), { mode: 0o600 });
  const install = await gateInstall(t, 'host-cause-upstream', managed, { url: upstream.url, credentialFile });

  // The day's scheduled run: every case's command cannot start for the missing tool. The upstream is restarting and refuses
  // the filing: nothing is filed anywhere, and one line stands saying so.
  await install.step();
  assert.deepEqual(upstream.refused, [key], 'the upstream install is asked once, by the fault\'s key');
  assert.deepEqual(await install.items(), [], 'nothing is filed into the managed install');
  const refused = (await install.attention()).filter(line => /missing tool docker/.test(line.text));
  assert.equal(refused.length, 1, 'one attention line stands for the refused filing');
  assert.match(refused[0]!.text, /hit one host cause \(missing tool docker\) across 3 cases: e2e:invoices, e2e:orders, e2e:smoke\. Fix: Install docker on \S+ on the launch PATH\. Could not file it to the upstream install: the upstream install refused it \(503\)/);
  assert.equal(refused[0]!.next, 'The next gate or diagnostics run that hits the cause asks the upstream install again an hour later; once the host is fixed, the Lead clears this line with mainworks lead host-causes clear');

  // A day later the scheduled run hits the cause again and the upstream, now up, takes it: exactly one item, by the fault's key, with the credential.
  install.world.advance(day);
  await install.step();
  assert.deepEqual(upstream.filed.map(entry => entry.key), [key], 'exactly one item reaches the upstream install');
  const filed = upstream.filed[0]!;
  assert.equal(filed.item.title, 'Host cause: missing tool docker');
  assert.equal(filed.item.faultKey, key);
  assert.equal(filed.item.type, 'chore');
  assert.equal(filed.auth, `Bearer ${'u'.repeat(40)}`, 'the filing carries the upstream credential');
  assert.match(filed.item.description, /^next: operator — Install docker on \S+ on the launch PATH\n\nThe scheduled full run against the verified commit [0-9a-f]{40} hit one host cause \(missing tool docker\) across 3 cases: e2e:invoices, e2e:orders, e2e:smoke\./);
  assert.deepEqual(filed.item.criteria.flatMap(criterion => criterion.proofs), ['manual:host-cause-resolved', 'manual:batch-gate-repaired', 'e2e:work-item-intake'], 'the item binds the proofs Mainworks\'s own install judges');
  assert.deepEqual(await install.items(), [], 'nothing is filed into the managed install');
  assert.equal((await install.attention()).filter(line => /missing tool docker/.test(line.text)).length, 0, 'a filed cause raises no line');

  // A change lands: the gate's verdict hits the cause in smoke, exempts it as a known red and files nothing new, nor does its post-verify sweep.
  await install.world.commit('src/orders.ts', 'export const orders = 1;\n', 'orders 1');
  await install.step();
  assert.equal(install.gate()!.verified, (await install.world.git(['rev-parse', 'origin/main'])).trim(), 'the batch verifies with its known red exempt');
  await install.step();
  assert.equal(install.gate()!.swept, install.gate()!.verified, 'the post-verify sweep ran on the verified commit');
  assert.equal(upstream.filed.length, 1, 'a second gate run files nothing new');
  assert.deepEqual(await install.items(), [], 'still nothing is filed into the managed install');

  // The Lead clears the host causes and the cause comes back a day later: the upstream already holds the item, so it is not asked again and no line stands.
  await writeFile(hostCausesClearPath(install.config), `${new Date(install.world.now() + 1000).toISOString()}\n`, { mode: 0o600 });
  install.world.advance(day);
  await install.step();
  assert.equal(upstream.filed.length, 1, 'a cleared cause that returns is not filed to the upstream install again');
  assert.equal((await install.attention()).filter(line => /missing tool docker/.test(line.text)).length, 0, 'and raises no line');
});

test('e2e:host-cause-files-upstream — without an upstream, nothing is filed anywhere and lead status shows one attention line naming the cause and its fix until the Lead clears it', { timeout: 180_000 }, async t => {
  const install = await gateInstall(t, 'host-cause-no-upstream', managed);
  await install.step();
  await install.step();
  assert.deepEqual(await install.items(), [], 'nothing is filed into the managed install');
  const attention = (await install.attention()).filter(line => /missing tool docker/.test(line.text));
  assert.equal(attention.length, 1, 'one attention line for the cause');
  assert.equal(attention[0]!.subject, 'the batch gate');
  assert.match(attention[0]!.text, /hit one host cause \(missing tool docker\) across 3 cases: e2e:invoices, e2e:orders, e2e:smoke\. Fix: Install docker on \S+ on the launch PATH\. No upstream install is configured \(upstream in master\.json\), so it is not filed; report it to Mainworks, never as work in owner\/game$/);
  assert.equal(attention[0]!.next, 'Once the host is fixed, the Lead clears this line with mainworks lead host-causes clear');

  // The Lead clears the host causes: the line drops, and the next day's run, hitting the cause again, raises exactly one anew.
  await writeFile(hostCausesClearPath(install.config), `${new Date(install.world.now() + 1000).toISOString()}\n`, { mode: 0o600 });
  await install.step();
  assert.equal((await install.attention()).filter(line => /missing tool docker/.test(line.text)).length, 0, 'the clear drops the line');
  install.world.advance(day);
  await install.step();
  assert.equal((await install.attention()).filter(line => /missing tool docker/.test(line.text)).length, 1, 'a run a day later hits the cause again and raises one line anew');
  assert.deepEqual(await install.items(), [], 'still nothing is filed into the managed install');
});

test('e2e:host-cause-files-upstream — on Mainworks\'s own install the item is still filed locally', { timeout: 180_000 }, async t => {
  const install = await gateInstall(t, 'host-cause-own-install', mainworksRepository);
  await install.step();
  const items = await install.items();
  assert.equal(items.length, 1, 'the item is filed into Mainworks\'s own install');
  const item = items[0] as Work;
  assert.equal(item.faultKey, key);
  assert.equal(item.title, 'Host cause: missing tool docker');
  assert.equal(item.stage, 'backlog');
});
