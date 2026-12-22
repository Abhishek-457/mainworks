import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractArchitecture, type ArchitectureDocument, type Component } from '../src/architecture/extract.js';
import { extractors, type Extractor } from '../src/architecture/extractors/index.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-4974: a pnpm workspace deployed the way Huck is: one railway-*.json per service, a voice server
// started from a Dockerfile whose WORKDIR is another app's directory, a worker without a healthcheck that
// starts several loops and polls a table with SKIP LOCKED, and a drizzle schema.
const json = (value: object) => `${JSON.stringify(value, null, 2)}\n`;
const railway = (build: object, deploy: object) => json({ $schema: 'https://railway.com/railway.schema.json', build, deploy });
const files: Record<string, string> = {
  'package.json': json({ name: 'huck', private: true }),
  'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
  'packages/db/package.json': json({ name: '@huck/db', main: 'src/index.ts', dependencies: { 'drizzle-orm': '^0.40' } }),
  'packages/db/src/index.ts': "export * from './schema.js';\nexport { db } from './client.js';\n",
  'packages/db/src/client.ts': "import { drizzle } from 'drizzle-orm/node-postgres';\nexport const db = drizzle(process.env.DATABASE_URL!);\n",
  'packages/db/src/schema.ts': [
    "import { pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';",
    "export const outbox = pgTable('outbox', { id: serial('id').primaryKey(), kind: text('kind'), sentAt: timestamp('sent_at') });",
    'export const calls = pgTable("calls", {',
    "  id: serial('id').primaryKey(),",
    '});',
    '',
  ].join('\n'),
  'apps/api/package.json': json({ name: '@huck/api', scripts: { start: 'tsx src/server.ts' }, dependencies: { '@huck/db': 'workspace:*' } }),
  'apps/api/src/server.ts': [
    "import express from 'express';",
    "import { db, outbox } from '@huck/db';",
    'const app = express();',
    "app.post('/api/jobs', async (_req, res) => { await db.insert(outbox).values({ kind: 'job' }); res.end(); });",
    "app.all('*', (_req, res) => res.status(404).end());",
    'app.listen(3000);',
    '',
  ].join('\n'),
  'apps/web/package.json': json({ name: '@huck/web', scripts: { start: 'node --import tsx src/server/http.ts' }, dependencies: { '@huck/db': 'workspace:*' } }),
  'apps/web/src/server/http.ts': "import { render } from './pages.js';\nimport { db } from '@huck/db';\nvoid render(db);\n",
  'apps/web/src/server/pages.ts': "export const render = (value: unknown) => String(value);\n",
  'apps/web/src/server/voice/ws-server.ts': "import { recordCall } from './calls.js';\nvoid recordCall();\n",
  'apps/web/src/server/voice/calls.ts': [
    "import { calls, db, outbox } from '@huck/db';",
    'export async function recordCall() {',
    '  await db.insert(calls).values({});',
    "  await db.insert(outbox).values({ kind: 'call' });",
    '}',
    '',
  ].join('\n'),
  'apps/worker/package.json': json({ name: '@huck/worker', scripts: { start: 'tsx src/index.ts' }, dependencies: { '@huck/db': 'workspace:*' } }),
  'apps/worker/src/index.ts': [
    "import { runPollLoop } from './poll';",
    "import { runReaperLoop } from './reaper';",
    'void runPollLoop();',
    'void runReaperLoop();',
    '',
  ].join('\n'),
  'apps/worker/src/poll.ts': [
    "import { sql } from 'drizzle-orm';",
    "import { db } from '@huck/db';",
    'export async function runPollLoop() {',
    '  for (;;) await db.execute(sql`SELECT id FROM outbox WHERE sent_at IS NULL ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 10`);',
    '}',
    '',
  ].join('\n'),
  'apps/worker/src/reaper.ts': "import { calls, db } from '@huck/db';\nexport async function runReaperLoop() { await db.delete(calls); }\n",
  'apps/admin/package.json': json({ name: '@huck/admin' }),
  'apps/admin/src/main.ts': "export const admin = true;\n",
  'infra/voice.Dockerfile': 'FROM node:22-bookworm-slim\nWORKDIR /app\nCOPY . .\nRUN pnpm install --frozen-lockfile\nEXPOSE 3001\nWORKDIR /app/apps/web\nCMD ["node", "--import", "tsx", "src/server/voice/ws-server.ts"]\n',
  'infra/worker.Dockerfile': 'FROM node:22-bookworm-slim\nWORKDIR /app\nCOPY . .\nRUN pnpm install --frozen-lockfile\nCMD ["pnpm", "--filter", "@huck/worker", "start"]\n',
  'railway-api.json': railway({ builder: 'RAILPACK' }, { startCommand: 'pnpm --filter @huck/api start', healthcheckPath: '/openapi.json' }),
  'railway-web.json': railway({ builder: 'RAILPACK' }, { startCommand: 'pnpm --filter @huck/web start', healthcheckPath: '/' }),
  'railway-voice.json': railway({ builder: 'DOCKERFILE', dockerfilePath: 'infra/voice.Dockerfile' }, { healthcheckPath: '/' }),
  'railway-worker.json': railway({ builder: 'DOCKERFILE', dockerfilePath: 'infra/worker.Dockerfile' }, { restartPolicyType: 'ON_FAILURE' }),
};

let workspace: { doc: ArchitectureDocument; root: string };
const extracted = async () => {
  if (workspace) return workspace;
  const repo = await gitRepo({ label: 'architecture-deploy', files });
  return workspace = { doc: await extractArchitecture({ repo: repo.root, revision: repo.head }), root: repo.root };
};
const named = (doc: ArchitectureDocument, name: string) => {
  const found = doc.components.find(entry => entry.name === name);
  assert.ok(found, `${name} is in the document`);
  return found;
};
const lineOf = (path: string, text: string) => files[path]!.split('\n').findIndex(line => line.includes(text)) + 1;
const at = (evidence: { path: string; line: number }[]) => evidence.map(entry => `${entry.path}:${entry.line}`);

test('integration:architecture-deploy-storage-workspace — one service per railway file; the voice service started from another app’s directory owns only the modules its entry reaches', async () => {
  const { doc } = await extracted();
  const runtimes = doc.components.filter(entry => entry.kind === 'service' || entry.kind === 'job');
  assert.deepEqual(runtimes.map(entry => [entry.name, entry.kind, entry.rule]).sort(), [
    ['api', 'service', 'railway'], ['voice', 'service', 'railway'], ['web', 'service', 'railway'], ['worker', 'job', 'railway'],
  ]);
  const voice = named(doc, 'voice');
  assert.equal(voice.deploy?.command, 'node --import tsx src/server/voice/ws-server.ts');
  assert.deepEqual(voice.deploy?.entries, ['apps/web/src/server/voice/ws-server.ts']);
  assert.deepEqual(at(voice.deploy!.evidence), [`railway-voice.json:${lineOf('railway-voice.json', '"dockerfilePath"')}`, 'infra/voice.Dockerfile:7']);
  assert.deepEqual(voice.modules, ['apps/web/src/server/voice/calls.ts', 'apps/web/src/server/voice/ws-server.ts']);
  assert.deepEqual(named(doc, 'web').modules, ['apps/web/src/server/http.ts', 'apps/web/src/server/pages.ts']);
  assert.deepEqual(named(doc, 'api').deploy?.entries, ['apps/api/src/server.ts']);
  assert.deepEqual(voice.deploy?.libraries, [named(doc, '@huck/db').id], 'a module reached from two or more services is a library');
  assert.equal(named(doc, '@huck/web').kind, 'library', 'the partition is unchanged');
});

test('integration:architecture-deploy-storage-workspace — the worker without a healthcheck is a job with one wing per loop; tables come from pgTable', async () => {
  const { doc } = await extracted();
  const worker = named(doc, 'worker');
  assert.equal(worker.kind, 'job');
  assert.deepEqual(worker.deploy?.entries, ['apps/worker/src/index.ts']);
  assert.deepEqual(worker.deploy?.wings.map(wing => [wing.name, ...at(wing.evidence)]), [
    ['runPollLoop', 'apps/worker/src/index.ts:3'], ['runReaperLoop', 'apps/worker/src/index.ts:4'],
  ]);
  const postgres = doc.components.find(entry => entry.kind === 'storage');
  assert.equal(postgres?.name, 'Postgres');
  assert.deepEqual(postgres.tables!.map(table => [table.name, ...at(table.evidence)]), [
    ['calls', 'packages/db/src/schema.ts:3'], ['outbox', 'packages/db/src/schema.ts:2'],
  ]);
  assert.equal(postgres.rule, 'tables');
});

test('integration:architecture-deploy-storage-workspace — the worker’s SKIP LOCKED poll of a table two services insert into is an inferred event edge from each producer, with file:line', async () => {
  const { doc } = await extracted();
  const worker = named(doc, 'worker');
  const events = doc.edges.filter(edge => edge.kind === 'event');
  assert.deepEqual(events.map(edge => [doc.components.find(entry => entry.id === edge.from)!.name, edge.to === worker.id, edge.table, edge.confidence, ...at(edge.evidence)]).sort(), [
    ['api', true, 'outbox', 'inferred', `apps/api/src/server.ts:${lineOf('apps/api/src/server.ts', 'insert(outbox)')}`, `apps/worker/src/poll.ts:${lineOf('apps/worker/src/poll.ts', 'SKIP LOCKED')}`],
    ['voice', true, 'outbox', 'inferred', `apps/web/src/server/voice/calls.ts:${lineOf('apps/web/src/server/voice/calls.ts', 'insert(outbox)')}`, `apps/worker/src/poll.ts:${lineOf('apps/worker/src/poll.ts', 'SKIP LOCKED')}`],
  ]);
  const writes = doc.edges.filter(edge => edge.kind === 'data' && edge.table === 'calls');
  assert.ok(writes.some(edge => at(edge.evidence).includes('apps/worker/src/reaper.ts:2')), 'a drizzle delete is a data edge');
});

test('integration:architecture-deploy-storage-workspace — a catch-all route and an app with no entrypoint evidence are unknown, with the reason', async () => {
  const { doc } = await extracted();
  const catchAll = doc.unknown.find(entry => entry.subject === '@huck/api');
  assert.ok(catchAll, doc.unknown.map(entry => entry.subject).join(', '));
  assert.match(catchAll.reason, /catch-all route `\*`/);
  assert.deepEqual(at(catchAll.evidence), ['apps/api/src/server.ts:5']);
  const admin = doc.unknown.find(entry => entry.subject === '@huck/admin');
  assert.ok(admin);
  assert.match(admin.reason, /no deploy file, start script or bin/);
  assert.equal(doc.unknown.length, 2, doc.unknown.map(entry => entry.reason).join('\n'));
});

test('integration:architecture-deploy-storage-workspace — a new ecosystem is one extractor file; adding it leaves the partition unchanged', async () => {
  const listed = readdirSync(new URL('../src/architecture/extractors/', import.meta.url)).filter(name => name !== 'index.ts').map(name => name.replace(/\.ts$/, '')).sort();
  assert.deepEqual(extractors.map(extractor => extractor.name).sort(), listed, 'every file under src/architecture/extractors/ is one registered extractor');
  const { doc, root } = await extracted();
  // A Procfile ecosystem: `name: command` per line.
  const procfile: Extractor = {
    name: 'procfile',
    files: path => path === 'Procfile',
    units: ({ files: read }) => read.flatMap(file => file.text.split('\n').flatMap((line, index) => {
      const match = /^(\w+):\s*(.+)$/.exec(line);
      return match ? [{ name: match[1]!, rule: 'procfile', command: match[2]!, cwd: '.', evidence: [{ path: file.path, line: index + 1, text: line }] }] : [];
    })),
  };
  writeFileSync(join(root, 'Procfile'), 'admin: tsx apps/admin/src/main.ts\n');
  git(root, 'add', 'Procfile'); git(root, 'commit', '-qm', 'procfile');
  const next = await extractArchitecture({ repo: root, revision: git(root, 'rev-parse', 'HEAD'), extractors: [...extractors, procfile] });
  const partition = (value: ArchitectureDocument) => value.components.filter(entry => (['module', 'library', 'external'] as Component['kind'][]).includes(entry.kind)).map(entry => [entry.id, entry.modules]);
  assert.deepEqual(partition(next), partition(doc));
  const admin = named(next, 'admin');
  assert.deepEqual([admin.kind, admin.rule, admin.deploy?.entries], ['job', 'procfile', ['apps/admin/src/main.ts']]);
  assert.ok(!next.unknown.some(entry => entry.subject === '@huck/admin'), 'the app now has entrypoint evidence');
});
