import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { servingReport } from '../src/deploy-serving.js';
import { appOnboarding } from '../src/model/onboarding-work.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { runTests } from './helpers/run-tests.js';

// GY-5398: the batch gate's e2e:pages-seeded-review failed on 2dd720817044 at the seeded Map at 1440 px
// (`[data-map-canvas][data-camera]` not found for 15s: the 3D scene never came) and passed on its re-run.
// When the 3D scene reported it could not draw — its WebGL context lost, or its renderer refused, as a GPU
// process under load does — the Map marked 3D failed for good and stayed in 2D until a reload. It now asks the
// browser again each second, as it does when the first ask is refused, and returns to 3D once the browser answers.
// The injected condition, through a seam in the spec: the browser refuses the 3D renderer's first WebGL context; every
// later ask is the browser's own. Neither the host nor any wait bound changes.
test('unit:e2e-pages-seeded-review-pinned — the 3D Map comes once the browser refused its renderer\'s first WebGL context', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/seeded/GY-3714.spec.ts', '--grep', 'plainly at 1440 px', '--reporter=line'],
    environment: { ...process.env, PAGES_SEEDED_REVIEW_RENDERER_REFUSED: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /the browser refused the 3D Map's first renderer context/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

// GY-5405: it failed the same way again on c1c58a25dc5e, after GY-5398. The browser itself refused WebGL: a GPU process
// killed under load a few times (its watchdog, on a starved host) makes Chromium's defaults block 3D for the page and
// stop restarting GPU for WebGL, for the rest of that browser's life, so every ask the Map makes each second is refused
// and it rightly stays 2D. The suite's Chromium now launches with --disable-domain-blocking-for-3d-apis and
// --disable-gpu-process-crash-limit (playwright.config.ts), so a restarted GPU process answers the Map's next ask.
// The injected condition, through a seam in the spec: the GPU process crashes three times before the Map opens.
test('unit:e2e-pages-seeded-review-pinned — the 3D Map comes after the browser\'s GPU process crashed three times', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/seeded/GY-3714.spec.ts', '--grep', 'plainly at 1440 px', '--reporter=line'],
    environment: { ...process.env, PAGES_SEEDED_REVIEW_GPU_CRASHES: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /the browser's GPU process crashed three times/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

// GY-5480: the batch gate's e2e:pages-seeded-review failed on 991ef453ed0d at GY-5348's first-load check (`every page read the
// snapshot on its first load`: Work was missing from the set) and passed on its re-run. The spec filed each snapshot read under the
// page open when its body had been read back — response.text is a round trip to the browser, which on a loaded host answers after
// the page went idle, the condition the loop waits on — so a read landed under the next page's name, or after the last page's check.
// It now files each read under the page open when its response arrived and holds each page until its reads are recorded. The injected
// condition, through a seam in the spec: every snapshot's body is read back only once its page went idle. Neither the host nor any
// wait bound changes.
test('unit:e2e-pages-seeded-review-pinned — each page\'s snapshot read is filed under that page when its body is read back after the page went idle', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/seeded/GY-5348.spec.ts', '--grep', 'GY-5348', '--reporter=line'],
    environment: { ...process.env, PAGES_SEEDED_REVIEW_BODY_AFTER_IDLE: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /a snapshot's body was read back after its page went idle/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

// GY-5508: it failed the same way again on 6ee48111dc48, after GY-5398 and GY-5405, at every 3D Map the run opened. The Map
// stays in 2D for good in one case left: the 3D scene's code (a chunk of the bundle, loaded as the Map opens) failing to load.
// The Map marked 3D failed and asked the owner to reload, so the seeded Map never came in 3D. A failed load is now one more
// refusal: the Map asks again each second, loads the scene afresh, and returns to 3D once it loads. The injected condition,
// through a seam in the spec: the scene's code fails to load once; every later fetch is the server's own answer. Neither the
// host nor any wait bound changes.
test('unit:e2e-pages-seeded-review-pinned — the 3D Map comes once its scene\'s code failed to load', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/seeded/GY-3714.spec.ts', '--grep', 'plainly at 1440 px', '--reporter=line'],
    environment: { ...process.env, PAGES_SEEDED_REVIEW_SCENE_CHUNK_FAILS: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /the 3D Map's code failed to load once/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

// GY-5544: it failed on 65a4cc1f52ee at GY-5444's check that each page fills in once startup completes: Milestones read
// "Loading milestones…" for 15 s. The spec answered the snapshot without the per-goal counts the control plane always sends
// (src/store/dashboard-snapshot.ts), so Milestones could never fill in; the check passed only when it ran before the page's
// first snapshot after startup answered, while the page still read "not answering yet". The spec's snapshot now carries the
// counts. The injected condition, through a seam in the spec: each page's first snapshot after startup answers before its
// check. Neither the host nor any wait bound changes.
test('unit:e2e-pages-seeded-review-pinned — each page fills in once its first snapshot after startup answered before its check', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/seeded/GY-5444.spec.ts', '--grep', 'at 1280 px', '--reporter=line'],
    environment: { ...process.env, PAGES_SEEDED_REVIEW_SNAPSHOT_FIRST: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /each page's first snapshot after startup answered before its check/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

// GY-5585: the batch gate's e2e:pages-seeded-review failed on every run on the Lead host from 3ee17a81fc9c to 98723e57f5a3 at
// every seeded Map (GY-5390, GY-5335, GY-5331 and GY-3714 at 1440 and 390 px: `[data-map-canvas][data-camera]` not found
// for 15 s) and passed alone or on a build machine. The scene set its camera in layout(), which ran only after its first frame
// was drawn, and drawing that frame holds the page for seconds where WebGL runs in software beside seven other browsers. The
// scene's records are now placed as soon as it stands, before any frame is drawn. The injected condition, through a seam in the
// spec: the browser fails the 3D scene's first draw, so no frame precedes the spec's first read of the scene. Neither the host
// nor any wait bound changes.
test('unit:e2e-pages-seeded-review-pinned — the seeded Map states its camera before its first frame is drawn', async () => {
  const suite = await runTests({
    browser: true,
    args: ['browser-tests/seeded/GY-5390.spec.ts', '--reporter=line'],
    environment: { ...process.env, PAGES_SEEDED_REVIEW_FIRST_FRAME_REFUSED: '1' },
    stdio: 'pipe',
  });
  const output = `${suite.stdout}\n${suite.stderr}`;
  assert.match(output, /the browser failed the 3D Map's first draw/, `seam must be active:\n${output}`);
  assert.equal(suite.code, 0, output);
  assert.match(suite.stdout, /\b1 passed\b/, output);
});

// GY-5685: the batch gate's e2e:pages-seeded-review failed on the verified commit on worker-east-compute and worker-west-compute
// at GY-5616's Setup check: `expect(page.getByRole('main')).toContainText('Project onboarded')` got `shopfloor/storefront-platform
// is not onboarded yet`. A build machine's e2e shard works in a fresh clone that is only `git init` and a detached checkout of the
// commit (scripts/e2e-shard.mjs), so no branch or remote ref names main, and servingReport read no declaration at all. The
// declaration file is in that checkout: with no base ref, it is now read at the commit the checkout holds, so the seeded project
// is never called un-onboarded while its serve and feature map are declared. The release readings that need main stay null.
// The injected condition: the real declaration, in the shard's ref-less detached checkout. Neither the host nor any wait changes.
test('unit:e2e-pages-seeded-review-pinned — the project reads onboarded in the ref-less detached checkout a shard runs the case in', async () => {
  const declaration = readFileSync(new URL('../mainworks.json', import.meta.url), 'utf8');
  const { root } = await gitRepo({ label: 'pages-seeded-review-shard', files: { 'mainworks.json': declaration } });
  const head = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-q', '--detach', head);
  for (const ref of git(root, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean)) git(root, 'update-ref', '-d', ref);
  assert.equal(git(root, 'for-each-ref', '--format=%(refname)'), '', 'the shard checkout carries no base ref');
  const report = await servingReport(root, 'shopfloor/storefront-platform', 'main', async args => git(root, ...args));
  assert.deepEqual(report.onboarding, appOnboarding(JSON.parse(declaration)), 'the checkout\'s own declaration is read');
  assert.equal(report.onboarding.onboarded, true);
  assert.deepEqual([report.main, report.pending, report.atMain], [null, null, null], 'no main is invented for the release readings');
});
