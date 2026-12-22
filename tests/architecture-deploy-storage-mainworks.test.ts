import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractArchitecture, type ArchitectureDocument, type Component } from '../src/architecture/extract.js';

// GY-4974: Mainworks's own services, CLI and storage, read from its deploy files at this checkout's
// HEAD (the commit that lands on origin/main).
const root = fileURLToPath(new URL('..', import.meta.url));
const gitOut = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
const revision = gitOut('rev-parse', 'HEAD').trim();
const lineOf = (path: string, pattern: RegExp) => {
  const index = gitOut('show', `${revision}:${path}`).split('\n').findIndex(line => pattern.test(line));
  assert.ok(index >= 0, `${path} has a line matching ${pattern}`);
  return index + 1;
};

let mainworks: ArchitectureDocument;
const document = async () => mainworks ??= await extractArchitecture({ repo: root, revision });
const named = (doc: ArchitectureDocument, kind: Component['kind'], name: string) => {
  const found = doc.components.find(entry => entry.kind === kind && entry.name === name);
  assert.ok(found, `${kind} ${name} is in the document: ${doc.components.filter(entry => entry.kind === kind).map(entry => entry.name).join(', ')}`);
  return found;
};
const at = (evidence: { path: string; line: number }[]) => evidence.map(entry => `${entry.path}:${entry.line}`);

test('integration:architecture-deploy-storage-mainworks — the control-plane server (compose server, Dockerfile CMD, entry src/server.ts) and the CLI (package.json bin) are services', async () => {
  const doc = await document();
  const server = named(doc, 'service', 'control-plane server');
  assert.equal(server.deploy?.command, 'node dist/server.mjs');
  assert.deepEqual(server.deploy?.entries, ['src/server.ts']);
  const evidence = at(server.deploy!.evidence);
  assert.ok(evidence.includes(`compose.yaml:${lineOf('compose.yaml', /^  server:/)}`), evidence.join(' '));
  assert.ok(evidence.includes(`Dockerfile:${lineOf('Dockerfile', /^CMD \["node", "dist\/server\.mjs"\]/)}`), evidence.join(' '));
  assert.ok(server.modules.includes('src/server.ts') && server.modules.includes('src/server/main.ts'), 'the server owns the modules its entry reaches');
  assert.ok(server.modules.every(path => !path.startsWith('web/') && !path.startsWith('bin/')));

  const cli = named(doc, 'service', 'CLI');
  assert.equal(cli.rule, 'package-bin');
  assert.deepEqual(cli.deploy?.entries, ['bin/mainworks.mjs']);
  assert.ok(at(cli.deploy!.evidence).includes(`package.json:${lineOf('package.json', /"bin": \{/)}`));
});

test('integration:architecture-deploy-storage-mainworks — storage Postgres includes the control plane and V3 archive tables, and compose depends_on plus DATABASE_URL are one observed deploy edge server→db', async () => {
  const doc = await document();
  const postgres = named(doc, 'storage', 'Postgres');
  const created = new Set(gitOut('grep', '-hoE', 'CREATE TABLE (IF NOT EXISTS )?[a-z_]+', revision, '--', 'src/store/tables').split('\n').filter(Boolean).map(line => line.split(' ').at(-1)!));
  assert.ok(created.size >= 38, `src/store/tables creates ${created.size} tables`);
  const archive = 'v3/internal/migrate/archive.sql';
  const archiveTables = ['chunks', 'snapshots'];
  assert.deepEqual(postgres.tables!.map(table => table.name).sort(), [...created, ...archiveTables].sort());
  for (const table of postgres.tables!) {
    if (archiveTables.includes(table.name)) {
      const line = lineOf(archive, new RegExp('CREATE TABLE IF NOT EXISTS mw_archive[.]' + table.name + ' '));
      assert.deepEqual(at(table.evidence), [`${archive}:${line}`]);
    } else {
      assert.ok(table.evidence.length && table.evidence.every(entry => entry.path.startsWith('src/store/tables/')));
    }
  }
  assert.ok(at(postgres.deploy!.evidence).includes(`compose.yaml:${lineOf('compose.yaml', /^  db:/)}`), 'the compose db service is the storage');

  const server = named(doc, 'service', 'control-plane server');
  const deploy = doc.edges.filter(edge => edge.kind === 'deploy' && edge.from === server.id && edge.to === postgres.id);
  assert.equal(deploy.length, 1);
  assert.equal(deploy[0]!.confidence, 'observed');
  assert.deepEqual(at(deploy[0]!.evidence).sort(), [
    `compose.yaml:${lineOf('compose.yaml', /DATABASE_URL: postgres:\/\/.*@db:/)}`,
    `compose.yaml:${lineOf('compose.yaml', /^      db: \{ condition: service_healthy \}/)}`,
  ].sort());
});

test('integration:architecture-deploy-storage-mainworks — observed data edges reach events (src/store/mutations.ts INSERT) and jobs (src/store/store.ts SKIP LOCKED poll)', async () => {
  const doc = await document();
  const postgres = named(doc, 'storage', 'Postgres');
  const data = (table: string) => doc.edges.filter(edge => edge.kind === 'data' && edge.to === postgres.id && edge.table === table && edge.confidence === 'observed').flatMap(edge => at(edge.evidence));
  assert.ok(data('events').includes(`src/store/mutations.ts:${lineOf('src/store/mutations.ts', /INSERT INTO events\(/)}`), data('events').join(' '));
  assert.ok(data('jobs').includes(`src/store/store.ts:${lineOf('src/store/store.ts', /FROM jobs .*SKIP LOCKED/)}`), data('jobs').join(' '));
  const store = doc.components.find(entry => entry.name === 'src/store')!;
  assert.ok(doc.edges.some(edge => edge.kind === 'data' && edge.from === store.id && edge.table === 'events'), 'a data edge starts at the component holding the query');
});
