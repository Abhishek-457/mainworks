import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Work } from '../src/model.js';
import type { ChildRun } from '../src/child-runner.js';
import { defaultChildRun } from '../src/child-runner.js';
import { launchReview } from '../src/reviewer.js';
import { pageShotNames, pageShotsTool } from '../src/review-page-shots.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { now, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-5505: on a busy machine the product review's page capture ran past the runner's 10-minute
// limit, was killed, and the review reported that the screenshots "could not be captured". Here
// every page reads its work snapshot 4 s late, so the 12 shots (2 pages, 3 widths, before and
// after) take longer than the runner's limit, scaled down to 45 s. The capture must return before
// the limit with the shots it took, list each page-width it skipped as not loaded, and the review
// must run on them.

const limitMs = 45_000;
const dashboard = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mainworks</title></head>
<body><main></main>
<script src="/page.js"></script></body></html>
`;
/** Each page shows "Reading…" for 4 s, then reads its work snapshot and shows it loaded. */
const script = `const page = location.hash.slice(1);
document.querySelector('main').textContent = 'Reading ' + page + '…';
setTimeout(() => fetch('/api/work-snapshot').then(response => response.json()).then(() => { document.querySelector('main').textContent = 'Loaded ' + page + ' at ' + innerWidth + ' px'; }), 4000);
`;
const build = `import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const dist = fileURLToPath(new URL('dist', import.meta.url));
mkdirSync(dist, { recursive: true });
writeFileSync(dist + '/index.html', ${JSON.stringify(dashboard)});
writeFileSync(dist + '/page.js', ${JSON.stringify(script)});
`;

const fx = useProductReviewFixture('review-capture-meets-deadline', {
  files: {
    'README.md': 'Named spec file.\n',
    'package.json': JSON.stringify({ name: 'fixture-dashboard', private: true, type: 'module', scripts: { build: 'node build.mjs' } }, null, 2),
    'build.mjs': build,
  },
  runtimes: ['claude'],
  proof: 'unit:review-capture-meets-deadline',
  criterionText: 'The capture returns before the limit with the shots it took',
  file: 'web/pages/home.tsx',
  fileStatus: 'added',
  worktreeRoot: 'mainworks',
  async setup({ root, commit }) {
    await mkdir(join(root, 'web/pages'), { recursive: true });
    await writeFile(join(root, 'web/pages/home.tsx'), 'export const home = true;\n');
    await writeFile(join(root, 'web/pages/work.tsx'), 'export const work = true;\n');
    return { head: commit('head: the Home and Work pages') };
  },
});

/** Git, node and npm run as the launch runs them; the capture is killed at the runner's limit, whatever time the caller asks for. */
const run: ChildRun = async (command, args, options) => {
  if (command === process.execPath && args[0] === pageShotsTool) return defaultChildRun(command, args, { ...options, timeoutMs: Math.min(options?.timeoutMs ?? limitMs, limitMs) });
  if (command !== 'git' && command !== 'node' && command !== process.execPath && command !== 'npm') throw new Error(`no ${command} here`);
  const npm = join(dirname(process.execPath), 'npm');
  return execFileSync(command === 'npm' && existsSync(npm) ? npm : command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env ?? process.env, timeout: options?.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
};

test('unit:review-capture-meets-deadline — a capture slower than the runner\'s limit returns before it with the shots it took, lists the rest as not loaded, and the review runs on them', { timeout: 300_000 }, async () => {
  const shaped = fx.item('GY-9593', fx.commits.head);
  const files = ['web/pages/home.tsx', 'web/pages/work.tsx'];
  const work = await fx.insert({ ...shaped, observation: { ...shaped.observation!, files, scopeFiles: files.map(path => ({ path, status: 'added', sha: fx.commits.head, additions: 1, deletions: 0, binary: false })) } } as Work);
  let prompt = '';
  const exec: HeadlessExec = async (_command, args) => { prompt = args.at(-1)!; return `{"verdict": "APPROVE", "body": "Product reviewed head ${fx.commits.head} against base ${fx.base}.", "findings": []}`; };
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: exec, product: true, pageShotsLimitMs: limitMs });
  const record = await fx.settledRecord(launched.review);
  // The review ran on what was captured: a verdict, not "could not be captured".
  assert.equal(record.verdict?.state, 'APPROVED', JSON.stringify(record));
  assert.equal((await fx.stored(work.id)).productReview?.verdict, 'approved');
  const directory = /Open and read every pair in (.*?) before judging: /.exec(prompt)?.[1];
  assert.ok(directory, 'the request names where the screenshots are');
  const all = pageShotNames(['home', 'work']);
  const taken = (await readdir(directory!)).filter(name => name.endsWith('.png'));
  const skipped = all.filter(name => !taken.includes(name));
  assert.ok(taken.length > 0, 'some shots were taken');
  assert.ok(skipped.length > 0, `the full capture did not fit, so some page-widths were skipped (took ${taken.join(', ')})`);
  for (const name of taken) {
    assert.ok(prompt.includes(name), `the request names ${name}`);
    const bytes: Buffer = await readFile(join(directory!, name));
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${name} is a PNG`);
  }
  // Each skipped page-width is one notLoaded line in the request, and is not offered as a screenshot.
  for (const name of skipped) {
    const [, side, page, width] = /^(before|after)-(.+)-(\d+)\.png$/.exec(name)!;
    assert.ok(prompt.includes(`${side}-${page} at ${width} px was not captured: the capture ran out of time`), `the request lists ${name} as not captured`);
    assert.ok(!prompt.includes(name), `the request does not offer ${name}`);
  }
});
