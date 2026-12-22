import { test, expect } from '@playwright/test';
import { execFile } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { signInDatabase } from '../tests/helpers/sign-in-database';
import { trialShotServer } from '../tests/helpers/trial-shot-server';

// GY-4732: On the Tests page (web/pages/tests.tsx), a completed run with screenshots or step
// evidence shows an expandable Evidence & Screenshots section displaying the rendered screenshot
// thumbnail(s) and per-step pass/fail output; runs without screenshots still show step evidence
// cleanly without broken images.

const identity = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (cwd: string, ...args: string[]) => new Promise<string>((resolve, reject) =>
  execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...identity } }, (error, stdout) => error ? reject(error) : resolve(String(stdout ?? '').trim())));
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');

// Valid 1x1 PNG (non-zero naturalWidth when decoded by Chromium).
const validPngBase64 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
).toString('base64');

const call = async (url: string, token: string, path: string, method: 'GET' | 'POST', body?: unknown, key?: string) => {
  const response = await fetch(`${url}/api/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} /api/${path} answered ${response.status}: ${text}`);
  return text ? JSON.parse(text) : null;
};

async function fixtureRepo() {
  const repo = await temporaryDirectory('gy-4732-repo');
  await git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'src.ts'), 'export const a = 1;\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'base');
  return repo;
}

test('e2e:tests-page-run-screenshots — Tests page shows expandable Evidence & Screenshots with rendered thumbnails and step output, and renders runs without screenshots cleanly', async ({ page }) => {
  test.setTimeout(180_000);
  const database = await signInDatabase();
  const repo = await fixtureRepo();
  const plane = await trialShotServer(database.url, repo);
  try {
    // Register a test case and record two completed runs: one with screenshots + steps, one with steps only.
    await call(plane.url, 'test-human-operator', 'scenarios', 'POST', {
      id: 'checkout-evidence',
      title: 'Checkout renders confirmation',
      purpose: 'Verifies checkout flow and captures visual evidence.',
      setup: [],
      steps: ['open checkout', 'verify confirmation'],
      expected: ['confirmation is shown'],
      environment: 'uat',
      runner: 'mainworks-e2e',
      testPath: 'e2e/cases/checkout-evidence.json',
      tags: ['ui'],
      required: true,
      expectedRevision: 0,
    }, 'gy-4732-define-case');

    await call(plane.url, 'test-human-operator', 'scenarios/checkout-evidence/runs', 'POST', {
      revision: 1,
      runId: 'run-with-shot',
      baseUrl: 'https://uat.example.test',
      sha: sha('run-with-shot'),
      environment: 'uat',
      durationMs: 1400,
      outcome: 'pass',
      executed: 2,
      failingStep: null,
      steps: [
        { index: 0, name: 'open checkout page', kind: 'browser', outcome: 'pass', output: ['loaded /checkout'] },
        { index: 1, name: 'confirm order total', kind: 'command', outcome: 'pass', output: ['order total verified: $42'] },
      ],
      screenshots: [{ name: 'checkout-final.png', data: validPngBase64, stepIndex: 1 }],
    }, 'gy-4732-run-with-shot');

    await call(plane.url, 'test-human-operator', 'scenarios/checkout-evidence/runs', 'POST', {
      revision: 1,
      runId: 'run-steps-only',
      baseUrl: 'https://uat.example.test',
      sha: sha('run-steps-only'),
      environment: 'uat',
      durationMs: 800,
      outcome: 'fail',
      executed: 2,
      failingStep: { index: 1, name: 'confirm order total', reason: 'total badge missing' },
      steps: [
        { index: 0, name: 'open checkout page', kind: 'http', outcome: 'pass', output: ['GET /checkout -> 200'] },
        { index: 1, name: 'confirm order total', kind: 'command', outcome: 'fail', output: ['assertion failed: total badge missing'] },
      ],
    }, 'gy-4732-run-steps-only');

    // A run whose kept PNG is gone by the time it is opened: the page answers 404 for it below.
    await call(plane.url, 'test-human-operator', 'scenarios/checkout-evidence/runs', 'POST', {
      revision: 1,
      runId: 'run-dropped-shot',
      baseUrl: 'https://uat.example.test',
      sha: sha('run-dropped-shot'),
      environment: 'uat',
      durationMs: 600,
      outcome: 'pass',
      executed: 1,
      failingStep: null,
      screenshots: [{ name: 'dropped.png', data: validPngBase64, stepIndex: 0 }],
    }, 'gy-4732-run-dropped-shot');

    // The bundle's preview server sends no Content-Security-Policy, so the page is served here under
    // the control plane's own, read from the plane: a thumbnail its img-src refuses is a broken image
    // in this test exactly as in the served app.
    const csp = (await fetch(`${plane.url}/healthz`)).headers.get('content-security-policy');
    expect(csp, 'the control plane answers with its Content-Security-Policy').toBeTruthy();
    await page.route('**/*', async route => {
      const { pathname, search } = new URL(route.request().url());
      if (pathname.startsWith('/api/tests/runs/run-dropped-shot/')) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"No such test run screenshot"}' });
      const fromPlane = pathname.startsWith('/api/');
      const response = await route.fetch(fromPlane ? { url: plane.url + pathname + search } : {}).catch(() => null);
      if (!response) return route.abort('connectionrefused').catch(() => {});
      await route.fulfill(fromPlane ? { response } : { response, headers: { ...response.headers(), 'content-security-policy': csp! } }).catch(() => {});
    });

    const { code } = await (await fetch(`${plane.url}/api/sign-in-links`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-human-operator' },
    })).json() as { code: string };
    const opened = await page.goto('/#sign-in=' + code + '&tests');
    expect(opened!.headers()['content-security-policy']).toBe(csp);
    await expect(page.getByRole('heading', { name: 'Delivery', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
    await page.locator('summary').filter({ hasText: 'Latest test runs' }).click();

    // Switch to By item and criterion view and expand checkout-evidence History.
    await page.getByRole('button', { name: 'By item and criterion' }).click();
    const caseRow = page.locator('tr[data-case="checkout-evidence"]');
    await expect(caseRow).toBeVisible({ timeout: 15_000 });
    await caseRow.locator('summary', { hasText: 'History' }).click();

    // Run with screenshot + step evidence: expand Evidence & Screenshots.
    const withShotItem = caseRow.locator('ul.run-history > li', { hasText: 'run-with-shot' });
    await expect(withShotItem).toBeVisible();
    const withShotDetails = withShotItem.locator('details.run-evidence');
    await expect(withShotDetails.locator('summary')).toContainText('Evidence & Screenshots · 2 steps · 1 screenshot');
    await withShotDetails.locator('summary').click();

    await expect(withShotDetails).toContainText('open checkout page');
    await expect(withShotDetails).toContainText('order total verified: $42');
    const stepListStyle = await withShotDetails.locator('ol.run-steps').evaluate(el => getComputedStyle(el).listStyleType);
    expect(stepListStyle, 'step list suppresses default markers so step numbers are shown once').toBe('none');
    const thumb = withShotDetails.locator('img.run-screenshot-thumb');
    await expect(thumb).toHaveCount(1, { timeout: 15_000 });
    // An image a policy refuses never decodes: the width stays 0, which is the broken thumbnail.
    const decodedWidth = await thumb.evaluate(async (img: HTMLImageElement) => img.decode().then(() => img.naturalWidth, () => img.naturalWidth));
    expect(decodedWidth, 'the thumbnail renders under the control plane\'s Content-Security-Policy').toBeGreaterThan(0);

    // Run without screenshots: expands Evidence & Screenshots, shows step evidence, zero <img> elements.
    const stepsOnlyItem = caseRow.locator('ul.run-history > li', { hasText: 'run-steps-only' });
    await expect(stepsOnlyItem).toBeVisible();
    const stepsOnlyDetails = stepsOnlyItem.locator('details.run-evidence');
    await expect(stepsOnlyDetails.locator('summary')).toContainText('Evidence & Screenshots · 2 steps · no screenshots');
    await stepsOnlyDetails.locator('summary').click();

    await expect(stepsOnlyDetails).toContainText('GET /checkout -> 200');
    await expect(stepsOnlyDetails).toContainText('assertion failed: total badge missing');
    await expect(stepsOnlyDetails.locator('img')).toHaveCount(0);

    // A run whose PNG is gone says so once, with what to do, and shows no image and no repeated caption.
    const droppedItem = caseRow.locator('ul.run-history > li', { hasText: 'run-dropped-shot' });
    await expect(droppedItem).toBeVisible();
    const droppedDetails = droppedItem.locator('details.run-evidence');
    await expect(droppedDetails.locator('summary')).toContainText('Evidence & Screenshots · 1 screenshot');
    await droppedDetails.locator('summary').click();
    await expect(droppedDetails).toContainText('dropped.png is no longer kept: a run keeps its screenshots for 30 days. Run the case again to capture it.');
    await expect(droppedDetails.locator('img')).toHaveCount(0);
    await expect(droppedDetails.locator('figcaption')).toHaveCount(0);

    // Responsive check at 390px and 1280px: no horizontal overflow.
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(overflow, `no horizontal overflow at ${width}px`).toBe(false);
    }
  } finally {
    await plane.close();
    await database.close();
    await rm(repo, { recursive: true, force: true }).catch(() => {});
  }
});
