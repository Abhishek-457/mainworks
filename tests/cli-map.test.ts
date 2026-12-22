import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { extractArchitecture, type ArchitectureDocument, type Evidence } from '../src/architecture/extract.js';
import { knowledgeAt, type KnowledgeCard } from '../src/architecture/knowledge.js';
import type { Principal } from '../src/model.js';
import { mainworksRepository } from '../src/release.js';

// GY-5113: `mainworks map` reads the knowledge base the Map shows (GET /api/architecture/card). The
// proofs run the real launcher as a Builder against a control plane that stores this repository's
// own architecture document, read from committed blobs at origin/main.

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const gitOut = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
const mainRevision = (() => {
  try { return gitOut('rev-parse', '--verify', '-q', 'origin/main^{commit}').trim(); }
  catch { return gitOut('rev-parse', 'HEAD').trim(); }
})();

const repository = mainworksRepository;
const admin: Principal = { id: 'admin', role: 'admin' };
const loop: Principal = { id: 'loop', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: [repository], workItems: ['*'] } } as Principal;
const worker: Principal = { id: 'worker-1', role: 'worker' };
const token = (principal: Principal) => `${principal.id}-${'t'.repeat(32)}`;

let url = '';
let restoreEnv: (() => void) | undefined;
let stored: Promise<ArchitectureDocument> | undefined;

useTestStore('cli-map', { repository, credentials: [admin, loop, worker].map(principal => ({ ...principal, token: token(principal) })) }, async ctx => {
  restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: root });
  ({ url } = ctx);
});
after(() => restoreEnv?.());

/** This repository's architecture at origin/main, stored once as the loop stores it. */
const storeMainworksGraph = () => stored ??= (async () => {
  const document = await extractArchitecture({ repo: root, revision: mainRevision, cacheDir: await temporaryDirectory('cli-map-cache') });
  await apiOk(url, token(loop), 'architecture/graphs', { body: { repository, revision: mainRevision, document } });
  return document;
})();

/** Run the real launcher as the Builder, pointed at the test control plane and nothing else: no inherited server, credential or connection setting survives. */
async function runMap(args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (/^MAINWORKS_(URL|TOKEN|TOKEN_FILE|HOST_ID|REQUEST_ID|.*CLI_MARK|REPOSITORY_ROOT)$/.test(key)) delete env[key];
  env.MAINWORKS_URL = url;
  env.MAINWORKS_TOKEN = token(worker);
  return execFileAsync(process.execPath, [cli, 'map', ...args], { cwd: root, env, maxBuffer: 10 * 1024 * 1024 });
}

const linesOf = (path: string, revision: string) => gitOut('show', `${revision}:${path}`).split('\n');

/** What a refusing `map` prints, exiting 1. */
async function refusalOf(args: string[]) {
  try { await runMap(args); } catch (error: any) { assert.equal(error.code, 1, 'the launcher exits 1'); return error.stderr as string; }
  throw new Error(`map ${args.join(' ')} was expected to refuse`);
}

test('unit:cli-map-mainworks — mainworks map src/merge-writer/executor.ts prints the same purpose and used-by entries the Map shows, each path:line matching the file at the shown revision', async () => {
  // Before the loop has stored a graph, map says so in one line and exits non-zero, with or without a path.
  const empty = `No knowledge base is stored for ${repository} yet. The map appears here once the main branch has been read.\n`;
  assert.equal(await refusalOf(['src/merge-writer/executor.ts']), empty);
  assert.equal(await refusalOf([]), empty, 'map alone says the same before any graph is stored');

  await storeMainworksGraph();

  // What the Map shows: the knowledge base at the shown revision.
  const map = await apiOk(url, token(worker), `architecture?repository=${encodeURIComponent(repository)}`);
  assert.equal(map.shown, mainRevision, 'the Map shows the stored revision');
  const knowledge = map.knowledge as ReturnType<typeof knowledgeAt>;
  const mergeWriter = knowledge.components.find(component => component.paths.includes('src/merge-writer'));
  assert.ok(mergeWriter, 'src/merge-writer is a component on the Map');
  const usedBy = knowledge.edges.filter(edge => edge.to === mergeWriter.id);
  const dependsOn = knowledge.edges.filter(edge => edge.from === mergeWriter.id);
  assert.ok(usedBy.length > 0 && dependsOn.length > 0, 'src/merge-writer has links both ways on the Map');
  const nameOf = (id: string) => knowledge.components.find(component => component.id === id)?.name ?? id;

  const { stdout } = await runMap(['src/merge-writer/executor.ts']);
  assert.match(stdout, new RegExp(`^${mergeWriter.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(module, ${mergeWriter.district}, `), 'the card opens with the component the file lies in');
  assert.ok(stdout.includes(`Purpose: ${mergeWriter.purpose}`), `the card prints the Map's purpose: ${mergeWriter.purpose}`);

  // Every used-by entry the Map lists is a line of the card: the caller, the link's kind, and the line it is observed at.
  const usedBySection = stdout.split(`Used by (${usedBy.length}):`)[1]!.replace(/^\n/, '').trimEnd();
  assert.ok(stdout.includes(`Used by (${usedBy.length}):`), `the card counts ${usedBy.length} used-by entries`);
  assert.equal(usedBySection.split('\n').length, usedBy.length, 'one line per used-by entry');
  for (const edge of usedBy) {
    const first = edge.evidence[0]!;
    const line = `  <- ${nameOf(edge.from)} · ${edge.kind}${edge.table ? ` (${edge.table})` : ''}`;
    assert.ok(usedBySection.split('\n').some(entry => entry.startsWith(`${line} — ${first.path}:${first.line}`)),
      `a used-by line for ${nameOf(edge.from)} · ${edge.kind} at the line the Map shows, ${first.path}:${first.line}; got:\n${usedBySection}`);
  }
  assert.equal(dependsOn.filter(edge => edge.to === mergeWriter.id).length, 0);
  assert.ok(stdout.includes(`Depends on (${dependsOn.length}):`), 'the card counts the links leaving the component');

  // Each path:line the card prints is that line of that file at the shown revision.
  const refs = [...stdout.matchAll(/(\S+):(\d+)/g)].map(([, path, line]) => ({ path: path!, line: Number(line!) }));
  assert.ok(refs.length >= usedBy.length + dependsOn.length, 'each link prints its evidence');
  const files = new Map<string, string[]>();
  for (const { path, line } of refs) {
    if (!files.has(path)) files.set(path, linesOf(path, mainRevision));
    const lines = files.get(path)!;
    assert.ok(line >= 1 && line <= lines.length, `${path}:${line} is a line of the file at ${mainRevision.slice(0, 12)} (${lines.length} lines)`);
  }

  // --json is the same card as data, and its evidence text is the file's own line at the shown revision.
  const card = JSON.parse((await runMap(['src/merge-writer/executor.ts', '--json'])).stdout) as KnowledgeCard & { repository: string };
  assert.deepEqual([card.repository, card.revision, card.component.id, card.component.purpose], [repository, mainRevision, mergeWriter.id, mergeWriter.purpose]);
  assert.deepEqual(card.usedBy.map(edge => [edge.componentId, edge.kind, edge.confidence]), usedBy.map(edge => [edge.from, edge.kind, edge.confidence]));
  const evidenceAt = (evidence: Evidence) => linesOf(evidence.path, mainRevision)[evidence.line - 1]!.trim() === evidence.text.trim();
  for (const edge of [...card.usedBy, ...card.dependsOn]) {
    assert.ok(edge.evidence.length > 0 && edge.evidence.every(evidenceAt), `${edge.componentName} · ${edge.kind}: every evidence line is that line of the file at the shown revision`);
  }

  // A component's root, the same path written with ./ and a trailing slash, and a component named other than by its root each print a card.
  assert.equal((await runMap(['src/merge-writer'])).stdout, stdout, "the component's root prints the same card as a path under it");
  assert.equal((await runMap(['./src/merge-writer/'])).stdout, stdout, 'a path with ./ and a trailing slash is the same path');
  const named = knowledge.components.find(component => component.kind !== 'external' && component.paths[0] && component.paths[0] !== component.name);
  assert.ok(named, 'a component is named other than by its root');
  const byName = await runMap([named.name]);
  assert.ok(byName.stdout.startsWith(`${named.name} (`) && byName.stdout.includes(`Purpose: ${named.purpose}`), `a component's name prints its card: ${byName.stdout.slice(0, 120)}`);
  assert.equal(JSON.parse((await runMap(['--json', named.name])).stdout).component.id, named.id, '--json answers the name with the flag before it');

  // A path no component holds says so and what to run instead.
  assert.equal(await refusalOf(['tests/helpers/api.ts']), `No component holds "tests/helpers/api.ts" at ${mainRevision.slice(0, 12)}; mainworks map alone lists every component\n`);
});

test('unit:cli-map-digest-size — mainworks map prints one line per internal component, under 4k tokens on this repository', async () => {
  const document = await storeMainworksGraph();
  const internal = knowledgeAt(document, [], []).components.filter(component => component.kind !== 'external');
  assert.ok(internal.length > 0, 'the repository has internal components');

  const { stdout } = await runMap([]);
  const lines = stdout.trimEnd().split('\n');
  assert.equal(lines.length, internal.length, `one line per internal component (${internal.length}); got:\n${stdout}`);
  for (const line of lines) assert.ok(internal.some(component => line.startsWith(`${component.name}: `) || line.startsWith(`${component.name} (`)), `a line opens with a component's name: ${line}`);
  for (const component of internal) assert.ok(lines.some(line => line.endsWith(`: ${component.purpose}`)), `${component.name}'s purpose is on its line`);

  // Four characters per token, the usual estimate; no tokenizer is bundled.
  const estimatedTokens = Math.ceil(stdout.length / 4);
  assert.ok(estimatedTokens < 4000, `the digest is about ${estimatedTokens} tokens (${stdout.length} characters); it must stay under 4000`);
  assert.equal(JSON.parse((await runMap(['--json'])).stdout).digest, stdout.trimEnd(), '--json carries the same digest');
  // The control plane's own operator-agent identity reads the slice it already reads whole at /api/architecture.
  assert.equal((await apiOk(url, token(loop), 'architecture/card')).digest, stdout.trimEnd(), 'an operator agent reads the same digest');
});
