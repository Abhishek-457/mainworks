import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { patchEnv } from './helpers/env.js';
import { extractArchitecture } from '../src/architecture/extract.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import type { Principal } from '../src/model.js';

// GY-4975 AC-1: graphs are stored per (repository, revision). Posting the same revision twice stores
// one row; another repository's graph under the same revision is its own row; only the loop's
// identity (operator agent) may post; GET answers the stored document unchanged.

const repository = 'owner/project', other = 'owner/other';
const loop: Principal = { id: 'loop', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: [repository], workItems: ['*'] } } as Principal;
const reader: Principal = { id: 'viewer', role: 'reader' };
const worker: Principal = { id: 'worker-1', role: 'worker' };
const token = (principal: Principal) => `${principal.id}-${'t'.repeat(32)}`;

let url = '', root = '', head = '', restoreEnv: (() => void) | undefined;
useTestStore('architecture-store-api', { repository, credentials: [loop, reader, worker].map(principal => ({ ...principal, token: token(principal) })) }, async ctx => {
  ({ root, head } = await gitRepo({ label: 'architecture-store', files: {
    'package.json': '{"name":"fixture"}\n',
    'src/model/work.ts': '/** Work items. */\nexport type Work = { id: string };\n',
    'src/store/db.ts': "import type { Work } from '../model/work.js';\nexport const save = (work: Work) => work;\n",
  } }));
  restoreEnv = patchEnv({ MAINWORKS_REPOSITORY_ROOT: root });
  ({ url } = ctx);
});
after(() => restoreEnv?.());

test('integration:architecture-store-api — a graph posted twice is one row, another repository under the same revision is its own, viewers and workers cannot post, and GET answers the document unchanged', async () => {
  const document = await extractArchitecture({ repo: root, revision: 'main' });
  assert.ok(document.edges.some(edge => edge.evidence.length), 'the fixture document carries edge evidence');
  const post = (principal: Principal, body: unknown) => api(url, token(principal), 'architecture/graphs', { body });

  const first = await post(loop, { repository, revision: head, document });
  assert.deepEqual([first.status, first.body.stored], [200, true]);
  const again = await post(loop, { repository, revision: head, document });
  assert.deepEqual([again.status, again.body.stored], [200, false], 'the second post of the same revision stores nothing new');

  const otherDocument = { ...document, components: document.components.slice(0, 1), edges: [] };
  assert.equal((await post(loop, { repository: other, revision: head, document: otherDocument })).body.stored, true, 'another repository under the same revision is a separate row');

  for (const principal of [reader, worker]) {
    const refused = await post(principal, { repository, revision: 'f'.repeat(40), document });
    assert.equal(refused.status, 403, `${principal.role} cannot post`);
  }
  const unknownBase = await post(loop, { repository, revision: 'e'.repeat(40), sameAs: 'd'.repeat(40) });
  assert.equal(unknownBase.status, 409, 'same_as names a stored graph');

  const read = await apiOk(url, token(reader), `architecture?repository=${repository}`);
  assert.equal(read.shown, head);
  assert.deepEqual(read.knowledge, knowledgeAt(document, [], []), 'components, edges and evidence come back unchanged, as the knowledge base');
  assert.deepEqual((await apiOk(url, token(loop), `architecture?repository=${other}`)).knowledge, knowledgeAt(otherDocument, [], []));

  const evidence = document.edges.find(edge => edge.evidence.length)!.evidence[0]!;
  const blob = await apiOk(url, token(reader), `architecture/blob?revision=${head}&path=${encodeURIComponent(evidence.path)}`);
  assert.equal(blob.text.split('\n')[evidence.line - 1].trim(), evidence.text, 'the blob at the revision holds the evidence line');
  assert.equal((await api(url, token(reader), `architecture/blob?revision=${head}&path=missing.ts`)).status, 404);
});
