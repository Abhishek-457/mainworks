import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import MasterPage from '../web/pages/master.js';
import { ReleaseLine } from '../web/components/top-bar.js';
import { ProductionWatch } from '../src/production-watch.js';
import { buildIdentity } from '../src/protocol-version.js';
import { mainworksRepository } from '../src/scenarios.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { server } from '../src/server.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import { apiOk } from './helpers/api.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { patchEnv } from './helpers/env.js';
import { listen } from './helpers/http-server.js';

// GY-4823: the Lead page tells the owner what is true now. Its side rail's goal order lists only
// open items, and the header's "N changes not live yet" counts the merges on main after the live
// commit — nothing when the live commit is main. The production watch's own pending list is not
// that count: it keeps every merge production does not serve exactly, so with main itself live it
// still named hundreds of changes (12-04: "Live: e7a64723 · 431 changes not live yet").
//
// The world is written for real: items are filed, claimed, submitted, reviewed and delivered
// through the merge writer's ledger, or closed, and each delivery is a merge on a real main. The
// page reads what the dashboard reads (/api/status, the open and the closed snapshots) and renders
// the Lead page and its release line from those answers.

const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'builder', role: 'worker' };
const credentials = [{ ...operator, token: `lead-facts-owner-${'x'.repeat(32)}` }, { ...worker, token: `lead-facts-builder-${'x'.repeat(32)}` }];
const token = credentials[0]!.token;
const head = 'a'.repeat(40), base = 'b'.repeat(40);
// The fixture case every delivered item proves needs a way to serve a head.
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
let engine: Engine, seedUrl: string;
useTestStore('lead-page-facts-current', { repository: mainworksRepository, credentials }, ctx => { ({ engine } = ctx); seedUrl = ctx.url; });

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

/** One merge on main, as the merge writer lands a change: a branch with one commit, merged with --no-ff and pushed. */
function mergeIntoMain(root: string, name: string, message: string) {
  git(root, 'checkout', '-q', '-b', `mainworks/${name}`);
  writeFileSync(join(root, `${name}.txt`), `${name}\n`);
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', `${name} change`);
  git(root, 'checkout', '-q', 'main');
  git(root, 'merge', '-q', '--no-ff', '-m', message, `mainworks/${name}`);
  git(root, 'push', '-q', 'origin', 'main');
  return git(root, 'rev-parse', 'HEAD');
}

test('integration:lead-page-facts-current — the Lead page lists only open goals in priority order, and counts as not live exactly the merges on main after the live commit', { timeout: 120_000 }, async () => {
  const { root } = await gitRepo({ label: 'lead-page-facts', files: { 'README.md': 'the repository\n' }, message: 'base', origin: true });
  const restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: root });
  try {
    // Three hotfixes are delivered, each a merge on main. The page is read with main's tip live,
    // then with the first merge live: what main holds since it is what is not live yet.
    const merges = ['Hotfix: keep the trial step open until its shards exit', 'Hotfix: re-queue a head refused by a base failure', 'Hotfix: count only the checks a trial ran']
      .map((title, n) => ({ title, sha: mergeIntoMain(root, `gy-47${n + 10}`, `Merge GY-47${n + 10}: ${title}`) }));
    const main = git(root, 'rev-parse', 'refs/remotes/origin/main');
    assert.equal(main, merges.at(-1)!.sha, 'main is the last merge');

    let serial = 0;
    const criteria = [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }];
    const file = (input: { title: string; priority: number }) => lifecycle(engine, operator, { type: 'bug', ...input, criteria });
    /** Delivered the way production delivers: submitted, independently approved, then the merge writer's ledger records the merge main holds. */
    const delivered = async (title: string, priority: number, mergeSha: string) => {
      const n = ++serial;
      let item = await lifecycle(engine, operator, { type: 'bug', title, priority, criteria }, { claim: worker, workspace: { host: 'test', path: `/tmp/lead-page-facts-${n}`, branch: `mainworks/gy-facts-${n}` }, submit: { pr: n } });
      item = await engine.observe(item.id, item.revision, itemObservation(item, head, base, { reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED', body: 'Approved.' }] }));
      item = await deliverThroughLedger(engine, item.id, mergeSha);
      assert.equal(item.stage, 'done', `${title} is delivered`);
      return item;
    };
    for (const merge of merges) await delivered(merge.title, 0, merge.sha);
    // A hotfix closed without a delivery, and the open goals: a P0 filed after a P1 (priority first), two P1s (oldest first), and a P2.
    const closedHotfix = await file({ title: 'Hotfix: the trial image builds on the first try', priority: 0 });
    assert.equal((await apiOk(seedUrl, token, `work/${closedHotfix.id}/close`, { body: { kind: 'obsolete', reason: 'The release fix already carries it' } })).stage, 'done');
    const older = await file({ title: 'Ship the owner’s week in one line', priority: 1 });
    const firstPriority = await file({ title: 'Keep the Lead conversation above the fold', priority: 0 });
    const newer = await file({ title: 'Name the next step on every change', priority: 1 });
    await file({ title: 'Read the flow numbers on a phone', priority: 2 });

    /** The Lead page as the dashboard renders it: the open and closed snapshots, /api/status, the page and its release line, under the build `live`. */
    const leadPage = async (live: string) => {
      const watch = new ProductionWatch(engine.store, { provider: null, build: buildIdentity({ MAINWORKS_BUILD_SHA: live }), baseBranch: 'main' });
      await watch.load(); await watch.tick(true);
      const { url, close } = await listen(server(engine, credentials, { production: watch }));
      try {
        const [status, snapshot, history] = await Promise.all([apiOk(url, token, 'status'), apiOk(url, token, 'work-snapshot'), apiOk(url, token, 'work-snapshot?view=closed')]);
        const open = snapshot.work as Work[], closed = history.work as Work[];
        const work = [...open, ...closed.filter(item => !open.some(o => o.id === item.id))];
        // GY-4958: the goal order is on the Lead's Product tab, which #product opens.
        const saved = Object.getOwnPropertyDescriptor(globalThis, 'location');
        Object.defineProperty(globalThis, 'location', { value: { hash: '#product' }, configurable: true });
        let page: string;
        try { page = renderToStaticMarkup(createElement(MasterPage, { work, observedAt: Date.now(), token, api: async () => ({}), setSelected: () => {}, status, action: async () => {}, busy: false })); }
        finally { if (saved) Object.defineProperty(globalThis, 'location', saved); else delete (globalThis as { location?: unknown }).location; }
        const rail = page.slice(page.indexOf('data-goal-order'), page.indexOf('</section>', page.indexOf('data-goal-order')));
        return { status, work, goals: [...rail.matchAll(/<span data-title="true">(.*?)<\/span>/g)].map(match => match[1]!), line: text(renderToStaticMarkup(createElement(ReleaseLine, { status }))!) };
      } finally { await close(); }
    };

    // Live is main: every merge is live, so the header names the commit and counts nothing.
    const current = await leadPage(main);
    assert.deepEqual(current.status.live.waiting, [], 'no merge is on main after the live commit');
    assert.equal(current.line, `Live: ${main.slice(0, 8)}`);
    // Goal order: only the open goals, by priority, oldest first on ties — the delivered and closed hotfixes are P0 and would lead it.
    assert.deepEqual(current.goals, [firstPriority.title, older.title, newer.title]);
    // The watch's own list still holds the two merges the live commit does not name exactly, though main is live: it is not the count.
    assert.deepEqual(current.status.production.pending, [merges[0]!.title, merges[1]!.title].map(title => current.work.find(item => item.title === title)!.key));

    // Live is the first merge: the two merges main holds since it are not live yet, and the first hotfix is.
    const lagging = await leadPage(merges[0]!.sha);
    assert.deepEqual(lagging.status.live.waiting, [merges[1]!.title, merges[2]!.title].map(title => current.work.find(item => item.title === title)!.key));
    assert.equal(lagging.line, `Live: ${merges[0]!.sha.slice(0, 8)} · 2 changes not live yet`);
    assert.deepEqual(lagging.goals, current.goals, 'the goal order does not move with the release');
  } finally { restoreEnv(); }
});
