import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { patchEnv } from './helpers/env.js';
import { servingFixture } from './helpers/architecture-serve.js';
import { extractArchitecture } from '../src/architecture/extract.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import type { Principal } from '../src/model.js';

// GY-4975 AC-2/AC-3, end to end over the real server and the real serve pass: a release of B before its
// graph shows A with B pending; B's graph shows B; a rollback of what serves back to A shows A with
// rolledBackFrom=B on the next read, while `main` still names the merged tip B.

const repository = 'owner/project';
const loop: Principal = { id: 'loop', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: [repository], workItems: ['*'] } } as Principal;
const owner: Principal = { id: 'owner', role: 'admin' };
const token = (principal: Principal) => `${principal.id}-${'t'.repeat(32)}`;

let url = '', root = '', restoreEnv: (() => void) | undefined;
useTestStore('architecture-rollback', { repository, credentials: [loop, owner].map(principal => ({ ...principal, token: token(principal) })) }, async ctx => {
  ({ root } = await gitRepo({ label: 'architecture-rollback', files: { 'package.json': '{"name":"fixture"}\n', 'src/model/work.ts': 'export type Work = { id: string };\n' } }));
  restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: root });
  ({ url } = ctx);
});
after(() => restoreEnv?.());

test('e2e:architecture-served-revision-rollback — release B shows A with B pending until B\'s graph lands; rolling back to A shows A with rolledBackFrom B and main still B', async () => {
  const serve = servingFixture(root);
  const read = async () => { const body = await apiOk(url, token(owner), `architecture?repository=${repository}`); return { shown: body.shown, served: body.served, pending: body.pending, rolledBackFrom: body.rolledBackFrom, main: body.main }; };

  const a = git(root, 'rev-parse', 'HEAD');
  const docA = await extractArchitecture({ repo: root, revision: a });
  assert.equal((await api(url, token(owner), 'architecture/graphs', { body: { repository, revision: a, sameAs: a } })).status, 409, 'nothing to share yet');
  await apiOk(url, token(loop), 'architecture/graphs', { body: { repository, revision: a, document: docA } });
  await serve(a);
  assert.deepEqual(await read(), { shown: a, served: a, pending: null, rolledBackFrom: null, main: a });

  await writeFile(join(root, 'src/store.ts'), "import type { Work } from './model/work.js';\nexport const save = (work: Work) => work;\n");
  git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'store');
  const b = git(root, 'rev-parse', 'HEAD');
  await serve(b);
  assert.deepEqual(await read(), { shown: a, served: b, pending: b, rolledBackFrom: null, main: b }, 'B serves before its graph is stored: A shows, B is pending');

  await apiOk(url, token(loop), 'architecture/graphs', { body: { repository, revision: b, document: await extractArchitecture({ repo: root, revision: b, previous: docA }) } });
  assert.deepEqual(await read(), { shown: b, served: b, pending: null, rolledBackFrom: null, main: b });

  await serve(a);
  assert.deepEqual(await read(), { shown: a, served: a, pending: null, rolledBackFrom: b, main: b }, 'the rollback shows on the next read; main still names the merged tip');
  assert.deepEqual((await apiOk(url, token(owner), `architecture?repository=${repository}`)).knowledge, knowledgeAt(docA, [], []));
});
