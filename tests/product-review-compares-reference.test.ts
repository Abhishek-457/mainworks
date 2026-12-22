import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { launchReview } from '../src/reviewer.js';
import { approvedReferenceAt } from '../src/review-reference.js';
import { loadMasterConfig } from '../src/master/config.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { apiOk } from './helpers/api.js';
import { listen } from './helpers/http-server.js';
import { now, productReviewCoordinatorToken, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-5107 AC-2: a product review of an item in a goal with an approved reference design receives a
// screenshot of the reference beside the candidate's whole-page screenshots, and its verdict states
// how they differ. A candidate that meets every criterion but does not look like the reference is
// refused with the differences named. The fixture repository's build copies a static page into
// dist/, so the review's real browser captures the reference (docs/references/<goal>.html) and the
// change's page alike, and the comparison runs on real renders.

const goal = 'Strategy map';
const referencePath = 'docs/references/strategy-map.html';
/** Both pages read the work snapshot once, as the dashboard does: the capture waits for that read before it shoots. A script file, as the control plane's content policy allows. */
const snapshotRead = `<script src="/read.js"></script>`;
/** The approved design: a dark bar over a painted stage over a three-part console. */
const reference = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Strategy map</title>${snapshotRead}
<style>
body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#f4f1e8;color:#14232a}
.bar{background:#14232a;color:#ecf2e9;padding:12px 20px;font-weight:700}
.stage{height:520px;background:linear-gradient(135deg,#3f7d4e,#8fbf6a 60%,#d9c27a)}
.console{display:grid;grid-template-columns:240px 1fr 250px}
.console section{padding:14px;min-height:220px;background:#20353c;color:#ecf2e9;border-right:1px solid #35525a}
h2{margin:0 0 8px;font-size:13px;color:#a6c3c6}
</style></head><body>
<header class="bar">Mainworks Map mockup</header>
<div class="stage"></div>
<div class="console"><section><h2>Minimap</h2><p>NW campus</p></section><section><h2>Selection</h2><p>Repository hall</p></section><section><h2>Commands</h2><p>Build · Review · Merge</p></section></div>
</body></html>`;
/** What shipped instead: a white page with a list on it. */
const shipped = (title: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>${snapshotRead}</head>
<body style="margin:0;font:16px system-ui;background:#fff;color:#111"><h1>${title}</h1><ul><li>server</li><li>store</li><li>web</li></ul></body></html>`;
const build = `import { cpSync, rmSync } from 'node:fs';
rmSync('dist', { recursive: true, force: true }); cpSync('site', 'dist', { recursive: true });
`;

const fx = useProductReviewFixture('product-review-compares-reference', {
  files: {
    'README.md': 'Named spec file.\n',
    'package.json': JSON.stringify({ name: 'fixture-map', private: true, type: 'module', scripts: { build: 'node build.mjs' } }, null, 2),
    'build.mjs': build,
    'site/index.html': shipped('Architecture'),
    'site/read.js': `fetch('/api/work-snapshot').then(response => response.json()).catch(() => {});\n`,
    [referencePath]: reference,
  },
  proof: 'e2e:product-review-compares-reference',
  file: 'web/pages/map.tsx',
  fileStatus: 'added',
  async setup({ root, commit }) {
    await mkdir(join(root, 'web/pages'), { recursive: true });
    await writeFile(join(root, 'web/pages/map.tsx'), 'export const map = true;\n');
    await writeFile(join(root, 'site/index.html'), reference);
    const alike = commit('head: the page built to the reference');
    await writeFile(join(root, 'site/index.html'), shipped('Map'));
    const unlike = commit('head: the page as it shipped');
    return { alike, unlike };
  },
});

/** A stub runtime: it records each start (the prompt is the last argument) and answers the given text. */
function runtime(answer: string) {
  const runs: { command: string; args: string[] }[] = [];
  const exec: HeadlessExec = async (command, args) => { runs.push({ command, args }); return answer; };
  return { exec, runs, prompt: () => runs.at(-1)!.args.at(-1)! };
}
/** Run git, node and npm (the build and the capture tools) in `cwd`; refuse any other command. */
const runBuild = (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => {
  if (command !== 'git' && command !== 'node' && command !== process.execPath && command !== 'npm') throw new Error(`no ${command} here`);
  const npm = join(dirname(process.execPath), 'npm');
  return execFileSync(command === 'npm' && existsSync(npm) ? npm : command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env ?? process.env, timeout: options?.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
};
const approve = '{"verdict": "APPROVE", "body": "The page shows the base as approved.", "findings": []}';

test('unit:product-review-compares-reference — a change that looks like the goal\'s approved reference goes to the reviewer with its screenshot beside the candidate\'s and the verdict states how they differ; one that does not is refused with the differences named', { timeout: 240_000 }, async () => {
  // The control plane reads the reference from the checkout the fixture keeps at the base tip.
  fx.engine.gitRunner = gitRunnerFor(fx.root);
  const approved = await apiOk(fx.url, productReviewCoordinatorToken, 'goal-references', { body: { goal, decision: 'approved', note: 'The base as the owner wants it' } });
  assert.equal(approved.state, 'approved');

  // ── Matching: the page built to the reference. ──
  const alike = await fx.insert('GY-9701', fx.commits.alike, { goal });
  const reviewer = runtime(approve);
  const launched = await launchReview(fx.root, alike, 'product-claude', [], now(), { run: runBuild, headless: reviewer.exec, product: true });
  await fx.settled(launched.review);
  const verdict = (await fx.stored(alike.id)).productReview!;
  assert.equal(verdict.verdict, 'approved', 'a matching change is approved');
  // The request carries the reference's screenshots beside the candidate's, with what the verdict must say.
  const prompt = reviewer.prompt();
  assert.match(prompt, /approved reference design, docs\/references\/strategy-map\.html, which the owner approved on \d{4}-\d{2}-\d{2} \(note: "The base as the owner wants it"\)/);
  const directory = /(\S+)reference-1280\.png, \S+reference-1140\.png, (\S+)reference-390\.png\. Compare each/.exec(prompt)?.[1];
  assert.ok(directory, `the request names where the reference's screenshots are: ${prompt.slice(-1500)}`);
  assert.match(prompt, /full page at 1280 px and 1140 px and 390 px \(visible text beside each as \.txt\)/);
  assert.match(prompt, /Compare each with the after screenshots above of the same width; measured, at 1280 px the closest page, map, differs in 0% of the reference; at 1140 px the closest page, map, differs in 0% of the reference; at 390 px the closest page, map, differs in 0% of the reference\. /);
  assert.match(prompt, /State in the verdict body how the change differs from the reference, even when approving\. A candidate that meets every criterion but does not look like the reference is refused \(REQUEST_CHANGES or REJECT\) with the differences named\. /);
  assert.ok(prompt.includes('after-map-1280.png') && prompt.includes('after-map-1140.png') && prompt.includes('after-map-390.png'), "the candidate's screenshots are named beside it");
  for (const name of ['reference-1280.png', 'reference-1140.png', 'reference-390.png']) assert.equal((await readFile(join(directory, name))).subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${name} is a PNG`);
  assert.match(await readFile(join(directory, 'reference-1280.txt'), 'utf8'), /Mainworks Map mockup\s+Minimap\s+NW campus\s+Selection\s+Repository hall\s+Commands\s+Build · Review · Merge/, "the reference's visible text is kept beside its image");
  // The verdict states the measured comparison under the reviewer's own words.
  assert.equal(verdict.findings, `${approve.match(/"body": "([^"]+)"/)![1]}\n\nReference check: the owner approved docs/references/strategy-map.html for the goal "Strategy map" (${approved.history[0].at.slice(0, 10)}, by mainworks-master); its screenshots are reference-1280.png, reference-1140.png, reference-390.png. Measured against this change's whole-page screenshots: at 1280 px the closest page, map, differs in 0% of the reference; at 1140 px the closest page, map, differs in 0% of the reference; at 390 px the closest page, map, differs in 0% of the reference.`);
  assert.deepEqual(verdict.screenshots, []);

  // ── Clearly different: the page as it shipped. No reviewer session is spent on it. ──
  const unlike = await fx.insert('GY-9702', fx.commits.unlike, { goal });
  const none = runtime('{"verdict": "APPROVE", "body": "never read", "findings": []}');
  await assert.rejects(launchReview(fx.root, unlike, 'product-claude', [], now(), { run: runBuild, headless: none.exec, product: true }), /The product review of GY-9702 sent it back: This change does not look like the approved reference design for its goal\./);
  assert.equal(none.runs.length, 0, 'no reviewer session started');
  const refused = (await fx.stored(unlike.id)).productReview!;
  assert.equal(refused.verdict, 'changes-requested', 'a change that is not the reference is refused');
  const shares = [...refused.findings.matchAll(/at (\d+) px the closest page, map, differs in (\d+)% of the reference \(most of ([\d–, %]+) of its height\)/g)];
  assert.deepEqual(shares.map(match => Number(match[1])), [1280, 1140, 390]);
  assert.ok(shares.every(match => Number(match[2]) > 50), `the refusal names how much of the reference differs at each width: ${refused.findings}`);
  assert.match(refused.findings, /Make the page look like the reference, or ask the owner to request changes to the reference on the goal's page\.$/);
  // The reference and the closest candidate page at each width ride with the verdict, for the item's panel.
  assert.deepEqual(refused.screenshots, ['reference-1280.png', 'after-map-1280.png', 'reference-1140.png', 'after-map-1140.png', 'reference-390.png', 'after-map-390.png']);
  const kept = (await fx.store.pool.query('SELECT name FROM product_review_screenshots WHERE work_id=$1 ORDER BY name', [unlike.id])).rows.map((row: { name: string }) => row.name);
  assert.deepEqual(kept, ['after-map-1140.png', 'after-map-1280.png', 'after-map-390.png', 'reference-1140.png', 'reference-1280.png', 'reference-390.png'], 'the six screenshots are kept and served on the item');

  // ── A goal whose reference has changes requested is reviewed as before: nothing approved to judge against. ──
  const requested = await apiOk(fx.url, productReviewCoordinatorToken, 'goal-references', { body: { goal, decision: 'changes-requested', note: 'The stage should be wider' } });
  assert.equal(requested.state, 'changes-requested');
  const third = await fx.insert('GY-9703', fx.commits.alike, { goal });
  const plain = runtime(approve);
  const thirdLaunch = await launchReview(fx.root, third, 'product-claude', [], now(), { run: runBuild, headless: plain.exec, product: true });
  await fx.settled(thirdLaunch.review);
  assert.equal((await fx.stored(third.id)).productReview!.verdict, 'approved', 'with no approved reference the reviewer decides as before');
  assert.ok(!plain.prompt().includes('approved reference design'), 'a reference with changes requested is not handed to the review');
});

test('unit:product-review-compares-reference — a reference changed since its approval is not compared, and a control plane that cannot answer fails the review instead of skipping it', { timeout: 60_000 }, async () => {
  fx.engine.gitRunner = gitRunnerFor(fx.root);
  const config = await loadMasterConfig(fx.root);
  assert.equal(await approvedReferenceAt({ config, goal: 'No such goal', run: runBuild, cwd: fx.root, sha: fx.base }), null, 'a goal without a reference has none');
  await apiOk(fx.url, productReviewCoordinatorToken, 'goal-references', { body: { goal, decision: 'approved', note: 'The base as the owner wants it' } });
  const approved = await approvedReferenceAt({ config, goal, run: runBuild, cwd: fx.root, sha: fx.base });
  assert.equal(approved?.reference.state, 'approved');
  assert.equal(approved?.html, reference, 'the approved reference is read from the tree being reviewed');
  assert.equal(await approvedReferenceAt({ config, goal, run: async () => '<!doctype html><h1>another draft</h1>', cwd: fx.root, sha: fx.base }), null, 'a file that is not the content the owner approved is not handed to the review');

  // The control plane refusing or failing: the review fails and is launched again, never run without the reference.
  const failing = await listen((_request, response) => { response.writeHead(503); response.end('starting'); });
  try {
    await assert.rejects(approvedReferenceAt({ config: { ...config, url: failing.url }, goal, run: runBuild, cwd: fx.root, sha: fx.base }), /the control plane answered 503 for the reference of the goal "Strategy map"/);
  } finally { await failing.close(); }
  await assert.rejects(approvedReferenceAt({ config: { ...config, url: 'http://127.0.0.1:9' }, goal, run: runBuild, cwd: fx.root, sha: fx.base }));
});
