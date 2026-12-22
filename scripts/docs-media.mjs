// Generates the README's and docs/setup.md's real-dashboard media files under docs/media/:
//   - docs/media/work.png   (1600x900, Work page with changes across stages)
//   - docs/media/change.png (1600x900, one change with goal, green proofs, diff summary, reviewer verdict)
//   - docs/media/lead.png   (1600x900, Lead page with plain-language status and one Needs you item)
//   - docs/media/hero.gif + docs/media/hero.mp4 (1600x900, ~18s lifecycle recording, < 4 MB)
//   - docs/media/setup-connect.png and docs/media/setup-first-goal.png (1600x900, the getting-started steps 3 and 4)
//   - docs/media/map-3d.png, map-2d.png, feature-coverage.png, overview.png (1440x900, GY-5431): the Map in 3D and in
//     2D on the Highlands theme, drawn from this repository's own architecture at HEAD (`mainworks architecture --repo .`);
//     the Tests page's Feature coverage tiles over mainworks.json's featureMap and e2e/cases; the Overview's delivery numbers.
//   - docs/media/feature-map.png (1440x900, GY-5514): the Feature Map page (#features) over the demo work and mainworks.json's featureMap.
//
// Usage: npm run docs:media
// Serves the built dist/ dashboard on a local loopback port with seeded demo data only.
// Nothing leaves the machine and no real project, person, token, host or internal id is used; the Map and
// Tests captures read this repository's own files only.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoPage, launchBrowser, startDemoServer } from './demo-server.mjs';
import { NOW, buildDemoState } from './docs-media-demo.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const outDir = join(root, 'docs', 'media');

async function main() {
  if (!existsSync(join(dist, 'index.html'))) {
    execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
  }
  await mkdir(outDir, { recursive: true });

  const reads = await repositoryReads();
  const { server, setPhase } = startDemoServer(dist, reads);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await launchBrowser();
  const page = await demoPage(browser, root, { width: 1600, height: 900 });

  await page.goto(`${origin}/#work`);
  await page.getByRole('heading', { name: 'Work', level: 1 }).waitFor();
  await page.waitForTimeout(400);

  // 1. work.png — Work page with changes across Building, In review, Testing, Shipped.
  await page.screenshot({ path: join(outDir, 'work.png'), fullPage: false });
  console.log('wrote docs/media/work.png');

  // 2. change.png — Rate-limit the login endpoint: goal in plain words, green checks, diff summary, and the dashboard's own Product review verdict (Checks and diff tab, no internal UUID).
  await page.getByRole('link', { name: /Rate-limit the login endpoint/ }).click();
  await page.getByRole('heading', { name: 'Rate-limit the login endpoint', level: 1 }).waitFor();
  await page.getByRole('heading', { name: /Product review/ }).waitFor();
  await page.waitForTimeout(350);
  await page.setViewportSize({ width: 1600, height: 1030 });
  await page.screenshot({ path: join(outDir, 'change.png'), fullPage: false });
  await page.setViewportSize({ width: 1600, height: 900 });
  console.log('wrote docs/media/change.png');

  // 3. lead.png — Lead page with plain-language status and one Needs you item.
  await page.goto(`${origin}/#lead`);
  await page.getByRole('heading', { name: 'Lead', level: 1 }).waitFor();
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(outDir, 'lead.png'), fullPage: false });
  console.log('wrote docs/media/lead.png');

  // 4. setup-connect.png — the Setup page with one agent account connected and one not yet (docs/setup.md step 3).
  setPhase('setup');
  await page.goto(`${origin}/#setup`);
  await page.reload();
  await page.getByRole('heading', { name: 'Set up Mainworks', level: 1 }).waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(outDir, 'setup-connect.png'), fullPage: false });
  console.log('wrote docs/media/setup-connect.png');

  // 5. setup-first-goal.png — the New work item box with a one-sentence goal typed in (docs/setup.md step 4).
  setPhase('before-create');
  await page.goto(`${origin}/#work`);
  await page.reload();
  await page.getByRole('heading', { name: 'Work', level: 1 }).waitFor();
  await page.getByRole('button', { name: '＋ New work item' }).click();
  await page.getByRole('dialog', { name: 'New work item' }).waitFor();
  await page.locator('input[name="title"]').fill('Add a /health page that returns ok.');
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(outDir, 'setup-first-goal.png'), fullPage: false });
  console.log('wrote docs/media/setup-first-goal.png');
  setPhase('static');

  // 6. map-3d.png, map-2d.png, feature-coverage.png, overview.png at 1440 px wide.
  // The Map and Tests captures are this repository's own, so the header names it.
  reads.status = { ...buildDemoState('static').status, repository: 'cryptob1/mainworks' };
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const [view, theme, file] of [['3d', 'frontier', 'map-3d.png'], ['2d', 'highlands', 'map-2d.png']]) {
    mapPreference = { theme, view };
    await page.goto(`${origin}/#map`);
    await page.reload();
    await page.locator(`[data-map-view="${view}"][aria-pressed="true"]`).waitFor();
    await page.getByText(/\d+ districts · \d+ buildings/).waitFor();
    await page.waitForTimeout(1500);
    await page.screenshot({ path: join(outDir, file), fullPage: false });
    console.log(`wrote docs/media/${file}`);
  }

  await page.goto(`${origin}/#tests`);
  await page.reload();
  await page.getByText('Latest test runs').click();
  await page.getByRole('region', { name: 'Feature coverage' }).waitFor();
  await page.waitForTimeout(400);
  const coverage = await page.getByRole('region', { name: 'Coverage overview' }).boundingBox();
  await page.screenshot({ path: join(outDir, 'feature-coverage.png'), fullPage: true, clip: { x: 0, y: coverage.y + 10, width: 1440, height: coverage.height + 2 } });
  console.log('wrote docs/media/feature-coverage.png');

  await page.goto(`${origin}/#features`);
  await page.reload();
  await page.getByRole('heading', { name: 'Features', level: 1 }).waitFor();
  await page.getByText(/^\d+ features/).waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(outDir, 'feature-map.png'), fullPage: false });
  console.log('wrote docs/media/feature-map.png');

  delete reads.status;
  await page.goto(`${origin}/#home`);
  await page.reload();
  await page.getByText('merges/hr').waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(outDir, 'overview.png'), fullPage: false });
  await page.setViewportSize({ width: 1600, height: 900 });
  console.log('wrote docs/media/overview.png');

  // 7. hero.gif + hero.mp4 — ~18s recording: type goal -> appears on Work -> review -> testing -> Merged -> Live.
  const framesDir = await mkdtemp(join(tmpdir(), 'mainworks-hero-'));
  const fps = 4;
  let frameIndex = 0;
  const hold = async (seconds) => {
    const count = Math.max(1, Math.round(seconds * fps));
    const first = join(framesDir, `f${String(frameIndex).padStart(5, '0')}.png`);
    await page.screenshot({ path: first, fullPage: false });
    frameIndex++;
    if (count > 1) {
      const buf = await readFile(first);
      const { writeFile } = await import('node:fs/promises');
      for (let i = 1; i < count; i++) {
        await writeFile(join(framesDir, `f${String(frameIndex++).padStart(5, '0')}.png`), buf);
      }
    }
  };

  try {
    setPhase('before-create');
    await page.goto(`${origin}/#work`);
    await page.reload();
    await page.getByRole('heading', { name: 'Work', level: 1 }).waitFor();
    await page.getByText('Export monthly invoices as CSV').waitFor({ state: 'detached' });
    await page.waitForTimeout(350);
    await hold(1.5);

    // Open New work item dialog and type the goal cleanly in steps.
    await page.getByRole('button', { name: '＋ New work item' }).click();
    await page.getByRole('dialog', { name: 'New work item' }).waitFor();
    await hold(0.75);

    const titleField = page.locator('input[name="title"]');
    const whyField = page.locator('input[name="why"]');
    const simplestField = page.locator('input[name="simplest"]');

    for (const part of ['Export monthly ', 'Export monthly invoices as CSV']) {
      await titleField.fill(part);
      await hold(0.5);
    }
    for (const part of ['Customers can download their ', 'Customers can download their billing history for accounting.']) {
      await whyField.fill(part);
      await hold(0.5);
    }
    await simplestField.fill('One CSV button on the Billing page using existing invoice rows.');
    await hold(1.0);

    // Submit -> return to Work showing Building.
    await page.getByRole('button', { name: 'Create work item' }).click();
    await page.waitForTimeout(350);
    await page.getByRole('button', { name: '← Back' }).click();
    await page.getByRole('heading', { name: 'Work', level: 1 }).waitFor();
    await page.getByText('Export monthly invoices as CSV').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    await hold(2.5);

    // Advance through Review -> Testing -> Merged -> Shipped (Live).
    for (const [phase, seconds] of [
      ['review', 2.5],
      ['test', 2.5],
      ['merged', 2.25],
      ['live', 3.0],
    ]) {
      setPhase(phase);
      await page.reload();
      await page.getByRole('heading', { name: 'Work', level: 1 }).waitFor();
      await page.waitForTimeout(350);
      await hold(seconds);
    }

    // Encode MP4 (1600x900) and GIF (1600x900, < 4 MB).
    const mp4Path = join(outDir, 'hero.mp4');
    const gifPath = join(outDir, 'hero.gif');
    execFileSync('ffmpeg', [
      '-y', '-framerate', String(fps), '-i', join(framesDir, 'f%05d.png'),
      '-vf', 'scale=1600:900:flags=lanczos,format=yuv420p',
      '-c:v', 'libx264', '-crf', '24', '-preset', 'slow', '-movflags', '+faststart',
      mp4Path,
    ], { stdio: 'inherit' });

    execFileSync('uv', [
      'run', '--no-project', '--with', 'pillow', 'python3', '-I',
      join(root, 'scripts/walkthrough/makegif.py'),
      framesDir, String(fps), '1600', gifPath,
    ], { stdio: 'inherit' });

    const gifSize = (await stat(gifPath)).size;
    console.log(`wrote docs/media/hero.mp4 and docs/media/hero.gif (${(gifSize / 1024 / 1024).toFixed(2)} MB)`);
  } finally {
    await rm(framesDir, { recursive: true, force: true });
    await browser.close();
    server.close();
  }
}

/** The Map's look for the next capture, answered on GET /api/map-preferences. */
let mapPreference = { theme: 'frontier', view: '3d' };

/**
 * GY-5431: the Map and Tests reads from this repository itself: its architecture at HEAD as the knowledge
 * base the Map draws, and mainworks.json's featureMap over e2e/cases, each case's last run on main a pass.
 */
async function repositoryReads() {
  const { register } = await import('tsx/esm/api');
  register();
  const { knowledgeAt } = await import('../src/architecture/knowledge.ts');
  const { computeTestCoverage } = await import('../src/test-coverage.ts');
  const { extractFeatureMap } = await import('../src/feature-map/extract.ts');
  const { readAppOnboarding } = await import('../src/app-feature-check.ts');
  const document = JSON.parse(execFileSync('node', [join(root, 'bin/mainworks.mjs'), 'architecture', '--repo', root], { cwd: root, maxBuffer: 1 << 30, encoding: 'utf8' }));
  const revision = document.revision;
  const ranAt = new Date(NOW - 3 * 3_600_000).toISOString();
  const cases = (await readdir(join(root, 'e2e', 'cases'))).filter((name) => name.endsWith('.json'))
    .map((name) => ({ id: name.slice(0, -'.json'.length), onMain: true, runs: 1, matrix: { main: { result: 'pass', at: ranAt } } }));
  return {
    architecture: { repository: 'cryptob1/mainworks', main: revision, served: revision, shown: revision, pending: null, rolledBackFrom: null, sameAs: null, knowledge: knowledgeAt(document, [], []), progress: null, readError: null, nextRetryAt: null, emptyReason: null },
    'architecture/overlays': { revision, buildings: [], figures: [], lobby: [], changed: [] },
    get 'map-preferences'() { return mapPreference; },
    'feature-map': extractFeatureMap({ work: buildDemoState('static').work, appFeatures: readAppOnboarding(root).features, now: new Date(NOW) }),
    tests: { window: 20, cases: [], manual: [], environments: [], coverage: await computeTestCoverage(root, cases, NOW) },
  };
}

await main();
