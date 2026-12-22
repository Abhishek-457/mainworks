import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractArchitecture } from '../src/architecture/extract.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import { loadMasterConfig } from '../src/master/config.js';
import { dispatchWork, workerPrompt } from '../src/master/dispatch.js';
import { clearRuns } from '../src/runner/registry.js';
import { apiOk } from './helpers/api.js';
import { dispatchLauncher, dispatchTokens, dispatchWorkItem, dispatchWorkerProfile, setupDispatchMaster } from './helpers/dispatch-fixture.js';
import { patchEnv, withEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5113: before a Builder edits, its brief tells it to read the knowledge base with `map`, and
// names what each planned component is for. The Lead reads that knowledge as the Builder itself
// reads it, so what the brief carries is what `mainworks map` prints.

const proof = 'unit:worker-prompt-map-line';
const cliPath = dispatchLauncher;
const builder = { principal: 'worker-1' };
const repository = 'owner/project';
const files = {
  'package.json': '{"name":"fixture"}\n',
  'src/alpha/core.ts': '/** Schedules the work. */\nexport function schedule(): number { return 1; }\n',
  'src/beta/api.ts': "/** Serves the HTTP API. */\nimport { schedule } from '../alpha/core.js';\nexport const handler = () => schedule();\n",
  'README.md': 'Fixture.\n',
};

let url = '';
useTestStore('worker-prompt-map-line', {
  repository,
  credentials: [{ id: 'coordinator', role: 'coordinator', token: dispatchTokens.coordinator }, { id: 'worker-1', role: 'worker', token: dispatchTokens.worker }],
}, ctx => { ({ url } = ctx); });

test(`${proof} — workerPrompt carries the map instruction, and the purpose line of each component the planned files lie in`, async () => {
  const { root } = await gitRepo({ label: 'worker-prompt-map-line', files });
  const knowledge = knowledgeAt(await extractArchitecture({ repo: root, revision: 'main' }), [], []);
  const alpha = knowledge.components.find(component => component.name === 'src/alpha');
  const beta = knowledge.components.find(component => component.name === 'src/beta');
  assert.deepEqual([alpha?.purpose, beta?.purpose], ['Schedules the work.', 'Serves the HTTP API.'], 'the fixture components carry purposes');
  const brief = (plannedFiles: string[] | undefined, components: typeof knowledge.components) =>
    workerPrompt({ cliPath }, { key: 'GY-5113', title: 'Map line', ...(plannedFiles ? { plannedFiles } : {}) }, builder, 1, null, null, null, null, null, '', components.length ? { components } : null);

  const plain = workerPrompt({ cliPath }, { key: 'GY-5113', title: 'Map line' }, builder, 1);
  assert.equal(plain.split(`node ${cliPath} map PATH`).length - 1, 1, 'the brief names map PATH once');
  assert.ok(plain.includes(`Run node ${cliPath} status GY-5113 and node ${cliPath} map PATH before editing, node ${cliPath} ask GY-5113 QUESTION; never weaken criteria. `), 'map is read with status before editing, and status and ask are still named once each');
  assert.equal(plain.split(`node ${cliPath} status GY-5113`).length - 1, 1, 'status is named once');
  assert.equal(plain.split(`node ${cliPath} ask GY-5113 QUESTION`).length - 1, 1, 'ask is named once');

  // Nothing planned, no knowledge, or planned files outside every component: the brief is byte-identical.
  assert.equal(brief(undefined, knowledge.components), plain, 'no planned files adds nothing');
  assert.equal(brief(['src/alpha/core.ts'], []), plain, 'no knowledge adds nothing');
  assert.equal(brief(['README.md', 'tests/alpha/core.test.ts'], knowledge.components), plain, 'planned files no component holds add nothing');
  assert.equal(brief(['src/alpha/core.ts', 'src/alpha/index.ts'], knowledge.components), brief(['src/alpha/index.ts', 'src/alpha/core.ts'], knowledge.components), 'the planned files\' order and count change nothing');

  const planned = brief(['src/alpha/core.ts', 'src/beta/api.ts', 'src/beta/extra.ts'], knowledge.components);
  assert.ok(planned.includes('Planned components: src/alpha: Schedules the work.; src/beta: Serves the HTTP API. '), `each planned component's purpose, once, in the planned order:\n${planned}`);
  assert.equal(planned.split('Planned components:').length - 1, 1, 'one planned-components sentence');
  const one = brief(['src/alpha/core.ts', 'src/alpha/index.ts'], knowledge.components);
  assert.equal(one.split(alpha!.purpose).length - 1, 1, 'two files of one component name its purpose once');
  assert.equal(one.replace('Planned components: src/alpha: Schedules the work. ', ''), plain, 'the planned-components sentence is the one addition');
});

test(`${proof} — the Lead reads the knowledge base with the Builder's credential, and the launched session's request carries the planned components`, async t => {
  t.after(() => { clearRuns(); });
  const scratch = await temporaryDirectory('worker-prompt-map-launch');
  const { root, head, git } = await gitRepo({ root: join(scratch, 'repo'), files });
  git('remote', 'add', 'origin', `https://github.com/${repository}.git`);
  const document = await extractArchitecture({ repo: root, revision: 'main' });
  const alpha = knowledgeAt(document, [], []).components.find(component => component.name === 'src/alpha')!;
  const credentials = await temporaryDirectory('credentials', scratch), clusterHome = await temporaryDirectory('cluster', scratch);
  const workerCredential = await setupDispatchMaster(root, credentials, url);
  // The fixture repository is the checkout the control plane reads what serves from.
  t.after(patchEnv({ MAINWORKS_REPOSITORY_ROOT: root }));
  await apiOk(url, dispatchTokens.coordinator, 'architecture/graphs', { body: { repository, revision: head, document } });

  // What the Builder's own `map` reads; the Lead's read is answered the same way.
  const card = await apiOk(url, dispatchTokens.worker, 'architecture/card');
  assert.deepEqual([card.revision, card.components.find((component: { name: string }) => component.name === 'src/alpha')?.purpose], [head, alpha.purpose]);

  const config = await loadMasterConfig(root);
  let worker = dispatchWorkerProfile('w1', { principal: 'worker-1', agentName: 'agent-worker-prompt-map-line', kind: 'codex', credentialFile: workerCredential });
  const { probe } = registryFixture(config.hostId!, ['codex']);
  await withEnv({ MAINWORKS_CLUSTER_HOME: clusterHome }, async () => {
    const launched = async (plannedFiles?: string[]) => {
      let request = '';
      await dispatchWork(root, dispatchWorkItem('GY-5113', { title: 'Planned files', ...(plannedFiles ? { plannedFiles } : {}) }), worker, {
        allWork: [], observedAt: new Date().toISOString(), prepare: async () => ({ epoch: 1, path: root, base: head }), release: async () => {},
        startupMs: 0, verificationMaps: async () => [], probe, remoteHost: async () => null,
        // The runtime's argv carries the session's request behind the autonomy contract every launch opens with.
        headless: async (_command, args) => { request = args.find(arg => arg.includes('Implement GY-5113: ')) ?? request; return 'done'; },
      });
      assert.ok(request, 'the session was launched with its request');
      return request;
    };
    const plain = await launched();
    assert.ok(plain.includes(`node ${cliPath} map PATH`), 'the launched request carries the map instruction');
    assert.equal(plain.includes('Planned components:'), false, 'nothing planned, nothing named');
    const planned = await launched(['README.md', 'src/alpha/core.ts']);
    assert.ok(planned.includes(`Planned components: src/alpha: ${alpha.purpose} `), `the launched request names the planned component's purpose:\n${planned}`);

    // A control plane that refuses the Builder's credential adds nothing: the brief is the one without planned components.
    const refused = join(credentials, 'refused.token');
    await writeFile(refused, `refused-${'r'.repeat(32)}`, { mode: 0o600 });
    worker = dispatchWorkerProfile('w2', { principal: 'worker-2', agentName: 'agent-worker-prompt-map-refused', kind: 'codex', credentialFile: refused });
    const unplanned = await launched(['src/alpha/core.ts']);
    assert.equal(unplanned.includes('Planned components:'), false, `a refused read names no component:\n${unplanned}`);
    assert.ok(unplanned.includes(`node ${cliPath} map PATH`), 'the map instruction stands');
  });
});
