import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { pageShotsTool } from '../src/review-page-shots.js';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);

// GY-5531: tests/product-review-compares-reference.test.ts failed on main. Its pages are static HTML
// with no <main>, as any install's app may be. GY-5311 taught scripts/product-review-pages.mjs to
// keep waiting while the text of <main> was empty, for the dashboard, whose sign-in page mounts no
// <main> until it has something to show; it read that text as
// `document.querySelector('main')?.innerText ?? ''`, so a page with no <main> at all read as
// "empty page" for ever. Each of its shots waited the whole 15 s and was listed as still loading,
// the goal's reference check then had no page left to compare, and the review's request lost its
// reference section. A page is read where its content is: its main, else its body.

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mainworks</title></head>
<body><script src="/page.js"></script></body></html>
`;
/** Three pages with no <main>, each read where its content is: its body. `map` is painted at once. `late` shows nothing until 1.2 s after its work snapshot answers, as the dashboard's sign-in page stands before it mounts its main; `reading` shows a loading line until then. */
const script = `const page = location.hash.slice(1);
const paint = () => { document.body.innerHTML = '<h1>' + page + ' page ready</h1>'; };
if (page === 'map') document.body.innerHTML = '<header>Strategy map</header><div>Minimap</div><div>Selection</div>';
if (page === 'reading') document.body.innerHTML = '<p role="status">Reading work…</p>';
fetch('/api/work-snapshot').then(() => { if (page !== 'map') setTimeout(paint, 1200); });
`;

test('unit:product-review-compares-reference-pinned — a page with no <main> settles once its content is painted instead of being listed as still loading, and one that paints later, with or without a loading line, is still waited for', { timeout: 60_000 }, async t => {
  const out = await temporaryDirectory('product-review-compares-reference-pinned');
  const { url: origin } = await listen((req, res) => {
    if (req.url === '/api/work-snapshot') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ work: [], jobs: [], now: new Date().toISOString() }));
    } else if (req.url === '/page.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end(script);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    }
  }, t);
  const { stdout } = await execFileAsync(process.execPath, [
    pageShotsTool, '--after-url', origin, '--pages', 'map,late,reading', '--out', out, '--widths', '1280',
  ], { encoding: 'utf8', timeout: 60_000 });
  const report = JSON.parse(stdout.trim().split('\n').at(-1)!) as { shots: string[]; notLoaded: string[] };
  assert.deepEqual(report.notLoaded, [], `expected every page to finish loading: ${JSON.stringify(report)}`);
  assert.deepEqual(report.shots, ['after-map-1280.png', 'after-late-1280.png', 'after-reading-1280.png']);

  const text = async (page: string) => readFile(join(out, `after-${page}-1280.txt`), 'utf8');
  assert.match(await text('map'), /Strategy map\s+Minimap\s+Selection/, 'a page with no main is read from its body');
  assert.match(await text('late'), /late page ready/, 'a page with nothing painted yet is waited for');
  const reading = await text('reading');
  assert.match(reading, /reading page ready/, 'a page behind a loading line outside any main is waited for');
  assert.doesNotMatch(reading, /Reading work…/);
});
