import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { seedCounts, serveSeeded, startSeededPostgres, type SeedProfile } from '../src/e2e/realistic-seed.js';
import { dashboardPages, pageShotsFor, touchedPages } from '../src/review-page-shots.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { templateDatabase } from '../src/e2e/warm-postgres.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';

// GY-5264: one realistic seed, restored from a prebuilt Postgres template, that reviewer screenshots
// render against instead of a tiny fixture: its shape is the live install's (counts and string
// lengths, e2e/realistic-seed-profile.json) and never fewer than 5,000 closed items, 40 open items,
// 5 Caretaker faults and titles at the 200-character limit. The same walk is the layout guard:
// every dashboard page and Settings tab at a sweep of widths on the seed, failing on spilled,
// off-screen, cut-off or overlapping content and on a page that is still loading.

const root = fileURLToPath(new URL('..', import.meta.url));
const profile = JSON.parse(await readFile(join(root, 'e2e/realistic-seed-profile.json'), 'utf8')) as SeedProfile;
// Asynchronous, so a control plane this process serves keeps answering the child that reads it.
const run = (command: string, args: string[], options?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }) =>
  new Promise<string>((resolve, reject) => execFile(command, args, { encoding: 'utf8', cwd: options?.cwd, timeout: options?.timeoutMs, maxBuffer: 64 * 1024 * 1024, env: options?.env },
    (error, stdout, stderr) => error ? reject(new Error(`${command} ${args.join(' ')} failed: ${error.message}
${stderr}`)) : resolve(stdout)));
/** The widths the layout guard walks each page at: a phone, a tablet, the owner's laptop window and a desktop. */
const layoutWidths = [390, 800, 1140, 1280];
/** Every dashboard page and every Settings tab (the rows of web/pages/settings.tsx, since GY-4959 folded nine pages into Settings). */
const layoutPages = [...dashboardPages, 'agents', 'workers', 'costs', 'slack', 'release', 'setup', 'environments', 'guide', 'automation'];
const faultKinds = ['sideways', 'clipped', 'offscreen', 'covered', 'notLoaded'] as const;
/** The layout guard's walk of `pages` at `widths` on the built dashboard in `after`: every fault it found, by kind. */
const layoutFaultsFor = async (after: string, out: string, pages: readonly string[] = layoutPages, widths: readonly number[] = layoutWidths) => {
  const stdout = await run(process.execPath, [join(root, 'scripts/product-review-pages.mjs'), '--after', after, '--guard', '--pages', pages.join(','), '--out', out, '--widths', widths.join(',')], { cwd: root, timeoutMs: 20 * 60_000 });
  const last = stdout.trim().split('\n').at(-1) ?? '';
  const report = JSON.parse(last) as Record<string, unknown>;
  const faults = Object.fromEntries(faultKinds.map(kind => [kind, report[kind]])) as Record<(typeof faultKinds)[number], unknown>;
  if (!last || !Object.values(faults).every(Array.isArray)) throw new Error(`the layout guard did not report its walk: ${last || 'no report'}`);
  return faults as Record<(typeof faultKinds)[number], string[]>;
};
const builtDashboard = async () => {
  if (!existsSync(join(root, 'dist/index.html'))) await ensureDashboardBuilt(root);
  return join(root, 'dist');
};

test('e2e:realistic-seed — the shared seed restores in under 2 s with the live install\'s volumes, and a reviewer screenshot request for a web/ change renders against it at 1140 px', { timeout: 900_000 }, async () => {
  const postgres = await startSeededPostgres();
  try {
    const started = performance.now();
    const url = await postgres.restore('restored_seed');
    const restoreMs = performance.now() - started;
    assert.ok(restoreMs < 2_000, `the seed restores in under 2 s (took ${Math.round(restoreMs)} ms)`);

    const db = new pg.Client({ connectionString: url });
    await db.connect();
    let shown: string[];
    try {
      const { rows: [counts] } = await db.query(`SELECT
        count(*) FILTER (WHERE document->>'stage' = 'done' AND document ? 'delivery' AND document->'delivery' <> 'null'::jsonb) AS delivered,
        count(*) FILTER (WHERE document->>'stage' = 'done' AND document ? 'closure' AND document->'closure' <> 'null'::jsonb) AS closed_by_a_closure,
        count(*) FILTER (WHERE document->>'stage' <> 'done') AS open,
        count(*) FILTER (WHERE document->>'stage' <> 'done' AND document->>'faultKey' LIKE 'caretaker-fault:%') AS caretaker_faults,
        count(*) FILTER (WHERE document->>'stage' <> 'done' AND document->>'faultKey' IS NOT NULL) AS faults,
        count(*) FILTER (WHERE document->>'stage' <> 'done' AND document->>'blocker' IS NOT NULL) AS blocked,
        count(*) FILTER (WHERE document->>'hold' = 'true') AS held,
        count(*) FILTER (WHERE length(document->>'title') >= 200) AS long_titles,
        count(DISTINCT document->>'key') AS keys, count(*) AS items, count(DISTINCT document->>'goal') AS goals
        FROM work_items`);
      const closed = Number(counts.delivered) + Number(counts.closed_by_a_closure);
      assert.ok(closed >= 5_000, `at least 5,000 closed items (${closed})`);
      assert.ok(Number(counts.open) >= 40, `at least 40 open items (${counts.open})`);
      assert.ok(Number(counts.caretaker_faults) >= 5, `at least 5 Caretaker faults (${counts.caretaker_faults})`);
      assert.ok(Number(counts.long_titles) >= 20, `titles of 200+ characters (${counts.long_titles})`);
      assert.equal(Number(counts.keys), Number(counts.items), 'every item has its own key');
      assert.ok(Number(counts.delivered) > 0 && Number(counts.closed_by_a_closure) > 0, 'closed items are delivered ones and ones closed without a delivery');
      assert.ok(Number(counts.blocked) >= 1, 'a blocked item');
      assert.ok(Number(counts.held) >= 1, 'a held release');
      assert.ok(Number(counts.goals) >= 2, 'several goals');
      // The index the dashboard reads agrees with the documents.
      const { rows: [index] } = await db.query(`SELECT count(*) FILTER (WHERE stage = 'done') AS done, count(*) AS items FROM work_index`);
      assert.equal(Number(index.items), Number(counts.items));
      assert.equal(Number(index.done), closed);
      // Three long open titles, as the Work page shows them.
      shown = (await db.query(`SELECT document->>'title' AS title FROM work_items WHERE document->>'stage' <> 'done' AND document->>'faultKey' IS NULL AND length(document->>'title') >= 150 ORDER BY number DESC LIMIT 3`)).rows.map(row => row.title);
    } finally { await db.end(); }

    // The profile script measures the seed's shape from the real control plane serving it, as it measures the live install's.
    const dist = await builtDashboard();
    const plane = await serveSeeded(url, dist);
    try {
      const measured = JSON.parse(await run(process.execPath, [join(root, 'scripts/realistic-seed-profile.mjs')], { env: { ...process.env, MAINWORKS_URL: plane.url, MAINWORKS_TOKEN: plane.token }, timeoutMs: 300_000 })) as SeedProfile;
      assert.deepEqual(measured.done, seedCounts.done, 'the seed settles items as the install does, by kind');
      assert.equal(measured.faults.open, seedCounts.caretakerFaults + seedCounts.otherFaults, 'the seed files the install\'s number of open faults');
      assert.equal(measured.faults.caretaker, seedCounts.caretakerFaults, 'every Caretaker fault is filed by the caretaker');
      assert.equal(measured.goals.all, profile.goals.all, 'the seed spreads its goals over as many as the install has');
      assert.ok(Object.values(measured.open).reduce((total, n) => total + n, 0) >= 40, `at least 40 open items by stage (${JSON.stringify(measured.open)})`);
      for (const field of ['title', 'openTitle', 'why', 'description'] as const) for (const share of ['p50', 'p90', 'p99'] as const)
        assert.ok(Math.abs(measured.lengths[field][share] - profile.lengths[field][share]) <= Math.max(20, profile.lengths[field][share] * 0.15),
          `${field} ${share}: the seed's ${measured.lengths[field][share]} characters is near the install's ${profile.lengths[field][share]}`);
    } finally { await plane.close(); }
    // Without an install to read, the script says what to set; on an install with no work, that there is nothing to measure.
    const script = join(root, 'scripts/realistic-seed-profile.mjs');
    const measure = (env: NodeJS.ProcessEnv) => run(process.execPath, [script], { env: { ...process.env, MAINWORKS_URL: '', MAINWORKS_TOKEN: '', ...env }, timeoutMs: 300_000 }).then(() => '', (error: Error) => error.message);
    assert.match(await measure({}), /Set MAINWORKS_URL and MAINWORKS_TOKEN/);
    const empty = await serveSeeded(postgres.url(templateDatabase), dist);
    try {
      assert.match(await measure({ MAINWORKS_URL: empty.url, MAINWORKS_TOKEN: empty.token }), /The install holds no work yet, so there is no shape to measure the seed from/);
    } finally { await empty.close(); }

    // A reviewer screenshot request for a web/ change, as the review launcher makes it.
    const out = await temporaryDirectory('realistic-seed-shots');
    const shots = await pageShotsFor({ run, cwd: root, pages: touchedPages(['web/pages/work.tsx'])!, out, before: dist, after: dist, baseTip: 'b'.repeat(40), head: 'a'.repeat(40) });
    assert.ok(shots.widths.includes(1140), `1140 px is among the widths (${shots.widths.join(', ')})`);
    assert.deepEqual([shots.sideways, shots.notLoaded], [[], []], 'the Work page holds and loads at every width');
    for (const side of ['before', 'after']) {
      const name = `${side}-work-1140.png`;
      assert.ok(shots.names.includes(name), `the request names ${name}`);
      assert.equal((await readFile(join(out, name))).readUInt32BE(16), 1140, `${name} is 1140 px wide`);
      // The page shows the seed: its long titles, its Caretaker faults and its delivered volume.
      const text = await readFile(join(out, `${side}-work-1140.txt`), 'utf8');
      for (const title of shown) assert.ok(text.includes(title.slice(0, 40)), `${side}: the Work page shows the seed's long title "${title.slice(0, 40)}…"`);
      assert.match(text, /Caretaker fault \d/, `${side}: the Work page shows the seed's Caretaker faults`);
      assert.match(text, /Shipped today\s+\d+/, `${side}: the Work page counts the seed's delivered items`);
    }
  } finally { await postgres.stop(); }
});

test('e2e:layout-guard — every dashboard page and Settings tab holds at 390, 800, 1140 and 1280 px on the seed, and a page that spills, runs off-screen, is cut off or overlaps is reported', { timeout: 1_500_000 }, async () => {
  const dist = await builtDashboard();
  const out = await temporaryDirectory('layout-guard');
  const faults = await layoutFaultsFor(dist, out);
  assert.deepEqual(faults, { sideways: [], clipped: [], offscreen: [], covered: [], notLoaded: [] }, 'no page spills, sits off-screen, is cut off, overlaps or is still loading on the seed');

  // The guard is not vacuous: a page with each fault is reported, each fault named.
  const broken = await temporaryDirectory('layout-guard-broken');
  await mkdir(join(broken, 'dist'));
  // A script file, as the control plane's content policy allows; it reads the work snapshot the capture waits for.
  await writeFile(join(broken, 'dist', 'read.js'), `fetch('/api/work-snapshot').then(response => response.json()).catch(() => {});`);
  await writeFile(join(broken, 'dist', 'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Broken</title></head>
<body><main><h1>Broken</h1>
<p id="spill" style="width:600px">spilled sideways</p>
<div id="cut" style="width:120px;overflow:hidden;white-space:nowrap"><span>text a box cuts off without an ellipsis</span></div>
<div style="width:200px"><span style="white-space:nowrap">text that runs past the window's edge and keeps going for a while</span></div>
<div style="position:relative;height:40px"><span>text drawn under another element</span><div style="position:absolute;inset:0;background:#ccc">over it</div></div>
<script src="/read.js"></script></main></body></html>
`);
  const reported = await layoutFaultsFor(join(broken, 'dist'), out, ['broken'], [390]);
  assert.equal(reported.sideways.length, 1); assert.match(reported.sideways[0]!, /^after-broken at 390 px scrolls \d+ px sideways$/);
  assert.match(reported.clipped.join('\n'), /^after-broken at 390 px: span's text is cut off by div#cut \("text a box cuts off/);
  assert.match(reported.offscreen.join('\n'), /^after-broken at 390 px: span ends \d+ px past the window's edge \("text that runs past/);
  assert.match(reported.covered.join('\n'), /^after-broken at 390 px: span is drawn under div \("text drawn under/);
  assert.deepEqual(reported.notLoaded, []);
});
