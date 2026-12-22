import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, gitRepo } from './helpers/git-repo.js';
import { servedClone } from './helpers/served-clone.js';
import { servingFixture } from './helpers/architecture-serve.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { servingReport } from '../src/deploy-watch.js';

// GY-5274: browser-tests/map-hover-card-mainworks.spec.ts failed on the batch gate at 94083481b767: [data-map-page]
// never came in its 30 s. The spec cloned the trial checkout with `git clone --shared --no-checkout`, which names the
// source's local main as the clone's origin/main. A trial checkout is a detached worktree whose local main rests far
// behind the served head, so every /api/status read walked that gap (`rev-list served..main`) past sign-in's wait.
// The spec now clones through servedClone, whose main is the served head: the serving read finds nothing pending.
test('unit:test-browser-tests-map-hover-card-mainworks-spec-ts-pinned — the hover-card spec\'s clone serves its main, so the status read sign-in waits for walks no gap', async () => {
  // A checkout shaped like a trial host's: detached at its served head, its local main 12 commits behind.
  const checkout = await gitRepo({ label: 'hover-card-stale-main', files: { 'a.txt': 'a' } });
  const stale = checkout.head;
  for (let n = 1; n <= 12; n++) checkout.git('commit', '-q', '--allow-empty', '-m', `ahead ${n}`);
  const head = checkout.git('rev-parse', 'HEAD');
  checkout.git('checkout', '-q', '--detach', head);
  checkout.git('branch', '-f', 'main', stale);

  const { clone, served } = await servedClone(checkout.root, await temporaryDirectory('hover-card-served-clone'));
  assert.equal(served, head);
  await servingFixture(clone)(served);
  const { commit, main, atMain, pending } = await servingReport(clone, 'mainworks/map-hover-card', 'main', async args => git(clone, ...args));
  assert.deepEqual({ commit, main, atMain, pending }, { commit: served, main: served, atMain: true, pending: 0 });

  // The spec clones through servedClone, and so does every sibling that clones this checkout: home-is-map signs in
  // again after it points the plane at its clone, so a clone of its own walked the same gap on that sign-in.
  const read = (name: string) => readFileSync(join(process.cwd(), 'browser-tests', name), 'utf8');
  assert.match(read('map-hover-card-mainworks.spec.ts'), /await servedClone\(checkout, scratch\)/);
  // GY-5471: specs nested in a directory (browser-tests/seeded/) are read too.
  const specs = readdirSync(join(process.cwd(), 'browser-tests'), { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.spec.ts'));
  assert.deepEqual(specs.filter(name => /'--no-checkout'/.test(read(name))), []);
  assert.match(read('home-is-map.spec.ts'), /await servedClone\(process\.cwd\(\), scratch\)/);
});
