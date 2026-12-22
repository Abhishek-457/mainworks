import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewStandard } from '../src/review-prompt.js';
import { reviewPrompt } from '../src/reviewer.js';
import { listen } from './helpers/http-server.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-4837: the five 'UI defect' review refusals in the 24 h to 2026-12-04 09:42Z, and what they share.
// GY-4732 (Tests evidence list numbered each step twice), GY-4652 (the Task page read 'Waiting for
// review In review') and GY-4761 (a Status cell with one fact twice) break "Show nothing twice";
// GY-4761's Re-login changed nothing on screen and GY-4762's top bar wrapped at 1024 px, a width its
// proof never opened. GY-4806 is no UI defect at all: a browser test's clock seam, labelled one
// because its finding says "page.evaluate". Every web/ one passed its bound browser spec, and the
// defect was plain on the page as the head served it: the Builder never read the page it changed.
// `review self`, which the brief sends every Builder to before complete, states the rule for a diff
// that changes web/. The launch brief cannot be where the rule reaches them: it cannot see the diff
// (5 of the 33 merges that changed web/ in the week to 12-04 name a web/ path in the item) and it is
// at its 450-word budget (GY-3489).

const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const criteria = [{ id: 'AC-1', text: 'The page shows each step once', proofs: ['e2e:page-steps'] }];
/** How the lesson opens in `review self`: its own line, so a Builder finds it after the standard. */
const lessonOpening = 'Your diff changes web/';
const lessons = (stdout: string) => stdout.split('\n').filter(line => line.startsWith(lessonOpening));

/** The real `review self GY-1`, in a Builder's worktree whose branch changes `changes` (null deletes) on main, against a control plane that answers its reads. */
async function reviewSelf(t: TestContext, changes: Record<string, string | null>) {
  const { root: work, head: base, git } = await gitRepo({ label: 'builder-web-lesson', files: { 'README.md': 'base\n', 'src/feature.ts': 'base\n', 'web/pages/home.tsx': 'base\n' } });
  git('update-ref', 'refs/remotes/origin/main', base);
  git('checkout', '-q', '-b', 'mainworks/gy-1-1');
  for (const [name, text] of Object.entries(changes)) {
    if (text === null) git('rm', '-q', '--', name);
    else { mkdirSync(dirname(join(work, name)), { recursive: true }); writeFileSync(join(work, name), text); git('add', '--', name); }
  }
  git('commit', '--no-gpg-sign', '-q', '-m', 'change');
  const requests: { method: string; path: string }[] = [];
  const { port } = await listen((request, response) => {
    requests.push({ method: request.method ?? 'GET', path: request.url ?? '/' });
    const body = request.url === '/api/status' ? { baseBranch: 'main' }
      : request.url === '/api/work/GY-1' ? { key: 'GY-1', title: 'Show each step once', criteria } : {};
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(body));
  }, t);
  // The command runs as a spawned child while this process's event loop keeps serving the fake control plane.
  const child = spawn(process.execPath, [launcher, 'review', 'self', 'GY-1'], {
    cwd: work,
    env: { ...process.env, MAINWORKS_URL: `http://127.0.0.1:${port}`, MAINWORKS_TOKEN: 'g'.repeat(40) },
  });
  t.after(() => child.kill());
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    let out = '', err = '';
    child.stdout.on('data', chunk => out += chunk);
    child.stderr.on('data', chunk => err += chunk);
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: out, stderr: err }));
  });
  return { code, stdout, stderr, requests };
}

test('integration:builder-web-lesson AC-2 — review self states the rule to a Builder whose own diff changes web/: once, in one sentence, after the standard, from a command that still only reads', async t => {
  const run = await reviewSelf(t, { 'web/pages/home.tsx': 'changed\n', 'web/style.css': 'body { margin: 0 }\n' });
  assert.equal(run.code, 0, `review self exits 0: ${run.stderr}`);
  assert.equal(lessons(run.stdout).length, 1, `the lesson is printed once, as its own line, however many web/ files changed:\n${run.stdout}`);
  const lesson = lessons(run.stdout)[0]!;
  assert.ok(run.stdout.indexOf(lesson) > run.stdout.indexOf('Judge your own diff exactly as the independent reviewer will'), 'it follows the standard the reviewer judges by');
  assert.equal(lesson.match(/[.!?](?:\s|$)/g)?.length, 1, 'the rule is stated in one sentence');
  assert.deepEqual(run.requests.map(entry => entry.method), run.requests.map(() => 'GET'), 'the lesson adds no gate: the command still only reads');
});

test('integration:builder-web-lesson AC-2 — the sentence is the five findings\' lesson: it names "show nothing twice" and sends the Builder to read the rendered page', async t => {
  const lesson = lessons((await reviewSelf(t, { 'web/pages/home.tsx': 'changed\n' })).stdout)[0]!;
  assert.match(lesson, /show nothing twice/i, 'GY-4732, GY-4652 and GY-4761: the one rule most of the five break');
  // Each finding was visible on the page as the head served it, while its bound browser spec passed.
  assert.match(lesson, /open each changed page as your own head serves it/, 'the Builder reads the page, not its passing spec');
  assert.match(lesson, /every disclosure expanded/, 'GY-4732: the doubled numbers were inside a closed disclosure');
  assert.match(lesson, /narrowest width a criterion names/, 'GY-4762: the bar wrapped at 1024 px, which the proof never opened');
  assert.match(lesson, /every action you added clicked/, 'GY-4761: Re-login changed nothing on screen');
  assert.match(lesson, /trace changed labels and keyboard focus through every browser-tests\/ consumer/, 'GY-4689: GY-4652 missed state-label expectations; GY-4653 missed the new copy button in the keyboard path');
  assert.match(lesson, /preserving each assertion's meaning/, 'update the intended label or focus path without weakening its check');
});

test('integration:builder-web-lesson AC-2 — a diff that changes no web/ file gets no lesson; a deleted or moved web/ file does', async t => {
  const outside = await reviewSelf(t, { 'src/feature.ts': 'changed\n', 'e2e/cases/page-steps.json': '{"id":"page-steps"}\n' });
  assert.equal(outside.code, 0, `review self exits 0: ${outside.stderr}`);
  assert.ok(outside.stdout.includes(`[AC-1] ${criteria[0]!.text}`), 'the standard is still printed for the diff');
  assert.deepEqual(lessons(outside.stdout), [], 'a Builder changing only src/ and e2e/ reads no web/ lesson');
  const removed = await reviewSelf(t, { 'web/pages/home.tsx': null });
  assert.equal(lessons(removed.stdout).length, 1, 'a removed page changes web/ as much as an edited one');
  // The same bytes under src/: a pure rename, which a rename-aware listing shows by its new name alone.
  const moved = await reviewSelf(t, { 'web/pages/home.tsx': null, 'src/home.tsx': 'base\n' });
  assert.equal(lessons(moved.stdout).length, 1, 'a page moved out of web/ still changes web/');
});

test('unit:builder-ui-preflight — review self sends the Builder to check the list inside each disclosure before submit', async t => {
  const run = await reviewSelf(t, { 'web/pages/home.tsx': 'changed\n' });
  assert.equal(run.code, 0, run.stderr);
  const lesson = lessons(run.stdout)[0]!;
  assert.match(lesson, /a disclosure does not exempt its contents from page rules/i);
  assert.match(lesson, /checkBuilderList/);
  assert.match(lesson, /25 queued items.*5 rows.*Show 20 more.*25.*Show fewer.*5/);
  assert.match(lesson, /npm run test:browser/);
});

test('integration:builder-web-lesson AC-2 — no reviewer\'s request gains the Builder\'s sentence, so no review rule moves', () => {
  const head = 'a'.repeat(40), base = 'b'.repeat(40), cli = '/bin/mainworks.mjs';
  const files = ['web/pages/home.tsx'];
  const code = reviewStandard({ key: 'GY-1', head, base }, criteria, files);
  assert.ok(code.includes('Show nothing twice.'), 'the code review of a web/ change still carries the UX standard');
  assert.ok(!code.includes(lessonOpening), 'and not the Builder\'s sentence');
  const product = reviewPrompt({ repository: 'owner/project', cliPath: cli }, { key: 'GY-1', pr: 1, sha: head, baseSha: base, policyRevision: 1 }, undefined, undefined, criteria, undefined, undefined, undefined, undefined, undefined,
    { product: true, head, baseTip: base, noApp: true });
  assert.ok(product.includes('Request changes on any violation of this UX standard, with a screenshot of it'), 'the product review still judges by the UX standard');
  assert.ok(!product.includes(lessonOpening), 'and not the Builder\'s sentence');
});
