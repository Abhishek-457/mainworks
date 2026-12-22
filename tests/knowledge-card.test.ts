import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultGit, extractArchitecture, type ArchitectureDocument, type Git } from '../src/architecture/extract.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import { architectureStep, type ArchitectureEffects, type GraphPost } from '../src/daemon/architecture-step.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const gitOut = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
const mainRevision = (() => {
  try { return gitOut('rev-parse', '--verify', '-q', 'origin/main^{commit}').trim(); }
  catch { return gitOut('rev-parse', 'HEAD').trim(); }
})();

const sha256Hex = /^[0-9a-f]{64}$/;

test('unit:knowledge-card-mainworks — AC-1: knowledgeAt for origin/main lists src/merge-writer exported functions in executor.ts and >=5 recent GY-N merged items touching src/merge-writer/', async () => {
  const cacheDir = await temporaryDirectory('knowledge-card-mainworks');
  const doc = await extractArchitecture({ repo: root, revision: mainRevision, cacheDir });
  const knowledge = knowledgeAt(doc, [], []);
  const mergeWriter = knowledge.components.find(component => component.name === 'src/merge-writer');
  assert.ok(mergeWriter, 'src/merge-writer is in the knowledge base');
  assert.equal(mergeWriter.district, 'src', 'src/merge-writer stands in the src district');
  assert.match(mergeWriter.fingerprint, sha256Hex, 'src/merge-writer has a sha256 fingerprint');

  const executor = mergeWriter.keyFiles.find(file => file.path === 'src/merge-writer/executor.ts');
  assert.ok(executor, `src/merge-writer/executor.ts is a key file; got: ${mergeWriter.keyFiles.map(f => f.path).join(', ')}`);
  assert.ok(executor.inDegree > 0, 'executor.ts has cross-component importers');
  for (const fn of ['mergeCandidateObsolete', 'trialFailureReason', 'requiredProofFailure', 'featureCaseFailure', 'proofTestFiles', 'runMergeTrial', 'mergeOne', 'reconcileIntents']) {
    assert.ok(executor.exports.includes(fn), `executor.ts exports ${fn}`);
  }
  assert.equal(executor.exports.includes('proofsOf'), false, 'non-exported helper proofsOf is not listed as an export');

  assert.ok(mergeWriter.recent.length >= 5, `expected >= 5 recent GY-N merged items for src/merge-writer, got ${mergeWriter.recent.length}`);
  assert.ok(mergeWriter.recent.length <= 10, `expected <= 10 recent items, got ${mergeWriter.recent.length}`);
  for (const item of mergeWriter.recent) {
    assert.match(item.key, /^GY-\d+$/, `recent item key ${item.key} is a GY-N item`);
    assert.ok(item.title.length > 0, `recent item ${item.key} has a title`);
    assert.match(item.sha, /^[0-9a-f]{40}$/, `recent item ${item.key} has a commit sha`);
    assert.ok(!Number.isNaN(Date.parse(item.at)), `recent item ${item.key} has an ISO timestamp`);
    const subject = gitOut('show', '-s', '--format=%s', item.sha).trim();
    assert.equal(subject, `Merge ${item.key}: ${item.title}`, `subject matches Merge ${item.key}: title`);
    const touched = gitOut('diff-tree', '--no-commit-id', '--name-only', '-r', `${item.sha}^1`, item.sha).split('\n').filter(Boolean);
    assert.ok(touched.some(path => path.startsWith('src/merge-writer/')), `commit ${item.sha} (${item.key}) touches src/merge-writer/`);
  }

  const react = knowledge.components.find(component => component.kind === 'external' && component.name === 'react');
  assert.ok(react, 'external package react is in the knowledge base');
  assert.equal(react.district, 'external');
  assert.deepEqual(react.keyFiles, []);
  assert.deepEqual(react.recent, []);
  assert.match(react.fingerprint, sha256Hex);
});

test('unit:knowledge-fingerprint-shape — AC-2: editing only a function body keeps the fingerprint; adding an export or a cross-component import changes it', async () => {
  const repo = await gitRepo({
    label: 'knowledge-fingerprint-shape',
    files: {
      'package.json': JSON.stringify({ name: 'shape-app' }),
      'src/alpha/core.ts': [
        "import { helper } from '../beta/helper.js';",
        'export function compute(x: number): number {',
        '  return helper(x) + 1;',
        '}',
        'export function routeSetup(app: any) {',
        "  app.get('/health', () => 'ok');",
        '}',
      ].join('\n') + '\n',
      'src/beta/helper.ts': 'export function helper(n: number): number { return n * 2; }\n',
      'src/gamma/util.ts': 'export function format(n: number): string { return String(n); }\n',
    },
  });
  const cacheDir = await temporaryDirectory('knowledge-fingerprint-cache');
  const posts: GraphPost[] = [];
  const effects: ArchitectureEffects = {
    repo: repo.root,
    ref: 'refs/heads/main',
    repository: 'acme/shape-app',
    cacheDir,
    postGraph: async body => { posts.push(structuredClone(body)); },
    postOverlays: async () => {},
  };
  const stepAndRead = async () => {
    const config = loopConfig();
    const state = loopState(config);
    await architectureStep({ config, state, effects: loopEffects({ architecture: effects }), snapshot: { work: [], now: new Date().toISOString() }, clock: Date.now() } as any);
    const last = posts[posts.length - 1]!;
    assert.ok('document' in last, 'loop pass posted a document');
    return knowledgeAt(last.document as ArchitectureDocument, [], []);
  };

  /** Makes a real first-parent merge commit `Merge KEY: title` on main. */
  const mergeChange = (key: string, title: string, files: Record<string, string>) => {
    repo.git('checkout', '-b', `branch-${key.toLowerCase()}`);
    for (const [path, content] of Object.entries(files)) writeFileSync(join(repo.root, path), content);
    repo.git('add', '-A');
    repo.git('commit', '-qm', `${key}: ${title}`);
    repo.git('checkout', 'main');
    repo.git('merge', '--no-ff', `branch-${key.toLowerCase()}`, '-m', `Merge ${key}: ${title}`);
  };

  const k0 = await stepAndRead();
  const alpha0 = k0.components.find(c => c.name === 'src/alpha')!;
  const beta0 = k0.components.find(c => c.name === 'src/beta')!;
  const gamma0 = k0.components.find(c => c.name === 'src/gamma')!;
  assert.match(alpha0.fingerprint, sha256Hex);
  assert.equal(alpha0.district, 'src');
  assert.deepEqual(alpha0.keyFiles[0]?.exports, ['compute', 'routeSetup']);

  // 1. Edit only a function body (including adding lines that shift later line numbers): fingerprint stays identical.
  mergeChange('GY-100', 'tweak compute body', {
    'src/alpha/core.ts': [
      "import { helper } from '../beta/helper.js';",
      'export function compute(x: number): number {',
      '  const doubled = helper(x);',
      '  const adjusted = doubled + 42;',
      '  return adjusted;',
      '}',
      'export function routeSetup(app: any) {',
      "  app.get('/health', () => 'ok');",
      '}',
    ].join('\n') + '\n',
  });
  const k1 = await stepAndRead();
  const alpha1 = k1.components.find(c => c.name === 'src/alpha')!;
  const beta1 = k1.components.find(c => c.name === 'src/beta')!;
  assert.equal(alpha1.fingerprint, alpha0.fingerprint, 'body-only edit keeps fingerprint even when line numbers shift');
  assert.equal(beta1.fingerprint, beta0.fingerprint);
  assert.deepEqual(alpha1.recent.map(r => r.key), ['GY-100'], 'recent lists the merged item touching src/alpha');
  assert.deepEqual(beta1.recent, [], 'untouched component does not receive GY-100');

  // 2. Add an export: fingerprint changes.
  mergeChange('GY-101', 'add export', {
    'src/alpha/core.ts': [
      "import { helper } from '../beta/helper.js';",
      'export function compute(x: number): number {',
      '  return helper(x) + 42;',
      '}',
      'export function extra(x: number): number { return x - 1; }',
      'export function routeSetup(app: any) {',
      "  app.get('/health', () => 'ok');",
      '}',
    ].join('\n') + '\n',
  });
  const k2 = await stepAndRead();
  const alpha2 = k2.components.find(c => c.name === 'src/alpha')!;
  assert.notEqual(alpha2.fingerprint, alpha0.fingerprint, 'adding an export changes fingerprint');
  assert.ok(alpha2.keyFiles[0]?.exports.includes('extra'), 'new export appears in keyFiles');
  assert.deepEqual(alpha2.recent.map(r => r.key), ['GY-101', 'GY-100']);

  // 3. Inverse action: remove the export -> fingerprint returns to original.
  mergeChange('GY-102', 'remove added export', {
    'src/alpha/core.ts': [
      "import { helper } from '../beta/helper.js';",
      'export function compute(x: number): number {',
      '  return helper(x) + 1;',
      '}',
      'export function routeSetup(app: any) {',
      "  app.get('/health', () => 'ok');",
      '}',
    ].join('\n') + '\n',
  });
  const k3 = await stepAndRead();
  const alpha3 = k3.components.find(c => c.name === 'src/alpha')!;
  assert.equal(alpha3.fingerprint, alpha0.fingerprint, 'removing the added export restores the original fingerprint');

  // 4. Add a cross-component import (alpha -> gamma): fingerprint changes.
  mergeChange('GY-103', 'import gamma from alpha', {
    'src/alpha/core.ts': [
      "import { helper } from '../beta/helper.js';",
      "import { format } from '../gamma/util.js';",
      'export function compute(x: number): number {',
      '  void format(x);',
      '  return helper(x) + 1;',
      '}',
      'export function routeSetup(app: any) {',
      "  app.get('/health', () => 'ok');",
      '}',
    ].join('\n') + '\n',
  });
  const k4 = await stepAndRead();
  const alpha4 = k4.components.find(c => c.name === 'src/alpha')!;
  const gamma4 = k4.components.find(c => c.name === 'src/gamma')!;
  assert.notEqual(alpha4.fingerprint, alpha0.fingerprint, 'adding a cross-component import changes fingerprint');
  assert.equal(gamma4.fingerprint, gamma0.fingerprint, 'target component public shape did not change');
  assert.equal(gamma4.keyFiles.find(f => f.path === 'src/gamma/util.ts')?.inDegree, 1, 'cross-component import raises target inDegree');
});

test('unit:knowledge-blob-cache — AC-3: a second extraction of the same revision reads no blob', async () => {
  const repo = await gitRepo({
    label: 'knowledge-blob-cache',
    files: {
      'package.json': JSON.stringify({ name: 'cache-app' }),
      'src/one/a.ts': "import { b } from '../two/b.js';\nexport function a() { return b(); }\n",
      'src/two/b.ts': 'export function b() { return 1; }\n',
    },
  });
  const cacheDir = await temporaryDirectory('knowledge-blob-cache-dir');
  let catFileCalls = 0;
  const inner = defaultGit(repo.root);
  const countingGit: Git = (args, input) => {
    if (args[0] === 'cat-file') catFileCalls++;
    return inner(args, input);
  };

  const first = await extractArchitecture({ repo: repo.root, revision: repo.head, cacheDir, git: countingGit });
  assert.ok(first.stats.blobs_read > 0, 'first extraction reads blobs');
  assert.equal(catFileCalls, 1, 'first extraction runs one cat-file batch');

  catFileCalls = 0;
  const second = await extractArchitecture({ repo: repo.root, revision: repo.head, cacheDir, git: countingGit });
  assert.equal(second.stats.blobs_read, 0, 'second extraction reads no blob');
  assert.equal(second.stats.blobs_cached, second.stats.blobs, 'all blobs come from cache');
  assert.equal(catFileCalls, 0, 'second extraction makes zero git cat-file calls');
  assert.deepEqual(
    knowledgeAt(second, [], []).components.map(c => ({ id: c.id, district: c.district, keyFiles: c.keyFiles, fingerprint: c.fingerprint, recent: c.recent })),
    knowledgeAt(first, [], []).components.map(c => ({ id: c.id, district: c.district, keyFiles: c.keyFiles, fingerprint: c.fingerprint, recent: c.recent })),
    'cached extraction produces identical KB fields',
  );

  // Editing one file reads only that one changed blob.
  writeFileSync(join(repo.root, 'src/two/b.ts'), 'export function b() { return 2; }\nexport function c() { return 3; }\n');
  repo.git('commit', '-qam', 'add export c');
  const nextHead = repo.git('rev-parse', 'HEAD');
  catFileCalls = 0;
  const third = await extractArchitecture({ repo: repo.root, revision: nextHead, previous: second, cacheDir, git: countingGit });
  assert.equal(third.stats.blobs_read, 1, 'incremental extraction reads only the one changed blob');
  assert.equal(catFileCalls, 1);
  const two = knowledgeAt(third, [], []).components.find(c => c.name === 'src/two')!;
  assert.deepEqual(two.keyFiles[0]?.exports, ['b', 'c']);
});

test('e2e:knowledge-and-guides — Planner and Lead size work by independently useful outcomes (GY-5838)', async () => {
  const { guideText } = await import('../src/guide.js');
  const { masterGuide } = await import('../src/master/guide.js');
  const { plannerPrompt } = await import('../src/daemon/planner.js');
  for (const text of [masterGuide, guideText('lead'), plannerPrompt({ brief: null, flow6h: null, openTitles: [] })]) {
    assert.match(text, /one independently useful outcome per item/i);
    assert.match(text, /keep .*implementation.*integration.*documentation.*proof.*together/i);
    assert.match(text, /separate independent outcomes/i);
  }
});
