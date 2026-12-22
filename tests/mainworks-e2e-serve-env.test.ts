import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { ChildRun } from '../src/child-runner.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { runTrialE2eCases } from '../src/merge-writer/e2e-trial.js';
import { serveReviewHead } from '../src/review-serve.js';
import { reviewSnapshotTool } from '../src/review-snapshot.js';
import { launchReview, serveStarter } from '../src/reviewer.js';
import { freePort } from '../src/serve-app.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { legacyPrefix, oldRepositoryConfigName } from '../bin/legacy-names.mjs';

// GY-5333: GY-5025 renames the former prefix's E2E_* names to MAINWORKS_E2E_* in scripts/e2e-serve.mjs and
// the former declaration file to mainworks.json. A control plane serves a head from either side of that
// rename: review-serve, reviewer and e2e-trial hand its serve command the MAINWORKS_E2E_* names beside
// the former ones, and read its declaration from mainworks.json or from the former file. The former
// names are spelled through bin/legacy-names.mjs, the one module that may (GY-5025).
// Each test launches a head that reads one family of names alone, as the real serve reads the
// older names before the rename and the newer ones after it.
// GY-3652: a managed worktree root is refused on a tmpfs and is local-only, so the review's
// checkouts live under the checkout and the trial keeps this file on this machine.

const variables = ['E2E_SERVE_PORT', 'E2E_TOKEN', 'E2E_SNAPSHOT', 'E2E_REPOSITORY_ROOT'] as const;

/** A head as its serve names its variables: the port variable it reads, and the file it declares its serve in. */
interface Head { readonly port: string; readonly file: string }
const older: Head = { port: `${legacyPrefix}_E2E_SERVE_PORT`, file: oldRepositoryConfigName };
const renamed: Head = { port: 'MAINWORKS_E2E_SERVE_PORT', file: 'mainworks.json' };
/** The family a head's port variable names: everything before `_E2E_SERVE_PORT`. */
const family = (head: Head) => head.port.replace(/_E2E_SERVE_PORT$/, '');
/** The head's four variables by name: `E2E_SERVE_PORT` → `MAINWORKS_E2E_SERVE_PORT`. */
const variablesOf = (head: Head) => Object.fromEntries(variables.map(variable => [variable, `${family(head)}_${variable}`]));

type Given = Record<string, string | null>;
/** What a serve command was handed, as its /healthz answers it. */
type Served = { bound: number; given: Given };

/**
 * The candidate's serve command: it takes its port, token, snapshot and repository root from its
 * own family's names alone, answers /healthz with every value it was handed under either family,
 * and answers everything else only to the bearer of its token. Given no port it ends at once, as
 * a serve that binds its default port never answers the address it was launched on.
 */
const candidateServe = (head: Head) => `import { createServer } from 'node:http';
const names = ${JSON.stringify([older, renamed].flatMap(head => Object.values(variablesOf(head))))};
const given = Object.fromEntries(names.map(name => [name, process.env[name] ?? null]));
const port = Number(process.env.${head.port});
if (!port) { console.error('${head.port} is unset, so the serve binds its default port and never the port it was given'); process.exit(1); }
createServer((request, response) => {
  const json = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
  if (request.url.startsWith('/healthz')) return json(200, { ok: true, bound: port, given });
  if (request.headers.authorization !== 'Bearer ' + process.env.${family(head)}_E2E_TOKEN) return json(401, { ok: false });
  json(200, { ok: true, bound: port });
}).listen(port, '127.0.0.1');
`;

/** A repository's `e2e.serve` declaration: the command above, on a free port per launch. */
const declaration = JSON.stringify({ e2e: { serve: { command: 'node serve.mjs', url: 'http://127.0.0.1:{port}/healthz', readySeconds: 30 } } }, null, 2);

const servedAt = (origin: string): Promise<Served> => fetch(`${origin}/healthz`).then(response => response.json());
const answers = (origin: string) => fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(2_000) }).then(response => response.ok, () => false);

/** Every variable rides beside its older name: the same value under MAINWORKS_E2E_ as under the former prefix's. */
function beside(given: Given) {
  for (const variable of variables) assert.equal(given[variablesOf(renamed)[variable]], given[variablesOf(older)[variable]], `${variable} is handed under the newer name as under the older one`);
}

// The merge trial's own path: src/merge-writer/e2e-trial.ts serves the head its checkout declares and runs its case against it.
test('integration:mainworks-e2e-serve-env — an e2e trial serves a head declared in mainworks.json alone that reads MAINWORKS_E2E_* alone, and its case passes with the token it was given', { timeout: 120_000 }, async () => {
  // The older names keep working: the same head served under the older declaration and names.
  for (const head of [renamed, older]) {
    const label = head.file.replace('.json', '');
    const scratch = await temporaryDirectory(`mainworks-e2e-serve-env-trial-${label}`);
    const repo = await gitRepo({ label: `mainworks-e2e-serve-env-head-${label}`, files: {
      [head.file]: declaration,
      'serve.mjs': candidateServe(head),
      'e2e/cases/served-head.json': JSON.stringify({ id: 'served-head', title: 'The served head answers where it was launched, to the token its cases carry', target: 'any', required: true, steps: [
        { kind: 'http', name: 'the head answers where it was launched', method: 'GET', path: '/healthz', status: 200, expect: [{ path: 'bound', type: 'number' }] },
        { kind: 'http', name: 'the cases carry the serve’s token', method: 'GET', path: '/', status: 200, expect: [{ path: 'ok', equals: true }] },
      ] }),
    } });
    const cases = await runTrialE2eCases({ worktree: repo.root, mergeSha: repo.head, proofs: ['e2e:served-head'], env: { PATH: process.env.PATH! }, scratch, budgetMs: 60_000,
      holds: async path => existsSync(join(repo.root, path)), log: () => {} });
    assert.deepEqual(cases.map(entry => ({ case: entry.case, executed: entry.executed, failed: entry.failed })), [{ case: 'served-head', executed: 1, failed: 0 }],
      `${head.file}: ${JSON.stringify(cases)}`);
  }
});

// The product review's serve on this machine: src/review-serve.ts, on a {port} address and on a declared one.
test('integration:mainworks-e2e-serve-env — a review serve hands the head MAINWORKS_E2E_SERVE_PORT on a {port} address and on a declared one, beside the older name', { timeout: 60_000 }, async () => {
  const root = await temporaryDirectory('mainworks-e2e-serve-env-review-serve');
  const repo = await gitRepo({ label: 'mainworks-e2e-serve-env-review-serve-head', files: { [renamed.file]: declaration, 'serve.mjs': candidateServe(renamed) } });
  const declared = `http://127.0.0.1:${await freePort()}/healthz`;
  for (const [index, url] of ['http://127.0.0.1:{port}/healthz', declared].entries()) {
    const served = await serveReviewHead({ root, id: `mainworks-e2e-serve-env-${index}`, worktree: repo.root, serve: { command: 'node serve.mjs', url, readySeconds: 30 },
      env: { PATH: process.env.PATH! }, containment: 'setsid' });
    try {
      const { bound, given } = await servedAt(served.url);
      assert.equal(bound, Number(new URL(served.url).port), `${url}: the head bound the port it was handed as ${renamed.port}`);
      beside(given);
      assert.equal(given[renamed.port], String(bound));
    } finally { await served.close(); }
    assert.equal(await answers(served.url), false, `${url}: the serve stops with the review`);
  }
});

// The product review itself: src/reviewer.ts reads the head's declaration and serves it on the install's own data.
const fx = useProductReviewFixture('mainworks-e2e-serve-env-reviewer', {
  files: { 'README.md': 'project\n' },
  file: 'src/server/routes/work.ts', fileStatus: 'added',
  worktreeRoot: 'mainworks',
  headFiles: { [renamed.file]: declaration, 'serve.mjs': candidateServe(renamed) },
});

test('integration:mainworks-e2e-serve-env — a product review of a head declared in mainworks.json alone serves it with MAINWORKS_E2E_SERVE_PORT, MAINWORKS_E2E_SNAPSHOT and MAINWORKS_E2E_REPOSITORY_ROOT, and its verdict is recorded', { timeout: 120_000 }, async () => {
  // The head changes a page's API, so it is served on the install's own repository and a snapshot of its database.
  // The launcher takes the snapshot with its own tool (scripts/review-snapshot.mjs, run as a child); the test's `run`
  // answers that one call with a directory of its own, as the tool answers, and runs git as before.
  const snapshot = await temporaryDirectory('mainworks-e2e-serve-env-snapshot');
  const run: ChildRun = (command, args, options) => args.includes(reviewSnapshotTool)
    ? `${JSON.stringify({ directory: snapshot, takenAt: new Date().toISOString() })}\n`
    : runGitOrNode(command, args, options);
  const work = await fx.insert('GY-5333', fx.head);
  /** What the reviewer read of the served head from inside its session: where it was served, and what the serve answers it was handed. */
  const seen: { url: string; served: Served | null } = { url: '', served: null };
  const exec: HeadlessExec = async (_command, args) => {
    seen.url = /served for this review at (http:\/\/127\.0\.0\.1:\d+)/.exec(args.at(-1)!)![1]!;
    seen.served = await servedAt(seen.url);
    return `Walked it.\n{"verdict": "APPROVE", "body": "Product reviewed head ${fx.head} against base ${fx.base}.", "findings": []}`;
  };
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: exec, product: true });
  const record = await fx.settledRecord(launched.review, 60_000);
  assert.equal(record.verdict?.state, 'APPROVED', JSON.stringify(record));

  const headFiles = git(fx.root, 'ls-tree', '-r', '--name-only', fx.head);
  assert.deepEqual(headFiles.split('\n').filter(name => name.endsWith('.json')), [renamed.file], 'the head declares its serve in mainworks.json alone');
  const { url: servedUrl, served } = seen;
  assert.ok(served, 'the reviewer walked the served head');
  assert.equal(served.bound, Number(new URL(servedUrl).port), `the head bound the port it was handed as ${renamed.port}`);
  beside(served.given);
  const { E2E_SERVE_PORT: port, E2E_SNAPSHOT: snapshotVariable, E2E_REPOSITORY_ROOT: repositoryRoot } = variablesOf(renamed);
  assert.equal(served.given[port], String(served.bound));
  assert.equal(served.given[snapshotVariable], snapshot, 'the head was handed the snapshot the launcher took');
  assert.equal(served.given[repositoryRoot], fx.root, 'the head was handed the install’s own repository checkout');
  await until(async () => !(await answers(servedUrl)), 'the served head to stop once the review ended', 10_000, 25);
});

// The product review's serve on a session host: src/reviewer.ts hands the reviewer this same shell prefix.
test('integration:mainworks-e2e-serve-env — the remote review’s serve prefix hands the head MAINWORKS_E2E_SERVE_PORT', { timeout: 30_000 }, async () => {
  const port = String(await freePort()), url = `http://127.0.0.1:${port}`;
  const serve = { command: `node -e "require('http').createServer((q,r)=>r.end(process.env.${renamed.port})).listen({port}, '127.0.0.1')" & wait`, url: 'http://127.0.0.1:{port}', readySeconds: 10 };
  const [command, ...prefix] = serveStarter(serve, url, port, null);
  await promisify(execFile)(command, [...prefix, process.execPath, '-e',
    `fetch('${url}').then(r=>r.text()).then(body=>process.exit(body==='${port}'?0:99))`], { timeout: 15_000 });
  await assert.rejects(fetch(url), 'the prefix’s serve stops with the command it wrapped');
});
