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

// GY-4893: the five 'criterion unmet' review refusals in the 24 h before 2026-12-04 17:50Z:
// - GY-4782 (code review, AC-1): throwing/non-executing base probe caused unbounded per-cycle retry;
//   reusing failure.items[0] collided with live inFlights.
// - GY-4779 (code review, AC-1): unprefixed failing test title fell back to un-landable unit:<file>;
//   culprit >24 h old (absent from live snapshot) omitted e2e: proof and was rejected by POST /api/work
//   on every cycle (test only called createSchema.parse).
// - GY-4785 (product review, AC-1): empty/0-account fresh install (!fleet.managed) returned early
//   before reporting machine logins (tests only covered AC-2's 1-account fixture).
// (The other two: GY-4816 AC-1/AC-2 ran privileged/networked docker inside trial containers; GY-4785
// code review AC-3 submitted after sync without re-running test:affected, exceeding src/fleet.ts's
// 687-line cap.)
// Top repeated miss (3 of 5): proving only the nominal/populated fixture while leaving empty, absent,
// unprefixed/unmatched, and throwing/refused-call boundary states (and real endpoints) untested.
// `review self` closes this gap in one sentence right where every Builder checks its diff before complete.

const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const criteria = [{ id: 'AC-1', text: 'Reports machine logins even on an empty registry', proofs: ['integration:builder-brief-criterion-gap'] }];
const lessonOpening = 'Before complete, check each criterion on its empty, absent and failed-call states';
const lessons = (stdout: string) => stdout.split('\n').filter(line => line.startsWith(lessonOpening));

async function reviewSelf(t: TestContext, changes: Record<string, string | null>, itemCriteria = criteria) {
  const { root: work, head: base, git } = await gitRepo({ label: 'builder-brief-criterion-gap', files: { 'README.md': 'base\n', 'src/feature.ts': 'base\n', 'web/pages/home.tsx': 'base\n' } });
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
      : request.url === '/api/work/GY-1' ? { key: 'GY-1', title: 'Report machine logins', criteria: itemCriteria } : {};
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(body));
  }, t);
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

test('integration:builder-brief-criterion-gap AC-2 — review self states the empty/absent/failed-call check once, in one sentence, after the standard, with read-only requests', async t => {
  const run = await reviewSelf(t, { 'src/feature.ts': 'changed\n' });
  assert.equal(run.code, 0, `review self exits 0: ${run.stderr}`);
  assert.equal(lessons(run.stdout).length, 1, `the lesson is printed once on its own line:\n${run.stdout}`);
  const lesson = lessons(run.stdout)[0]!;
  assert.ok(run.stdout.indexOf(lesson) > run.stdout.indexOf('Judge your own diff exactly as the independent reviewer will'), 'it follows the standard the reviewer judges by');
  assert.equal(lesson.match(/[.!?](?:\s|$)/g)?.length, 1, 'the rule is stated in one sentence');
  assert.deepEqual(run.requests.map(entry => entry.method), run.requests.map(() => 'GET'), 'the lesson adds no gate: the command still only reads');
});

test('integration:builder-brief-criterion-gap AC-2 — the sentence names the repeated boundary misses across GY-4782, GY-4779 and GY-4785', async t => {
  const lesson = lessons((await reviewSelf(t, { 'src/feature.ts': 'changed\n' })).stdout)[0]!;
  assert.match(lesson, /0 items\/accounts/, 'GY-4785: empty/0-account fresh install');
  assert.match(lesson, /missing lookup/, 'GY-4779: culprit absent from the 24 h live snapshot');
  assert.match(lesson, /unprefixed\/unmatched input/, 'GY-4779: unprefixed failing test title');
  assert.match(lesson, /throwing or refused call on a second cycle/, 'GY-4782 and GY-4779: unbounded per-cycle retry on thrown/refused calls');
  assert.match(lesson, /through the real endpoint—not only the nominal fixture or schema parse/, 'GY-4779 and GY-4785: real endpoint instead of schema-only or nominal fixture');
});

test('integration:builder-brief-criterion-gap AC-2 — items without criteria omit the lesson, and web/ diffs still keep the web lesson', async t => {
  const noCriteria = await reviewSelf(t, { 'src/feature.ts': 'changed\n' }, []);
  assert.equal(noCriteria.code, 0, `review self exits 0: ${noCriteria.stderr}`);
  assert.deepEqual(lessons(noCriteria.stdout), [], 'no criteria means no criterion-boundary lesson');
  const withWeb = await reviewSelf(t, { 'web/pages/home.tsx': 'changed\n' });
  assert.equal(withWeb.code, 0, `review self exits 0: ${withWeb.stderr}`);
  assert.equal(lessons(withWeb.stdout).length, 1, 'a web/ diff with criteria prints the criterion-boundary lesson');
  assert.match(withWeb.stdout, /^Your diff changes web\//m, 'and keeps the web/ lesson intact');
});

test('integration:builder-brief-criterion-gap AC-2 — no reviewer request gains the Builder sentence and no review requirement is loosened', () => {
  const head = 'a'.repeat(40), base = 'b'.repeat(40), cli = '/bin/mainworks.mjs';
  const files = ['src/feature.ts'];
  const code = reviewStandard({ key: 'GY-1', head, base }, criteria, files);
  assert.ok(code.includes('Judge every criterion met or unmet'), 'code review still judges every criterion');
  assert.ok(!code.includes(lessonOpening), 'and does not gain the Builder sentence');
  const product = reviewPrompt({ repository: 'owner/project', cliPath: cli }, { key: 'GY-1', pr: 1, sha: head, baseSha: base, policyRevision: 1 }, undefined, undefined, criteria, undefined, undefined, undefined, undefined, undefined,
    { product: true, head, baseTip: base, noApp: true });
  assert.ok(product.includes('Judge every criterion met or unmet'), 'product review still judges every criterion');
  assert.ok(!product.includes(lessonOpening), 'and does not gain the Builder sentence');
});
