import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChildRun } from '../src/child-runner.js';
import { defaultChildRun } from '../src/child-runner.js';
import { dashboardPages, servedPageShotNames, servedPageShotsFor } from '../src/review-page-shots.js';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5516: seven product reviews (GY-5335, GY-5361, GY-5426, GY-5430, GY-5456, GY-5478, GY-5493)
// served the head on the install's own data (--after-url) and asked for every page at three widths.
// On a loaded machine the capture ran past the runner's 10-minute limit, was killed, and each review
// recorded "could not be captured". Here the real capture script walks a served dashboard whose
// pages each read their work snapshot 2 s late, so 11 pages at 3 widths take longer than the
// runner's limit, scaled down to 90 s. The capture must return before the limit with the shots it
// took and list the rest as not captured, never fail.

const limitMs = 90_000;
const dashboard = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mainworks</title></head>
<body><main></main><script>
const page = location.hash.slice(1);
document.querySelector('main').textContent = 'Reading ' + page + '…';
setTimeout(() => fetch('/api/work-snapshot').then(response => response.json()).then(() => { document.querySelector('main').textContent = 'Loaded ' + page; }), 2000);
</script></body></html>`;

test('unit:sre-fault-pinned — a served capture of every page slower than the runner\'s limit returns before it with the shots it took and lists the rest, not "could not be captured"', { timeout: 300_000 }, async () => {
  const { url, close } = await listen((request, response) => {
    if (request.url === '/api/work-snapshot') { response.setHeader('content-type', 'application/json'); response.end('{}'); return; }
    response.setHeader('content-type', 'text/html'); response.end(dashboard);
  });
  const out = join(await temporaryDirectory('gy-5516-served-capture'), 'pages');
  // The runner kills the capture at its limit, whatever time the caller asks for.
  const run: ChildRun = (command, args, options) => defaultChildRun(command, args, { ...options, timeoutMs: Math.min(options?.timeoutMs ?? limitMs, limitMs) });
  try {
    const started = Date.now();
    const shots = await servedPageShotsFor({ run, cwd: process.cwd(), pages: [...dashboardPages], out, url, head: 'f'.repeat(40), snapshotAt: new Date().toISOString(), limitMs });
    assert.ok(Date.now() - started < limitMs, 'the capture returned before the runner\'s limit');
    const all = servedPageShotNames([...dashboardPages]);
    const taken = (await readdir(out)).filter(name => name.endsWith('.png'));
    assert.ok(taken.length > 0, 'some shots were taken');
    assert.deepEqual([...shots.names].sort(), [...taken].sort(), 'the shots offered are the files written');
    const skipped = all.filter(name => !taken.includes(name));
    assert.ok(skipped.length > 0, `the full capture did not fit, so some page-widths were skipped (took ${taken.join(', ')})`);
    for (const name of skipped) {
      const [, page, width] = /^after-(.+)-(\d+)\.png$/.exec(name)!;
      assert.ok(shots.notLoaded.includes(`after-${page} at ${width} px was not captured: the capture ran out of time`), `${name} is listed as not captured: ${shots.notLoaded.join(' | ')}`);
    }
  } finally { await close(); }
});

// The seven reviews' stored findings end in Node's crash report for the browser call cut short:
// "browserContext.close: Target page, context or browser has been closed", then "at …", "log: []",
// "}" and "Node.js v26". The failure must keep that message, not only Node's closing lines.
const crash = `const error = new Error('browserContext.close: Target page, context or browser has been closed');\nerror.log = [];\nawait Promise.reject(error);\n`;

test('unit:sre-fault-pinned — a capture script that dies on an uncaught browser error is reported by that error, not by Node\'s closing lines', { timeout: 60_000 }, async () => {
  const run: ChildRun = (command, args, options) => defaultChildRun(command, ['--input-type=module', '-e', crash, '--', ...args.slice(1)], options);
  const out = join(await temporaryDirectory('gy-5516-served-crash'), 'pages');
  const failure = await servedPageShotsFor({ run, cwd: process.cwd(), pages: ['home'], out, url: 'http://127.0.0.1:9', head: 'f'.repeat(40), snapshotAt: new Date().toISOString() }).then(() => null, (error: Error) => error);
  assert.ok(failure, 'the capture failed');
  assert.match(failure.message, /^the capture script exited with code 1: .*browserContext\.close: Target page, context or browser has been closed/, failure.message);
  assert.ok(!/Node\.js v\d|log: \[\]|triggerUncaughtException/.test(failure.message), `no crash-report boilerplate: ${failure.message}`);
});
