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

// GY-5311: scripts/product-review-pages.mjs waits for /api/work-snapshot and then settles on
// loadingLine, which only matched /(Reading|Loading)[^\n]*…/. In web/main.tsx, firstLoad fetches
// /api/work-snapshot and /api/board in parallel while LoginView shows "Verifying connection…".
// Under heavy load, when /api/board finishes after /api/work-snapshot (or before <main> paints),
// settle exited after 250 ms and captured the "Verifying connection…" screen instead of the page.
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mainworks</title></head>
<body><main></main>
<script>
const page = location.hash.slice(1);
const main = document.querySelector('main');
if (page === 'home') {
  main.innerHTML = '<p role="status" aria-busy="true">Verifying connection…</p>';
}
fetch('/api/work-snapshot').then(r => r.json()).then(() => {
  setTimeout(() => {
    main.innerHTML = '<h1>' + page + ' ready</h1><p>Loaded ' + page + ' after verification</p>';
  }, 1200);
});
</script></body></html>
`;

test('unit:product-review-whole-page-pinned — product-review-pages waits past Verifying connection… and an empty main before capturing', { timeout: 60_000 }, async t => {
  const out = await temporaryDirectory('product-review-whole-page-pinned');
  const { url: origin } = await listen((req, res) => {
    if (req.url === '/api/work-snapshot') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ work: [], jobs: [], now: new Date().toISOString() }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  }, t);
  const { stdout } = await execFileAsync(process.execPath, [
    pageShotsTool, '--after-url', origin, '--pages', 'home,work', '--out', out, '--widths', '1280',
  ], { encoding: 'utf8', timeout: 60_000 });
  const report = JSON.parse(stdout.trim().split('\n').at(-1)!) as { shots: string[]; notLoaded: string[] };
  assert.deepEqual(report.notLoaded, [], `expected every page to finish loading: ${JSON.stringify(report)}`);
  assert.deepEqual(report.shots, ['after-home-1280.png', 'after-work-1280.png']);

  const homeText = await readFile(join(out, 'after-home-1280.txt'), 'utf8');
  assert.match(homeText, /Loaded home after verification/, `captured home before Verifying connection… finished: ${JSON.stringify(homeText)}`);
  assert.doesNotMatch(homeText, /Verifying connection…/);

  const workText = await readFile(join(out, 'after-work-1280.txt'), 'utf8');
  assert.match(workText, /Loaded work after verification/, `captured work while <main> was still empty: ${JSON.stringify(workText)}`);
});
