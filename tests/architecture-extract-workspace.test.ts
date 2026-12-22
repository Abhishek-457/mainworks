import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractArchitecture, type ArchitectureDocument } from '../src/architecture/extract.js';
import { gitRepo } from './helpers/git-repo.js';

// GY-4973: a pnpm workspace modelled on the Huck workspace: apps/* and packages/* with @scope names and
// workspace: dependencies, an API app that serves routes and a web app that calls them.
const manifest = (value: object) => `${JSON.stringify(value, null, 2)}\n`;
const files = {
  'package.json': manifest({ name: 'huck', private: true, devDependencies: { turbo: '^2' } }),
  'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - \"packages/*\"\n",
  'packages/db/package.json': manifest({ name: '@huck/db', description: 'Typed database access for every app.', dependencies: { pg: '^8' } }),
  'packages/db/src/index.ts': "import { Pool } from 'pg';\nexport const pool = new Pool();\nexport * from './jobs.js';\n",
  'packages/db/src/jobs.ts': "export const listJobs = async () => [];\n",
  'packages/db/src/jobs.test.ts': "import { listJobs } from './jobs.js';\nvoid listJobs;\n",
  'packages/ui/package.json': manifest({ name: '@huck/ui', dependencies: { '@huck/db': 'workspace:*', react: '^19' } }),
  'packages/ui/src/button.tsx': "import { useState } from 'react';\nimport type { listJobs } from '@huck/db';\nexport const Button = () => useState(0);\n",
  'apps/api/package.json': manifest({ name: '@huck/api', dependencies: { '@huck/db': 'workspace:^' } }),
  'apps/api/src/server.ts': [
    "import express from 'express';",
    "import { listJobs } from '@huck/db/src/jobs.js';",
    'const app = express();',
    "app.get('/api/health', (_req, res) => res.send('ok'));",
    "app.get('/api/jobs', async (_req, res) => res.json(await listJobs()));",
    "app.post('/api/jobs/:id/close', (_req, res) => res.end());",
    '',
  ].join('\n'),
  'apps/web/package.json': manifest({ name: '@huck/web', dependencies: { '@huck/ui': 'workspace:*' } }),
  'apps/web/src/client.ts': [
    "import { Button } from '@huck/ui';",
    'const API_BASE = import.meta.env.VITE_API_URL;',
    "export const health = () => fetch('/api/health');",
    'export const jobs = () => fetch(`${API_BASE}/api/jobs`);',
    'export const close = (id: string) => fetch(`/api/jobs/${id}/close`, { method: \'POST\' });',
    "export const again = () => fetch(process.env.API_URL + '/api/jobs');",
    'void Button;',
    '',
  ].join('\n'),
};

let workspace: ArchitectureDocument;
const document = async () => {
  if (workspace) return workspace;
  const repo = await gitRepo({ label: 'architecture-workspace', files });
  return workspace = await extractArchitecture({ repo: repo.root, revision: repo.head });
};
const byName = (doc: ArchitectureDocument, name: string) => {
  const found = doc.components.find(entry => entry.name === name);
  assert.ok(found, `component ${name} is in the document`);
  return found;
};
const edges = (doc: ArchitectureDocument, kind: string, from: string, to: string) => doc.edges.filter(entry => entry.kind === kind && entry.from === byName(doc, from).id && entry.to === byName(doc, to).id);

test('integration:architecture-extract-workspace — a pnpm workspace yields one library per package and import edges resolved by manifest name', async () => {
  const doc = await document();
  const libraries = doc.components.filter(entry => entry.kind === 'library');
  assert.deepEqual(libraries.map(entry => [entry.name, entry.manifest, entry.rule, entry.paths]).sort(), [
    ['@huck/api', '@huck/api', 'workspace-package', ['apps/api']],
    ['@huck/db', '@huck/db', 'workspace-package', ['packages/db']],
    ['@huck/ui', '@huck/ui', 'workspace-package', ['packages/ui']],
    ['@huck/web', '@huck/web', 'workspace-package', ['apps/web']],
  ]);
  assert.deepEqual(byName(doc, '@huck/db').modules, ['packages/db/src/index.ts', 'packages/db/src/jobs.ts'], 'tests are never modules');
  assert.deepEqual(byName(doc, '@huck/db').responsibility, { text: 'Typed database access for every app.', rule: 'manifest-description' });
  assert.deepEqual(doc.components.filter(entry => entry.kind === 'module').map(entry => entry.name), [], 'every module lies in a workspace package');

  const ui = edges(doc, 'import', '@huck/web', '@huck/ui');
  assert.equal(ui.length, 1);
  assert.deepEqual(ui[0]!.evidence, [{ path: 'apps/web/src/client.ts', line: 1, text: "import { Button } from '@huck/ui';" }]);
  assert.deepEqual(edges(doc, 'import', '@huck/ui', '@huck/db')[0]?.evidence, [{ path: 'packages/ui/src/button.tsx', line: 2, text: "import type { listJobs } from '@huck/db';" }]);
  assert.deepEqual(edges(doc, 'import', '@huck/api', '@huck/db')[0]?.evidence.map(entry => `${entry.path}:${entry.line}`), ['apps/api/src/server.ts:2'], 'a deep import resolves by its manifest name');
  assert.equal(edges(doc, 'import', '@huck/ui', 'react').length, 1);
  assert.equal(byName(doc, 'react').kind, 'external');
  assert.equal(byName(doc, 'pg').kind, 'external');
  const declared = edges(doc, 'dependency', '@huck/ui', '@huck/db');
  assert.equal(declared.length, 1, 'a workspace: dependency is a declared edge');
  assert.equal(declared[0]!.evidence[0]!.path, 'packages/ui/package.json');
});

test('integration:architecture-extract-workspace — a literal fetch path is an observed call edge; a templated fetch or env-var base URL is an inferred one', async () => {
  const doc = await document();
  const calls = edges(doc, 'call', '@huck/web', '@huck/api');
  const observed = calls.find(entry => entry.confidence === 'observed');
  const inferred = calls.find(entry => entry.confidence === 'inferred');
  assert.ok(observed, 'the literal path yields an observed call edge');
  assert.deepEqual(observed.evidence.map(entry => `${entry.path}:${entry.line}`), ['apps/web/src/client.ts:3', 'apps/api/src/server.ts:4']);
  assert.ok(inferred, 'templated and env-var base URLs yield an inferred call edge');
  assert.deepEqual(inferred.evidence.map(entry => `${entry.path}:${entry.line}`), [
    'apps/web/src/client.ts:4', 'apps/api/src/server.ts:5',
    'apps/web/src/client.ts:5', 'apps/api/src/server.ts:6',
    'apps/web/src/client.ts:6', 'apps/api/src/server.ts:5',
  ]);
  assert.equal(calls.length, 2);
});
