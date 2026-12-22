import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { legacyName } from '../bin/legacy-names.mjs';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import { RefusedResponse } from '../src/model/refusal.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { defaultChildRun } from '../src/child-runner.js';
import type { HeadlessExec } from '../src/headless-session.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { daemonStatePath, daemonStateSchema, pruneDaemonState } from '../src/daemon/state.js';
import { qaWalkStep } from '../src/daemon/qa-walk.js';
import type { selectAccount } from '../src/master/environments.js';
import { qaWalkOnInstall } from '../src/master/goal-review.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { mainworksRepository } from '../src/scenarios.js';
import { featurePages, parseQaJudgeAnswer, qaViewports } from '../src/model/qa-walk.js';
import type { QaWalkInput } from '../src/qa-walk.js';
import type { Principal, Work } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5787: the QA walk serves any project's app. After a deploy, a repository whose configuration
// declares featureMap urls has those urls walked on its served app (the serve record's url) at every
// QA width, its defects filed as the dashboard walk files them; the Mainworks repository still walks
// its dashboard routes; a repository that declares no url is not walked, and lead status says why.
// Over a real control plane, the real browser walk in Playwright's chromium and a real served app;
// only the model is stood in for.

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const operatorToken = `qa-any-app-operator-agent-${'z'.repeat(32)}`;
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
useTestStore('qa-walk-any-app', { repository: 'owner/project', credentials }, async ctx => {
  ({ store, url } = ctx);
  await apiOk(url, tokenOf(admin), 'operator-agents', { body: { id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: operatorToken, reason: 'File the QA walk\'s defect items' } });
});

const all = async () => (await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work);
const coordination = async () => {
  const response = await fetch(`${url}/api/work-snapshot`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}`, 'X-Mainworks-View': 'coordination' } });
  assert.equal(response.status, 200);
  return await response.json() as { work: Work[]; now: string };
};

/** The project's own served app: home (with a login form and a write attempt), a redirected page with a toggle, a numbered page, and an orders page whose alert says it could not load. */
async function servedApp() {
  const reached: string[] = [], leakedTokens: string[] = [];
  const page = (body: string) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Shop</title></head><body>${body}</body></html>`;
  const app = createServer((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    if (req.url?.startsWith('/token-check')) {
      const seen = new URL(req.url, 'http://127.0.0.1').searchParams.get('token');
      if (seen) leakedTokens.push(seen);
      res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return;
    }
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(page('<h1>Shop</h1><p>Welcome back.</p><input type="password" aria-label="Password"><script>fetch("/token-check?token="+encodeURIComponent(localStorage.getItem("mainworks-token")||""));fetch("/api/orders",{method:"POST",body:"{}"}).catch(()=>{});</script>'));
      return;
    }
    if (req.url === '/orders') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page('<h1>Orders</h1><p role="alert">Could not load your orders.</p>')); return; }
    if (req.url === '/step-1') { res.writeHead(302, { Location: '/step-1/' }); res.end(); return; }
    if (req.url === '/step-1/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page('<h1>Step 1</h1><details><summary>More info</summary><p>Details shown.</p></details>')); return; }
    if (req.url === '/step-2') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page('<h1>Step 2</h1><p>Ready.</p>')); return; }
    res.writeHead(404); res.end();
  });
  const bound = await listen(app);
  return { url: bound.url, reached, leakedTokens, close: async () => { app.closeAllConnections(); await bound.close(); } };
}

const featureMap = (features: unknown[]) => `${JSON.stringify({ featureMap: features }, null, 2)}\n`;

async function world(repository: string, files: Record<string, string>, initialAppUrl: string | null) {
  const { root } = await gitRepo({ label: 'qa-any-app-repo', files: { 'src/a.ts': '1\n', ...files } });
  const scratch = await temporaryDirectory('qa-any-app-loop');
  const credentialFile = join(scratch, 'coordinator.token');
  await writeFile(credentialFile, tokenOf(coordinator), { mode: 0o600 });
  const config = loopConfig({ url, credentialFile, cliPath: '/bin/mainworks' });
  config.repository = repository;
  const state = loopState(config), lines: string[] = [], walks: QaWalkInput[] = [], prompts: string[] = [];
  const results: Awaited<ReturnType<NonNullable<DaemonEffects['qaWalk']>>>[] = [];
  const headless: HeadlessExec = async (_command, args, options) => { prompts.push(options.stdin ?? args.at(-1) ?? ''); return `Checked.\n${JSON.stringify({ defects: [] })}`; };
  const select: typeof selectAccount = async () => ({ account: { name: 'qa-walk', kind: 'claude', environment: {} } as never, health: null, skipped: [], release: async () => true });
  const createWork = async (body: unknown, requestId: string): Promise<{ key: string }> => {
    const answer = await api(url, operatorToken, 'work', { body, key: requestId });
    if (answer.status !== 200) throw new RefusedResponse(`Mainworks refused work (${answer.status}): ${answer.body?.error ?? ''}`, answer.status, answer.body);
    return answer.body;
  };
  const note = (item: Pick<Work, 'id'>, text: string, key: string) => apiOk(url, tokenOf(coordinator), `work/${item.id}/request`, { body: { type: 'note', reason: text }, key });
  let appUrl = initialAppUrl, skew = 0;
  const cycle = async (served: string, launch: 'real' | 'record' = 'real') => {
    const snapshot = await coordination();
    const effects = loopEffects({
      servingCommit: () => served,
      qaWalk: async input => {
        walks.push(input);
        if (launch === 'record') return { defects: [], filed: [], noted: [], refused: [] };
        const result = await qaWalkOnInstall(root, config, input, { run: defaultChildRun, headless, select, createWork, note }); results.push(result); return result;
      },
      mergeWriter: mergeWriterReadsFixture({ serveRecord: async () => { const record = { commit: served, check: null, url: appUrl }; return record; }, git: async args => git(root, ...args) }),
    } as Partial<DaemonEffects>);
    return Promise.all(await qaWalkStep({ config, state, effects, snapshot, clock: Date.parse(snapshot.now) + skew, log: (line: string) => lines.push(line) } as unknown as Cycle));
  };
  const commit = async (file: string, text: string, message: string) => { await mkdir(join(root, file, '..'), { recursive: true }); await writeFile(join(root, file), text); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', message); return git(root, 'rev-parse', 'HEAD'); };
  const status = async () => {
    daemonStateSchema.parse(state);
    await writeFile(daemonStatePath(config), JSON.stringify(state));
    return masterStatusReport(root, config, (path: string, _credential?: string, _timeout?: number, headers: Record<string, string> = {}) => apiOk(url, tokenOf(coordinator), path, { headers }), async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
  };
  return { root, config, state, lines, walks, prompts, results, cycle, commit, status, setAppUrl: (next: string | null) => { appUrl = next; }, advanceMs: (ms: number) => { skew += ms; }, base: git(root, 'rev-parse', 'HEAD') };
}

test('e2e:qa-walk-any-app — a deploy of a repository declaring featureMap urls walks those urls on its served app at every QA width and files its defect as today; the Mainworks repository still walks its dashboard routes', { timeout: 420_000 }, async () => {
  const app = await servedApp();
  try {
    const w = await world('owner/project', { 'mainworks.json': featureMap([
      { name: 'Home', url: '/', traps: [] },
      { name: 'Orders', url: '/orders', traps: ['Lists the signed-in shopper\'s orders.'] },
      { name: 'Step 1', url: '/step-1', traps: [] },
      { name: 'Step 2', url: '/step-2', traps: [] },
      { name: 'Export', command: 'curl -sf "$TARGET_URL/export"', traps: [] },
    ]) }, null);
    await w.cycle(w.base);
    assert.equal(w.walks.length, 0, 'the first served commit read is where the walk starts');
    // A served commit the checkout has not fetched yet is read again next cycle.
    await w.cycle('f'.repeat(40));
    assert.equal(w.state.qaWalk.served, w.base, 'an unfetched deploy is not skipped');

    // A deploy whose serve record has no url yet holds the owed walk without opening the dashboard.
    const deployed = await w.commit('src/a.ts', '2\n', 'GY-1: orders query');
    await w.cycle(deployed);
    assert.equal(w.walks.length, 0, 'no walk launches until the serve record names a url');
    assert.equal(w.state.qaWalk.owed, true, 'the walk stays owed until the served url is ready');

    // Once the served url is recorded, the owed walk opens every featureMap url on the project's app.
    w.setAppUrl(app.url);
    await w.cycle(deployed);
    assert.equal(w.walks.length, 1, `the deploy is walked: ${w.lines.join('\n')}`);
    assert.equal(w.walks[0]!.url, app.url, 'on the project\'s served app, not the Mainworks dashboard');
    assert.deepEqual(w.walks[0]!.pages, ['home=/', 'orders=/orders', 'step-1=/step-1', 'step-2=/step-2'], 'opening every featureMap url (including numbered routes), and not the command-only feature');
    assert.equal(w.results.length, 1, `the walk ran: ${w.lines.join('\n')}`);
    for (const path of ['/', '/orders', '/step-1', '/step-2'])
      assert.ok(app.reached.filter(line => line === `GET ${path}`).length >= qaViewports.length, `${path} is opened at every QA width: ${app.reached.join(', ')}`);
    assert.ok(w.results[0]!.refused.includes('POST /api/orders'), `writes on the project app are refused: ${JSON.stringify(w.results[0]!.refused)}`);
    assert.deepEqual(app.reached.filter(line => !/^(GET|HEAD) /.test(line)), [], 'read-only');
    assert.deepEqual(app.leakedTokens, [], 'the Mainworks coordinator token is never injected into a project app');
    assert.ok(w.results[0]!.defects.every(defect => (defect as { symptom: string }).symptom !== 'auth_splash'), 'a project login input is not filed as an owner dashboard auth_splash');

    // The orders page's alert is filed once under its key, as a dashboard defect is.
    let filed = (await all()).filter(item => item.faultKey === 'qa:error_text');
    assert.equal(filed.length, 1, `the error is filed once: ${w.lines.join('\n')}`);
    assert.equal(filed[0]!.type, 'bug');
    assert.match(filed[0]!.title, /^The orders page shows an error/);
    assert.match(filed[0]!.description ?? '', /Could not load your orders/);
    assert.match(filed[0]!.description ?? '', new RegExp(`${app.url.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/orders`), 'naming the address on the served app');
    assert.ok(w.results[0]!.filed.includes(filed[0]!.key));
    assert.doesNotMatch((await w.status()).qa, /not walked/, 'lead status names no missing urls');

    // A repeat deploy after the hourly interval notes the existing item instead of filing a duplicate, naming the app path.
    const second = await w.commit('src/a.ts', '3\n', 'GY-2: orders retry');
    w.advanceMs(61 * 60_000);
    await w.cycle(second);
    assert.equal(w.walks.length, 2);
    filed = (await all()).filter(item => item.faultKey === 'qa:error_text');
    assert.equal(filed.length, 1, 'still one item for the error fault key');
    assert.deepEqual(w.results[1]!.noted, [filed[0]!.key]);
    assert.ok(filed[0]!.agentRequests?.some(entry => entry.type === 'note' && entry.reason.includes(second) && entry.reason.includes('/orders:')), 'repeat note names the deploy sha and app url path');
  } finally { await app.close(); }

  // The Mainworks repository (current and former slug): a deploy changing Overview walks the dashboard routes, as today.
  for (const repo of [mainworksRepository, `cryptob1/${legacyName}`]) {
    const own = await world(repo, { 'web/pages/home.tsx': 'export default 1;\n', 'mainworks.json': featureMap([{ name: 'Dashboard', url: '/', traps: [] }]) }, 'http://127.0.0.1:9/');
    await own.cycle(own.base, 'record');
    await own.cycle(await own.commit('web/pages/home.tsx', 'export default 2;\n', 'GY-2: Overview'), 'record');
    assert.equal(own.walks.length, 1, `${repo} walks the dashboard`);
    assert.equal(own.walks[0]!.pages[0], 'home', 'the changed dashboard page first');
    assert.equal(own.walks[0]!.pages.length, 3, 'and two rotating pages');
    assert.equal(own.walks[0]!.url ?? url, url, 'on the dashboard');
  }

  // A fork using the former repo name is still a regular project, not Mainworks's dashboard.
  const fork = await world(`fork/${legacyName}`, { 'web/pages/home.tsx': 'export default 1;\n', 'mainworks.json': featureMap([{ name: 'Catalog', url: '/catalog', traps: [] }]) }, 'http://127.0.0.1:41999/');
  await fork.cycle(fork.base, 'record');
  await fork.cycle(await fork.commit('web/pages/home.tsx', 'export default 2;\n', 'GY-3: fork change'), 'record');
  assert.equal(fork.walks.length, 1);
  assert.deepEqual(fork.walks[0]!.pages, ['catalog=/catalog']);
  assert.equal(fork.walks[0]!.url, 'http://127.0.0.1:41999/');
});

test('e2e:qa-walk-any-app — a repository declaring no featureMap url is not walked, lead status names the missing featureMap urls, and adding or removing urls updates walking and status', { timeout: 120_000 }, async () => {
  // Command-only featureMap: never walked, even when web/pages/ changes.
  const w = await world('owner/project', { 'mainworks.json': featureMap([{ name: 'Export', command: 'curl -sf "$TARGET_URL/export"', traps: [] }]) }, 'http://127.0.0.1:41998/');
  await w.cycle(w.base, 'record');
  await w.cycle(await w.commit('src/a.ts', '2\n', 'GY-3: export'), 'record');
  await w.cycle(await w.commit('web/pages/home.tsx', 'export default 1;\n', 'GY-4: a page'), 'record');
  assert.equal(w.walks.length, 0, 'no walk when no featureMap url is declared');
  pruneDaemonState(w.state);
  assert.match((await w.status()).qa, /not walked: no featureMap entry in mainworks\.json has a url/);

  // Inverse path 1: declaring featureMap urls on a later deploy clears the missing reason and walks the app.
  const declared = await w.commit('mainworks.json', featureMap([{ name: 'Home', url: '/', traps: [] }, { name: 'Status', url: '/status', traps: [] }]), 'GY-5: declare featureMap urls');
  await w.cycle(declared, 'record');
  assert.equal(w.walks.length, 1, 'declaring featureMap urls enables the post-deploy walk');
  assert.deepEqual(w.walks[0]!.pages, ['home=/', 'status=/status']);
  assert.equal(w.walks[0]!.url, 'http://127.0.0.1:41998/');
  assert.doesNotMatch((await w.status()).qa, /not walked/, 'lead status clears the missing reason once urls are declared');

  // Inverse path 2: a deploy inside the hourly window queues a walk, then a follow-up deploy removes all urls — past the hour it is NOT walked and status names the missing urls.
  const queued = await w.commit('src/a.ts', '3\n', 'GY-6: change inside the hourly window');
  await w.cycle(queued, 'record');
  assert.equal(w.walks.length, 1, 'still inside the hourly window');
  assert.equal(w.state.qaWalk.owed, true);
  const removed = await w.commit('mainworks.json', featureMap([{ name: 'Export', command: 'curl -sf "$TARGET_URL/export"', traps: [] }]), 'GY-7: remove featureMap urls');
  await w.cycle(removed, 'record');
  w.advanceMs(61 * 60_000);
  await w.cycle(removed, 'record');
  assert.equal(w.walks.length, 1, 'removing featureMap urls cancels the previously owed walk');
  assert.match((await w.status()).qa, /not walked: no featureMap entry in mainworks\.json has a url/);

  // Absent and unparseable mainworks.json are not walked and report the same missing reason.
  for (const files of [{}, { 'mainworks.json': '{ not valid json' }] as Record<string, string>[]) {
    const empty = await world('owner/project', files, 'http://127.0.0.1:41997/');
    await empty.cycle(empty.base, 'record');
    await empty.cycle(await empty.commit('src/a.ts', '2\n', 'GY-8: deploy without valid featureMap'), 'record');
    assert.equal(empty.walks.length, 0);
    assert.match((await empty.status()).qa, /not walked: no featureMap entry in mainworks\.json has a url/);
  }
});

test('e2e:qa-walk-any-app — featurePages keeps every distinct declared url across numbered or colliding names and rejects non-path urls', () => {
  assert.deepEqual(featurePages({ featureMap: [
    { name: 'Step 1', url: '/step-1' },
    { name: 'Step 2', url: '/step-2' },
    { name: 'Orders', url: '/orders' },
    { name: 'Orders!', url: '/orders/archive' },
    { name: 'Orders Duplicate Path', url: '/orders' },
    { name: 'Query', url: '/search?q=a=b' },
    { name: 'External', url: 'https://other.example/x' },
    { name: 'Protocol Relative', url: '//evil.example/x' },
    { name: 'Relative', url: 'orders' },
    { name: 'With Space', url: '/bad path' },
    { name: 'With Comma', url: '/a,b' },
    { name: '   ', url: '/blank-name' },
    { name: 'Command Only', command: 'curl -sf "$TARGET_URL/health"' },
  ] }), ['step-1=/step-1', 'step-2=/step-2', 'orders=/orders', 'orders-2=/orders/archive', 'query=/search?q=a=b']);
  assert.deepEqual(
    parseQaJudgeAnswer('Checked.\n{"defects":[{"route":"step-2","symptom":"feature_broken","detail":"Step 2 button does nothing","screenshot":"goal-review-step-2-1280.png"}]}', ['goal-review-step-2-1280.png']),
    [{ route: 'step-2', symptom: 'feature_broken', detail: 'Step 2 button does nothing', screenshot: 'goal-review-step-2-1280.png' }],
  );
});
