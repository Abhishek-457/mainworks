import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { launchReview } from '../src/reviewer.js';
import { freePort } from '../src/serve-app.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { until } from './helpers/until.js';
import { now, runGitOrNode, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-5068: product review builds the submitted head merged onto current main, so a head cut while
// main's build was broken is built with main's later fix and never sent back for main's fault.

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC', 'base64');
const working = (note: string) => `// ${note}
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
writeFileSync('dist/index.html', '<h1>' + readFileSync('page.txt', 'utf8').trim() + '</h1>');
`;
let servePort: number;
const fx = useProductReviewFixture('review-builds-head-on-main', {
  criterionText: 'The dashboard shows the new title',
  file: 'page.txt',
  worktreeRoot: () => temporaryDirectory('review-head-on-main-checkouts'),
  async setup({ root, git, commit }) {
    servePort = await freePort();
    await writeFile(join(root, '.gitignore'), 'node_modules/\ndist/\n');
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'project', version: '1.0.0', scripts: { build: 'node build.mjs' } }));
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ name: 'project', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'project', version: '1.0.0' } } }));
    await writeFile(join(root, 'serve-it.mjs'), `import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
createServer((request, response) => {
  if (request.url?.startsWith('/healthz')) { response.writeHead(200); response.end('ok'); return; }
  try { response.writeHead(200, { 'content-type': 'text/html' }); response.end(readFileSync('dist/index.html', 'utf8')); }
  catch { response.writeHead(500); response.end('dist/index.html is missing'); }
}).listen(${servePort}, '127.0.0.1');
`);
    await writeFile(join(root, 'mainworks.json'), JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: `http://127.0.0.1:${servePort}/healthz`, readySeconds: 30 } } }, null, 2));
    await writeFile(join(root, 'page.txt'), 'old title\n');
    await writeFile(join(root, 'build.mjs'), working('the build'));
    commit('base');
    // Main goes red: its build breaks.
    await writeFile(join(root, 'build.mjs'), `console.error('main-is-red: the build is broken'); process.exit(1);\n`);
    const red = commit('main breaks the build');
    // The head is cut from red main and changes only the page.
    await writeFile(join(root, 'page.txt'), 'head-marker: new title\n');
    const head = commit('the head changes the page');
    // Main restores its build after the head was cut.
    git('checkout', '-q', red);
    await writeFile(join(root, 'build.mjs'), working('the build, restored'));
    const fixed = commit('main restores the build');
    // A head cut from red main that edits the same build lines conflicts with the fix.
    git('checkout', '-q', red);
    await writeFile(join(root, 'build.mjs'), `console.error('a different fix'); process.exit(0);\n`);
    const conflicting = commit('the head edits the build too');
    await mkdir(join(root, 'node_modules'), { recursive: true });
    return { red, head, fixed, conflicting };
  },
});

const run = async (command: string, args: string[], options?: { cwd?: string }) => {
  if (command === 'git' || command === 'node') return runGitOrNode(command, args, options);
  if (command === 'npm' && args[0] === 'run') return await promisify(execFile)('npm', args, { cwd: options!.cwd, encoding: 'utf8' }).then(result => result.stdout);
  throw new Error(`no ${command} ${args.join(' ')} here`);
};

/** An item whose head was cut from red main, observed after main's fix landed. */
const insert = (key: string, head: string) => {
  const { red, fixed } = fx.commits as Record<string, string>;
  const work = fx.item(key, head);
  work.candidate = { ...work.candidate!, baseSha: red };
  Object.assign(work.observation!, { candidate: work.candidate, baseTip: fixed, mergeBase: red, baseTipContained: false, mergeable: true });
  return fx.insert(work);
};

test('unit:review-builds-head-on-main — a head cut before main\'s build fix is built on main, captured and approved; the verdict names the head and main', async () => {
  const { head, fixed } = fx.commits as Record<string, string>;
  const work = await insert('GY-9680', head);
  let page = '';
  const exec: HeadlessExec = async (_command, args) => {
    page = await fetch(`http://127.0.0.1:${servePort}/`).then(response => response.text(), () => '');
    const directory = /save each screenshot in (\S+?) —/i.exec(args.at(-1)!)![1]!;
    await writeFile(join(directory, 'page.png'), png);
    return `{"verdict": "APPROVE", "body": "Product reviewed head ${head}. AC-1 met.\\nScreenshot: page.png", "findings": []}`;
  };
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: exec, product: true });
  const record = await fx.settledRecord(launched.review);
  await until(async () => !(await fetch(`http://127.0.0.1:${servePort}/healthz`).then(() => true, () => false)), 'the served head to stop', 10_000, 25);
  assert.equal(record.verdict?.state, 'APPROVED', record.resolution);
  assert.match(page, /head-marker: new title/, `the head's page is built with main's restored build: ${page}`);
  const reviewed = (await fx.stored(work.id)).productReview!;
  assert.deepEqual([reviewed.verdict, reviewed.sha, reviewed.mainSha], ['approved', head, fixed], 'the verdict names the head and the main commit it was reviewed on');
  assert.deepEqual(reviewed.screenshots, ['page.png'], 'the screenshot is captured with the verdict');
  // The merge writer still lands the reviewed head: the candidate is the head, and review wrote no trial ref of its own.
  assert.equal((await fx.stored(work.id)).candidate?.sha, head);
  assert.throws(() => runGitOrNode('git', ['-C', fx.root, 'rev-parse', '--verify', '--quiet', `refs/mainworks/trial/${head}`]), 'review leaves the merge writer\'s trial ref alone');
});

test('unit:review-builds-head-on-main — a head that conflicts with main is sent back naming the conflicting files', async () => {
  const { conflicting, fixed } = fx.commits as Record<string, string>;
  const work = await insert('GY-9681', conflicting);
  let sessions = 0;
  await assert.rejects(launchReview(fx.root, work, 'product-claude', [], now(), { run, headless: async () => { sessions += 1; return ''; }, product: true }), /sent it back: .*conflicts with main .* in build\.mjs/);
  assert.equal(sessions, 0, 'no reviewer session starts on a conflicting head');
  const reviewed = (await fx.stored(work.id)).productReview!;
  assert.deepEqual([reviewed.verdict, reviewed.sha, reviewed.mainSha], ['changes-requested', conflicting, fixed]);
  assert.match(reviewed.findings, /in build\.mjs; merge main into the head/);
});
