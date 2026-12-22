import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { servedClone } from './helpers/served-clone.js';
import { until } from './helpers/until.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import type { Component } from '../src/architecture/extract.js';

// GY-5275: browser-tests/map-knowledge-mainworks.spec.ts (and the other Map specs over this repository)
// sat on "Verifying connection…" past the sign-in deadline on a loaded host. Their clone of the checkout
// took its origin/main from the checkout's local main, months behind HEAD, so every /api/status read
// walked thousands of commits between the served revision and that stale main (15-40 s a read). The
// clone's main is now the served revision, as it is on an install that serves main.
test('unit:test-browser-tests-map-knowledge-mainworks-spec-ts-pinned — the Map specs\' clone serves its main: origin/main is the served revision, not the checkout\'s stale main', async () => {
  const checkout = await gitRepo({ label: 'served-clone', files: { 'a.txt': 'a' } });
  const stale = checkout.head;
  checkout.git('checkout', '-q', '-b', 'work');
  for (const n of [1, 2, 3]) checkout.git('commit', '-q', '--allow-empty', '-m', `ahead ${n}`);
  const head = checkout.git('rev-parse', 'HEAD');
  assert.equal(checkout.git('rev-parse', 'main'), stale);

  const { clone, served } = await servedClone(checkout.root, await temporaryDirectory('served-clone-scratch'));
  assert.equal(served, head);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
  assert.equal(git(clone, 'rev-parse', 'refs/remotes/origin/main'), head);
  assert.equal(git(clone, 'rev-list', '--count', `${served}...refs/remotes/origin/main`), '0');

  // A named served revision (knowledge-brief serves the checkout's origin/main) is the clone's main too.
  const named = await servedClone(checkout.root, await temporaryDirectory('served-clone-named'), stale);
  assert.equal(named.served, stale);
  assert.equal(git(named.clone, 'rev-parse', 'refs/remotes/origin/main'), stale);
});

// GY-5703: the spec failed on the batch gate at 57f083cb4ec1 with the district signs at 390 px drawn at 10.6 px, under
// the 11 px it requires. The 2D scene sized its text by `size.width / view.w`, from what it last measured, while the
// SVG drew at its host's live box and fitted the view by the smaller of its two scales. Between a resize and the
// scene's catching up (its ResizeObserver, then the view's snap to the new shape) the SVG drew the old view in the new
// box and every sign shrank, down to 4 px at 390 on a loaded host. The SVG now draws at the size the scene measured,
// and its text is sized by the scale the SVG draws at: every frame the scene commits draws its signs at 12 px.
test('unit:test-browser-tests-map-knowledge-mainworks-spec-ts-pinned — the 2D Map draws its district signs at 12 px in every frame across a resize to 390', async () => {
  const { build } = await import('esbuild');
  const { chromium } = await import('@playwright/test');
  const scratch = await temporaryDirectory('map-2d-resize');
  const web = join(process.cwd(), 'web', 'pages');
  // Ten districts of three components each, as the knowledge base serves them.
  const components = Array.from({ length: 10 }, (_, d) => Array.from({ length: 3 }, (_, n): Component => ({
    id: `c_${d}_${n}`, name: `d${d}/part${n}`, kind: 'module', rule: 'source-directory', district: `d${d}`, paths: [`d${d}/part${n}`], manifest: null,
    responsibility: { text: 'Does it.', rule: 'names' }, size: { modules: 1, lines: 200 * (n + 1), bytes: 8000, excluded: 0 }, modules: [`d${d}/part${n}/a.ts`],
    keyFiles: [], fingerprint: '', recent: [] }))).flat();
  const knowledge = knowledgeAt({ schema: 'mainworks.architecture/1', revision: 'r'.repeat(40), previous_revision: null, components, edges: [], retired: [], unknown: [], warnings: [], stats: { blobs: 0, blobs_read: 0, blobs_cached: 0 } }, [], []);
  const entry = `
    import { createRoot } from 'react-dom/client';
    import MapScene2D from ${JSON.stringify(join(web, 'map-2d'))};
    import { buildTown } from ${JSON.stringify(join(web, 'map-town'))};
    import ${JSON.stringify(join(web, 'map.css'))};
    const knowledge = ${JSON.stringify(knowledge)};
    const town = buildTown(knowledge as never);
    const stations = { Ready: 0, Build: 0, Review: 0, Merge: 0, Gate: 0, Live: 0, Held: 0 };
    createRoot(document.getElementById('frame')!).render(<MapScene2D town={town} knowledge={knowledge as never} figures={[]} stuck={{}} zoom={{ kind: 'campus' }}
      selection={null} waiting={0} stations={stations as never} lineTotal={0} sizeClasses={{}} focus={0} motion={false} onNavigate={() => {}}/>);`;
  await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: 'tsx', sourcefile: 'entry.tsx' }, entryNames: 'entry', bundle: true, outdir: scratch, format: 'iife', jsx: 'automatic', loader: { '.tsx': 'tsx' }, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' } });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`<style>${readFileSync(join(scratch, 'entry.css'), 'utf8')}</style><div id="frame" style="position:relative;width:1048px;height:539px"></div>`);
    await page.addScriptTag({ content: readFileSync(join(scratch, 'entry.js'), 'utf8') });
    // The rendered size of each placed district sign's text, in CSS pixels, as getScreenCTM draws it.
    await page.evaluate(() => {
      const w = window as unknown as { signs: () => number[]; frames: number[][] };
      w.signs = () => {
        const svg = document.querySelector<SVGSVGElement>('[data-map-canvas] svg');
        const ctm = svg?.getScreenCTM();
        if (!svg || !ctm) return [];
        return [...svg.querySelectorAll('[data-tag="district"] text')].filter(node => node.getBoundingClientRect().width > 0)
          .map(node => Math.round(parseFloat(getComputedStyle(node).fontSize) * Math.min(Math.abs(ctm.a), Math.abs(ctm.d)) * 1000) / 1000);
      };
      w.frames = [];
    });
    const signs = () => page.evaluate(() => (window as unknown as { signs: () => number[] }).signs());
    await until(async () => (await signs()).length === 10, 'the ten district signs are placed at 1048 px');
    assert.deepEqual([...new Set(await signs())], [12]);

    // Resize the host to the phone's scene, as the spec's setViewportSize does, and read every frame the scene commits until it settles.
    const frames = await page.evaluate(async () => {
      const w = window as unknown as { signs: () => number[]; frames: number[][] };
      const svg = document.querySelector('[data-map-canvas] svg')!;
      new MutationObserver(() => w.frames.push(w.signs())).observe(svg, { attributes: true, subtree: true });
      const frame = document.getElementById('frame')!;
      frame.style.width = '362px';
      frame.style.height = '340px';
      w.frames.push(w.signs());
      for (let n = 0; n < 20; n++) await new Promise(resolve => requestAnimationFrame(resolve));
      w.frames.push(w.signs());
      return w.frames;
    });
    assert.ok(frames.length > 2, 'the scene commits frames across the resize');
    assert.deepEqual([...new Set(frames.flat())], [12], `every frame draws the signs at 12 px: ${JSON.stringify(frames)}`);
    assert.equal(frames.at(-1)!.length, 10, 'every district keeps its sign at 362 px');
  } finally {
    await browser.close();
  }
});
