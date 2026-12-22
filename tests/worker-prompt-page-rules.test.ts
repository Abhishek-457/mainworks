import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { loadMasterConfig } from '../src/master/config.js';
import { dispatchWork, workerPrompt } from '../src/master/dispatch.js';
import { uxPageRules } from '../src/review-prompt.js';
import { selfCaptureCommand } from '../src/guide/complete.js';
import { clearRuns } from '../src/runner/registry.js';
import { dispatchLauncher, dispatchTokens, dispatchWorkItem, dispatchWorkerProfile, setupDispatchMaster } from './helpers/dispatch-fixture.js';
import { withEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5567: a Builder on a web/ change reads the page rules the product reviewer judges it by, from
// the same constant the reviewer's request quotes; a Builder on any other change reads none.

const cliPath = dispatchLauncher;
const repository = 'owner/project';
let url = '';
useTestStore('worker-prompt-page-rules', {
  repository,
  credentials: [{ id: 'coordinator', role: 'coordinator', token: dispatchTokens.coordinator }, { id: 'worker-1', role: 'worker', token: dispatchTokens.worker }],
}, ctx => { ({ url } = ctx); });

test('unit:worker-prompt-carries-page-rules-for-web-items — a web/ or browser-tests/ plan carries uxPageRules verbatim; any other plan carries none', () => {
  const brief = (plannedFiles?: string[]) => workerPrompt({ cliPath }, { key: 'GY-5567', title: 'Page rules', type: 'feature', ...(plannedFiles ? { plannedFiles } : {}) }, { principal: 'worker-1' }, 1);
  const plain = brief();
  for (const files of [['web/pages/work.tsx'], ['src/a.ts', 'browser-tests/work.spec.ts']]) {
    const prompt = brief(files);
    assert.equal(prompt.split(uxPageRules).length - 1, 1, `${files.join(', ')}: the page rules once, verbatim`);
    assert.equal(prompt.replace(uxPageRules, '').replace(/Before complete, look at your own pages: .*?\(guide complete\)\. /, ''), plain, 'the page rules, and on web/ the self-capture line (GY-5598), are the only additions');
  }
  for (const files of [undefined, [], ['src/master/dispatch.ts', 'tests/web.test.ts', 'docs/web/guide.md']]) {
    assert.equal(brief(files), plain, `${JSON.stringify(files)}: no page rules`);
    assert.equal(brief(files).includes('Page rules:'), false);
  }
});

test('e2e:worker-prompt-page-rules — a Builder the loop dispatches on a web/ item reads the page rules in its first request; one on a src/-only item does not', async t => {
  t.after(() => { clearRuns(); });
  const scratch = await temporaryDirectory('worker-prompt-page-rules');
  const { root, head, git } = await gitRepo({ root: join(scratch, 'repo'), files: { 'package.json': '{"name":"fixture"}\n', 'README.md': 'Fixture.\n' } });
  git('remote', 'add', 'origin', `https://github.com/${repository}.git`);
  const credentials = await temporaryDirectory('credentials', scratch), clusterHome = await temporaryDirectory('cluster', scratch);
  const workerCredential = await setupDispatchMaster(root, credentials, url);
  const config = await loadMasterConfig(root);
  const worker = dispatchWorkerProfile('w1', { principal: 'worker-1', agentName: 'agent-worker-prompt-page-rules', kind: 'codex', credentialFile: workerCredential });
  const { probe } = registryFixture(config.hostId!, ['codex']);
  await withEnv({ MAINWORKS_CLUSTER_HOME: clusterHome }, async () => {
    const firstRequest = async (key: string, plannedFiles: string[]) => {
      const requests: string[] = [];
      await dispatchWork(root, dispatchWorkItem(key, { title: 'Page rules', type: 'feature', plannedFiles }), worker, {
        allWork: [], observedAt: new Date().toISOString(), prepare: async () => ({ epoch: 1, path: root, base: head }), release: async () => {},
        startupMs: 0, verificationMaps: async () => [], probe, remoteHost: async () => null,
        headless: async (_command, args) => { const request = args.find(arg => arg.includes(`Implement ${key}: `)); if (request) requests.push(request); return 'done'; },
      });
      assert.ok(requests[0], 'the session was launched with its request');
      return requests[0]!;
    };
    const web = await firstRequest('GY-5567', ['web/pages/work.tsx', 'src/api.ts']);
    assert.ok(web.includes(uxPageRules), `the web/ Builder's first request carries the page rules:\n${web}`);
    assert.ok(web.includes(`Before complete, look at your own pages: in your worktree run ${selfCaptureCommand(['work'])}`), `the web/ Builder's first request has it capture its own page (GY-5598):\n${web}`);
    const src = await firstRequest('GY-5568', ['src/api.ts']);
    assert.equal(src.includes('Page rules:'), false, `the src/ Builder's first request carries none:\n${src}`);
    assert.equal(src.includes('product-review-pages.mjs'), false, `the src/ Builder's first request has no capture line:\n${src}`);
  });
});
