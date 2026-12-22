import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractArchitecture, type ArchitectureDocument, type Evidence } from '../src/architecture/extract.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-4973: the architecture document of Mainworks itself, read from committed blobs at origin/main
// (this checkout's HEAD where no origin/main is fetched).
const root = fileURLToPath(new URL('..', import.meta.url));
const gitOut = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
const revision = (() => { try { return gitOut('rev-parse', '--verify', '-q', 'origin/main^{commit}').trim(); } catch { return gitOut('rev-parse', 'HEAD').trim(); } })();
const sourceFile = /\.[cm]?[jt]sx?$/;
const testFile = /\.(test|spec)\.[cm]?[jt]sx?$/;
const tracked = gitOut('ls-tree', '-r', '--name-only', revision).split('\n').filter(path => sourceFile.test(path) && !testFile.test(path));
const expected: Record<string, number> = Object.fromEntries(
  ['src/model', 'src/store', 'src/server', 'src/engine', 'src/daemon', 'src/merge-writer', 'src/master', 'src/cli', 'src/install', 'web/pages', 'web/components']
    .map(dir => [dir, tracked.filter(path => path.startsWith(`${dir}/`)).length]),
);
expected['src (root modules)'] = tracked.filter(path => /^src\/[^/]+$/.test(path)).length;

let mainworks: ArchitectureDocument;
const document = async () => mainworks ??= await extractArchitecture({ repo: root, revision });
const component = (doc: ArchitectureDocument, name: string) => {
  const found = doc.components.find(entry => entry.name === name);
  assert.ok(found, `component ${name} is in the document`);
  return found;
};
const edge = (doc: ArchitectureDocument, from: string, to: string) => doc.edges.find(entry => entry.kind === 'import' && entry.from === component(doc, from).id && entry.to === component(doc, to).id);

test('integration:architecture-extract-mainworks — Mainworks yields its components with module counts matching git ls-tree minus tests, each with a responsibility and the rule that produced it', async () => {
  const doc = await document();
  assert.equal(doc.revision, revision);
  for (const [name, modules] of Object.entries(expected)) {
    const found = component(doc, name);
    assert.ok(modules > 0, `${name} has modules at ${revision}`);
    assert.equal(found.size.modules, modules, `${name} counts ${modules} modules`);
    assert.equal(found.modules.length, modules);
    assert.equal(found.kind, 'module');
    assert.ok(found.rule, `${name} names the rule that made it a component`);
    assert.ok(found.responsibility.text.trim().length > 0, `${name} has a responsibility`);
    assert.ok(found.responsibility.rule, `${name} names the rule that produced its responsibility`);
    assert.ok(found.size.lines > 0);
  }
  assert.equal(component(doc, 'src (root modules)').rule, 'root-modules');
  assert.equal(component(doc, 'src/model').rule, 'source-directory');
  assert.ok(doc.components.every(entry => entry.modules.every(path => !testFile.test(path) && !path.startsWith('tests/'))), 'no test file is a module');
  assert.ok(doc.components.some(entry => entry.kind === 'external' && entry.name === 'react'), 'imported npm packages are external components');
  assert.deepEqual(doc.warnings, []);
});

test('integration:architecture-extract-mainworks — import edges daemon→merge-writer (src/daemon/cycle-merge-writer.ts:23) and web→model (web/components/home.tsx:1) carry file:line evidence', async () => {
  const doc = await document();
  const daemon = edge(doc, 'src/daemon', 'src/merge-writer');
  assert.ok(daemon, 'src/daemon imports src/merge-writer');
  assert.equal(daemon.confidence, 'observed');
  const source = gitOut('show', `${revision}:src/daemon/cycle-merge-writer.ts`).split('\n');
  const lines = source.flatMap((text, index) => /from '\.\.\/merge-writer\//.test(text) ? [index + 1] : []);
  assert.ok(lines.length > 0);
  for (const line of lines) {
    const evidence: Evidence | undefined = daemon.evidence.find(entry => entry.path === 'src/daemon/cycle-merge-writer.ts' && entry.line === line);
    assert.ok(evidence, `src/daemon/cycle-merge-writer.ts:${line} is evidence`);
    assert.equal(evidence.text, source[line - 1]!.trim());
  }
  const web = edge(doc, 'web/components', 'src/model');
  assert.ok(web, 'web/components imports src/model (through the src/model.ts barrel)');
  assert.ok(web.evidence.some(entry => entry.path === 'web/components/home.tsx' && entry.line === 1), 'web/components/home.tsx:1 is evidence');
});

test('integration:architecture-extract-mainworks — docs/reference.md documents the component kinds, size-signal exclusions, responsibility chain and the mainworks.json architecture block', async () => {
  const reference = readFileSync(new URL('../docs/reference.md', import.meta.url), 'utf8');
  const section = reference.split('\n## Architecture map\n')[1]?.split('\n## ')[0] ?? '';
  assert.ok(section, 'docs/reference.md has an Architecture map section');
  for (const kind of ['module', 'library', 'external']) assert.match(section, new RegExp(`\`${kind}\``), `kind ${kind} is documented`);
  for (const rule of ['override', 'manifest-description', 'readme', 'barrel-comment', 'module-comment', 'names']) assert.match(section, new RegExp(`\`${rule}\``), `responsibility rule ${rule} is documented`);
  for (const exclusion of ['.d.ts', 'generated', 'minified']) assert.ok(section.includes(exclusion), `size exclusion ${exclusion} is documented`);
  assert.match(section, /"architecture"/);
  const doc = await document();
  const rules = new Set(doc.components.map(entry => entry.responsibility.rule));
  for (const rule of rules) assert.match(section, new RegExp(`\`${rule}\``), `emitted responsibility rule ${rule} is documented`);
});

test('integration:architecture-extract-mainworks — the mainworks.json architecture block groups and describes components; a malformed one is a warning, never a failed extraction', async () => {
  const files = {
    'package.json': JSON.stringify({ name: 'app' }),
    'lib/core/a.ts': "export const a = 1;\n",
    'lib/core/b.ts': "import { a } from './a.js';\nexport const b = a;\n",
    'lib/extra/c.ts': "import { b } from '../core/b.js';\nexport const c = b;\n",
    'mainworks.json': JSON.stringify({ architecture: { components: [{ name: 'engine', paths: ['lib/core'], responsibility: 'Runs the core.' }, { name: 7 }, { name: 'lib/extra', kind: 'planet' }, { name: 'lib/extra', responsibility: 'Extras.' }] } }),
  };
  const repo = await gitRepo({ label: 'architecture-override', files });
  const doc = await extractArchitecture({ repo: repo.root, revision: repo.head });
  const engine = component(doc, 'engine');
  assert.deepEqual([engine.rule, engine.responsibility.text, engine.responsibility.rule, engine.modules], ['override', 'Runs the core.', 'override', ['lib/core/a.ts', 'lib/core/b.ts']]);
  assert.equal(component(doc, 'lib/extra').responsibility.text, 'Extras.');
  assert.equal(doc.warnings.length, 2, doc.warnings.join('\n'));
  assert.match(doc.warnings[0]!, /architecture\.components\[1\]/);
  assert.match(doc.warnings[1]!, /architecture\.components\[2\]/);

  for (const broken of ['{ "architecture": ', JSON.stringify({ architecture: [1] }), JSON.stringify({ architecture: { components: 'lib' } })]) {
    writeFileSync(join(repo.root, 'mainworks.json'), broken);
    repo.git('commit', '-qam', 'broken override');
    const head = repo.git('rev-parse', 'HEAD');
    const result = await extractArchitecture({ repo: repo.root, revision: head });
    assert.equal(result.warnings.length, 1, `${broken}: ${result.warnings.join('\n')}`);
    assert.match(result.warnings[0]!, /mainworks\.json/);
    assert.ok(component(result, 'lib/core') && component(result, 'lib/extra'), 'extraction still yields the directory components');
  }
});
