import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import { RefusedResponse } from '../src/model/refusal.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { defaultChildRun } from '../src/child-runner.js';
import type { HeadlessExec } from '../src/headless-session.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { daemonStatePath } from '../src/daemon/state.js';
import { qaWalkStep } from '../src/daemon/qa-walk.js';
import type { selectAccount } from '../src/master/environments.js';
import { goalShotsTool, qaWalkOnInstall } from '../src/master/goal-review.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { mainworksRepository } from '../src/scenarios.js';
import type { QaWalkInput } from '../src/qa-walk.js';
import type { Principal, Work } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5267: after deploys that changed web/, the loop runs the goal review's browser walk read-only over
// the changed pages of the live dashboard, at most once an hour, and files a defect once under its key
// (its symptom alone, GY-5483: one cause across pages) with a criterion to extend the shared page guard;
// a later walk adds its sha to the same item. Over a real control plane and its served dashboard, with
// the real walk script in Playwright's chromium; only the model is stood in for. A proxy in front of the
// dashboard seeds the two things the walk must handle: a disclosure whose read never answers ("Reading
// recent changes…" forever), and a page script that POSTs on load.

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const operatorToken = `qa-walk-operator-agent-${'z'.repeat(32)}`;
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
useTestStore('qa-live-explore', { repository: 'owner/project', credentials }, async ctx => {
  ({ store, url } = ctx);
  await apiOk(url, tokenOf(admin), 'operator-agents', { body: { id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: operatorToken, reason: 'File the QA walk\'s defect items' } });
});

const all = async () => (await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work);
const coordination = async () => {
  const response = await fetch(`${url}/api/work-snapshot`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}`, 'X-Mainworks-View': 'coordination' } });
  assert.equal(response.status, 200);
  return await response.json() as { work: Work[]; now: string };
};

/** The served dashboard as the owner's browser reaches it, with the seeded stuck read and the page script that POSTs. */
async function seededDashboard() {
  const reached: string[] = [], stalled: ServerResponse[] = [];
  // A same-origin script, as the dashboard's script-src 'self' allows: on load it POSTs a message to the Lead.
  const injected = '<script src="/seeded-post.js"></script>';
  const seededPost = `fetch('/api/master/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:'written by the walk'})})`;
  const proxy = createServer((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    // The seeded stuck disclosure: Overview's "Since you last looked" reads the items closed since the last visit,
    // and this read never answers. GY-5780: "Awaiting release", the disclosure seeded before, shows its count while
    // its read waits (GY-5725), so it no longer stays on a loading line.
    if (req.url?.startsWith('/api/work-snapshot?view=closed&after=')) { stalled.push(res); return; }
    if (req.url === '/seeded-post.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(seededPost); return; }
    const { host: _host, 'accept-encoding': _encoding, ...headers } = req.headers;
    const upstream = httpRequest(`${url}${req.url}`, { method: req.method, headers }, answer => {
      if (!String(answer.headers['content-type']).startsWith('text/html')) { res.writeHead(answer.statusCode!, answer.headers); answer.pipe(res); return; }
      const chunks: Buffer[] = [];
      answer.on('data', chunk => chunks.push(chunk)).on('end', () => {
        const { 'content-length': _length, ...rest } = answer.headers;
        res.writeHead(answer.statusCode!, rest);
        res.end(Buffer.concat(chunks).toString('utf8').replace('</head>', `${injected}</head>`));
      });
    });
    req.pipe(upstream);
  });
  const bound = await listen(proxy);
  return { url: bound.url, reached, close: async () => { for (const res of stalled) res.destroy(); proxy.closeAllConnections(); await bound.close(); } };
}

test('e2e:qa-live-explore — two deploys inside an hour that changed the Overview page start one read-only walk of the live dashboard; its stuck "Loading…" disclosure is filed once under stuck_loading with a guard criterion, the next walk adds its sha to that item, and lead status shows owner escapes and walker precision', { timeout: 420_000 }, async () => {
  const dashboard = await seededDashboard();
  try {
    const { root } = await gitRepo({ label: 'qa-walk-repo', files: { 'web/pages/home.tsx': 'export default 1;\n', 'src/a.ts': '1\n' } });
    const scratch = await temporaryDirectory('qa-walk-loop');
    const credentialFile = join(scratch, 'coordinator.token');
    await writeFile(credentialFile, tokenOf(coordinator), { mode: 0o600 });
    const change = async (file: string, text: string, message: string) => { await mkdir(join(root, file, '..'), { recursive: true }); await writeFile(join(root, file), text); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', message); return git(root, 'rev-parse', 'HEAD'); };
    const base = git(root, 'rev-parse', 'HEAD');
    const first = await change('web/pages/home.tsx', 'export default 2;\n', 'GY-1: Overview shows release waits');
    const second = await change('web/pages/home.tsx', 'export default 3;\n', 'GY-2: Overview counts');
    const quiet = await change('src/a.ts', '2\n', 'GY-3: server only');
    // The item the first deploy carries, whose criteria the walker checks.
    const deployed = workFixture({ id: randomUUID(), key: 'GY-1', title: 'Overview shows what awaits release', stage: 'done', ready: true,
      criteria: [{ id: 'AC-1', text: 'Overview\'s Awaiting release opens the changes waiting for the deploy', proofs: ['unit:x'] }], delivery: { mergedAt: new Date().toISOString(), mergeSha: first, authorizationRevision: 1 } });
    await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [deployed.id, JSON.stringify(deployed)]);

    // The stub runtime: the walker's model run answers from the prompt it is given.
    const prompts: string[] = [], lines: string[] = [], results: Awaited<ReturnType<NonNullable<DaemonEffects['qaWalk']>>>[] = [], walks: QaWalkInput[] = [];
    const headless: HeadlessExec = async (_command, args, options) => {
      prompts.push(options.stdin ?? args.find(arg => arg.includes('You are the QA walker')) ?? args.at(-1) ?? '');
      return `Checked.\n${JSON.stringify({ defects: [] })}`;
    };
    const select: typeof selectAccount = async () => ({ account: { name: 'qa-walk', kind: 'claude', environment: {} } as never, health: null, skipped: [], release: async () => true });
    // As the loop's own operator-agent call answers: the item, or the plane's refusal itself.
    const createWork = async (body: unknown, requestId: string): Promise<{ key: string }> => {
      const answer = await api(url, operatorToken, 'work', { body, key: requestId });
      if (answer.status !== 200) throw new RefusedResponse(`Mainworks refused work (${answer.status}): ${answer.body?.error ?? ''}`, answer.status, answer.body);
      return answer.body;
    };
    const note = (item: Pick<Work, 'id'>, text: string, key: string) => apiOk(url, tokenOf(coordinator), `work/${item.id}/request`, { body: { type: 'note', reason: text }, key });
    // The walk signs in to the dashboard the owner opens; the loop's writes go to the plane.
    const config = loopConfig({ url: dashboard.url, credentialFile, cliPath: '/bin/mainworks' });
    // GY-5787: the Mainworks repository's walk is of its dashboard routes.
    config.repository = mainworksRepository;
    const state = loopState(config);
    let skew = 0;
    const cycle = async (served: string) => {
      const snapshot = await coordination();
      const effects = loopEffects({
        servingCommit: () => served,
        qaWalk: async input => { walks.push(input); const result = await qaWalkOnInstall(root, config, input, { run: defaultChildRun, headless, select, createWork, note }); results.push(result); return result; },
        mergeWriter: mergeWriterReadsFixture({ serveRecord: async () => null, git: async args => git(root, ...args) }),
      } as Partial<DaemonEffects>);
      return Promise.all(await qaWalkStep({ config, state, effects, snapshot, clock: Date.parse(snapshot.now) + skew, log: (line: string) => lines.push(line) } as unknown as Cycle));
    };
    const homeItems = async () => (await all()).filter(item => item.faultKey === 'qa:stuck_loading');

    // The loop's first read of what is served starts there: nothing is walked.
    await cycle(base);
    assert.equal(walks.length, 0);
    // Two deploys inside the hour that changed web/pages/home.tsx start one walk.
    await cycle(first);
    await cycle(second);
    assert.equal(walks.length, 1, 'two deploys inside an hour start one walk');
    assert.equal(walks[0]!.sha, first);
    assert.equal(walks[0]!.pages[0], 'home', 'the walk opens the page the deploy changed first');
    assert.equal(walks[0]!.pages.length, 3, 'and two rotating pages');
    assert.deepEqual(walks[0]!.items.map(item => item.key), ['GY-1'], 'the walker checks the deployed item');
    assert.match(prompts[0]!, /Awaiting release opens the changes waiting for the deploy/, 'the model run reads the deployed item\'s criteria');

    assert.equal(results.length, 1, `the walk ran: ${lines.join('\n')}`);
    // The walk is read-only: the page's POST is refused in the browser and never reaches the plane.
    assert.ok(results[0]!.refused.includes('POST /api/master/messages'), `the POST is refused: ${JSON.stringify(results[0]!.refused)}`);
    assert.deepEqual(dashboard.reached.filter(line => !/^(GET|HEAD) /.test(line)), [], 'no request but a read reached the dashboard');
    assert.equal((await apiOk(url, tokenOf(admin), 'master/messages')).messages?.length ?? 0, 0, 'no message was written');

    // The seeded stuck disclosure is filed once, under stuck_loading alone, with the guard-extension criterion.
    let [filed, ...more] = await homeItems();
    assert.ok(filed, `the stuck disclosure is filed: ${lines.join('\n')}`);
    assert.equal(more.length, 0, 'once');
    assert.equal(filed!.type, 'bug');
    assert.match(filed!.title, /^The home page stays on a loading line on the live dashboard$/);
    assert.match(filed!.description ?? '', /"Activity since last visit" on the home page leaves "Reading recent changes…" showing at (\d+) px \(screenshot goal-review-home-\1\.png\)/, 'naming what stayed on screen and the screenshot at that width');
    assert.match(filed!.description ?? '', /Key: symptom stuck_loading\.$/);
    assert.ok(filed!.criteria.some(ac => /Extend the shared page guard \(add browser-tests\/seeded\/GY-N\.spec\.ts, named for this item\) or its realistic seed so a page that stays on a loading line fails before merge, or say in one line why it cannot be/.test(ac.text)), 'with the guard-extension criterion');
    assert.ok(results[0]!.filed.includes(filed!.key), "the walk filed it");

    // A deploy that changed no page owes no walk; past the hour, the coalesced deploy is walked once.
    await cycle(quiet);
    assert.equal(walks.length, 1);
    skew = 61 * 60_000;
    await cycle(quiet);
    assert.equal(walks.length, 2, 'the deploy inside the hour is walked once the hour is up');
    assert.equal(walks[1]!.sha, quiet);
    assert.ok(walks[1]!.pages.includes('home'), 'opening the page the coalesced deploy changed');
    await cycle(quiet);
    assert.equal(walks.length, 2, 'and not again');

    // The second walk adds its sha to the same item instead of filing again.
    [filed, ...more] = await homeItems();
    assert.equal(more.length, 0, 'still one item for the key');
    assert.deepEqual(results[1]!.noted.filter(key => key === filed!.key), [filed!.key]);
    assert.ok(filed!.agentRequests?.some(entry => entry.type === 'note' && entry.reason.includes(quiet)), 'the second walk\'s sha is on the item');

    // Lead status: owner-found escapes per week and the walker's precision.
    await apiOk(url, tokenOf(admin), 'work', { body: { title: 'Settings page loses my Slack channel', type: 'bug', description: 'Reported by the owner.', why: 'The owner loses Slack alerts.', simplest: 'Keep the saved channel.' } });
    const status = async () => {
      await writeFile(daemonStatePath(config), JSON.stringify(state));
      // GY-5696: master status reads the settled deliveries by naming the view in its read's header (GY-5616); the stand-in forwards it.
      return masterStatusReport(root, config, (path: string, _credential?: string, _timeout?: number, headers: Record<string, string> = {}) => apiOk(url, tokenOf(coordinator), path, { headers }), async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
    };
    const walker = (await all()).filter(item => item.faultKey?.startsWith('qa:')).length;
    assert.equal((await status()).qa, `1 owner-found bug this week · walker precision not yet measured (${walker} filing${walker === 1 ? '' : 's'}, none settled)`);
    await apiOk(url, tokenOf(admin), `work/${filed!.id}/close`, { body: { kind: 'obsolete', reason: 'The seeded read was the cause' } });
    assert.match((await status()).qa, /^1 owner-found bug this week · walker precision 0% \(0 of 1 settled filings merged as fixes\)$/);
  } finally { await dashboard.close(); }
});

/** Decodes an 8-bit RGB/RGBA PNG into a pixel reader. */
function decodePng(bytes: Buffer) {
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'valid PNG signature');
  let width = 0, height = 0, bpp = 0;
  const idats: Buffer[] = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bpp = data[9] === 6 ? 4 : 3; }
    else if (type === 'IDAT') idats.push(data);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idats)), stride = width * bpp, pixels = Buffer.alloc(height * stride);
  const paeth = (a: number, b: number, c: number) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!, src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[src + x]!, left = x >= bpp ? pixels[dst + x - bpp]! : 0, up = y > 0 ? pixels[dst - stride + x]! : 0, upLeft = y > 0 && x >= bpp ? pixels[dst - stride + x - bpp]! : 0;
      pixels[dst + x] = (filter === 0 ? val : filter === 1 ? val + left : filter === 2 ? val + up : filter === 3 ? val + ((left + up) >> 1) : val + paeth(left, up, upLeft)) & 0xff;
    }
  }
  return { width, height, rgb: (x: number, y: number): [number, number, number] => [pixels[y * stride + x * bpp]!, pixels[y * stride + x * bpp + 1]!, pixels[y * stride + x * bpp + 2]!] };
}

test('e2e:qa-live-explore — 390x844 full-page capture of a tall page does not paint fixed bottom .main-nav or .version-label over mid-page content', { timeout: 120_000 }, async () => {
  // GY-5323: mirrors the mobile bottom-chrome rules from web/style.css (.main-nav fixed bottom:0,
  // .version-label fixed bottom:53px, .main padding-bottom:76px) with a solid green band across
  // y=700..900 (middle of the 1600px tall page, right where fixed bottom chrome would paint).
  const pageHtml = (tall: boolean) => `<!doctype html><html><head><style>
    *{box-sizing:border-box}body{margin:0;background:#fff}
    .shell-body>.main-nav{position:fixed;top:auto;bottom:0;left:0;right:0;z-index:30;height:53px;background:#0000ff;color:#fff}
    .version-label{position:fixed;left:0;bottom:53px;z-index:25;height:22px;width:160px;background:#ff0000;color:#fff}
    .main{padding-bottom:76px}
    .spacer-top{height:${tall ? 700 : 200}px;background:#fff}
    .mid-band{height:200px;background:#00c853}
    .spacer-bottom{height:${tall ? 624 : 0}px;background:#fff}
  </style></head><body><div class="shell"><div class="shell-body">
    <nav class="main-nav">Overview Goals Settings</nav>
    <main class="main"><div class="page-header"><span class="version-label">Mainworks v1.0</span></div>
      <div class="spacer-top">Top content</div><div class="mid-band">Middle content</div><div class="spacer-bottom">Bottom content</div>
    </main></div></div></body></html>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageHtml(true).replace('</body>', `<script>if(location.hash==='#short'){document.querySelector('.spacer-top').style.height='200px';document.querySelector('.spacer-bottom').style.height='0px';}</script></body>`));
  });
  const bound = await listen(server);
  try {
    const scratch = await temporaryDirectory('goal-review-fixed-chrome');
    const tokenFile = join(scratch, 'coordinator.token'), out = join(scratch, 'shots');
    await writeFile(tokenFile, tokenOf(coordinator), { mode: 0o600 });
    await defaultChildRun(process.execPath, [goalShotsTool, '--url', bound.url, '--token-file', tokenFile, '--explore', '--pages', 'tall,short', '--viewports', '390x844', '--out', out], { cwd: process.cwd(), timeoutMs: 90_000 });

    const tallShot = decodePng(await readFile(join(out, 'goal-review-tall-390.png')));
    assert.equal(tallShot.width, 390);
    assert.equal(tallShot.height, 1600, 'full-page screenshot captures the 1600px tall page');
    assert.deepEqual(tallShot.rgb(40, 780), [0, 200, 83], 'mid-page content at y=780 is not overlapped by fixed .version-label');
    assert.deepEqual(tallShot.rgb(195, 820), [0, 200, 83], 'mid-page content at y=820 is not overlapped by fixed .main-nav');
    assert.deepEqual(tallShot.rgb(150, 1536), [255, 0, 0], '.version-label sits at the document bottom in the bottom padding');
    assert.deepEqual(tallShot.rgb(350, 1575), [0, 0, 255], '.main-nav sits at the document bottom');
    assert.match(await readFile(join(out, 'goal-review-tall-390.txt'), 'utf8'), /Overview[\s\S]*Middle content/);

    const shortShot = decodePng(await readFile(join(out, 'goal-review-short-390.png')));
    assert.equal(shortShot.width, 390);
    assert.equal(shortShot.height, 844);
    assert.deepEqual(shortShot.rgb(350, 820), [0, 0, 255], 'on a short page that fits in the viewport, .main-nav stays at the viewport bottom');
  } finally { server.closeAllConnections(); await bound.close(); }
});
