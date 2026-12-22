import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { patchEnv } from './helpers/env.js';
import { servingFixture } from './helpers/architecture-serve.js';
import { extractArchitecture } from '../src/architecture/extract.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import type { Principal } from '../src/model.js';

// GY-4975 AC-2: the map shows the served revision's graph; while only an ancestor's is stored it shows
// that one and names the served revision as pending; a revision posted as same_as another answers the
// other's document under its own revision.

const repository = 'owner/project';
const loop: Principal = { id: 'loop', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: [repository], workItems: ['*'] } } as Principal;
const owner: Principal = { id: 'owner', role: 'admin' };
const token = (principal: Principal) => `${principal.id}-${'t'.repeat(32)}`;

let url = '', root = '', restoreEnv: (() => void) | undefined;
useTestStore('architecture-served-revision', { repository, credentials: [loop, owner].map(principal => ({ ...principal, token: token(principal) })) }, async ctx => {
  ({ root } = await gitRepo({ label: 'architecture-served', files: { 'package.json': '{"name":"fixture"}\n', 'src/model/work.ts': 'export type Work = { id: string };\n' } }));
  restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: root });
  ({ url } = ctx);
});
after(() => restoreEnv?.());

const commit = async (path: string, text: string) => {
  await writeFile(join(root, path), text);
  git(root, 'add', '.'); git(root, 'commit', '-q', '-m', path);
  return git(root, 'rev-parse', 'HEAD');
};

test('integration:architecture-served-revision — served B with only A stored shows A with B pending; B posted shows B; C posted as same_as A answers A\'s document under C', async () => {
  const serve = servingFixture(root);
  const post = (body: unknown) => apiOk(url, token(loop), 'architecture/graphs', { body });
  const read = () => apiOk(url, token(owner), `architecture?repository=${repository}`);

  const a = git(root, 'rev-parse', 'HEAD');
  const docA = await extractArchitecture({ repo: root, revision: a });
  await post({ repository, revision: a, document: docA });
  const b = await commit('src/store.ts', "import type { Work } from './model/work.js';\nexport const save = (work: Work) => work;\n");
  await serve(b);

  const waiting = await read();
  assert.deepEqual({ shown: waiting.shown, served: waiting.served, pending: waiting.pending, main: waiting.main }, { shown: a, served: b, pending: b, main: b });
  assert.deepEqual(waiting.knowledge, knowledgeAt(docA, [], []));

  const docB = await extractArchitecture({ repo: root, revision: b, previous: docA });
  await post({ repository, revision: b, document: docB });
  const current = await read();
  assert.deepEqual({ shown: current.shown, served: current.served, pending: current.pending }, { shown: b, served: b, pending: null });
  assert.deepEqual(current.knowledge, knowledgeAt(docB, [], []));

  const c = await commit('README.md', 'Nothing the map reads changed.\n');
  await post({ repository, revision: c, sameAs: a });
  await serve(c);
  const shared = await read();
  assert.deepEqual({ shown: shared.shown, served: shared.served, pending: shared.pending, sameAs: shared.sameAs }, { shown: c, served: c, pending: null, sameAs: a });
  assert.deepEqual(shared.knowledge, knowledgeAt(docA, [], []), 'A\'s knowledge base answers under revision C');
});
