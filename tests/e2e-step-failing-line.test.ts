import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { parseCase } from '../src/e2e/case.js';
import { runCases } from '../src/e2e/runner.js';

// GY-5288: a browser run whose web server printed proxy errors before Playwright's failure names
// the failing test and its assertion, never the [WebServer] line.
const playwrightOutput = [
  '> mainworks@0.0.0 test:browser',
  'Running 12 tests using 4 workers',
  '[WebServer] 3:02:11 AM [vite] http proxy error: /api/status',
  '[WebServer] Error: connect ECONNREFUSED 127.0.0.1:4310',
  '[WebServer]     at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1611:16)',
  '  ✓   1 [chromium] › browser-tests/ui-overview.spec.ts:12:1 › overview loads (1.1s)',
  '  ✘   3 [chromium] › browser-tests/ui-overview.spec.ts:41:1 › overview shows machine setup (5.2s)',
  '',
  '  1) [chromium] › browser-tests/ui-overview.spec.ts:41:1 › overview shows machine setup ──────────────',
  '',
  '    Error: expect(locator).toBeVisible() failed',
  '',
  "    Locator: getByText('Machine setup')",
  '    Expected: visible',
  '    Timeout: 5000ms',
  '',
  '  1 failed',
  '    [chromium] › browser-tests/ui-overview.spec.ts:41:1 › overview shows machine setup ───────────────',
  '  11 passed (21.3s)',
];

test('unit:e2e-step-failing-line — a failed browser step names its failing test and assertion, not the web server\'s proxy error', async () => {
  const root = await temporaryDirectory('e2e-step-failing-line');
  await writeFile(join(root, 'browser.cjs'), `${playwrightOutput.map(line => `${line.startsWith('[WebServer]') ? 'console.error' : 'console.log'}(${JSON.stringify(line)});`).join('\n')}\nprocess.exitCode = 1;\n`);
  const run = `${JSON.stringify(process.execPath)} browser.cjs`;
  const definition = parseCase('e2e/cases/browser.json', JSON.stringify({ id: 'browser', title: 'Case browser', target: 'any', steps: [{ kind: 'command', run, timeoutSeconds: 30 }] }));
  const report = await runCases([{ file: 'e2e/cases/browser.json', definition }], { url: 'http://target.test:4310', token: 't', root, secretsDirectory: join(root, 'install'), artifactsDirectory: join(root, 'shots'),
    fetcher: (async () => new Response('{}')) as typeof fetch, hostEnvironment: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const reason = report.cases[0]!.failingStep!.reason;
  assert.match(reason, /the command exited 1: 1\) \[chromium\] › browser-tests\/ui-overview\.spec\.ts:41:1 › overview shows machine setup: Error: expect\(locator\)\.toBeVisible\(\) failed$/);
  assert.doesNotMatch(reason, /WebServer|proxy error/);
});
