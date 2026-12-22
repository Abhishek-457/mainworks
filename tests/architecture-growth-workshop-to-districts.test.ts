import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slotPosition, type ArchitectureLayout } from '../src/architecture/layout.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4977: `mainworks architecture layout` run through the real launcher across 7 growing revisions
// from workshop to courtyard, campus and districts, persisting anchors on disk.
const cli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const run = promisify(execFile);
const env = { ...process.env, MAINWORKS_URL: 'http://127.0.0.1:9' };

const makeModule = (label: string, lines = 5, imports: string[] = []) => [
  ...imports,
  ...Array.from({ length: lines }, (_, index) => `export const ${label.replace(/\W/g, '_')}_${index} = '${label} ${index}';`),
  '',
].join('\n');

test('e2e:architecture-growth-workshop-to-districts — seven revisions through mainworks CLI keep placements stable, place new components nearest their strongest neighbour, transition campus style at thresholds, and explain size classes', async () => {
  const repo = await gitRepo({
    label: 'e2e-growth-fixture',
    files: {
      'package.json': `${JSON.stringify({ name: 'growth-app' })}\n`,
      'src/core/a.ts': makeModule('core a', 4),
      'src/core/b.ts': makeModule('core b', 4, ["import { core_a_0 } from './a.js'; void core_a_0;"]),
      'src/cli/main.ts': makeModule('cli main', 4, ["import { core_b_0 } from '../core/b.js'; void core_b_0;"]),
    },
  });
  const write = (path: string, text: string) => { mkdirSync(dirname(join(repo.root, path)), { recursive: true }); writeFileSync(join(repo.root, path), text); };
  const commit = (msg: string) => { repo.git('add', '-A'); repo.git('commit', '-qm', msg); return repo.git('rev-parse', 'HEAD'); };

  const outDir = await temporaryDirectory('e2e-growth-out');
  const anchorsFile = join(outDir, 'anchors.json');
  let prevDocFile: string | null = null;
  const layouts: ArchitectureLayout[] = [];

  const runRevision = async (index: number, rev: string, tidy = false) => {
    const docFile = join(outDir, `doc-${index}.json`);
    const layoutFile = join(outDir, `layout-${index}${tidy ? '-tidy' : ''}.json`);
    const extractArgs = [cli, 'architecture', '--repo', repo.root, '--rev', rev, '--out', docFile];
    if (prevDocFile) extractArgs.push('--previous', prevDocFile);
    await run(process.execPath, extractArgs, { encoding: 'utf8', env });
    const layoutArgs = [cli, 'architecture', 'layout', '--doc', docFile, '--anchors', anchorsFile, '--seed', 'growth-app', '--out', layoutFile];
    if (tidy) layoutArgs.push('--tidy');
    await run(process.execPath, layoutArgs, { encoding: 'utf8', env });
    prevDocFile = docFile;
    const layout = JSON.parse(readFileSync(layoutFile, 'utf8')) as ArchitectureLayout;
    if (!tidy) layouts.push(layout);
    return layout;
  };

  // Rev 1: 2 internal -> workshop
  const l1 = await runRevision(1, repo.head);
  assert.equal(l1.campus.style, 'workshop');

  // Rev 2: 4 internal -> courtyard
  write('src/store/db.ts', makeModule('store db', 6, ["import { core_a_0 } from '../core/a.js'; void core_a_0;"]));
  write('src/store/tx.ts', makeModule('store tx', 6, ["import { core_b_0 } from '../core/b.js'; void core_b_0;"]));
  write('src/store/q.ts', makeModule('store q', 6));
  write('src/api/routes.ts', makeModule('api routes', 6, ["import { store_db_0 } from '../store/db.js'; void store_db_0;"]));
  const l2 = await runRevision(2, commit('rev 2'));
  assert.equal(l2.campus.style, 'courtyard');

  // Rev 3: 6 internal -> courtyard; src/auth strongest neighbour is src/api
  write('src/auth/login.ts', makeModule('auth login', 5, ["import { api_routes_0 } from '../api/routes.js'; void api_routes_0;"]));
  write('web/ui/app.tsx', makeModule('web ui', 5, ["import { api_routes_0 } from '../../src/api/routes.js'; void api_routes_0;"]));
  const l3 = await runRevision(3, commit('rev 3'));
  assert.equal(l3.campus.style, 'courtyard');

  const apiPos = l2.placements.find(p => p.name === 'src/api')!;
  const authPos = l3.placements.find(p => p.name === 'src/auth')!;
  const srcDistrict = l2.districts.find(d => d.id === 'src')!;
  const usedInSrc = new Set(l2.placements.filter(p => p.district === 'src').map(p => p.slot));
  const freeSlots = Array.from({ length: Math.max(8, (usedInSrc.size + 1) * 2) }, (_, s) => s).filter(s => !usedInSrc.has(s));
  const minDist = Math.min(...freeSlots.map(s => { const p = slotPosition(srcDistrict.x, srcDistrict.y, s); return Math.hypot(p.x - apiPos.x, p.y - apiPos.y); }));
  assert.ok(Math.hypot(authPos.x - apiPos.x, authPos.y - apiPos.y) <= minDist + 1e-6);

  // Rev 4: 8 internal -> campus
  write('src/jobs/queue.ts', makeModule('jobs queue', 5, ["import { store_db_0 } from '../store/db.js'; void store_db_0;"]));
  write('src/mail/send.ts', makeModule('mail send', 5));
  const l4 = await runRevision(4, commit('rev 4'));
  assert.equal(l4.campus.style, 'campus');

  // Rev 5: 11 internal -> campus, src/core grows to hall (8 modules)
  for (let i = 0; i < 6; i++) write(`src/core/m${i}.ts`, makeModule(`core m${i}`, 6));
  write('web/pages/home.tsx', makeModule('web home', 5));
  write('web/hooks/auth.ts', makeModule('web hooks', 5));
  write('ops/metrics/prom.ts', makeModule('ops prom', 5));
  const l5 = await runRevision(5, commit('rev 5'));
  assert.equal(l5.campus.style, 'campus');

  // Rev 6: 15 internal -> districts
  write('ops/logs/sink.ts', makeModule('ops logs', 5));
  write('ops/alerts/pager.ts', makeModule('ops alerts', 5));
  write('lib/format/date.ts', makeModule('lib date', 5));
  write('lib/crypto/hash.ts', makeModule('lib hash', 5));
  const l6 = await runRevision(6, commit('rev 6'));
  assert.equal(l6.campus.style, 'districts');

  // Rev 7: 16 internal -> districts, src/core grows to tower (20 modules)
  for (let i = 6; i < 18; i++) write(`src/core/m${i}.ts`, makeModule(`core m${i}`, 6));
  write('lib/net/http.ts', makeModule('lib http', 5));
  const l7 = await runRevision(7, commit('rev 7'));
  assert.equal(l7.campus.style, 'districts');

  // Every component present in two consecutive revisions kept its exact placement
  assert.equal(layouts.length, 7);
  for (let i = 1; i < layouts.length; i++) {
    const prev = new Map(layouts[i - 1]!.placements.map(p => [p.id, p]));
    for (const curr of layouts[i]!.placements) {
      const before = prev.get(curr.id);
      if (!before) continue;
      assert.deepEqual(
        { district: curr.district, slot: curr.slot, x: curr.x, y: curr.y },
        { district: before.district, slot: before.slot, x: before.x, y: before.y },
      );
    }
  }

  // Panel data names counts behind each size class
  const corePanel = l7.panels.find(p => p.name === 'src/core')!;
  assert.equal(corePanel.size_class, 'tower');
  assert.equal(corePanel.counts.modules, 20);
  assert.ok(corePanel.size_summary.includes('20'));

  // --tidy compacts placements cleanly through the CLI
  const l7Tidy = await runRevision(7, repo.git('rev-parse', 'HEAD'), true);
  assert.equal(l7Tidy.tidied, true);
  const srcSlots = l7Tidy.placements.filter(p => p.district === 'src').map(p => p.slot).sort((a, b) => a - b);
  assert.deepEqual(srcSlots, Array.from({ length: srcSlots.length }, (_, i) => i));

  // Malformed anchors file fails clearly naming the file
  const brokenAnchors = join(outDir, 'broken-anchors.json');
  writeFileSync(brokenAnchors, '{ not valid json');
  await assert.rejects(
    run(process.execPath, [cli, 'architecture', 'layout', '--doc', join(outDir, 'doc-7.json'), '--anchors', brokenAnchors], { encoding: 'utf8', env }),
    /broken-anchors\.json/,
  );
});
