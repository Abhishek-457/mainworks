import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { listen } from './helpers/http-server.js';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser } from '@playwright/test';
import { useTestStore } from './helpers/test-store.js';
import { defaultChildRun } from '../src/child-runner.js';
import { goalReviewViewports } from '../src/model/goal-review.js';
import { goalShotsTool } from '../src/master/goal-review.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import type { Principal } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5173: every goal review on 12-07 saw Settings, the Lead page and the 390 px Map stuck on
// "Verifying connection…". The live install signs a viewer in in 3-4 s (each API read answers in about
// a second); the capture waited only for "Reading/Loading/Reconnecting…" lines, so it shot the sign-in
// spinner after 2 s. Here the real control plane, holding a few hundred items, sits behind a proxy that
// answers each API read 1.5 s late, as the live one does under load.

const owner: Principal = { id: 'owner', role: 'admin' };
const token = `owner-token-${'x'.repeat(32)}`;
let store: Store, url: string;
useTestStore('goal-review-signs-in', { repository: 'owner/project', credentials: [{ ...owner, token }] }, ctx => { ({ store, url } = ctx); });

test('e2e:sign-in — the goal review captures Settings, the SRE switch, the Lead page, Releases and the Map past sign-in at 1280 and 390 px on a live-paced install', { timeout: 600_000 }, async () => {
  for (let n = 0; n < 300; n++) {
    const work = workFixture({ id: randomUUID(), key: `GY-${1000 + n}`, title: `Item ${n} of a real-sized board`, goal: `Goal ${n % 12}`, stage: n % 3 ? 'done' : 'ready',
      ...(n % 3 ? { delivery: { mergedAt: new Date().toISOString(), mergeSha: 'a'.repeat(40), authorizationRevision: 1 } } : {}) });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  }
  const target = new URL(url);
  const proxy = await listen((req, res) => {
    const forward = () => req.pipe(request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, answer => {
      res.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(res);
    }).on('error', () => res.destroy()));
    if (req.url?.startsWith('/api/')) setTimeout(forward, 1500); else forward();
  });
  try {
    const scratch = await temporaryDirectory('goal-review-signs-in');
    const tokenFile = join(scratch, 'owner.token'), out = join(scratch, 'shots');
    await writeFile(tokenFile, token, { mode: 0o600 });
    const pages = ['settings', 'sre', 'lead', 'releases', 'map'];
    const started = Date.now();
    const stdout = await defaultChildRun(process.execPath, [goalShotsTool, '--url', proxy.url, '--token-file', tokenFile, '--goal', 'Goal 1', '--pages', pages.join(','), '--out', out], { cwd: process.cwd(), timeoutMs: 540_000 });
    const report = JSON.parse(stdout.trim().split('\n').at(-1)!) as { shots: string[] };
    assert.deepEqual(report.shots, goalReviewViewports.flatMap(({ width }) => pages.map(page => `goal-review-${page}-${width}.png`)));
    const text = (page: string, width: number) => readFile(join(out, `goal-review-${page}-${width}.txt`), 'utf8');
    for (const { width } of goalReviewViewports) {
      for (const page of pages) {
        const shown = await text(page, width);
        assert.doesNotMatch(shown, /Verifying connection/, `${page} at ${width} px is past sign-in`);
        assert.match(shown, /Overview[\s\S]*Settings/, `${page} at ${width} px shows the signed-in dashboard`);
      }
      assert.match(await text('settings', width), /\d+ settings in 5 tabs/, `Settings renders at ${width} px`);
      assert.match(await text('sre', width), /Allow SRE actions/, `Settings › More shows the SRE switch at ${width} px`);
    }
    assert.ok(Date.now() - started < pages.length * goalReviewViewports.length * 20_000, 'each page signs in and settles within its bound');
    // The dashboard itself: a signed-in viewer opening each page is past "Verifying connection…" within 10 s.
    const { launchBrowser } = await import(pathToFileURL(join(process.cwd(), 'scripts/demo-server.mjs')).href) as { launchBrowser(): Promise<Browser> };
    const browser = await launchBrowser();
    try {
      for (const { width, height } of goalReviewViewports) for (const page of ['settings', 'lead', 'releases', 'map']) {
        const context = await browser.newContext({ viewport: { width, height } }), tab = await context.newPage();
        await tab.addInitScript(value => localStorage.setItem('mainworks-token', value), token);
        const opened = Date.now();
        await tab.goto(`${proxy.url}/#${page}`);
        await tab.locator('.shell').waitFor({ timeout: 10_000 });
        assert.ok(Date.now() - opened < 10_000, `${page} at ${width} px is past sign-in within 10 s`);
        await context.close();
      }
    } finally { await browser.close(); }
  } finally { await proxy.close(); }
});
