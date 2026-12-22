import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import { qaDefectItem } from '../src/model/qa-walk.js';
import type { PlaneRead } from '../src/server/work-view.js';
import type { Principal, Work } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5696, GY-5720: tests/qa-live-explore.test.ts failed every full run since GY-5616 made the work snapshot with no
// view the open items. Its last check reads lead status, which reads the settled deliveries; the stand-in the test
// handed it answered by path alone, so the closed filing never reached it and the line read "walker precision not yet
// measured (0 filings, none settled)". The read names the view in its own path, so no caller has to forward a header.

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'mainworks-master', role: 'coordinator' };
const operatorToken = `qa-walk-operator-agent-${'z'.repeat(32)}`;
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
useTestStore('e2e-qa-live-explore-pinned', { repository: 'owner/project', credentials }, async ctx => {
  ({ store, url } = ctx);
  await apiOk(url, tokenOf(admin), 'operator-agents', { body: { id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: operatorToken, reason: 'File the QA walk\'s defect items' } });
});

test('unit:e2e-qa-live-explore-pinned — master status names the settled-deliveries view in its own read, so lead status counts a filing the Lead closed even when the caller forwards no view header', { timeout: 120_000 }, async () => {
  const { root } = await gitRepo({ label: 'e2e-qa-live-explore-pinned' });
  const config = loopConfig({ url, credentialFile: join(await temporaryDirectory('e2e-qa-live-explore-pinned'), 'coordinator.token'), cliPath: '/bin/mainworks' });
  const status = (read: PlaneRead) => masterStatusReport(root, config, read, async (command, args) => isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : `${'b'.repeat(40)}\n`);
  const pathOnly: PlaneRead = path => apiOk(url, tokenOf(coordinator), path);

  // Empty board: 0 filings, none settled.
  assert.equal((await status(pathOnly)).qa,
    '0 owner-found bugs this week · walker precision not yet measured (0 filings, none settled)', 'empty board reports 0 filings, none settled');

  // The walk's filing: open, not yet settled.
  const filing = await apiOk(url, operatorToken, 'work', { body: qaDefectItem([{ route: 'home', symptom: 'stuck_loading', detail: 'The Awaiting release disclosure stayed on Loading work…', screenshot: 'goal-review-home-390.png' }], 'a'.repeat(40), 'https://mainworks.example'), key: randomUUID() }) as Work;
  assert.equal((await status(pathOnly)).qa,
    '0 owner-found bugs this week · walker precision not yet measured (1 filing, none settled)', 'open filing reports 1 filing, none settled');

  // The Lead's close through its own route.
  await apiOk(url, tokenOf(admin), `work/${filing.id}/close`, { body: { kind: 'obsolete', reason: 'The seeded read was the cause' } });
  const closed = ((await store.pool.query('SELECT document FROM work_items WHERE id=$1', [filing.id])).rows[0].document as Work);
  assert.deepEqual([closed.faultKey, closed.stage, closed.closure?.kind], ['qa:stuck_loading', 'done', 'obsolete'], 'the walk filed it under its key and the Lead closed it');

  // The walk test's stand-in: a read that answers by path alone and forwards no header (the state that failed).
  assert.equal((await status(pathOnly)).qa,
    '0 owner-found bugs this week · walker precision 0% (0 of 1 settled filings merged as fixes)', 'the read itself names the view, so the closed filing reaches lead status');
  // A read that does forward the view header reads the same closed filing.
  assert.equal((await status((path, _credential, _timeout, headers) => apiOk(url, tokenOf(coordinator), path, { headers }))).qa,
    '0 owner-found bugs this week · walker precision 0% (0 of 1 settled filings merged as fixes)', 'a forwarded header reads the same');

  // Failed-call states: HTTP refusal rethrows (never silently empty); connection error reports control plane unreachable.
  await assert.rejects(
    status(async path => { if (path.startsWith('work-snapshot')) throw Object.assign(new Error('not found'), { status: 404 }); return {}; }),
    (error: { status?: number }) => error.status === 404,
    'an HTTP refusal on the snapshot read propagates instead of showing an empty board',
  );
  const unreachable = await status(async () => { throw new TypeError('fetch failed'); });
  assert.equal(unreachable.controlPlane.reachable, false, 'a connection failure marks the control plane unreachable');
  assert.deepEqual(unreachable.items, [], 'and leaves no items');

  // The walk test's stand-in took four parameters before this fix; it still does, so the read keeps its options.
  const fixture = await readFile(new URL('./qa-live-explore.test.ts', import.meta.url), 'utf8');
  const standIn = (/masterStatusReport\(root, config, (.*?), async \(command, args\)/.exec(fixture)?.[1] ?? '').trim();
  const parameters = /^\(([^)]*)\)\s*=>/.exec(standIn)?.[1] ?? standIn.split('=>')[0]!;
  // Each parameter's name: the identifier that opens the list or follows a comma, before its optional type or default.
  const names = [...parameters.matchAll(/(?:^|,)\s*([A-Za-z_$][\w$]*)\s*(?=[?=:,]|$)/g)].map(match => match[1]!);
  assert.equal(names.length, 4, 'the walk test\'s stand-in takes the path, credential, timeout and headers the master\'s read passes');
  // The fourth reaches the plane call as a value (a shorthand or `headers: name`), never only as a key.
  assert.match(standIn.slice(standIn.indexOf('=>')), new RegExp(`\\b${names[3]}\\b(?!\\s*:)`), 'and passes those headers to the plane');
  // GY-5720: the batch gate ran the e2e case, not the test file; the case must keep running the test this pins.
  const e2eCase = JSON.parse(await readFile(new URL('../e2e/cases/qa-live-explore.json', import.meta.url), 'utf8')) as { steps: { run?: string }[] };
  assert.ok(e2eCase.steps.some(step => step.run === 'node --import tsx tests/helpers/run-tests.ts tests/qa-live-explore.test.ts'),
    'the qa-live-explore case runs the walk test whose stand-in this pins');
});

// GY-5780: GY-5725 took "Loading work…" out of Overview's Awaiting release, so the walk test's seeded stall left no
// loading line to name and the walk filed the other disclosure the same stall held ("Reading recent changes…").
// The walk test stalls the read of "Activity since last visit" and names the line that panel prints while it waits.
test('unit:e2e-qa-live-explore-pinned — the walk test stalls the read of "Activity since last visit" and names the loading line that panel prints while the read waits', async () => {
  const fixture = await readFile(new URL('./qa-live-explore.test.ts', import.meta.url), 'utf8');
  const brief = await readFile(new URL('../web/components/home-brief.tsx', import.meta.url), 'utf8');
  const home = await readFile(new URL('../web/pages/home.tsx', import.meta.url), 'utf8');
  const stalled = /req\.url\?\.startsWith\('([^']+)'\)\) \{ stalled\.push/.exec(fixture)?.[1];
  assert.equal(stalled, '/api/work-snapshot?view=closed&after=', 'the walk test stalls the read of what closed since the last visit');
  assert.ok(brief.includes('`work-snapshot?view=closed&after='), 'which is the read home-brief.tsx makes for "Since you last looked"');
  assert.match(home, /<div hidden=\{detail !== 'Activity'\}><HomeBrief /, 'and the panel the walk opens as "Activity since last visit"');
  const named = /leaves "([^"]+)" showing at/.exec(fixture)?.[1];
  assert.ok(named && brief.includes(`>${named}</p>`), `the line the walk test names (${named}) is the one that panel prints while its read waits`);
});
