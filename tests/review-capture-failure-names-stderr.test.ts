import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import type { Work } from '../src/model.js';
import type { ChildRun } from '../src/child-runner.js';
import { defaultChildRun } from '../src/child-runner.js';
import { launchReview } from '../src/reviewer.js';
import { pageShotsTool } from '../src/review-page-shots.js';
import { productReviewRefusal } from '../src/model-boundary/product-review.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { now, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-5500: three product reviews failed "could not be captured" and the attention line showed only
// the truncated node command line. Here the capture script really runs and exits 3 after writing a
// known message to stderr; the failure text and its attention line name the exit code and the
// message, never the command line.

const failing = `console.error('launching the browser');\nconsole.error('Error: browserType.launch: Executable doesn\\'t exist at /ms-playwright/chromium');\nprocess.exit(3);\n`;

const fx = useProductReviewFixture('review-capture-failure-names-stderr', {
  files: {
    'README.md': 'Named spec file.\n',
    'package.json': JSON.stringify({ name: 'fixture-dashboard', private: true, type: 'module', scripts: { build: 'node build.mjs' } }, null, 2),
    'build.mjs': `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\nwriteFileSync('dist/index.html', '<!doctype html><title>x</title>');\n`,
  },
  runtimes: ['claude'],
  proof: 'unit:review-capture-failure-names-stderr',
  criterionText: 'A failed capture names the script\'s exit code and stderr',
  file: 'web/pages/home.tsx',
  fileStatus: 'added',
  worktreeRoot: 'mainworks',
  async setup({ root, commit }) {
    await mkdir(join(root, 'web/pages'), { recursive: true });
    await writeFile(join(root, 'web/pages/home.tsx'), 'export const home = true;\n');
    return { head: commit('head: the Home page') };
  },
});

let captureArgs: string[] = [];
/** Git, node and npm run as the launch runs them; the capture tool's own invocation runs a script that fails as a broken browser would. */
const run: ChildRun = async (command, args, options) => {
  if (command === process.execPath && args[0] === pageShotsTool) { captureArgs = args; return defaultChildRun(command, ['-e', failing, '--', ...args.slice(1)], options); }
  if (command !== 'git' && command !== 'node' && command !== process.execPath && command !== 'npm') throw new Error(`no ${command} here`);
  const npm = join(dirname(process.execPath), 'npm');
  return execFileSync(command === 'npm' && existsSync(npm) ? npm : command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env ?? process.env, timeout: options?.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
};

test('unit:review-capture-failure-names-stderr — a capture script that exits non-zero is reported by its exit code and the last lines of its stderr, not its command line', { timeout: 300_000 }, async () => {
  const shaped = fx.item('GY-9594', fx.commits.head);
  const files = ['web/pages/home.tsx'];
  const work = await fx.insert({ ...shaped, observation: { ...shaped.observation!, files, scopeFiles: files.map(path => ({ path, status: 'added', sha: fx.commits.head, additions: 1, deletions: 0, binary: false })) } } as Work);
  const exec: HeadlessExec = async () => { throw new Error('no reviewer session is started when the capture fails'); };
  await assert.rejects(launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: exec, product: true }), /could not be captured/);
  assert.ok(captureArgs.length, 'the capture script ran');
  const stored = await fx.stored(work.id);
  assert.equal(stored.productReview?.verdict, 'could-not-run');
  const findings = stored.productReview!.findings;
  // The attention line shows the first line of the failure text, cut at 300 characters.
  const attention = findings.split('\n')[0]!.slice(0, 300);
  for (const text of [findings, attention, productReviewRefusal(stored)!]) {
    assert.match(text, /exited with code 3/, text);
    assert.match(text, /Executable doesn't exist at \/ms-playwright\/chromium/, text);
    assert.ok(!text.includes(process.execPath) && !text.includes('Command failed') && !text.includes('--pages') && !text.includes(pageShotsTool), `no command line: ${text}`);
  }
});
