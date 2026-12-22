import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Work } from '../src/model.js';
import { launchReview, reviewPrompt } from '../src/reviewer.js';
import { changesPages, touchesPageApi } from '../src/model/product-review.js';
import { recentReviewSnapshot, reviewSnapshotDirectory } from '../scripts/review-snapshot.mjs';
import { headlessRunsDirectory, type HeadlessExec } from '../src/headless-session.js';
import { now, useProductReviewFixture } from './helpers/product-review-fixture.js';
import { withEnv } from './helpers/env.js';

// GY-5103: a product review of a head that changes the dashboard serves the head on the install's
// own data — its own repository checkout and a snapshot of its database taken within the last day —
// and its whole-page screenshots are captured from that served head, so a page that only looks
// right on an empty database or a small fixture is seen for what it is. The head's own e2e.serve
// command is this repository's scripts/e2e-serve.mjs, the real one; the install's database is the
// test's own store, holding a marker item; the head's build is the real dashboard bundle (Vite
// builds web/), so the Work page the capture reads is the real page. A session host with room
// changes nothing: the data is on this machine, so the review runs here too.

const repo = fileURLToPath(new URL('../', import.meta.url));
const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
/** The real serve, as mainworks.json declares it here, with this tree's tsx and script: the checkout has no install of its own. */
const serveCommand = `node --import ${quote(join(repo, 'node_modules/tsx/dist/loader.mjs'))} ${quote(join(repo, 'scripts/e2e-serve.mjs'))}`;
const vite = join(repo, 'node_modules/vite/bin/vite.js');
/** The fixture repository's build: the real dashboard's bundle, built into the checkout's own dist/. */
const viteConfig = `import { fileURLToPath } from 'node:url';
export default { root: ${JSON.stringify(join(repo, 'web'))}, cacheDir: fileURLToPath(new URL('.vite', import.meta.url)), build: { outDir: fileURLToPath(new URL('dist', import.meta.url)), emptyOutDir: true } };
`;

const fx = useProductReviewFixture('review-serves-real-data', {
  files: {
    'README.md': 'Named spec file.\n',
    'package.json': JSON.stringify({ name: 'fixture-dashboard', private: true, type: 'module', scripts: { build: 'node build.mjs' } }, null, 2),
    'vite.config.mjs': viteConfig,
    'build.mjs': `import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
execFileSync(process.execPath, [${JSON.stringify(vite)}, 'build', '--configLoader', 'runner', '--config', fileURLToPath(new URL('./vite.config.mjs', import.meta.url))], { stdio: 'inherit' });
`,
    'feature-a.ts': 'export const a = 1;\n',
    'mainworks.json': JSON.stringify({ e2e: { serve: { command: serveCommand, url: 'http://127.0.0.1:{port}/healthz?ready', readySeconds: 120 } } }, null, 2),
  },
  runtimes: ['claude'],
  file: 'web/pages/work.tsx',
  fileStatus: 'added',
  async setup({ root, commit }) {
    // The head changes the Work page's own file.
    await mkdir(join(root, 'web/pages'), { recursive: true });
    await writeFile(join(root, 'web/pages/work.tsx'), 'export const work = true;\n');
    return { head: commit('head: the work page') };
  },
});

/** A stub runtime: it records what it was started with and answers with what the given function returns. */
function runtime(answer: (run: { args: string[]; cwd: string }) => Promise<string>) {
  const runs: { command: string; args: string[]; cwd: string }[] = [];
  const exec: HeadlessExec = async (command, args, options) => {
    runs.push({ command, args, cwd: options.cwd });
    return answer(runs.at(-1)!);
  };
  return { exec, runs };
}
/** Run git, node and npm (the build) in `cwd`; refuse any other command. */
const runBuild = (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => {
  if (command !== 'git' && command !== 'node' && command !== process.execPath && command !== 'npm') throw new Error(`no ${command} here`);
  const npm = join(dirname(process.execPath), 'npm');
  return execFileSync(command === 'npm' && existsSync(npm) ? npm : command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env ?? process.env, timeout: options?.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
};

/** What the stub reviewer read of the served head from inside its session. */
type Seen = {
  /** Where its session runs, as master status reads it from the session's record: null is this machine. */
  place: { work: string; host: string | null } | null;
  /** Whether the served pages answered with the install's marker item. */
  marker: boolean;
  /** The database the serve reads, from its own record while it runs. */
  database: string;
  rows: pg.QueryResult | undefined;
  /** The repository the served control plane reads, from its own record while it runs. */
  repository: string | undefined;
  snapshot: unknown;
};
const nothingSeen = (): Seen => ({ place: null, marker: false, database: '', rows: undefined, repository: undefined, snapshot: null });
/**
 * A stub reviewer: from inside its session it reads the served head as a real one does — the answer its
 * pages give, and the serve's own records of the database it serves and the repository its control plane
 * reads — then answers with one verdict. A session on another machine cannot read this machine's serve,
 * so that one answers at once.
 */
function reviewer(key: string, marker: Work, seen: Seen) {
  let prompt = '';
  const stub = runtime(async child => {
    prompt = child.args.at(-1)!;
    const runs = headlessRunsDirectory(fx.root);
    for (const name of await readdir(runs)) {
      const record = JSON.parse(await readFile(join(runs, name, 'session.json'), 'utf8')) as { work: string; host?: string };
      if (record.work === key) seen.place = { work: key, host: record.host ?? null };
    }
    const verdict = `Judged it.\n{"verdict": "APPROVE", "body": "Product reviewed head ${fx.commits.head} against base ${fx.base}.", "findings": []}`;
    if (seen.place?.host) return verdict;
    const served = /http:\/\/127\.0\.0\.1:\d+/.exec(prompt)![0];
    // The reviewer's own read of the served head: its pages answer with the install's data.
    const snapshot = await (await fetch(`${served}/api/work-snapshot`)).json() as { work: { key: string }[] };
    seen.marker = snapshot.work.some(item => item.key === marker.key);
    // The serve's own records, while it runs: the database it serves and the repository its control plane reads.
    const checkout = join(child.cwd, 'checkout');
    const seed = JSON.parse(await readFile(join(checkout, '.mainworks', `e2e-serve-${new URL(served).port}.json`), 'utf8')) as { databaseUrl: string };
    seen.database = seed.databaseUrl;
    const pool = new pg.Pool({ connectionString: seed.databaseUrl, max: 1 });
    try { seen.rows = await pool.query('SELECT document->>\'key\' AS key FROM work_items WHERE document->>\'key\' = $1', [marker.key]); } finally { await pool.end(); }
    const [serveDirectory] = (await readdir(join(child.cwd, 'tmp'))).filter(name => name.startsWith('mainworks-e2e-serve-'));
    seen.repository = (JSON.parse(await readFile(join(child.cwd, 'tmp', serveDirectory!, 'local-server.json'), 'utf8')) as Record<string, string>).MAINWORKS_REPOSITORY_ROOT;
    seen.snapshot = JSON.parse(await readFile(join(fx.root, '.mainworks', 'database-snapshot', 'snapshot.json'), 'utf8'));
    return verdict;
  });
  return { stub, prompt: () => prompt };
}
/** A preview of the head, running: it serves the e2e template's empty database. */
const runningPreview = (key: string) => {
  const at = now();
  return { preview: { id: `preview-${key.toLowerCase()}`, path: `/preview/${key}`, state: 'running', runner: 'local', application: 'app', sha: fx.commits.head, source: 'head', origin: null, cases: [], detail: '', startedAt: at, readyAt: at, cleanedAt: null, endReason: null } } as Partial<Work>;
};

test('unit:review-serves-real-data — a head that changes web/ is served on the install\'s own repository and a snapshot of its database, its screenshots show that data, and the instructions refuse a page that looks poor', { timeout: 600_000 }, async () => {
  const installDatabase = fx.store.pool.options.connectionString!;
  assert.ok(installDatabase, 'the test store names its database');
  // The install's own database holds a marker item no fixture has.
  const marker = await fx.insert(fx.item('GY-7781', fx.commits.head, { title: 'Snapshot marker: served from the install\'s own database', stage: 'build' } as Partial<Work>));
  const seen = nothingSeen();
  let request = '';
  await withEnv({ DATABASE_URL: installDatabase }, async () => {
    // A preview of the head is running: it serves the e2e template's empty database, so a head whose pages changed is still served on the snapshot.
    const work = await fx.insert(fx.item('GY-9601', fx.commits.head, runningPreview('GY-9601')));
    const { stub, prompt } = reviewer(work.key, marker, seen);
    const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runBuild, headless: stub.exec, product: true });
    const record = await fx.settledRecord(launched.review, 120_000);
    assert.equal(record.verdict?.state, 'APPROVED', JSON.stringify(record));
    request = prompt();
  });

  // AC-1: the served head's database is the snapshot — a copy holding the install's rows, never the install's own database — and its repository is the install's own checkout.
  assert.deepEqual(seen.place, { work: 'GY-9601', host: null }, 'the review runs on this machine');
  assert.equal(seen.marker, true, 'the served head answers the reviewer with the install\'s own items');
  assert.notEqual(seen.database, installDatabase, 'the serve reads a copy, never the install\'s database itself');
  assert.deepEqual(seen.rows?.rows.map(row => row.key), [marker.key], 'the served database is the snapshot: it holds the install\'s rows');
  assert.equal(seen.repository, fx.root, 'the served control plane reads the install\'s own repository checkout');
  const takenAt = Date.parse((seen.snapshot as { takenAt: string }).takenAt);
  assert.ok(Math.abs(Date.now() - takenAt) < 24 * 60 * 60_000, 'the snapshot was taken within the last day');
  const installRows = await fx.store.pool.query('SELECT count(*)::int AS n FROM work_items WHERE document->>\'key\' = $1', [marker.key]);
  assert.equal(installRows.rows[0].n, 1, 'the install\'s own database is untouched');
  // Its screenshots show that data: the Work page is captured from the served head, and the capture names the marker.
  assert.match(request, /served for this review at http:\/\/127\.0\.0\.1:\d+ — its own e2e\.serve command running this exact head on the install's own repository checkout and a snapshot of its database taken at \d{4}-\d{2}-\d{2}T/);
  assert.match(request, /Whole-page screenshots of every dashboard page this change touches \(work\), full page at 1280x800, 1140 px and 390 px, of the head [0-9a-f]{40} served as this install's own control plane/);
  const directory = /Open and read every one in (.*?) before judging: /.exec(request)?.[1];
  assert.ok(directory, 'the request names where the screenshots are');
  for (const name of ['after-work-1280.png', 'after-work-1140.png', 'after-work-390.png']) {
    assert.ok(request.includes(name), `the request names ${name}`);
    const bytes: Buffer = await readFile(join(directory!, name));
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${name} is a PNG`);
    assert.ok(bytes.length > 10_000, `${name} shows a page`);
  }
  const text = await readFile(join(directory!, 'after-work-1280.txt'), 'utf8');
  assert.ok(text.includes('GY-7781') && text.includes('Snapshot marker: served from the install\'s own database'), `the screenshot shows the snapshot's own item: ${text.slice(0, 300)}`);
  assert.ok(!request.includes('before-work-1280.png'), 'no fixture renders a before pair beside the served head');
  assert.doesNotMatch(request, /large fixture/, 'the screenshots are no longer a fixture\'s');
  assert.ok(!request.includes('/preview/GY-9601'), 'the review walks the served head, not the preview on an empty database');

  // AC-2: the instructions refuse a changed page that is not legible, wastes the screen or explains nothing, even when every criterion is met.
  const head = fx.commits.head, base = fx.base;
  const product = (plane: object) => reviewPrompt({ repository: 'owner/project', cliPath: '/opt/mainworks.mjs' }, { key: 'GY-9601', pr: 7, sha: head, baseSha: base, policyRevision: 1 }, undefined, undefined, [{ id: 'AC-1', text: 'The Work page lists items' }], undefined, undefined, undefined, undefined, undefined, { product: true, head, baseTip: base, ...plane });
  for (const plane of [{ noApp: true }, { servedUrl: 'http://127.0.0.1:4391', snapshotAt: now() }]) {
    const instructions = product(plane);
    assert.match(instructions, /Refuse a changed page that is not legible at default zoom, leaves most of the content area empty, or would not tell a first-time user what it shows, even when every criterion is met: REQUEST_CHANGES naming the page and screenshot\./, JSON.stringify(plane));
  }
  assert.match(request, /Refuse a changed page that is not legible at default zoom[^.]*: REQUEST_CHANGES naming the page and screenshot\./, 'the launched review carries the rule too');
  // A page's API counts as a changed page; nothing else does. The day's snapshot is reused, not rebuilt.
  assert.ok(changesPages(['web/pages/map.tsx']) && changesPages(['src/server/routes/work.ts']) && changesPages(['src/server/routes.ts']) && !changesPages(['src/server/work.ts']) && !changesPages(['web.md']));
  assert.ok(touchesPageApi(['src/server/routes/architecture.ts']) && !touchesPageApi(['src/server/routes.ts.bak']) && !touchesPageApi(['src/server/routex/a.ts']));
  const kept = await recentReviewSnapshot(fx.root, 'postgres://nobody:none@127.0.0.1:1/never-read');
  assert.deepEqual(kept, { directory: reviewSnapshotDirectory(fx.root), takenAt: (seen.snapshot as { takenAt: string }).takenAt }, 'a snapshot taken within the last day stands');
});

test('unit:review-serves-real-data — with a session host that has room and a preview of the head running, a head that changes web/ is still served on the install\'s own repository and snapshot: the review runs on this machine, where that data is', { timeout: 600_000 }, async () => {
  const installDatabase = fx.store.pool.options.connectionString!;
  // This test stands alone: its own marker, and no snapshot older than the marker.
  const marker = await fx.insert(fx.item('GY-7782', fx.commits.head, { title: 'Snapshot marker: served with a session host available', stage: 'build' } as Partial<Work>));
  await rm(reviewSnapshotDirectory(fx.root), { recursive: true, force: true });
  const seen = nothingSeen();
  let request = '';
  await withEnv({ DATABASE_URL: installDatabase }, async () => {
    const work = await fx.insert(fx.item('GY-9603', fx.commits.head, runningPreview('GY-9603')));
    const { stub, prompt } = reviewer(work.key, marker, seen);
    const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runBuild, headless: stub.exec, product: true, sessionHost: async () => 'gy-compute@reviewhost' });
    const record = await fx.settledRecord(launched.review, 120_000);
    assert.equal(record.verdict?.state, 'APPROVED', JSON.stringify(record));
    request = prompt();
  });

  // A session host could serve the head only on the e2e template's empty database: the data is here, so the review is too.
  assert.deepEqual(seen.place, { work: 'GY-9603', host: null }, 'the review runs on this machine');
  assert.equal(seen.marker, true, 'the served head answers the reviewer with the install\'s own items');
  assert.notEqual(seen.database, installDatabase, 'the serve reads a copy, never the install\'s database itself');
  assert.deepEqual(seen.rows?.rows.map(row => row.key), [marker.key], 'the served database is the snapshot: it holds the install\'s rows');
  assert.equal(seen.repository, fx.root, 'the served control plane reads the install\'s own repository checkout');
  assert.ok(Math.abs(Date.now() - Date.parse((seen.snapshot as { takenAt: string }).takenAt)) < 24 * 60 * 60_000, 'the snapshot was taken within the last day');
  // Its screenshots show that data.
  assert.match(request, /served for this review at http:\/\/127\.0\.0\.1:\d+ — its own e2e\.serve command running this exact head on the install's own repository checkout and a snapshot of its database taken at \d{4}-\d{2}-\d{2}T/);
  assert.match(request, /Whole-page screenshots of every dashboard page this change touches \(work\), full page at 1280x800, 1140 px and 390 px, of the head [0-9a-f]{40} served as this install's own control plane/, 'the screenshots are read from that served head');
  assert.doesNotMatch(request, /large fixture|\/preview\/GY-9603/, 'neither a fixture nor the preview stands in for the install\'s data');
  const directory = /Open and read every one in (.*?) before judging: /.exec(request)?.[1];
  assert.ok(directory, 'the request names where the screenshots are');
  const text = await readFile(join(directory!, 'after-work-1280.txt'), 'utf8');
  assert.ok(text.includes('GY-7782') && text.includes('Snapshot marker: served with a session host available'), `the screenshot shows the snapshot's own item: ${text.slice(0, 300)}`);
});

test('unit:review-serves-real-data — when the install\'s database cannot be read, no snapshot is served and the review could not run: never a verdict on an empty database, and nothing left behind', { timeout: 300_000 }, async () => {
  await withEnv({ DATABASE_URL: 'postgres://nobody:none@127.0.0.1:1/unreachable' }, async () => {
    await rm(reviewSnapshotDirectory(fx.root), { recursive: true, force: true });
    const work = await fx.insert(fx.item('GY-9602', fx.commits.head));
    const fake = runtime(async () => { assert.fail('no reviewer session starts'); });
    await assert.rejects(launchReview(fx.root, work, 'product-claude', [], now(), { run: runBuild, headless: fake.exec, product: true }), /ECONNREFUSED 127\.0\.0\.1:1/, 'the launch fails naming the database it could not read');
    assert.equal(fake.runs.length, 0, 'no reviewer session started');
    const item = await fx.stored(work.id);
    assert.equal(item.productReview?.verdict, 'could-not-run', 'the review could not run, as when the browser tool is missing');
    assert.match(item.productReview!.findings, /snapshot of the install's database for GY-9602's review could not be taken/);
    assert.equal(item.stage, 'review', 'the item stays in review');
    assert.ok(!existsSync(reviewSnapshotDirectory(fx.root)), 'no snapshot is left behind');
    assert.deepEqual((await readdir(fx.root, { recursive: true })).filter(name => name.includes('database-snapshot')), [], 'no staging directory is left behind either');
  });
});

test('unit:review-serves-real-data — a copy that fails midway ends at once with its error, and nothing is left behind', { timeout: 60_000 }, async () => {
  // A database that is no ledger, named where the install's should be: its connections are fine, so only the copy fails.
  const notALedger = new URL(fx.store.pool.options.connectionString!);
  notALedger.pathname = '/gy5103_no_ledger';
  await fx.store.pool.query(`CREATE DATABASE ${notALedger.pathname.slice(1)}`);
  try {
    await rm(reviewSnapshotDirectory(fx.root), { recursive: true, force: true });
    await assert.rejects(recentReviewSnapshot(fx.root, notALedger.href), /relation "[a-z_]+" does not exist/, 'the copy ends naming what the database lacks');
    assert.ok(!existsSync(reviewSnapshotDirectory(fx.root)), 'no snapshot is left behind');
    assert.deepEqual((await readdir(fx.root, { recursive: true })).filter(name => name.includes('database-snapshot')), [], 'no staging directory is left behind either');
  } finally { await fx.store.pool.query(`DROP DATABASE ${notALedger.pathname.slice(1)}`); }
});
