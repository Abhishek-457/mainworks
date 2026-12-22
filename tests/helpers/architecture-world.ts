import { after } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRevisions } from '../../fixtures/architecture-world/make-revisions.mjs';
import type { ArchitectureDocument } from '../../src/architecture/extract.js';
import type { Knowledge } from '../../src/architecture/knowledge.js';
import type { ArchitectureLayout } from '../../src/architecture/layout.js';
import type { Principal } from '../../src/model.js';
import { useTestStore } from './test-store.js';
import { apiOk } from './api.js';
import { temporaryDirectory } from './temp-dirs.js';
import { pointRepositoryRoot } from './repository-root.js';
import { servingFixture } from './architecture-serve.js';

// GY-4981: the Architecture world's fixture repository replayed into a real control plane: every revision
// extracted through the real launcher (`bin/mainworks.mjs architecture`) with the previous revision's
// document and posted as the loop posts it, what serves moved through the real serve pass, the map read
// from GET /api/architecture, and the answered graph laid out through `architecture layout` with the
// anchors carried from one served revision to the next, as the map keeps them.

export const repository = 'fixture/factory';
export const loop: Principal = { id: 'loop', role: 'coordinator' };
export const owner: Principal = { id: 'owner', role: 'admin' };
export const token = (principal: Principal) => `${principal.id}-${'w'.repeat(32)}`;
const cli = fileURLToPath(new URL('../../bin/mainworks.mjs', import.meta.url));
const run = promisify(execFile);

export type World = ReturnType<typeof makeRevisions>;
/** Main's seven revisions and the branch's two commits, in the order the loop sees them. */
export const order = ['workshop', 'storage', 'services', 'growth', 'dependency change', 'docs-only commit', 'dependency change and docs-only commit', 'shrink', 'rollback'];

export function useArchitectureWorld(label: string) {
  const state = { url: '', world: null as unknown as World, scratch: '' };
  let restore: (() => void) | undefined;
  useTestStore(label, { repository, principals: [loop, owner], credentials: [loop, owner].map(principal => ({ ...principal, token: token(principal) })) }, async ctx => {
    state.scratch = await temporaryDirectory(label);
    state.world = makeRevisions(state.scratch);
    restore = pointRepositoryRoot(state.world.root);
    state.url = ctx.url;
  });
  after(() => restore?.());

  const sha = (name: string) => [...state.world.revisions, ...state.world.branch].find(entry => entry.name === name)!.sha;
  const launcher = (...args: string[]) => run(process.execPath, [cli, ...args], { encoding: 'utf8' });
  let serve: ((commit: string) => Promise<void>) | null = null;
  let laidOut = 0;
  return {
    get world() { return state.world; },
    get url() { return state.url; },
    sha,
    /** Extracts each named revision through the launcher, each with the one before as previous, and posts its document. */
    async replay(names = order) {
      const documents: Record<string, ArchitectureDocument> = {};
      let previous: string | null = null;
      for (const name of names) {
        const file = join(state.scratch, `${name.replaceAll(' ', '-')}.json`);
        await launcher('architecture', '--repo', state.world.root, '--rev', sha(name), '--cache', join(state.scratch, 'cache'), '--out', file, ...(previous ? ['--previous', previous] : []));
        documents[name] = JSON.parse(await readFile(file, 'utf8'));
        await apiOk(state.url, token(loop), 'architecture/graphs', { body: { repository, revision: sha(name), document: documents[name] } });
        previous = file;
      }
      return documents;
    },
    /** Moves what serves to the named revision through the real serve pass. */
    async serve(name: string) { serve ??= servingFixture(state.world.root); await serve(sha(name)); },
    read: () => apiOk(state.url, token(owner), `architecture?repository=${repository}`),
    /** Lays out the knowledge base the API answered through `architecture layout`, carrying the anchors file. */
    async layout(knowledge: Knowledge): Promise<ArchitectureLayout> {
      const doc = join(state.scratch, `answered-${laidOut}.json`), out = join(state.scratch, `layout-${laidOut++}.json`);
      await writeFile(doc, JSON.stringify(knowledge));
      await launcher('architecture', 'layout', '--doc', doc, '--anchors', join(state.scratch, 'anchors.json'), '--seed', repository, '--out', out);
      return JSON.parse(await readFile(out, 'utf8'));
    },
  };
}
