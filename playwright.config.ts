import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';
// Browser specs import helpers/constants from web/pages/*.tsx, which import their own .css sheets for Vite.
import './tests/helpers/ignore-css.mjs';
// `npm run test:browser` (tests/helpers/run-tests.ts --browser) reserves a free port for the server.
// The suite runs against the built bundle, not the dev server: a cold dev server transforms on first
// request, so a fresh checkout (every merge trial) timed tests out before the first page rendered.
const port = Number(process.env.MAINWORKS_BROWSER_PORT ?? 4319);
// GY-3753: the runner names each run's own bundle directory: two runs in one checkout must not empty each other's.
const dist = process.env.MAINWORKS_BROWSER_DIST ??= resolve('.mainworks/browser-dist');
const vite = (command: string) => `npx vite ${command} --configLoader runner --outDir "${dist}"`;
export default defineConfig({
  testDir: './browser-tests', fullyParallel: true, timeout: 30000,
  // GY-3436: a Mainworks session's test budget (PLAYWRIGHT_WORKERS, set at its launch) caps its browsers; trials keep the default.
  ...(Number(process.env.PLAYWRIGHT_WORKERS) >= 1 ? { workers: Number(process.env.PLAYWRIGHT_WORKERS) } : {}),
  // GY-3267: under an e2e command step the trial names E2E_SCREENSHOTS_DIR; each test's last page is captured
  // there, and the newest becomes the case's screenshot on the item page.
  ...(process.env.E2E_SCREENSHOTS_DIR ? { outputDir: process.env.E2E_SCREENSHOTS_DIR } : {}),
  // GY-3272: Night Yard's ambient motion (rain, streaks, the boot veil) would run on every page of
  // every test; the suite runs with reduced motion, and the specs that prove the motion ask for it.
  // GY-5405: a GPU process killed a few times on a loaded host makes Chromium refuse WebGL to the page for the rest of
  // the browser's life, so the Map stays 2D; with these two switches the restarted GPU process serves WebGL again.
  use: { baseURL: `http://127.0.0.1:${port}`, headless: true, reducedMotion: 'reduce', screenshot: process.env.E2E_SCREENSHOTS_DIR ? 'on' : 'off',
    launchOptions: { args: ['--disable-domain-blocking-for-3d-apis', '--disable-gpu-process-crash-limit'] } },
  // The server step builds the bundle first; a loaded trial host spent 52 s in that build alone, past
  // the 60 s default, so the wait allows three minutes. Specs that serve their own dist bundle can opt out.
  ...(process.env.MAINWORKS_PLAYWRIGHT_NO_WEBSERVER ? {} : { webServer: { command: `(test -f "${dist}/index.html" || ${vite('build')}) && ${vite(`preview --host 127.0.0.1 --port ${port} --strictPort`)}`, url: `http://127.0.0.1:${port}`, reuseExistingServer: false, timeout: 180000 } }),
});
