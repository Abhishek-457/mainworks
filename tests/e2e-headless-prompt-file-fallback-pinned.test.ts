import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopStateContext, type LoopStateKind } from '../src/loop-state.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { launchReview, saveReviewerProfile } from '../src/reviewer.js';
import { patchEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { piRegistryApply, piRuntime } from './helpers/pi-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5784: e2e:headless-prompt-file-fallback reviewed on a Pi account with no key for its model. GY-5738
// skips such an account before launch, but when it was the only one the launch failed saying the account
// "already failed to start a session under this dispatch", hiding that it has no key. The refusal now names the missing key.
test('unit:e2e-headless-prompt-file-fallback-pinned — a review whose only Pi account has no key fails naming the missing key', { timeout: 120_000 }, async () => {
  const scratch = await temporaryDirectory('gy-5784-scratch', join(process.cwd(), '.mainworks'));
  const hostId = hostname();
  const home = join(scratch, 'pi-keyless');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(join(home, 'auth.json'), '{}', { mode: 0o600 });
  const repository = await gitRepo({ label: 'gy-5784-repo', root: join(scratch, 'coordinator'), files: { 'README.md': 'spec\n' } });
  repository.git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  await writeFile(join(repository.root, 'feature.ts'), 'export const ok = true;\n');
  repository.git('add', 'feature.ts');
  repository.git('commit', '-qm', 'head');
  const head = repository.git('rev-parse', 'HEAD'), base = repository.git('rev-parse', 'HEAD~1');
  repository.git('update-ref', 'refs/remotes/origin/main', base);
  const token = join(scratch, 'coordinator.token');
  await writeFile(token, `coordinator-${'t'.repeat(32)}\n`, { mode: 0o600 });
  await mkdir(join(repository.root, '.mainworks'), { recursive: true, mode: 0o700 });
  await writeFile(join(repository.root, '.mainworks', 'master.json'), JSON.stringify({
    version: 1, url: 'http://127.0.0.1:1', hostId, masterAgentName: 'master-a', repository: 'owner/project', baseBranch: 'main',
    credentialFile: token, cliPath: fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url)), workers: [], reviewers: [], producers: [],
    run: { intervalSeconds: 20, producerTimeoutMinutes: 120, worktreeRoot: await temporaryDirectory('gy-5784-checkouts', scratch) },
  } as unknown as MasterConfig), { mode: 0o600 });

  const apply = piRegistryApply({ host: hostId, model: { name: 'pi-glm', id: 'zai/glm-5.4' }, accounts: [{ name: 'pi-keyless', home }], role: 'reviewer', concurrency: 2, reason: 'GY-5784 fixture' });
  const registry = memoryRegistry();
  registry.mutate('apply', { ...apply, runtimes: [piRuntime()] });
  await registry.client.observe!({ host: hostId, observations: [{ account: 'pi-keyless', quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null } }] });
  for (const entry of registry.current().accounts) entry.smoke = { result: 'pass', reason: null, at: new Date().toISOString(), by: 'test' };
  await saveReviewerProfile(repository.root, { name: 'reviewer-pi', agentName: 'review-pi-1', kind: 'pi', agentArgs: [] });

  const at = new Date().toISOString();
  const candidate = { sha: head, baseSha: base, pr: 5784, branch: 'mainworks/gy-5784-1', author: 'mainworks-claude-1' };
  const work = workFixture({
    id: 'w-5784', key: 'GY-5784', title: 'Pi review', stage: 'review', revision: 1, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1,
    criteria: [{ id: 'AC-1', text: 'Reviewed', proofs: ['unit:works'] }],
    candidate, submission: { epoch: 1, pr: candidate.pr }, implementers: ['mainworks-claude-1'],
    workspaces: [{ host: hostId, path: '/w', branch: candidate.branch, epoch: 1, owner: 'mainworks-claude-1' }],
    observation: observationFixture(candidate, { source: 'control-plane', at, protected: false, files: ['feature.ts'], baseTip: base }),
  } as never);

  const restore = patchEnv({ ZAI_API_KEY: undefined });
  try {
    const ledger: Record<LoopStateKind, Record<string, unknown>[]> = { reviews: [], producers: [], dispatch: [] };
    const error = await loopStateContext.run(() => ({
      read: async kind => ledger[kind].map(record => ({ ...record })),
      write: async (kind, records) => { ledger[kind] = records.map(record => ({ ...record })); },
    }), () => launchReview(repository.root, work, 'reviewer-pi', [], at, {
      requestId: 'gy-5784', headless: async () => new Promise(() => {}),
      run: () => { throw new Error('a refused launch runs nothing'); },
      registerLaunch: async () => ({ launch: 'launch-5784' }), recordCouldNotRun: async () => {},
      probe: { registry: registry.client, quota: false, cacheMs: 0, smoke: async () => ({ ok: true, error: null }) },
      sessionHost: async () => null,
    }).then(() => null, (failure: unknown) => failure as Error & { skipped?: { environment: string; reason: string }[] }));
    assert.ok(error, 'a keyless Pi account never runs the review');
    assert.match(error.message, /pi-keyless has no zai key for zai\/glm-5\.4/);
    assert.doesNotMatch(error.message, /already failed to start/);
    assert.deepEqual(error.skipped?.map(skip => skip.environment), ['pi-keyless']);
  } finally {
    restore();
  }
});
