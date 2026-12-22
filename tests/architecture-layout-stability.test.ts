import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractArchitecture, type ArchitectureDocument } from '../src/architecture/extract.js';
import {
  CAMPUS_STYLE_THRESHOLDS,
  LOT_TTL_REVISIONS,
  SIZE_CLASS_THRESHOLDS,
  layoutArchitecture,
  slotPosition,
  type ArchitectureAnchors,
  type ArchitectureLayout,
} from '../src/architecture/layout.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-4977: stable layout engine with districts on a fixed spiral, persisted anchors, 50% reserved
// slots, size classes from module counts, campus growth thresholds, 10-revision lots, tidy, and
// seed-only decorative landmarks.
const root = fileURLToPath(new URL('..', import.meta.url));
const gitOut = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
const mainworksRevision = (() => { try { return gitOut('rev-parse', '--verify', '-q', 'origin/main^{commit}').trim(); } catch { return gitOut('rev-parse', 'HEAD').trim(); } })();

const makeModule = (label: string, lines = 5, imports: string[] = []) => [
  ...imports,
  ...Array.from({ length: lines }, (_, index) => `export const ${label.replace(/\W/g, '_')}_${index} = '${label} ${index}';`),
  '',
].join('\n');

const placementOf = (layout: ArchitectureLayout, name: string) => {
  const found = layout.placements.find(entry => entry.name === name);
  assert.ok(found, `placement for ${name} exists at ${layout.revision}`);
  return found;
};

test('integration:architecture-layout-stability — seven growing revisions keep placements stable, place new components nearest their strongest neighbour, switch campus style at documented thresholds, and explain size classes', async () => {
  const repo = await gitRepo({
    label: 'layout-seven-revisions',
    files: {
      'package.json': `${JSON.stringify({ name: 'campus-fixture' })}\n`,
      // Revision 1 (2 internal components -> workshop: 0..3)
      'src/core/a.ts': makeModule('core a', 4),
      'src/core/b.ts': makeModule('core b', 4, ["import { core_a_0 } from './a.js'; void core_a_0;"]),
      'src/cli/main.ts': makeModule('cli main', 4, ["import { core_b_0 } from '../core/b.js'; void core_b_0;"]),
    },
  });
  const write = (path: string, text: string) => { mkdirSync(dirname(join(repo.root, path)), { recursive: true }); writeFileSync(join(repo.root, path), text); };
  const commit = (message: string) => { repo.git('add', '-A'); repo.git('commit', '-qm', message); return repo.git('rev-parse', 'HEAD'); };

  const revisions: { doc: ArchitectureDocument; layout: ArchitectureLayout }[] = [];
  let prevDoc: ArchitectureDocument | null = null;
  let anchors: ArchitectureAnchors | null = null;

  const step = async (rev: string, tidy = false) => {
    const doc = await extractArchitecture({ repo: repo.root, revision: rev, previous: prevDoc });
    const layout = layoutArchitecture(doc, anchors, { seed: 'campus-fixture', tidy });
    prevDoc = doc;
    anchors = layout.anchors;
    revisions.push({ doc, layout });
    return { doc, layout };
  };

  // Rev 1: 2 internal components -> workshop
  const r1 = await step(repo.head);
  assert.equal(r1.layout.campus.style, 'workshop');
  assert.equal(r1.layout.campus.internal_components, 2);

  // Rev 2: add src/store (importing src/core strongly) and src/api (3rd & 4th -> courtyard: 4..7)
  write('src/store/db.ts', makeModule('store db', 6, ["import { core_a_0 } from '../core/a.js'; void core_a_0;"]));
  write('src/store/tx.ts', makeModule('store tx', 6, ["import { core_b_0 } from '../core/b.js'; void core_b_0;"]));
  write('src/store/query.ts', makeModule('store query', 6, ["import { core_a_0 } from '../core/a.js'; void core_a_0;"]));
  write('src/api/routes.ts', makeModule('api routes', 6, ["import { store_db_0 } from '../store/db.js'; void store_db_0;"]));
  const r2 = await step(commit('rev 2: add store and api'));
  assert.equal(r2.layout.campus.style, 'courtyard');
  assert.equal(r2.layout.campus.internal_components, 4);

  // Rev 3: add src/auth with strong link to src/api, plus web/ui (new district!) -> 6 internal (courtyard)
  write('src/auth/login.ts', makeModule('auth login', 5, ["import { api_routes_0 } from '../api/routes.js'; void api_routes_0;"]));
  write('src/auth/token.ts', makeModule('auth token', 5, ["import { api_routes_0 } from '../api/routes.js'; void api_routes_0;"]));
  write('web/ui/app.tsx', makeModule('web ui', 5, ["import { api_routes_0 } from '../../src/api/routes.js'; void api_routes_0;"]));
  const r3 = await step(commit('rev 3: add auth and web/ui'));
  assert.equal(r3.layout.campus.style, 'courtyard');
  assert.equal(r3.layout.campus.internal_components, 6);

  // Check nearest free slot to strongest neighbour: src/auth's strongest neighbour in r2 was src/api
  const apiBefore = placementOf(r2.layout, 'src/api');
  const authNow = placementOf(r3.layout, 'src/auth');
  const srcDistrictR2 = r2.layout.districts.find(d => d.id === 'src')!;
  const occupiedInSrcR2 = new Set(r2.layout.placements.filter(p => p.district === 'src').map(p => p.slot));
  const candidateSlots = Array.from({ length: Math.max(8, (occupiedInSrcR2.size + 1) * 2) }, (_, s) => s).filter(s => !occupiedInSrcR2.has(s));
  const distToApi = (s: number) => {
    const pos = slotPosition(srcDistrictR2.x, srcDistrictR2.y, s);
    return Math.hypot(pos.x - apiBefore.x, pos.y - apiBefore.y);
  };
  const minDist = Math.min(...candidateSlots.map(distToApi));
  assert.ok(
    Math.hypot(authNow.x - apiBefore.x, authNow.y - apiBefore.y) <= minDist + 1e-6,
    `src/auth should take a free slot in src nearest src/api (got ${Math.hypot(authNow.x - apiBefore.x, authNow.y - apiBefore.y)}, min ${minDist})`,
  );

  // Rev 4: add src/jobs & src/mail -> 8 internal components -> campus (8..14)
  write('src/jobs/queue.ts', makeModule('jobs queue', 5, ["import { store_db_0 } from '../store/db.js'; void store_db_0;"]));
  write('src/mail/send.ts', makeModule('mail send', 5, ["import { jobs_queue_0 } from '../jobs/queue.js'; void jobs_queue_0;"]));
  const r4 = await step(commit('rev 4: add jobs and mail -> campus'));
  assert.equal(r4.layout.campus.style, 'campus');
  assert.equal(r4.layout.campus.internal_components, 8);

  // Rev 5: grow src/core to 8 modules (hall) and add web/pages, web/hooks, ops/metrics -> 11 internal (campus)
  for (let i = 0; i < 6; i++) write(`src/core/m${i}.ts`, makeModule(`core m${i}`, 6));
  write('web/pages/home.tsx', makeModule('web home', 5, ["import { web_ui_0 } from '../ui/app.js'; void web_ui_0;"]));
  write('web/hooks/useAuth.ts', makeModule('web hooks', 5, ["import { auth_login_0 } from '../../src/auth/login.js'; void auth_login_0;"]));
  write('ops/metrics/prom.ts', makeModule('ops prom', 5));
  const r5 = await step(commit('rev 5: grow core to hall, add web and ops'));
  assert.equal(r5.layout.campus.style, 'campus');
  assert.equal(r5.layout.campus.internal_components, 11);

  // Rev 6: add 4 more components -> 15 internal components -> districts (15+)
  write('ops/logs/sink.ts', makeModule('ops logs', 5, ["import { ops_prom_0 } from '../metrics/prom.js'; void ops_prom_0;"]));
  write('ops/alerts/pager.ts', makeModule('ops alerts', 5, ["import { ops_logs_0 } from '../logs/sink.js'; void ops_logs_0;"]));
  write('lib/format/date.ts', makeModule('lib date', 5));
  write('lib/crypto/hash.ts', makeModule('lib hash', 5));
  const r6 = await step(commit('rev 6: reach 15 internal -> districts'));
  assert.equal(r6.layout.campus.style, 'districts');
  assert.equal(r6.layout.campus.internal_components, 15);

  // Rev 7: grow src/core to 20 modules (tower) and add lib/net -> 16 internal (districts)
  for (let i = 6; i < 18; i++) write(`src/core/m${i}.ts`, makeModule(`core m${i}`, 6));
  write('lib/net/http.ts', makeModule('lib http', 5, ["import { lib_hash_0 } from '../crypto/hash.js'; void lib_hash_0;"]));
  const r7 = await step(commit('rev 7: grow core to tower, add lib/net'));
  assert.equal(r7.layout.campus.style, 'districts');
  assert.equal(r7.layout.campus.internal_components, 16);

  // AC-1: across all 7 consecutive revisions, every continuing component's placement is identical
  assert.equal(revisions.length, 7);
  for (let i = 1; i < revisions.length; i++) {
    const prev = revisions[i - 1]!.layout;
    const curr = revisions[i]!.layout;
    const prevById = new Map(prev.placements.map(p => [p.id, p]));
    for (const p of curr.placements) {
      const before = prevById.get(p.id);
      if (!before) continue;
      assert.deepEqual(
        { district: p.district, slot: p.slot, x: p.x, y: p.y },
        { district: before.district, slot: before.slot, x: before.x, y: before.y },
        `component ${p.name} (${p.id}) moved between revision ${i} and ${i + 1}`,
      );
    }
    // 50% reserved slots in every district
    for (const district of curr.districts) {
      assert.ok(
        district.reserved_slots >= district.occupied_slots,
        `district ${district.id} at rev ${i + 1} must reserve at least 50% slots (reserved=${district.reserved_slots}, occupied=${district.occupied_slots})`,
      );
    }
  }

  // AC-1: size classes from module counts and panel data naming the counts behind each size class
  const corePanel = r7.layout.panels.find(p => p.name === 'src/core')!;
  const storePanel = r7.layout.panels.find(p => p.name === 'src/store')!;
  const cliPanel = r7.layout.panels.find(p => p.name === 'src/cli')!;
  const coreHallPanel = r5.layout.panels.find(p => p.name === 'src/core')!;
  assert.equal(cliPanel.size_class, 'shed');
  assert.equal(storePanel.size_class, 'house');
  assert.equal(coreHallPanel.size_class, 'hall');
  assert.equal(corePanel.size_class, 'tower');
  for (const panel of [cliPanel, storePanel, coreHallPanel, corePanel]) {
    assert.ok(panel.counts.modules >= 0 && panel.counts.lines > 0);
    assert.ok(panel.size_summary.includes(String(panel.counts.modules)), `panel size_summary names module count: ${panel.size_summary}`);
    assert.ok(panel.size_summary.includes(String(panel.counts.lines)), `panel size_summary names line count: ${panel.size_summary}`);
  }

  // Verify docs/reference.md documents campus style thresholds, size classes, lots, tidy and decorative landmarks
  const reference = readFileSync(new URL('../docs/reference.md', import.meta.url), 'utf8');
  const section = reference.split('\n## Architecture map\n')[1]?.split('\n## ')[0] ?? '';
  for (const t of CAMPUS_STYLE_THRESHOLDS) assert.match(section, new RegExp(`\`${t.style}\``), `campus style ${t.style} documented`);
  for (const s of SIZE_CLASS_THRESHOLDS) assert.match(section, new RegExp(`\`${s.size_class}\``), `size class ${s.size_class} documented`);
  assert.match(section, /10 revisions/i, '10-revision lot retention documented');
  assert.match(section, /tidy/i, 'tidy documented');
  assert.match(section, /decorative/i, 'decorative landmarks documented');
});

test('integration:architecture-layout-stability — removed components become 10-revision lots without slot reuse, merged components name their target, renamed components keep placement, and tidy compacts', async () => {
  const manifest = (name: string) => `${JSON.stringify({ name, version: '1.0.0' })}\n`;
  const repo = await gitRepo({
    label: 'layout-lots-merge-rename',
    files: {
      'package.json': `${JSON.stringify({ name: 'shrink-fixture', private: true, workspaces: ['packages/*'] })}\n`,
      'packages/alpha/package.json': manifest('@s/alpha'),
      ...Object.fromEntries(['a1', 'a2', 'a3', 'a4'].map(n => [`packages/alpha/src/${n}.ts`, makeModule(`alpha ${n}`)])),
      'packages/beta/package.json': manifest('@s/beta'),
      'packages/beta/src/b1.ts': makeModule('beta b1'),
      'packages/beta/src/b2.ts': makeModule('beta b2'),
      'packages/gamma/package.json': manifest('@s/gamma'),
      'packages/gamma/src/g1.ts': makeModule('gamma g1'),
      'packages/gamma/src/g2.ts': makeModule('gamma g2'),
      'packages/delta/package.json': manifest('@s/delta'),
      'packages/delta/src/d1.ts': makeModule('delta d1'),
      'packages/delta/src/d2.ts': makeModule('delta d2'),
    },
  });
  const write = (path: string, text: string) => { mkdirSync(dirname(join(repo.root, path)), { recursive: true }); writeFileSync(join(repo.root, path), text); };
  const commit = (message: string) => { repo.git('add', '-A'); repo.git('commit', '-qm', message); return repo.git('rev-parse', 'HEAD'); };

  let prevDoc: ArchitectureDocument | null = null;
  let anchors: ArchitectureAnchors | null = null;
  const runStep = async (rev: string, tidy = false) => {
    const doc = await extractArchitecture({ repo: repo.root, revision: rev, previous: prevDoc });
    const layout = layoutArchitecture(doc, anchors, { seed: 'shrink-fixture', tidy });
    prevDoc = doc;
    anchors = layout.anchors;
    return layout;
  };

  const l1 = await runStep(repo.head);
  const beta1 = placementOf(l1, '@s/beta');
  const gamma1 = placementOf(l1, '@s/gamma');
  const delta1 = placementOf(l1, '@s/delta');

  // Revision 2:
  // - rename @s/beta -> @s/bravo
  // - merge @s/gamma into @s/alpha (renamed @s/core)
  // - remove @s/delta completely
  repo.git('mv', 'packages/beta', 'packages/bravo');
  write('packages/bravo/package.json', manifest('@s/bravo'));
  repo.git('mv', 'packages/alpha', 'packages/core');
  for (const n of ['g1', 'g2']) repo.git('mv', `packages/gamma/src/${n}.ts`, `packages/core/src/${n}.ts`);
  repo.git('rm', '-q', 'packages/gamma/package.json');
  write('packages/core/package.json', manifest('@s/core'));
  rmSync(join(repo.root, 'packages/delta'), { recursive: true, force: true });
  const l2 = await runStep(commit('rename beta, merge gamma into core, remove delta'));

  // Renamed component keeps exact placement and shows new name
  const bravo2 = placementOf(l2, '@s/bravo');
  assert.equal(bravo2.id, beta1.id);
  assert.deepEqual({ district: bravo2.district, slot: bravo2.slot, x: bravo2.x, y: bravo2.y }, { district: beta1.district, slot: beta1.slot, x: beta1.x, y: beta1.y });

  // Merged component appears as a lot naming the component it merged into
  const gammaLot = l2.lots.find(lot => lot.id === gamma1.id);
  assert.ok(gammaLot, '@s/gamma appears as a lot');
  assert.equal(gammaLot.former_name, '@s/gamma');
  assert.equal(gammaLot.merged_into_name, '@s/core');
  assert.deepEqual({ district: gammaLot.district, slot: gammaLot.slot, x: gammaLot.x, y: gammaLot.y }, { district: gamma1.district, slot: gamma1.slot, x: gamma1.x, y: gamma1.y });

  // Removed component appears as a lot with former name and exact slot
  const deltaLot = l2.lots.find(lot => lot.id === delta1.id);
  assert.ok(deltaLot, '@s/delta appears as a lot');
  assert.equal(deltaLot.former_name, '@s/delta');
  assert.equal(deltaLot.merged_into_name, null);
  assert.deepEqual({ district: deltaLot.district, slot: deltaLot.slot, x: deltaLot.x, y: deltaLot.y }, { district: delta1.district, slot: delta1.slot, x: delta1.x, y: delta1.y });

  // Advance 9 more revisions (total 10 revisions as a lot: revisions 2..11), adding a new package each time
  for (let i = 1; i <= LOT_TTL_REVISIONS - 1; i++) {
    write(`packages/extra${i}/package.json`, manifest(`@s/extra${i}`));
    write(`packages/extra${i}/src/index.ts`, makeModule(`extra ${i}`));
    const layout = await runStep(commit(`add extra${i}`));
    const stillLot = layout.lots.find(lot => lot.id === delta1.id);
    assert.ok(stillLot, `@s/delta must remain a lot on lot revision ${i + 1} of ${LOT_TTL_REVISIONS}`);
    assert.equal(stillLot.former_name, '@s/delta');
    // Slot must NOT be reused by any active placement
    assert.ok(
      !layout.placements.some(p => p.district === delta1.district && p.slot === delta1.slot),
      `slot ${delta1.slot} of @s/delta must not be reused on lot revision ${i + 1}`,
    );
  }

  // Revision 12 (11th revision since removal): lot expires and slot is freed
  write('packages/extra10/package.json', manifest('@s/extra10'));
  write('packages/extra10/src/index.ts', makeModule('extra 10'));
  const l12 = await runStep(commit('add extra10 -> lot expires'));
  assert.ok(!l12.lots.some(lot => lot.id === delta1.id), '@s/delta lot expires after 10 revisions');

  // Remove a component, then run tidy: tidy clears vacant lots and compacts slots cleanly from 0..N-1
  rmSync(join(repo.root, 'packages/extra1'), { recursive: true, force: true });
  const beforeTidy = await runStep(commit('remove extra1'));
  assert.ok(beforeTidy.lots.some(lot => lot.former_name === '@s/extra1'));
  const afterTidy = layoutArchitecture(prevDoc!, anchors, { seed: 'shrink-fixture', tidy: true });
  assert.deepEqual(afterTidy.lots, [], 'tidy clears vacant lots');
  const pkgSlots = afterTidy.placements.filter(p => p.district === 'packages').map(p => p.slot).sort((a, b) => a - b);
  assert.deepEqual(pkgSlots, Array.from({ length: pkgSlots.length }, (_, i) => i), 'tidy compacts slots to 0..N-1');
});

test('integration:architecture-layout-stability — Mainworks and workspace layouts complete under 200 ms, are deterministic, and decorative roads/rail/river come only from seed with legend saying so', async () => {
  // 1. Mainworks document
  const mainworksDoc = await extractArchitecture({ repo: root, revision: mainworksRevision });
  const t0 = performance.now();
  const mainworksLayout1 = layoutArchitecture(mainworksDoc, null, { seed: 'mainworks' });
  const mainworksMs = performance.now() - t0;
  assert.ok(mainworksMs < 200, `Mainworks layout took ${mainworksMs.toFixed(1)} ms (limit 200 ms)`);

  // Determinism
  const mainworksLayout2 = layoutArchitecture(mainworksDoc, null, { seed: 'mainworks' });
  assert.deepEqual(mainworksLayout1, mainworksLayout2, 'Mainworks layout is deterministic for the same inputs');

  // 2. Workspace fixture
  const manifest = (value: object) => `${JSON.stringify(value, null, 2)}\n`;
  const wsRepo = await gitRepo({
    label: 'layout-workspace-perf',
    files: {
      'package.json': manifest({ name: 'huck', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
      'packages/db/package.json': manifest({ name: '@huck/db', dependencies: { pg: '^8' } }),
      'packages/db/src/index.ts': "import { Pool } from 'pg';\nexport const pool = new Pool();\n",
      'packages/ui/package.json': manifest({ name: '@huck/ui', dependencies: { '@huck/db': 'workspace:*', react: '^19' } }),
      'packages/ui/src/button.tsx': "import { useState } from 'react';\nimport { pool } from '@huck/db';\nexport const Button = () => [useState(0), pool];\n",
      'apps/api/package.json': manifest({ name: '@huck/api', dependencies: { '@huck/db': 'workspace:^' } }),
      'apps/api/src/server.ts': "import { pool } from '@huck/db';\nexport const run = () => pool;\n",
      'apps/web/package.json': manifest({ name: '@huck/web', dependencies: { '@huck/ui': 'workspace:*' } }),
      'apps/web/src/client.ts': "import { Button } from '@huck/ui';\nexport const App = () => Button();\n",
    },
  });
  const wsDoc = await extractArchitecture({ repo: wsRepo.root, revision: wsRepo.head });
  const t1 = performance.now();
  const wsLayout1 = layoutArchitecture(wsDoc, null, { seed: 'huck-workspace' });
  const wsMs = performance.now() - t1;
  assert.ok(wsMs < 200, `workspace layout took ${wsMs.toFixed(1)} ms (limit 200 ms)`);
  assert.deepEqual(wsLayout1, layoutArchitecture(wsDoc, null, { seed: 'huck-workspace' }), 'workspace layout is deterministic');

  // 3. Decorative roads, rail and river are generated solely from repository seed and never from edges
  const noEdgesDoc: ArchitectureDocument = { ...mainworksDoc, edges: [] };
  const reversedEdgesDoc: ArchitectureDocument = {
    ...mainworksDoc,
    edges: mainworksDoc.edges.map(e => ({ ...e, from: e.to, to: e.from })),
  };
  const layoutNoEdges = layoutArchitecture(noEdgesDoc, null, { seed: 'mainworks' });
  const layoutReversedEdges = layoutArchitecture(reversedEdgesDoc, null, { seed: 'mainworks' });
  const layoutOtherSeed = layoutArchitecture(mainworksDoc, null, { seed: 'other-repository' });

  assert.ok(mainworksLayout1.decorations.roads.length > 0, 'generates decorative roads');
  assert.ok(mainworksLayout1.decorations.rail.points.length >= 2, 'generates decorative rail');
  assert.ok(mainworksLayout1.decorations.river.points.length >= 2, 'generates decorative river');
  assert.deepEqual(layoutNoEdges.decorations, mainworksLayout1.decorations, 'decorations are unaffected by removing all edges');
  assert.deepEqual(layoutReversedEdges.decorations, mainworksLayout1.decorations, 'decorations are unaffected by reversing all edges');
  assert.notDeepEqual(layoutOtherSeed.decorations, mainworksLayout1.decorations, 'decorations change with the repository seed');

  // 4. Rendered legend data says decorative roads, rail and river are from seed and never from edges
  for (const kind of ['road', 'rail', 'river'] as const) {
    const entry = mainworksLayout1.legend.find(item => item.kind === kind);
    assert.ok(entry, `legend includes ${kind}`);
    assert.equal(entry.decorative, true, `legend marks ${kind} as decorative`);
    assert.match(entry.description, /seed/i, `legend ${kind} mentions repository seed`);
    assert.match(entry.description, /not.*edge|never.*edge/i, `legend ${kind} states it is not from edges`);
  }
  assert.match(mainworksLayout1.decorations_note, /seed/i);
  assert.match(mainworksLayout1.decorations_note, /never.*edge|not.*edge/i);

  // 5. Empty document (0 components, 0 edges) lays out cleanly as workshop with seed decorations
  const emptyDoc: ArchitectureDocument = {
    schema: 'mainworks.architecture/1',
    revision: '0000000000000000000000000000000000000000',
    previous_revision: null,
    components: [],
    edges: [],
    retired: [],
    unknown: [],
    warnings: [],
    stats: { blobs: 0, blobs_read: 0, blobs_cached: 0 },
  };
  const emptyLayout = layoutArchitecture(emptyDoc, null, { seed: 'mainworks' });
  assert.equal(emptyLayout.campus.style, 'workshop');
  assert.deepEqual(emptyLayout.placements, []);
  assert.deepEqual(emptyLayout.lots, []);
  assert.deepEqual(emptyLayout.decorations, mainworksLayout1.decorations, 'empty document still gets identical seed decorations');
});
