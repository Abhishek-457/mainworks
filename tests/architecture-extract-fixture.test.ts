import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ArchitectureDocument } from '../src/architecture/extract.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import type { Principal } from '../src/model.js';

// GY-4973: `mainworks architecture` run through the real launcher on a fixture repository shaped like
// Mainworks: src/ directories, root modules with a barrel, web/ pages and components, and tests.
const cli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const run = promisify(execFile);

// GY-4975: the loop posts the document to the control plane, which answers it unchanged.
const loop = { id: 'loop', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: ['owner/project'], workItems: ['*'] } } as Principal;
const worker: Principal = { id: 'worker-1', role: 'worker' };
const token = (principal: Principal) => `${principal.id}-${'t'.repeat(32)}`;
let url = '';
useTestStore('architecture-extract-fixture', { credentials: [loop, worker].map(principal => ({ ...principal, token: token(principal) })) }, ctx => { ({ url } = ctx); });

test('e2e:architecture-extract-fixture — the architecture command writes the fixture repository’s components and evidence-backed import edges', async () => {
  const repo = await gitRepo({ label: 'architecture-fixture', files: {
    'package.json': `${JSON.stringify({ name: 'fixture', dependencies: { react: '19' } })}\n`,
    'src/model.ts': "// The domain model, split by concern under src/model/.\nexport * from './model/work.js';\n",
    'src/model/work.ts': "/** Work items and their gates. */\nexport type Work = { id: string };\n",
    'src/model/work.test.ts': "import './work.js';\n",
    'src/store/db.ts': "import type { Work } from '../model/work.js';\nexport const save = (work: Work) => work;\n",
    'src/cli.ts': "import { save } from './store/db.js';\nsave({ id: '1' });\n",
    'web/components/home.tsx': "import type { Work } from '../../src/model';\nimport { useState } from 'react';\nexport const Home = (_: Work) => useState(0);\n",
    'web/pages/index.tsx': "import { Home } from '../components/home';\nexport default Home;\n",
    'tests/store.test.ts': "import '../src/store/db.js';\n",
  } });
  const out = join(await temporaryDirectory('architecture-fixture-out'), 'architecture.json');
  const { stdout } = await run(process.execPath, [cli, 'architecture', '--repo', repo.root, '--rev', 'main', '--out', out], { encoding: 'utf8', env: { ...process.env, MAINWORKS_URL: 'http://127.0.0.1:9' } });
  const doc = JSON.parse(await readFile(out, 'utf8')) as ArchitectureDocument;
  assert.match(stdout, /6 components, \d+ edges at [0-9a-f]{12}/);
  assert.equal(doc.schema, 'mainworks.architecture/1');
  assert.equal(doc.revision, repo.head);
  const names = Object.fromEntries(doc.components.map(entry => [entry.name, entry]));
  assert.deepEqual(Object.keys(names).sort(), ['react', 'src (root modules)', 'src/model', 'src/store', 'web/components', 'web/pages']);
  assert.deepEqual(names['src (root modules)']!.modules, ['src/cli.ts', 'src/model.ts']);
  assert.deepEqual(names['src/model']!.modules, ['src/model/work.ts'], 'tests are never modules');
  assert.deepEqual(names['src/model']!.responsibility, { text: 'The domain model, split by concern under src/model/.', rule: 'barrel-comment' });
  const edge = (from: string, to: string) => doc.edges.find(entry => entry.kind === 'import' && entry.from === names[from]!.id && entry.to === names[to]!.id);
  assert.deepEqual(edge('web/components', 'src/model')?.evidence, [{ path: 'web/components/home.tsx', line: 1, text: "import type { Work } from '../../src/model';" }]);
  assert.deepEqual(edge('src/store', 'src/model')?.evidence, [{ path: 'src/store/db.ts', line: 1, text: "import type { Work } from '../model/work.js';" }]);
  assert.deepEqual(edge('web/pages', 'web/components')?.evidence.map(entry => entry.line), [1]);
  assert.ok(edge('src (root modules)', 'src/store'));
  assert.ok(edge('web/components', 'react'));
  assert.ok(!edge('web/components', 'src (root modules)'), 'a barrel is transparent: the edge goes to what it re-exports');
  assert.deepEqual(doc.warnings, []);

  await assert.rejects(run(process.execPath, [cli, 'architecture', '--repo', repo.root, '--rev', 'no-such-revision'], { encoding: 'utf8' }), /no-such-revision/);

  const body = { repository: 'owner/fixture', revision: doc.revision, document: doc };
  assert.equal((await api(url, token(worker), 'architecture/graphs', { body })).status, 403, 'a worker cannot post a graph');
  assert.equal((await apiOk(url, token(loop), 'architecture/graphs', { body })).stored, true);
  assert.equal((await apiOk(url, token(loop), 'architecture/graphs', { body })).stored, false, 'posting the same revision again is idempotent');
  assert.deepEqual((await apiOk(url, token(loop), 'architecture?repository=owner/fixture')).knowledge, knowledgeAt(doc, [], []), 'components, edges and evidence come back unchanged, as the knowledge base');
});

// GY-4974: the same command on a fixture deployed the way Mainworks is: compose server and db, a
// Dockerfile CMD on the built entry, a package.json bin and SQL tables.
test('e2e:architecture-extract-fixture — the architecture command maps compose, Dockerfile and bin into services, CREATE TABLE into storage, with deploy and data edges', async () => {
  const repo = await gitRepo({ label: 'architecture-fixture-deploy', files: {
    'package.json': `${JSON.stringify({ name: 'fixture', bin: { fixture: './bin/fixture.mjs' } }, null, 2)}\n`,
    'bin/fixture.mjs': "#!/usr/bin/env node\nimport '../src/cli.ts';\n",
    'src/cli.ts': "import { save } from './store/db.js';\nsave();\n",
    'src/server.ts': "import { save } from './store/db.js';\nimport { poll } from './store/jobs.js';\nsave();\npoll();\n",
    'src/store/tables.ts': "export const schema = `\n  CREATE TABLE IF NOT EXISTS events (id serial);\n  CREATE TABLE IF NOT EXISTS jobs (id serial);\n`;\n",
    'src/store/db.ts': "export const save = () => 'INSERT INTO events(id) VALUES (1)';\n",
    'src/store/jobs.ts': "export const poll = () => 'SELECT id FROM jobs FOR UPDATE SKIP LOCKED LIMIT 1';\n",
    'Dockerfile': 'FROM node:24 AS build\nWORKDIR /app\nCOPY . .\nRUN npm run build\n\nFROM node:24\nWORKDIR /app\nCOPY --from=build /app/dist ./dist\nEXPOSE 4310\nCMD ["node", "dist/server.mjs"]\n',
    'compose.yaml': 'services:\n  db:\n    image: postgres:17-alpine\n  server:\n    build: { context: . }\n    environment:\n      DATABASE_URL: postgres://app:app@db:5432/app\n    depends_on:\n      db: { condition: service_healthy }\n',
  } });
  const out = join(await temporaryDirectory('architecture-fixture-deploy-out'), 'architecture.json');
  await run(process.execPath, [cli, 'architecture', '--repo', repo.root, '--out', out], { encoding: 'utf8', env: { ...process.env, MAINWORKS_URL: 'http://127.0.0.1:9' } });
  const doc = JSON.parse(await readFile(out, 'utf8')) as ArchitectureDocument;
  const byName = (name: string) => doc.components.find(entry => entry.name === name)!;
  const server = byName('server'), commandLine = byName('CLI'), postgres = byName('Postgres');
  assert.deepEqual([server.kind, server.rule, server.deploy?.command, server.deploy?.entries], ['service', 'compose', 'node dist/server.mjs', ['src/server.ts']]);
  assert.deepEqual(server.deploy?.evidence.map(entry => `${entry.path}:${entry.line}`), ['compose.yaml:4', 'Dockerfile:10']);
  assert.deepEqual([commandLine.kind, commandLine.rule, commandLine.deploy?.entries], ['service', 'package-bin', ['bin/fixture.mjs']]);
  assert.deepEqual(server.modules, ['src/server.ts', 'src/store/jobs.ts'], 'modules both services reach are libraries, not owned');
  assert.deepEqual(server.deploy?.libraries, [byName('src/store').id]);
  assert.deepEqual([postgres.kind, postgres.tables?.map(table => `${table.name} ${table.evidence[0]!.path}:${table.evidence[0]!.line}`)], ['storage', ['events src/store/tables.ts:2', 'jobs src/store/tables.ts:3']]);
  const edge = (kind: string, from: string, table?: string) => doc.edges.find(entry => entry.kind === kind && entry.from === byName(from).id && entry.to === postgres.id && entry.table === table);
  assert.deepEqual(edge('deploy', 'server')?.evidence.map(entry => entry.line).sort(), [7, 9], 'DATABASE_URL and depends_on name the db');
  assert.deepEqual(edge('data', 'src/store', 'events')?.evidence.map(entry => `${entry.path}:${entry.line}`), ['src/store/db.ts:1']);
  assert.deepEqual(edge('data', 'src/store', 'jobs')?.evidence.map(entry => `${entry.path}:${entry.line}`), ['src/store/jobs.ts:1']);
  assert.deepEqual(doc.unknown, []);
});
