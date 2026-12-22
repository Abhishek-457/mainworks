import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOT_TTL_REVISIONS, type ArchitectureLayout } from '../src/architecture/layout.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4977: `mainworks architecture layout` run through the real launcher for shrink, merge, rename
// and 10-revision vacant lots.
const cli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const run = promisify(execFile);
const env = { ...process.env, MAINWORKS_URL: 'http://127.0.0.1:9' };

const makeModule = (label: string, lines = 5) =>
  `${Array.from({ length: lines }, (_, index) => `export const ${label.replace(/\W/g, '_')}_${index} = '${label} ${index}';`).join('\n')}\n`;
const manifest = (name: string) => `${JSON.stringify({ name, version: '1.0.0' })}\n`;

test('e2e:architecture-shrink-merge-rename — removed component stays a lot for 10 revisions without slot reuse, merged component names target, renamed component keeps placement', async () => {
  const repo = await gitRepo({
    label: 'e2e-shrink-merge-rename',
    files: {
      'package.json': `${JSON.stringify({ name: 'shrink-e2e', private: true, workspaces: ['packages/*'] })}\n`,
      'packages/alpha/package.json': manifest('@e/alpha'),
      ...Object.fromEntries(['a1', 'a2', 'a3', 'a4'].map(n => [`packages/alpha/src/${n}.ts`, makeModule(`alpha ${n}`)])),
      'packages/beta/package.json': manifest('@e/beta'),
      'packages/beta/src/b1.ts': makeModule('beta b1'),
      'packages/beta/src/b2.ts': makeModule('beta b2'),
      'packages/gamma/package.json': manifest('@e/gamma'),
      'packages/gamma/src/g1.ts': makeModule('gamma g1'),
      'packages/gamma/src/g2.ts': makeModule('gamma g2'),
      'packages/delta/package.json': manifest('@e/delta'),
      'packages/delta/src/d1.ts': makeModule('delta d1'),
      'packages/delta/src/d2.ts': makeModule('delta d2'),
    },
  });
  const write = (path: string, text: string) => { mkdirSync(dirname(join(repo.root, path)), { recursive: true }); writeFileSync(join(repo.root, path), text); };
  const commit = (msg: string) => { repo.git('add', '-A'); repo.git('commit', '-qm', msg); return repo.git('rev-parse', 'HEAD'); };

  const outDir = await temporaryDirectory('e2e-shrink-out');
  const anchorsFile = join(outDir, 'anchors.json');
  let prevDocFile: string | null = null;
  let seq = 0;

  const runRevision = async (rev: string) => {
    seq++;
    const docFile = join(outDir, `doc-${seq}.json`);
    const layoutFile = join(outDir, `layout-${seq}.json`);
    const extractArgs = [cli, 'architecture', '--repo', repo.root, '--rev', rev, '--out', docFile];
    if (prevDocFile) extractArgs.push('--previous', prevDocFile);
    await run(process.execPath, extractArgs, { encoding: 'utf8', env });
    await run(process.execPath, [cli, 'architecture', 'layout', '--doc', docFile, '--anchors', anchorsFile, '--seed', 'shrink-e2e', '--out', layoutFile], { encoding: 'utf8', env });
    prevDocFile = docFile;
    return JSON.parse(readFileSync(layoutFile, 'utf8')) as ArchitectureLayout;
  };

  // Rev 1: 4 packages -> courtyard
  const l1 = await runRevision(repo.head);
  assert.equal(l1.campus.style, 'courtyard');
  const beta1 = l1.placements.find(p => p.name === '@e/beta')!;
  const gamma1 = l1.placements.find(p => p.name === '@e/gamma')!;
  const delta1 = l1.placements.find(p => p.name === '@e/delta')!;

  // Rev 2: rename beta->bravo, merge gamma->alpha(core), remove delta -> 2 packages -> shrinks to workshop
  repo.git('mv', 'packages/beta', 'packages/bravo');
  write('packages/bravo/package.json', manifest('@e/bravo'));
  repo.git('mv', 'packages/alpha', 'packages/core');
  for (const n of ['g1', 'g2']) repo.git('mv', `packages/gamma/src/${n}.ts`, `packages/core/src/${n}.ts`);
  repo.git('rm', '-q', 'packages/gamma/package.json');
  write('packages/core/package.json', manifest('@e/core'));
  rmSync(join(repo.root, 'packages/delta'), { recursive: true, force: true });
  const l2 = await runRevision(commit('rename, merge, remove'));

  assert.equal(l2.campus.style, 'workshop', 'shrinking to 2 internal components steps campus style back to workshop');
  const bravo2 = l2.placements.find(p => p.name === '@e/bravo')!;
  assert.equal(bravo2.id, beta1.id);
  assert.deepEqual({ district: bravo2.district, slot: bravo2.slot, x: bravo2.x, y: bravo2.y }, { district: beta1.district, slot: beta1.slot, x: beta1.x, y: beta1.y });

  const gammaLot = l2.lots.find(l => l.id === gamma1.id)!;
  assert.ok(gammaLot);
  assert.equal(gammaLot.former_name, '@e/gamma');
  assert.equal(gammaLot.merged_into_name, '@e/core');

  const deltaLot = l2.lots.find(l => l.id === delta1.id)!;
  assert.ok(deltaLot);
  assert.equal(deltaLot.former_name, '@e/delta');
  assert.equal(deltaLot.merged_into_name, null);

  // Revisions 3..11 (lot revisions 2..10): delta remains a lot and its slot is never reused
  for (let i = 1; i <= LOT_TTL_REVISIONS - 1; i++) {
    write(`packages/new${i}/package.json`, manifest(`@e/new${i}`));
    write(`packages/new${i}/src/index.ts`, makeModule(`new ${i}`));
    const layout = await runRevision(commit(`add new${i}`));
    const lot = layout.lots.find(l => l.id === delta1.id);
    assert.ok(lot, `@e/delta stays a lot on lot revision ${i + 1}`);
    assert.equal(lot.former_name, '@e/delta');
    assert.ok(!layout.placements.some(p => p.district === delta1.district && p.slot === delta1.slot), `slot ${delta1.slot} not reused`);
  }

  // Revision 12 (11th revision): delta lot expires
  write('packages/new10/package.json', manifest('@e/new10'));
  write('packages/new10/src/index.ts', makeModule('new 10'));
  const l12 = await runRevision(commit('add new10 -> expire delta lot'));
  assert.ok(!l12.lots.some(l => l.id === delta1.id), '@e/delta expires after 10 revisions');
});
