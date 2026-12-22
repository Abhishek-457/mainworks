import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { extractArchitecture, type ArchitectureDocument } from '../src/architecture/extract.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4973: component identity across successive revisions: a directory rename, a package rename with a
// new manifest name and a merge of two packages keep their ids; an unrelated new directory gets a new one.
const module = (name: string, lines = 6) => Array.from({ length: lines }, (_, index) => `export const ${name.replace(/\W/g, '_')}_${index} = '${name} value ${index}';`).join('\n') + '\n';
const manifest = (name: string) => `${JSON.stringify({ name, version: '1.0.0' })}\n`;

const byName = (doc: ArchitectureDocument, name: string) => {
  const found = doc.components.find(entry => entry.name === name);
  assert.ok(found, `component ${name} is in the document at ${doc.revision}`);
  return found;
};

test('integration:architecture-identity-rename-merge — renames and merges keep component ids, a new directory gets a new one, and a second extraction re-reads no blob', async () => {
  const repo = await gitRepo({ label: 'architecture-identity', files: {
    'package.json': `${JSON.stringify({ name: 'fixture', private: true, workspaces: ['packages/*'] })}\n`,
    'lib/index.ts': "export * from './helpers/one.js';\n",
    'lib/helpers/one.ts': module('helpers one'),
    'lib/helpers/two.ts': module('helpers two'),
    'lib/helpers/three.ts': module('helpers three'),
    'packages/alpha/package.json': manifest('@f/alpha'),
    ...Object.fromEntries(['a1', 'a2', 'a3', 'a4'].map(name => [`packages/alpha/src/${name}.ts`, module(`alpha ${name}`)])),
    'packages/beta/package.json': manifest('@f/beta'),
    'packages/beta/src/b1.ts': module('beta b1'),
    'packages/beta/src/b2.ts': module('beta b2'),
    'packages/gamma/package.json': manifest('@f/gamma'),
    'packages/gamma/src/g1.ts': module('gamma g1'),
    'packages/gamma/src/g2.ts': module('gamma g2'),
  } });
  const write = (path: string, text: string) => { mkdirSync(dirname(join(repo.root, path)), { recursive: true }); writeFileSync(join(repo.root, path), text); };
  const first = await extractArchitecture({ repo: repo.root, revision: repo.head });
  const helpers = byName(first, 'lib/helpers'), alpha = byName(first, '@f/alpha'), beta = byName(first, '@f/beta'), gamma = byName(first, '@f/gamma');
  assert.equal(new Set(first.components.map(entry => entry.id)).size, first.components.length, 'ids are unique');

  // Revision 2: lib/helpers → lib/support, packages/beta (@f/beta) → packages/bravo (@f/bravo), and a new lib/reports.
  repo.git('mv', 'lib/helpers', 'lib/support');
  repo.git('mv', 'packages/beta', 'packages/bravo');
  write('packages/bravo/package.json', manifest('@f/bravo'));
  write('lib/index.ts', "export * from './support/one.js';\n");
  write('lib/reports/daily.ts', module('reports daily'));
  write('lib/reports/weekly.ts', module('reports weekly'));
  repo.git('add', '-A'); repo.git('commit', '-qm', 'rename and add');
  const second = await extractArchitecture({ repo: repo.root, revision: repo.git('rev-parse', 'HEAD'), previous: first });
  assert.equal(second.previous_revision, first.revision);
  assert.equal(byName(second, 'lib/support').id, helpers.id, 'a directory rename keeps the id');
  assert.equal(byName(second, '@f/bravo').id, beta.id, 'a package rename with a new manifest name keeps the id');
  assert.equal(byName(second, '@f/alpha').id, alpha.id, 'an unchanged package keeps its id by manifest name');
  assert.equal(byName(second, 'lib (root modules)').id, byName(first, 'lib (root modules)').id, 'an unchanged directory keeps its id by path');
  const reports = byName(second, 'lib/reports');
  assert.ok(!first.components.some(entry => entry.id === reports.id), 'an unrelated new directory gets a new id');
  assert.deepEqual(second.retired, []);

  // Revision 3: alpha (4 modules) and gamma (2 modules) merge into packages/core (@f/core).
  repo.git('mv', 'packages/alpha', 'packages/core');
  for (const name of ['g1', 'g2']) repo.git('mv', `packages/gamma/src/${name}.ts`, `packages/core/src/${name}.ts`);
  repo.git('rm', '-q', 'packages/gamma/package.json');
  write('packages/core/package.json', manifest('@f/core'));
  repo.git('add', '-A'); repo.git('commit', '-qm', 'merge alpha and gamma');
  const head = repo.git('rev-parse', 'HEAD');
  const third = await extractArchitecture({ repo: repo.root, revision: head, previous: second });
  const core = byName(third, '@f/core');
  assert.equal(core.id, alpha.id, 'the merged component inherits the largest contributor’s id');
  assert.deepEqual(core.modules.length, 6);
  assert.ok(!third.components.some(entry => entry.id === gamma.id));
  assert.deepEqual(third.retired, [{ id: gamma.id, name: '@f/gamma', merged_into: alpha.id }], 'the smaller contributor records merged_into');
  assert.equal(byName(third, 'lib/support').id, helpers.id);
  assert.equal(byName(third, 'lib/reports').id, reports.id);

  // A second extraction of the same revision reuses every cached blob fact and reads no blob.
  const cacheDir = await temporaryDirectory('architecture-cache');
  const calls: string[][] = [];
  const run = promisify(execFile);
  const git = async (args: string[], input?: string) => {
    calls.push(args);
    if (input === undefined) return (await run('git', ['-C', repo.root, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 })).stdout;
    return new Promise<string>((resolve, reject) => {
      const child = execFile('git', ['-C', repo.root, ...args], { encoding: 'latin1', maxBuffer: 1 << 26 }, (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin!.end(input);
    });
  };
  const cold = await extractArchitecture({ repo: repo.root, revision: head, previous: second, cacheDir, git });
  assert.ok(cold.stats.blobs_read > 0 && cold.stats.blobs_read === cold.stats.blobs);
  assert.ok(calls.some(args => args[0] === 'cat-file'), 'the cold extraction reads blobs');
  calls.length = 0;
  const warm = await extractArchitecture({ repo: repo.root, revision: head, previous: second, cacheDir, git });
  assert.deepEqual(warm.stats, { blobs: cold.stats.blobs, blobs_read: 0, blobs_cached: cold.stats.blobs });
  assert.deepEqual(calls.filter(args => args[0] === 'cat-file' || args[0] === 'show'), [], 'no blob is re-read');
  assert.deepEqual({ ...warm, stats: null }, { ...cold, stats: null }, 'the cached facts give the same document');
  assert.deepEqual({ ...cold, stats: null }, { ...third, stats: null });
});
