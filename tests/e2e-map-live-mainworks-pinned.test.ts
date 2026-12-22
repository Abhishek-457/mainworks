import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, gitRepo } from './helpers/git-repo.js';
import { servedClone } from './helpers/served-clone.js';
import { servingFixture } from './helpers/architecture-serve.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { liveRelease, servingReport } from '../src/deploy-watch.js';
import { shippedCounts } from '../src/model/board.js';
import type { Work } from '../src/model.js';

// GY-5302: e2e:map-live-mainworks failed on main (d45a99e22ee9 and eb5b18730118) with
// [data-station-count="Live"] stuck at "Live 0". On a detached-HEAD trial checkout with no local
// refs/heads/main, a bare `git clone --shared --no-checkout` leaves neither refs/remotes/origin/main
// nor refs/heads/main in the clone, so servingReport returns main: null, liveRelease returns null,
// and shippedCounts leaves the merged item waiting at Gate (Live 0). servedClone sets
// refs/remotes/origin/main to the served head (GY-5275), and merging in map-live-mainworks must also
// advance refs/remotes/origin/main to mergeSha so the merged item waits at Gate until serve(mergeSha)
// makes it Live (and Live 1 waits for the post-gate, post-serve /api/status poll).
test('unit:e2e-map-live-mainworks-pinned — a detached trial checkout without local main still tracks Gate -> Live across merge and serve', async () => {
  // Trial-shaped checkout: detached HEAD and no local main branch (only master / detached HEAD).
  const checkout = await gitRepo({ label: 'map-live-detached-no-main', files: { 'a.txt': 'a' } });
  const head = checkout.head;
  checkout.git('checkout', '-q', '--detach', head);
  checkout.git('branch', '-D', 'main');

  const { clone, served } = await servedClone(checkout.root, await temporaryDirectory('map-live-served-clone'));
  assert.equal(served, head);
  const read = async (args: readonly string[]) => git(clone, ...args);
  const serve = servingFixture(clone);
  await serve(served);

  // Merge a new commit onto served and advance origin/main, as map-live-mainworks does.
  const mergeSha = git(clone, 'commit-tree', `${served}^{tree}`, '-p', served, '-m', 'Merge GY-1: Show the line on the Map');
  git(clone, 'update-ref', 'HEAD', mergeSha);
  git(clone, 'update-ref', 'refs/remotes/origin/main', mergeSha);

  const now = Date.now();
  const merged = {
    id: 'work-1',
    key: 'GY-1',
    stage: 'done',
    stageEnteredAt: new Date(now).toISOString(),
    delivery: { mergedAt: new Date(now).toISOString(), mergeSha },
  } as unknown as Work;

  // Before serve(mergeSha): main is ahead of served, so the merged item waits at Gate (Live 0).
  const beforeServe = await servingReport(clone, 'mainworks/map-live', 'main', read);
  assert.equal(beforeServe.commit, served);
  assert.equal(beforeServe.main, mergeSha);
  const liveBefore = await liveRelease(clone, beforeServe.commit, beforeServe.main, [merged], read);
  assert.deepEqual(liveBefore, { commit: served, waiting: ['GY-1'] });
  const countsBefore = shippedCounts([merged], liveBefore, now);
  assert.equal(countsBefore.waiting.length, 1);
  assert.equal(countsBefore.shipped.length, 0);

  // After serve(mergeSha): served catches up to main, so the merged item moves to Live (Live 1).
  await serve(mergeSha);
  const afterServe = await servingReport(clone, 'mainworks/map-live', 'main', read);
  assert.equal(afterServe.commit, mergeSha);
  assert.equal(afterServe.main, mergeSha);
  const liveAfter = await liveRelease(clone, afterServe.commit, afterServe.main, [merged], read);
  assert.deepEqual(liveAfter, { commit: mergeSha, waiting: [] });
  const countsAfter = shippedCounts([merged], liveAfter, now);
  assert.equal(countsAfter.waiting.length, 0);
  assert.equal(countsAfter.shipped.length, 1);

  // Pin browser-tests/map-live-mainworks.spec.ts to servedClone and advancing origin/main on merge.
  const spec = readFileSync(join(process.cwd(), 'browser-tests', 'map-live-mainworks.spec.ts'), 'utf8');
  assert.match(spec, /await servedClone\(checkout, scratch\)/);
  assert.match(spec, /update-ref',\s*'refs\/remotes\/origin\/main',\s*mergeSha/);
});
