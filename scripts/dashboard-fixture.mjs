// The dashboard audit fixture: ten work items that cover every place an item can be (not
// started, waiting for a worker after a lapsed claim, never claimed, being built, in review,
// proving, stuck on a blocker, and three shipped). Importing it gives
// the fixture to tests (tests/dashboard-simplification.test.ts); running it reproduces the
// audit views as screenshots and prints the visible word count of each:
//
//   npm run build && npx tsx scripts/dashboard-fixture.mjs [OUT_DIR]
//
// It serves dist/ with this fixture as the API on a local port and drives headless Chromium
// through @playwright/test. Nothing leaves the machine and no real data is read.

export const NOW = Date.parse('2026-09-19T12:00:00.000Z');
const minute = 60_000, hour = 60 * minute, day = 24 * hour;
const at = offset => new Date(NOW + offset).toISOString();
const sha = seed => seed.repeat(40).slice(0, 40);
const base = sha('b');

const blocked = (reason, n = 1) => ({ ready: [], build: ['Worker has not submitted implementation for this attempt', 'Pull request has not been independently observed', 'No workspace registered'], review: ['Independent approval of the current commit is required'], test: ['Required CI check test has not passed on the current candidate', 'Required CI check typecheck has not passed on the current candidate'], merge: ['GitHub observation missing or older than two minutes', 'Required Mainworks check and merge-queue branch protection have not been verified', 'Pull request is not mergeable against the current base'], ...reason, _n: n });
const proofReason = (ac, proof) => `${ac}: ${proof} needs trusted passing evidence, with executed > 0 and skipped = 0, for this candidate and policy`;
function gates(reasons, criteria) {
  const acceptance = reasons.acceptance ?? (criteria ?? []).flatMap(c => c.proofs.map(p => proofReason(c.id, p)));
  return ['ready', 'build', 'review', 'test', 'acceptance', 'merge'].map(name => {
    const list = name === 'acceptance' ? acceptance : reasons[name] ?? [];
    return { name, passed: list.length === 0, reasons: list };
  });
}
function observation(pr, headSha, when, { reviews = [], merged = false, opened = when - 2 * hour } = {}) {
  return { candidate: { sha: headSha, baseSha: base, pr, branch: `mainworks/pr-${pr}`, author: 'worker', createdAt: at(opened) },
    checks: [{ name: 'test', result: 'success', appId: 1 }, { name: 'typecheck', result: 'success', appId: 1 }], reviews, protected: true, mergeable: true,
    merged, mergeSha: merged ? sha(String(pr % 10)) : null, mergedAt: merged ? at(when) : null, files: ['src/app.ts'], scopeFiles: [], at: at(Math.min(when, -minute)) };
}
function item(n, title, fields) {
  const criteria = fields.criteria ?? [{ id: 'AC-1', text: 'The change works for a signed-in customer.', proofs: [`integration:gy-${n}`] }];
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, key: `GY-${n}`, title, description: fields.description ?? `${title}.`, type: 'feature', priority: 2,
    dependencies: [], criteria, policy: { checks: ['test', 'typecheck'], review: true, reviewProvider: 'github' }, scenarioRequirements: [],
    stage: 'ready', revision: 1, policyRevision: 1, createdAt: at(-10 * day), updatedAt: at(-hour), stageEnteredAt: at(-day), ready: true, epoch: 0,
    lease: null, workspaces: [], candidate: null, submission: null, reworkRequested: false, evidence: [], observation: null, blocker: null, violations: [],
    ...fields, criteria, gates: gates(fields.reasons ?? blocked({}), criteria), reasons: undefined,
  };
}
const passedEvidence = (proof, headSha, when) => ({ id: `evidence-${proof}`, proof, sha: headSha, baseSha: base, policyRevision: 1, producer: 'ci', trusted: true, result: 'pass', executed: 8, skipped: 0, at: at(when) });
const assigned = (owner, displayName, epoch, expires) => ({ lease: { owner, epoch, expiresAt: at(expires) }, lastAssignment: { owner, epoch, displayName, runtime: 'Claude', claimedAt: at(expires - 30 * minute) }, epoch });
const workspace = (owner, epoch, n) => [{ host: 'build-1', path: `/work/gy-${n}-${epoch}`, branch: `mainworks/gy-${n}-${epoch}`, epoch, owner }];

function shipped(n, title, pr, when) {
  const headSha = sha(String.fromCharCode(96 + (n % 26)));
  const opened = when - 20 * hour;
  return item(n, title, { stage: 'done', stageEnteredAt: at(when), epoch: 1, submission: { epoch: 1, pr }, candidate: observation(pr, headSha, when, { opened }).candidate,
    observation: observation(pr, headSha, when, { opened, merged: true, reviews: [{ reviewer: 'reviewer', sha: headSha, state: 'APPROVED', id: 900 + n, submittedAt: at(when - 5 * hour) }] }),
    delivery: { mergedAt: at(when), mergeSha: sha(String(pr % 10)), authorizationRevision: 1 }, mergeAuthorization: { sha: headSha, baseSha: base, policyRevision: 1, at: at(when - hour) },
    evidence: [passedEvidence(`integration:gy-${n}`, headSha, when - 3 * hour)], lastAssignment: { owner: 'worker-2', epoch: 1, displayName: 'Sam', runtime: 'Codex' }, workspaces: workspace('worker-2', 1, n),
    reasons: { ready: [], build: [], review: [], test: [], merge: [], acceptance: [] } });
}

/** The fixture work items, in the shape `GET /api/work-snapshot` returns. */
export function fixtureWork() {
  const review = sha('d'), proving = sha('e');
  const provingCriteria = [
    { id: 'AC-1', text: 'More than ten failed logins from one address in a minute are refused.', proofs: ['integration:login-rate-limit'] },
    { id: 'AC-2', text: 'A refused login says when to try again.', proofs: ['unit:retry-after-copy'] },
    { id: 'AC-3', text: 'Normal sign-ins are not slowed down.', proofs: ['integration:login-latency'] },
  ];
  return [
    item(11, 'Let customers reset their password', { ready: false, stage: 'backlog', reasons: blocked({ ready: ['Not released from backlog'] }) }),
    item(12, 'Send booking reminders by SMS', { stage: 'build', stageEnteredAt: at(-2 * day), ...assigned('worker-7', 'Robin', 1, -3 * hour), workspaces: workspace('worker-7', 1, 12) }),
    item(13, 'Show invoice totals on the account page', { stageEnteredAt: at(-5 * hour) }),
    item(14, 'Export monthly reports as CSV', { stage: 'build', stageEnteredAt: at(-4 * hour), ...assigned('worker-3', 'Alex', 1, 90_000), workspaces: workspace('worker-3', 1, 14) }),
    item(15, 'Add dark mode to settings', { stage: 'review', stageEnteredAt: at(-6 * hour), epoch: 1, submission: { epoch: 1, pr: 42 }, candidate: observation(42, review, -6 * hour).candidate, observation: observation(42, review, -minute),
      lastAssignment: { owner: 'worker-3', epoch: 1, displayName: 'Alex', runtime: 'Claude' }, workspaces: workspace('worker-3', 1, 15),
      reasons: blocked({ build: [], test: [], merge: [] }) }),
    item(16, 'Rate-limit the login endpoint', { stage: 'acceptance', stageEnteredAt: at(-9 * hour), epoch: 1, submission: { epoch: 1, pr: 43 }, candidate: observation(43, proving, -9 * hour).candidate,
      observation: observation(43, proving, -minute, { reviews: [{ reviewer: 'reviewer', sha: proving, state: 'APPROVED', id: 816, submittedAt: at(-8 * hour) }] }),
      criteria: provingCriteria, evidence: [passedEvidence('integration:login-rate-limit', proving, -7 * hour), passedEvidence('unit:retry-after-copy', proving, -7 * hour)],
      lastAssignment: { owner: 'worker-2', epoch: 1, displayName: 'Sam', runtime: 'Codex' }, workspaces: workspace('worker-2', 1, 16),
      reasons: blocked({ build: [], review: [], test: [], merge: [], acceptance: [proofReason('AC-3', 'integration:login-latency')] }) }),
    item(17, 'Move sessions to Postgres', { blocker: 'needs a second Postgres instance', stageEnteredAt: at(-26 * hour), reasons: blocked({ ready: ['needs a second Postgres instance'] }) }),
    shipped(18, 'Fix the timezone in the weekly digest', 40, -2 * day),
    shipped(19, 'Speed up search results', 41, -4 * day),
    shipped(9, 'Add an audit log export', 31, -20 * day),
  ];
}

export const fixtureStatus = (role = 'admin') => ({ actor: { id: role === 'admin' ? 'operator' : `fixture-${role}`, role, sessionKind: role === 'admin' ? 'human' : 'ai' }, github: true, reviewProviders: ['github'],
  repository: 'fixture/shop', baseBranch: 'main', jobs: [], delegation: { limits: { maxLeads: 3, minReviewers: 1, maxReviewers: 2 },
    slices: [{ id: 'product', name: 'Product', lead: null, workers: [], bottlenecks: [] }, { id: 'infrastructure', name: 'Infrastructure', lead: null, workers: [], bottlenecks: [] }, { id: 'docs-experience', name: 'Docs/experience', lead: null, workers: [], bottlenecks: [] }], reviewers: [] } });

/** The fixture API: the JSON body the control plane would return for `path` (with its query). */
export function fixtureApi(path, role = 'admin') {
  const url = new URL(path.replace(/^\/?(api\/)?/, 'http://fixture/api/'));
  const route = url.pathname.slice('/api/'.length);
  const work = fixtureWork();
  if (route === 'status') return fixtureStatus(role);
  if (route === 'work-snapshot') return { work, jobs: [], now: at(0) };
  if (route === 'work') return work;
  if (route === 'events') return [{ seq: 3, kind: 'claim', actor: 'worker-3', created_at: at(-4 * hour) }, { seq: 2, kind: 'ready', actor: 'operator', created_at: at(-day) }, { seq: 1, kind: 'create', actor: 'operator', created_at: at(-10 * day) }];
  if (route === 'delivery') return { environments: [], releases: [], rollbacks: [], now: at(0) };
  if (route.startsWith('validation')) return { requests: [], candidates: [], nextCursor: null };
  if (route === 'operator-agents') return [];
  if (route === 'scenarios/library') return { commit: null, cases: [], invalid: [] };
  if (route === 'architecture') return { repository: fixtureStatus(role).repository, served: null, shown: null, pending: null, rolledBackFrom: null, main: null, knowledge: null };
  if (route === 'architecture/overlays') return { revision: '', buildings: [], figures: [], lobby: [], changed: [] };
  return [];
}

/**
 * The words a person sees in rendered markup, each with whether it carries a hover definition:
 * text outside `hidden` elements and outside the body of a closed <details> (its <summary>
 * counts), not counting elements marked `data-title` (item titles, which are the operator's own
 * words) or `data-decor` (the Work page's playful line and shipped counter, GY-3268, decoration rather than information). Attributes, tooltips included, never count as words. A word is `explained` when it sits
 * inside a <Term>, the shared glossary's `<abbr class="term" title="…">`; another element's title
 * (a card's "In this step for 3h", say) is not a definition and never counts as one.
 */
export function readableWords(html) {
  const voids = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
  const stack = []; const words = [];
  const skipping = () => stack.some(entry => entry.skip);
  const explained = () => stack.some(entry => entry.term);
  for (const token of html.replace(/<!--[\s\S]*?-->/g, '').split(/(<[^>]+>)/)) {
    if (!token) continue;
    const tag = /^<\/?([a-zA-Z0-9-]+)([^>]*)>$/.exec(token);
    if (!tag) {
      if (!skipping()) for (const word of token.replace(/&[a-z#0-9]+;/gi, ' ').split(/\s+/)) if (/[\p{L}\p{N}]/u.test(word)) words.push({ word, explained: explained() });
      continue;
    }
    const name = tag[1].toLowerCase(), attributes = tag[2];
    if (token.startsWith('</')) {
      const index = stack.map(entry => entry.name).lastIndexOf(name);
      if (index >= 0) stack.splice(index);
      if (name === 'summary') { const details = stack.findLast(entry => entry.name === 'details'); if (details && !details.open) details.skip = true; }
      continue;
    }
    if (voids.has(name) || token.endsWith('/>')) continue;
    // A collapsed native select shows only its selected option.
    const unselectedOption = name === 'option' && !/\sselected(\s|=|$)/.test(attributes);
    const hidden = unselectedOption || /\shidden(\s|=|$)/.test(attributes) || /\sdata-(title|decor)(\s|=|$)/.test(attributes) || /aria-hidden="true"/.test(attributes);
    // A closed <details> shows only its <summary>: the rest is skipped once the summary closes.
    stack.push({ name, skip: hidden, open: name === 'details' && /\sopen(\s|=|$)/.test(attributes), term: name === 'abbr' && /class="term"/.test(attributes) && /\stitle="/.test(attributes) });
  }
  return words;
}

/** The words a person sees, in order. */
export const visibleWords = html => readableWords(html).map(entry => entry.word);
/** The visible words that carry no glossary definition: what a newcomer cannot look up in place. */
export const unexplainedWords = html => readableWords(html).filter(entry => !entry.explained).map(entry => entry.word);

async function main() {
  const [{ createServer }, { readFile }, { extname, join, resolve }, { mkdir }, { chromium }] = await Promise.all([import('node:http'), import('node:fs/promises'), import('node:path'), import('node:fs/promises'), import('@playwright/test')]);
  const out = resolve(process.argv[2] ?? '.mainworks/screenshots/dashboard-fixture');
  const dist = resolve('dist');
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
  const server = createServer(async (request, response) => {
    if (request.url.startsWith('/api/')) { response.setHeader('content-type', 'application/json'); return response.end(JSON.stringify(fixtureApi(request.url))); }
    const file = join(dist, request.url.split('?')[0]);
    try { const body = await readFile(extname(file) ? file : join(dist, 'index.html')); response.setHeader('content-type', types[extname(file)] ?? 'text/html'); response.end(body); }
    catch { response.statusCode = 404; response.end(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await mkdir(out, { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.clock.setFixedTime(new Date(NOW));
  page.on('pageerror', error => console.error(`page error: ${error.message}`));
  const shot = async (name, scope = 'body') => {
    await page.waitForTimeout(300);
    const text = await page.locator(scope).first().evaluate(root => { const clone = root.cloneNode(true); clone.querySelectorAll('[data-title]').forEach(e => e.remove()); document.body.append(clone); clone.style.cssText = 'position:absolute;left:-99999px;top:0;width:1440px'; const value = clone.innerText; clone.remove(); return value; });
    const count = text.split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word)).length;
    await page.screenshot({ path: join(out, `${name}.png`), fullPage: true });
    console.log(`${name.padEnd(20)} ${String(count).padStart(5)} visible words (excluding item titles) -> ${join(out, `${name}.png`)}`);
  };
  await page.goto(`${origin}#work`);
  await page.getByLabel('Access token').fill('fixture');
  await page.getByRole('button', { name: 'Open control plane' }).click();
  await page.getByRole('heading', { name: 'Work', level: 1 }).waitFor();
  await shot('01-home');
  await page.getByRole('link', { name: /Rate-limit the login endpoint/ }).click();
  await shot('02-item-view', '[role=dialog]');
  await page.getByText('Technical details', { exact: true }).click();
  await shot('03-item-view-details', '[role=dialog]');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /Shipped today/ }).first().click();
  await shot('04-shipped');
  await page.getByRole('button', { name: /Settings/ }).click();
  await page.waitForLoadState('networkidle');
  await shot('07-settings');
  await page.getByRole('button', { name: 'How Mainworks works' }).click();
  await shot('08-how-mainworks-works');
  await page.getByRole('button', { name: /Work/ }).first().click();
  await page.getByRole('button', { name: '＋ New work item' }).click();
  await shot('09-create-form', '[role=dialog]');
  await browser.close(); server.close();
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
