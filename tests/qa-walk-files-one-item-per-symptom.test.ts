import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { RefusedResponse } from '../src/model/refusal.js';
import { qaFaultKey, qaSymptoms, type QaDefect } from '../src/model/qa-walk.js';
import { qaWalkOnInstall } from '../src/master/goal-review.js';
import type { selectAccount } from '../src/master/environments.js';
import type { HeadlessExec } from '../src/headless-session.js';
import type { ChildRun } from '../src/child-runner.js';
import type { Principal, Work } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5483: a QA walk files one item per symptom across pages, not one per page. A slow read behind
// three pages' loading lines, or a session the dashboard will not verify, is one cause: its item
// lists every page and screenshot, and a later walk adds a new page to that open item. overlap and
// feature_broken are page code, and stay one item per page. Through the loop's own walk of an
// install (qaWalkOnInstall) and a real control plane; only the browser walk and the model are stood
// in for, each answering as the real one does.

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const operatorToken = `symptom-operator-agent-${'z'.repeat(32)}`;
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
useTestStore('qa-walk-symptoms', { repository: 'owner/project', credentials }, async ctx => {
  ({ store, url } = ctx);
  await apiOk(url, tokenOf(admin), 'operator-agents', { body: { id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: operatorToken, reason: 'File the QA walk\'s defect items' } });
});

const all = async () => (await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work);
const walker = async () => (await all()).filter(item => item.faultKey?.startsWith('qa:'));
const withKey = async (faultKey: string) => (await walker()).filter(item => item.faultKey === faultKey);

/** The symptoms the browser walk itself sees, and its own defect line for each (scripts/goal-review-pages.mjs). */
type Seen = Partial<Record<'stuck_loading' | 'auth_splash' | 'error_text' | 'sideways_scroll', string[]>>;
const seenText: Record<keyof Seen, (route: string, width: number) => string> = {
  stuck_loading: (route, width) => `The ${route} page still shows "Loading work…" after loading at ${width} px`,
  auth_splash: (route, width) => `The ${route} page shows the sign-in screen at ${width} px to a signed-in owner`,
  error_text: (route, width) => `The ${route} page shows "Could not read the map" at ${width} px`,
  sideways_scroll: (route, width) => `The ${route} page scrolls 40 px sideways at ${width} px`,
};
/** The browser walk's answer for a dashboard showing `seen`: every shot written, each defect once at the first width that sees it. */
const capture = (seen: Seen): ChildRun => async (_command, args) => {
  const arg = (name: string) => args[args.indexOf(name) + 1]!;
  const shots: string[] = [], defects: QaDefect[] = [];
  for (const [width] of arg('--viewports').split(',').map(size => size.split('x').map(Number))) for (const route of arg('--pages').split(',')) {
    const name = `goal-review-${route}-${width}.png`;
    await writeFile(join(arg('--out'), name), Buffer.from('89504e470d0a1a0a', 'hex'));
    shots.push(name);
    for (const [symptom, routes] of Object.entries(seen) as [keyof Seen, string[]][]) {
      if (routes.includes(route) && !defects.some(defect => defect.route === route && defect.symptom === symptom)) defects.push({ route, symptom, detail: seenText[symptom](route, width), screenshot: name });
    }
  }
  return JSON.stringify({ shots, defects, refused: [] });
};
const select: typeof selectAccount = async () => ({ account: { name: 'qa-walk', kind: 'claude', environment: {} } as never, health: null, skipped: [], release: async () => true });

/** One walk as the loop runs it: the deployed items read from the board, the filings as the operator agent (`token`), the notes as the coordinator. */
async function walk(input: { sha: string; pages: string[]; seen?: Seen; answer?: string; token?: string }) {
  const root = await temporaryDirectory('qa-walk-symptoms');
  const credentialFile = join(root, 'coordinator.token');
  await writeFile(credentialFile, tokenOf(coordinator), { mode: 0o600 });
  const config = loopConfig({ url, credentialFile, cliPath: '/bin/mainworks' });
  const board = await (await fetch(`${url}/api/work-snapshot`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}`, 'X-Mainworks-View': 'coordination' } })).json() as { work: Work[] };
  const prompts: string[] = [];
  const headless: HeadlessExec = async (_command, args, options) => {
    prompts.push(options.stdin ?? args.find(arg => arg.includes('You are the QA walker')) ?? '');
    return `Checked.\n${input.answer ?? '{"defects": []}'}`;
  };
  const token = input.token ?? operatorToken;
  const result = await qaWalkOnInstall(root, config, { sha: input.sha, pages: input.pages, work: board.work, items: board.work.filter(item => item.delivery?.mergeSha === input.sha) }, {
    run: capture(input.seen ?? {}), headless, select,
    createWork: async (body, requestId): Promise<{ key: string }> => {
      const answer = await api(url, token, 'work', { body, key: requestId });
      if (answer.status !== 200) throw new RefusedResponse(`Mainworks refused work (${answer.status}): ${answer.body?.error ?? ''}`, answer.status, answer.body);
      return answer.body;
    },
    note: (item, text, key) => apiOk(url, tokenOf(coordinator), `work/${item.id}/request`, { body: { type: 'note', reason: text }, key }),
  });
  return { result, prompts };
}

/** The deploy `sha` carries an item whose criteria the walker checks. */
async function deployedItem(sha: string, title: string) {
  const item = workFixture({ id: randomUUID(), key: `GY-${randomUUID().slice(0, 4)}`, title, stage: 'done', ready: true,
    criteria: [{ id: 'AC-1', text: `${title}: its page shows what it promised`, proofs: ['unit:x'] }], delivery: { mergedAt: new Date().toISOString(), mergeSha: sha, authorizationRevision: 1 } });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [item.id, JSON.stringify(item)]);
}

/** The three deploys the walks follow. */
async function deploys(label: string) {
  const { root } = await gitRepo({ label, files: { 'web/pages/home.tsx': 'export default 1;\n' } });
  const first = git(root, 'rev-parse', 'HEAD');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'GY-2: Overview counts');
  const second = git(root, 'rev-parse', 'HEAD');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'GY-3: Releases list');
  return { first, second, third: git(root, 'rev-parse', 'HEAD') };
}

const guard = (shown: string) => `Extend the shared page guard (add browser-tests/seeded/GY-N.spec.ts, named for this item) or its realistic seed so a page that ${shown} fails before merge, or say in one line why it cannot be`;

test('unit:qa-walk-files-one-item-per-symptom — a walk that sees stuck_loading on three pages and auth_splash on two files files exactly two items, each naming every page and screenshot of its symptom once; a later walk with the same symptom on another page adds that page to the open item, once that item is closed the next one is filed anew, and a clean walk files nothing (AC-1)', { timeout: 180_000 }, async () => {
  const { first, second, third } = await deploys('qa-walk-symptom-repo');
  await deployedItem(first, 'Overview shows what awaits release');

  // The model repeats a finding the browser walk already recorded on the same page: that page is named once, by the walk's own finding.
  const { result, prompts } = await walk({ sha: first, pages: ['home', 'work', 'goals', 'settings', 'needs-you'], seen: { stuck_loading: ['home', 'work', 'goals'], auth_splash: ['settings', 'needs-you'] },
    answer: JSON.stringify({ defects: [{ route: 'goals', symptom: 'stuck_loading', detail: 'Goals never finishes loading', screenshot: 'goal-review-goals-390.png' }] }) });
  assert.equal(prompts.length, 1, 'the walker checked the deployed item');
  assert.deepEqual(result.defects.map(defect => [defect.route, defect.symptom]), [['home', 'stuck_loading'], ['work', 'stuck_loading'], ['goals', 'stuck_loading'], ['settings', 'auth_splash'], ['needs-you', 'auth_splash']], 'the walk still sees each page once');

  // Exactly two items: one per symptom, each naming every page and screenshot of its symptom and no page of the other.
  const items = await walker();
  assert.equal(items.length, 2, `exactly two items: ${JSON.stringify(items.map(item => [item.key, item.faultKey, item.title]))}`);
  const expected = {
    stuck_loading: { routes: ['home', 'work', 'goals'], title: 'The home, work and goals pages stay on a loading line on the live dashboard', fixed: 'The home, work and goals pages are fixed on the live dashboard: ', shown: 'stays on a loading line', what: seenText.stuck_loading },
    auth_splash: { routes: ['settings', 'needs-you'], title: 'The settings and needs-you pages show the sign-in screen to a signed-in owner on the live dashboard', fixed: 'The settings and needs-you pages are fixed on the live dashboard: ', shown: 'shows the sign-in screen to a signed-in owner', what: seenText.auth_splash },
  };
  for (const [symptom, want] of Object.entries(expected) as [keyof typeof expected, (typeof expected)[keyof typeof expected]][]) {
    const item = items.find(entry => entry.faultKey === `qa:${symptom}`);
    assert.ok(item, `one item is filed for ${symptom} alone`);
    const { routes, what } = want;
    assert.equal(item.type, 'bug');
    assert.equal(item.title, want.title);
    assert.equal(item.description, `The QA walk after the deploy of ${first} saw this on the live dashboard:\n\n${routes.map(route => `- ${url}/#${route}: ${what(route, 390)} (screenshot goal-review-${route}-390.png)`).join('\n')}\n\nKey: symptom ${symptom}.`);
    assert.deepEqual(item.criteria.map(ac => [ac.id, ac.text, ac.proofs]), [
      ['AC-1', `${want.fixed}${routes.map(route => what(route, 390)).join('; ')}`, ['e2e:pages-seeded-review']],
      ['AC-2', guard(want.shown), ['e2e:pages-seeded-review']],
    ]);
    assert.equal(item.simplest, 'Fix the one cause behind these pages, and extend the shared page guard so its kind is caught before merge.');
  }
  const stuck = items.find(item => item.faultKey === 'qa:stuck_loading')!, splash = items.find(item => item.faultKey === 'qa:auth_splash')!;
  assert.deepEqual([...result.filed].sort(), [stuck.key, splash.key].sort(), 'the walk filed both');
  assert.deepEqual(result.noted, []);

  // A later walk with the same symptom on another page adds that page to the open item instead of filing a new one.
  const later = await walk({ sha: second, pages: ['home', 'releases'], seen: { stuck_loading: ['releases'] } });
  assert.deepEqual(later.result.filed, []);
  assert.deepEqual(later.result.noted, [stuck.key]);
  let [open, ...more] = await withKey('qa:stuck_loading');
  assert.equal(more.length, 0, 'still one item for the symptom');
  const wording = ({ title, description, criteria, simplest, stage }: Work) => ({ title, description, criteria, simplest, stage });
  assert.deepEqual(wording(open!), wording(stuck), 'the item itself is unchanged');
  assert.deepEqual(open!.agentRequests!.filter(entry => entry.type === 'note').map(entry => [entry.requestedBy, entry.reason]), [
    [coordinator.id, `The QA walk after the deploy of ${second} saw this again on #releases: The releases page still shows "Loading work…" after loading at 390 px (screenshot goal-review-releases-390.png)`],
  ]);

  // Once that item is closed, the next walk with the symptom files a new item rather than noting a done one.
  await apiOk(url, tokenOf(admin), `work/${stuck.id}/close`, { body: { kind: 'obsolete', reason: 'The slow read was fixed' } });
  const again = await walk({ sha: third, pages: ['tests'], seen: { stuck_loading: ['tests'] } });
  const after = await withKey('qa:stuck_loading');
  assert.equal(after.length, 2, 'a new item for the symptom');
  const fresh = after.find(item => item.id !== stuck.id)!;
  assert.deepEqual([after.find(item => item.id === stuck.id)!.stage, fresh.stage], ['done', 'backlog']);
  assert.deepEqual([again.result.filed, again.result.noted], [[fresh.key], []]);
  assert.equal(fresh.title, 'The tests page stays on a loading line on the live dashboard');
  assert.equal(fresh.description, `The QA walk after the deploy of ${third} saw this on the live dashboard:\n\n- ${url}/#tests: ${seenText.stuck_loading('tests', 390)} (screenshot goal-review-tests-390.png)\n\nKey: symptom stuck_loading.`);
  assert.equal((await withKey('qa:stuck_loading')).find(item => item.id === stuck.id)!.agentRequests!.length, 1, 'the closed item keeps its one note and gains none');

  // A walk of a dashboard that shows nothing files nothing and notes nothing.
  const clean = await walk({ sha: third, pages: ['home', 'releases', 'tests'], seen: {} });
  assert.deepEqual([clean.result.defects, clean.result.filed, clean.result.noted, clean.result.refused], [[], [], [], []]);
  assert.equal((await walker()).length, items.length + 1, 'the board still holds only the item filed anew');
  assert.equal((await withKey('qa:stuck_loading')).find(item => item.id === fresh.id)!.agentRequests?.length ?? 0, 0, 'and it gained no note');
});

test('unit:qa-walk-files-one-item-per-symptom — feature_broken and overlap findings still file one item per page, keyed by route; a filing the plane refuses fails the walk and files nothing (AC-2)', { timeout: 180_000 }, async () => {
  const { first } = await deploys('qa-walk-page-repo');
  await deployedItem(first, 'The Promote button names the next stage');
  const findings = [
    { route: 'home', symptom: 'feature_broken', detail: 'The Promote button on the home page names no stage', screenshot: 'goal-review-home-1280.png', title: 'The home page does not do what its deployed item promised on the live dashboard', shown: 'does not do what its deployed item promised' },
    { route: 'work', symptom: 'feature_broken', detail: 'The work list on the work page shows no Assignee column', screenshot: 'goal-review-work-390.png', title: 'The work page does not do what its deployed item promised on the live dashboard', shown: 'does not do what its deployed item promised' },
    { route: 'map', symptom: 'overlap', detail: 'The legend on the map page covers the district names', screenshot: 'goal-review-map-390.png', title: 'The map page has overlapping controls or text on the live dashboard', shown: 'has overlapping controls or text' },
    { route: 'lead', symptom: 'overlap', detail: 'The status chip on the lead page covers its title', screenshot: 'goal-review-lead-1140.png', title: 'The lead page has overlapping controls or text on the live dashboard', shown: 'has overlapping controls or text' },
  ];
  const { result } = await walk({ sha: first, pages: findings.map(finding => finding.route), answer: JSON.stringify({ defects: findings.map(({ route, symptom, detail, screenshot }) => ({ route, symptom, detail, screenshot })) }) });

  // One item per page: four findings on four pages are four items, each about its own page only.
  assert.equal(result.filed.length, 4, `four items filed: ${JSON.stringify(result)}`);
  const items = (await walker()).filter(item => result.filed.includes(item.key));
  assert.deepEqual(items.map(item => item.faultKey).sort(), findings.map(finding => `qa:${finding.route}:${finding.symptom}`).sort(), 'one item per page, keyed by route and symptom');
  for (const finding of findings) {
    const item = items.find(entry => entry.faultKey === `qa:${finding.route}:${finding.symptom}`)!;
    assert.equal(item.title, finding.title);
    assert.equal(item.description, `The QA walk after the deploy of ${first} saw this on the live dashboard:\n\n- ${url}/#${finding.route}: ${finding.detail} (screenshot ${finding.screenshot})\n\nKey: route ${finding.route}, symptom ${finding.symptom}.`);
    assert.deepEqual(item.criteria.map(ac => [ac.id, ac.text, ac.proofs]), [
      ['AC-1', `The ${finding.route} page is fixed on the live dashboard: ${finding.detail}`, ['e2e:pages-seeded-review']],
      ['AC-2', guard(finding.shown), ['e2e:pages-seeded-review']],
    ]);
    assert.equal(item.simplest, `Fix only what the walk saw on the ${finding.route} page, and extend the shared page guard so its kind is caught before merge.`);
  }
  assert.deepEqual([...result.filed].sort(), items.map(item => item.key).sort());
  assert.deepEqual(result.noted, []);

  // A filing the plane refuses fails the walk naming the refusal, and files nothing.
  const before = (await walker()).length;
  await assert.rejects(walk({ sha: first, pages: ['map'], seen: { error_text: ['map'] }, token: `symptom-operator-agent-${'y'.repeat(32)}` }), /Mainworks refused work \(401\)/);
  assert.equal((await walker()).length, before, 'nothing was filed');
});

test('unit:qa-walk-files-one-item-per-symptom — every symptom class has its key: page code keeps its route, a shared cause drops it', () => {
  assert.deepEqual(qaSymptoms.map(symptom => qaFaultKey({ route: 'home', symptom })), ['qa:stuck_loading', 'qa:auth_splash', 'qa:error_text', 'qa:home:overlap', 'qa:sideways_scroll', 'qa:home:feature_broken']);
});
