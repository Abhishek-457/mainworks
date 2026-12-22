import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import type { Work } from '../src/model.js';
import type { ChildRun } from '../src/child-runner.js';
import { defaultChildRun } from '../src/child-runner.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { launchReview, reconcileReviews } from '../src/reviewer.js';
import { loadMasterConfig } from '../src/master/config.js';
import { pageShotsTool } from '../src/review-page-shots.js';
import { reviewSnapshotTool } from '../src/review-snapshot.js';
import { now, useProductReviewFixture } from './helpers/product-review-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5515: product reviews whose page capture failed left Postgres processes running, and each next
// reviewer started its own beside them. Two things run a Postgres for a review: the head's serve
// (scripts/e2e-serve.mjs, a node control plane over a Postgres child it stops on its way out) and
// the capture script itself (scripts/product-review-pages.mjs, which serves the review worktree's
// built dashboard on its own embedded Postgres, src/e2e/realistic-seed-server.ts). Here both are
// shaped that way — a node parent and a Postgres-like child that, like a postmaster, does not end
// when its parent is killed — and the capture really runs and fails: it exits non-zero, or it
// outlives its limit and is killed. Once the review run has ended, none of them may still run.
// The same holds for a review run stopped because its item went back for rework.

const marker = 'fake-postgres-of-gy-5515';
const postgresChild = (who: string) => `require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '${marker}-${who}'], { stdio: 'ignore' })`;

const serve = `const postgres = ${postgresChild('serve')};
const server = require('node:http').createServer((request, response) => response.end('ok')).listen(Number(process.env.MAINWORKS_E2E_SERVE_PORT), '127.0.0.1');
const stop = () => { server.close(); postgres.kill('SIGINT'); setTimeout(() => process.exit(0), 200); };
process.once('SIGTERM', stop); process.once('SIGINT', stop);
`;

const fx = useProductReviewFixture('failed-product-review-stops-its-serve', {
  files: { 'README.md': 'project\n' },
  runtimes: ['claude'],
  proof: 'unit:failed-product-review-stops-its-serve',
  file: 'web/pages/home.tsx',
  fileStatus: 'added',
  worktreeRoot: 'mainworks',
  headFiles: {
    'mainworks.json': JSON.stringify({ e2e: { serve: { command: 'node serve.cjs', url: 'http://127.0.0.1:{port}/', readySeconds: 30 } } }, null, 2),
    'serve.cjs': serve,
    'web/pages/home.tsx': 'export const home = true;\n',
    'src/server/routes/work.ts': 'export const work = true;\n',
  },
});

/** Every process the review started that this test can tell apart: the serve's node and both Postgres stand-ins. */
function reviewProcesses(): string[] {
  const found: string[] = [];
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    let argv: string[];
    try { argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { continue; }
    if (argv[0] === 'node' && argv[1] === 'serve.cjs' || argv.some(arg => arg.startsWith(`${marker}-`))) found.push(`${pid} ${argv.join(' ').trim()}`);
  }
  return found;
}

/** Git and node as the launch runs them; the snapshot tool answers with a directory; the capture tool's own invocation runs `capture`. */
const runWith = (capture: string, snapshot: string, seen: { during: string[] }): ChildRun => async (command, args, options) => {
  if (args.includes(reviewSnapshotTool)) return `${JSON.stringify({ directory: snapshot, takenAt: new Date().toISOString() })}\n`;
  if (command === process.execPath && args[0] === pageShotsTool) {
    seen.during = reviewProcesses();
    return defaultChildRun(command, ['-e', capture, '--', ...args.slice(1)], options);
  }
  if (command !== 'git' && command !== 'node' && command !== process.execPath) throw new Error(`no ${command} here`);
  return execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env ?? process.env, timeout: options?.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
};

const withFiles = (work: Work, files: string[]) => ({ ...work, observation: { ...work.observation!, files, scopeFiles: files.map(path => ({ path, status: 'added', sha: work.candidate!.sha, additions: 1, deletions: 0, binary: false })) } }) as Work;

for (const [index, how, capture, limitMs] of [
  // As the real script does in its finally: it stops its Postgres, then exits non-zero.
  [0, 'exits non-zero', `const postgres = ${postgresChild('capture')}; console.error('the browser would not start'); postgres.on('exit', () => process.exit(3)); postgres.kill('SIGINT');`, undefined],
  [1, 'times out', `${postgresChild('capture')}; setInterval(() => {}, 1000);`, 3_000],
] as const) {
  test(`unit:failed-product-review-stops-its-serve — a page capture that ${how} leaves no serve or Postgres from the review running once the review run has ended`, { timeout: 120_000 }, async () => {
    const snapshot = await temporaryDirectory('failed-product-review-stops-its-serve-snapshot');
    const seen = { during: [] as string[] };
    const work = await fx.insert(withFiles(fx.item(`GY-971${index}`, fx.head), ['web/pages/home.tsx', 'src/server/routes/work.ts']));
    const exec: HeadlessExec = async () => { throw new Error('no reviewer session is started when the capture fails'); };
    await assert.rejects(launchReview(fx.root, work, 'product-claude', [], now(), { run: runWith(capture, snapshot, seen), headless: exec, product: true, ...(limitMs ? { pageShotsLimitMs: limitMs } : {}) }),
      new RegExp(`could not be captured: the capture script ${how === 'times out' ? 'ran out of time' : 'exited with code 3'}`));
    assert.ok(seen.during.some(line => line.includes('node serve.cjs')) && seen.during.some(line => line.includes(`${marker}-serve`)), `the head was served while its pages were captured: ${seen.during.join('\n')}`);
    assert.deepEqual(reviewProcesses(), [], 'the serve, its Postgres and the capture\'s Postgres stopped with the review run');
    assert.equal((await fx.stored(work.id)).productReview?.verdict, 'could-not-run');
  });
}

test('unit:failed-product-review-stops-its-serve — a review run stopped because its item went back for rework leaves no serve or Postgres running', { timeout: 120_000 }, async () => {
  const snapshot = await temporaryDirectory('failed-product-review-stops-its-serve-snapshot');
  const work = await fx.insert(withFiles(fx.item('GY-9712', fx.head), ['src/server/routes/work.ts']));
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const exec: HeadlessExec = (_command, _args, options) => new Promise((_, reject) => {
    started();
    options.signal.addEventListener('abort', () => reject(new Error('the run was stopped')), { once: true });
  });
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runWith('', snapshot, { during: [] }), headless: exec, product: true });
  await running;
  assert.ok(reviewProcesses().some(line => line.includes(`${marker}-serve`)), 'the head is served while the reviewer walks it');
  // The item went back for rework: its candidate moved, so the loop's reconcile closes the stale run.
  const reworked = { ...work, candidate: { ...work.candidate!, sha: fx.base } } as Work;
  await reconcileReviews(fx.root, await loadMasterConfig(fx.root), { work: [reworked], agents: [] });
  await fx.settled(launched.review, 30_000);
  assert.deepEqual(reviewProcesses(), [], 'the serve and its Postgres stopped with the run');
});
