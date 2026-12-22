import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Work } from '../src/model.js';
import type { ChildRun } from '../src/child-runner.js';
import { spawnHeadless, type HeadlessExec } from '../src/headless-session.js';
import { readReviewLedger } from '../src/reviewer.js';
import { loadMasterConfig } from '../src/master/config.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import { headlessInventory } from '../src/session-inventory.js';
import { liveRun } from '../src/runner/registry.js';
import { readRunMeta, runAlive, runFiles } from '../src/runner/pi.js';
import { pageShotsTool, servedPageShotNames } from '../src/review-page-shots.js';
import { reviewSnapshotTool } from '../src/review-snapshot.js';
import { now, productReviewCoordinatorToken, useProductReviewFixture } from './helpers/product-review-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { apiOk } from './helpers/api.js';

// GY-5580: a headless review whose runtime process exited without a verdict held a P0 fix off main
// for 30+ minutes. The run's exit file was written, but the launcher's settle chain had not finished
// (GY-5436's sat in a live account check after its provider's limit notice), so the review ledger
// kept the request pending, the head's serve and its Postgres kept running, and nothing relaunched
// the review until its token expired. The loop's review pass now ends such a run itself: on the next
// dispatch tick the record fails with the run's exit reason, its serve and Postgres stop, and the
// review of the same head launches on the next eligible account.

const marker = 'fake-postgres-of-gy-5580';
const serve = `const postgres = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '${marker}'], { stdio: 'ignore' });
const server = require('node:http').createServer((request, response) => response.end('ok')).listen(Number(process.env.MAINWORKS_E2E_SERVE_PORT), '127.0.0.1');
const stop = () => { server.close(); postgres.kill('SIGINT'); setTimeout(() => process.exit(0), 200); };
process.once('SIGTERM', stop); process.once('SIGINT', stop);
`;

const fx = useProductReviewFixture('dead-headless-review-relaunched', {
  files: { 'README.md': 'project\n' },
  runtimes: ['claude', 'codex'],
  proof: 'integration:dead-headless-review-relaunched',
  file: 'web/pages/home.tsx',
  fileStatus: 'added',
  worktreeRoot: 'mainworks',
  headFiles: {
    'mainworks.json': JSON.stringify({ e2e: { serve: { command: 'node serve.cjs', url: 'http://127.0.0.1:{port}/', readySeconds: 30 } } }, null, 2),
    'serve.cjs': serve,
    'web/pages/home.tsx': 'export const home = true;\n',
  },
});

/** The review's serve and its Postgres stand-in, as this test can tell them apart; in one serve's process group when `group` is given. */
function serveProcesses(group?: number): string[] {
  const found: string[] = [];
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    let argv: string[], pgrp: number;
    try { argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); pgrp = Number(readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[2]); } catch { continue; }
    if ((argv[0] === 'node' && argv[1] === 'serve.cjs' || argv.includes(marker)) && (group === undefined || pgrp === group)) found.push(`${pid} ${argv.join(' ').trim()}`);
  }
  return found;
}

// The runtime exits 1 on its own (its wrapper records the exit), or its whole process group is killed so no exit is recorded.
for (const [index, how, runtime, reason] of [
  [0, 'exits 1', `process.stderr.write('the model provider closed the stream\\n'); process.exit(1)`, /exited with code 1: the model provider closed the stream/],
  [1, 'is killed without recording an exit', 'setInterval(() => {}, 1000)', /is gone without recording an exit/],
] as const) {
test(`integration:dead-headless-review-relaunched — a headless reviewer whose runtime ${how} without a verdict reads ended with its exit reason on the next tick, its serve and Postgres stop, and the same head is reviewed on the next eligible account`, { timeout: 120_000 }, async () => {
  const key = `GY-958${index}`;
  const snapshot = await temporaryDirectory('dead-headless-review-snapshot');
  const run: ChildRun = async (command, args, options) => {
    if (args.includes(reviewSnapshotTool)) return `${JSON.stringify({ directory: snapshot, takenAt: new Date().toISOString() })}\n`;
    if (command === process.execPath && args[0] === pageShotsTool) {
      const pages = args[args.indexOf('--pages') + 1].split(','), widths = args[args.indexOf('--widths') + 1].split(',').map(Number);
      return `${JSON.stringify({ shots: servedPageShotNames(pages, widths) })}\n`;
    }
    if (command !== 'git' && command !== 'node' && command !== process.execPath) throw new Error(`no ${command} here`);
    return execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env ?? process.env, timeout: options?.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  };
  // The first reviewer's runtime really runs detached and ends with no verdict; the launcher's
  // chain after it does not finish (as GY-5436's sat in its account check) until the run is stopped.
  // The relaunch's runtime keeps working until it is stopped.
  let launches = 0;
  const exec: HeadlessExec = (_command, _args, options) => {
    const first = ++launches === 1;
    const running = spawnHeadless(process.execPath, ['-e', first ? runtime : 'setInterval(() => {}, 1000)'], options);
    return first ? running.catch(error => new Promise<string>((_, reject) => options.signal.addEventListener('abort', () => reject(error), { once: true }))) : running;
  };

  const work = fx.item(key, fx.head, { type: 'feature' } as Partial<Work>);
  work.observation!.reviews = [{ id: 1, reviewer: 'code-reviewer', state: 'APPROVED', sha: fx.head, submittedAt: now() }];
  const product = { id: randomUUID(), kind: 'product' as const, provider: 'github' as const, reason: 'product review is required before this user-facing feature merges', pr: 7, sha: fx.head, baseSha: fx.base, policyRevision: 1, state: 'requested' as const, requestedAt: now(), requestedBy: 'mainworks', attempts: 0 };
  work.autoDispatch = { review: null, product, producers: [], history: [] } as Work['autoDispatch'];
  await fx.insert(work);
  const config = await loadMasterConfig(fx.root);
  const mutate = (path: string, body: unknown) => apiOk(fx.url, productReviewCoordinatorToken, path, { body });
  const effects = dispatchEffects(fx.root, config, { snapshot: async () => ({ work: [await fx.stored(work.id)], now: now() }), mutate, run, headless: exec, headlessStartupMs: 0 });
  effects.inventory = async () => headlessInventory();
  const cursor = emptyDispatchCursor(config);

  const first = await runDispatchTick(config, cursor, effects);
  assert.deepEqual(first.launched.map(entry => [entry.work, entry.profile]), [[key, 'product-claude']], JSON.stringify(first));
  const dead = await until(async () => (await readReviewLedger(fx.root)).reviews.find(record => record.key === key && record.state === 'pending' && !record.launching), 'the first review is launched', 30_000, 25);
  assert.ok(dead.serve, 'the review serves the head');
  const directory = liveRun(dead.agentName)?.run.directory;
  assert.ok(directory, 'the review run is registered');
  if (index === 1) {
    const meta = await until(() => readRunMeta(directory!), 'the reviewer runtime starts', 30_000, 25);
    process.kill(-meta.pid!, 'SIGKILL');
    await until(() => !runAlive(meta), 'the reviewer runtime is killed', 30_000, 25);
    assert.equal(existsSync(runFiles(directory!).exit), false, 'no exit was recorded');
  } else await until(() => existsSync(runFiles(directory!).exit), 'the reviewer runtime exits', 30_000, 25);
  assert.ok(liveRun(dead.agentName), 'its launcher has not settled it');
  const group = readRunMeta(dead.serve!)!.pid!;
  assert.ok(serveProcesses(group).some(line => line.includes(marker)) && serveProcesses(group).some(line => line.includes('serve.cjs')), `the serve and its Postgres still run after the reviewer exited: ${serveProcesses().join('; ')}`);

  // One cycle: the dead run reads ended with its exit reason, its serve stops, and the same head is reviewed on the next account.
  const second = await runDispatchTick(config, cursor, effects);
  const ledger = (await readReviewLedger(fx.root)).reviews.filter(record => record.key === key);
  assert.deepEqual(ledger.map(record => [record.profile, record.state]), [['product-claude', 'failed'], ['product-codex', 'pending']], JSON.stringify(second));
  assert.match(ledger[0].resolution ?? '', /^lost: the reviewer headless run \(product-claude-1[^)]*\) exited without a verdict on [0-9a-f]{12} \(.+\)/, ledger[0].resolution);
  assert.match(ledger[0].resolution ?? '', reason);
  assert.deepEqual(second.launched.map(entry => [entry.work, entry.profile]), [[key, 'product-codex']], 'the review relaunches on the next eligible account in the same cycle');
  assert.equal(ledger[1].sha, dead.sha, 'the relaunch reviews the same head');
  assert.notEqual(ledger[1].account, dead.account, 'the relaunch runs on another account');
  await until(() => !liveRun(dead.agentName), 'the dead run is released', 10_000, 25);
  assert.deepEqual(serveProcesses(group), [], 'the dead review\'s serve and its Postgres stopped');
  assert.equal(existsSync(dead.serve!), false, 'the dead review\'s serve directory is removed');

  // A working relaunch is left alone on the next cycle.
  const third = await runDispatchTick(config, cursor, effects);
  assert.deepEqual(third.launched, [], JSON.stringify(third));
  assert.equal((await readReviewLedger(fx.root)).reviews.find(record => record.id === ledger[1].id)?.state, 'pending');
  liveRun(ledger[1].agentName)?.run.cancel('the test is over');
  await fx.settled(ledger[1].id, 30_000);
  await until(() => serveProcesses().length === 0, 'no serve or Postgres from either review is left running', 20_000, 50);
});
}
