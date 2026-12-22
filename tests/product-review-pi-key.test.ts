import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HeadlessExec } from '../src/headless-session.js';
import { loopStateContext, type LoopStateKind } from '../src/loop-state.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { launchReview, saveReviewerProfile } from '../src/reviewer.js';
import { endRun } from '../src/runner/registry.js';
import { patchEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { piRegistryApply, piRuntime } from './helpers/pi-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5738: GY-5657's product review on a Pi account exited 'ZAI_API_KEY is not set'. The review launch
// resolved a key only from an auth.json `!` command, so a key auth.json holds as itself, or the registry's
// own key file (pi-d's DeepInfra key), never reached the session. Each Pi account now starts its product
// review with its model's key in the environment, and one with no key is skipped, naming why, for the next.
const proof = 'e2e:product-review-pi-key';

test(`${proof} — a product review on each Pi account starts with its model's key, and a keyless account is skipped for the next`, { timeout: 300_000 }, async () => {
  const scratch = await temporaryDirectory('gy-5738-scratch', join(process.cwd(), '.mainworks'));
  const hostId = hostname();
  const launcher = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
  const home = async (name: string, files: Record<string, unknown>) => {
    const dir = join(scratch, name);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const [file, content] of Object.entries(files)) await writeFile(join(dir, file), typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
    return dir;
  };
  // pi-a: the Z.AI key held in auth.json as itself; pi-b: named by a `!` command reading another login's file;
  // pi-c: under Z.AI's other spelling; pi-d: DeepInfra, its key in the registry's key file that models.json names;
  // pi-e: a Z.AI model with no key anywhere.
  const opencode = await home('opencode-b', { key: 'zai-key-b\n' });
  const homes = {
    'pi-a': await home('pi-a', { 'auth.json': { zai: { type: 'api_key', key: 'zai-key-a' } } }),
    'pi-b': await home('pi-b', { 'auth.json': { zai: { type: 'api_key', key: `!cat ${join(opencode, 'key')}` } } }),
    'pi-c': await home('pi-c', { 'auth.json': { 'zai-coding-plan': { type: 'api_key', key: 'zai-key-c' } } }),
    'pi-d': await home('pi-d', { 'auth.json': {}, 'deepinfra.key': 'deepinfra-key-d\n',
      'models.json': { providers: { deepinfra: { baseUrl: 'https://api.deepinfra.com/v1/openai', api: 'openai-completions', apiKey: 'DEEPINFRA_API_KEY', models: [{ id: 'zai-org/GLM-4.6' }] } } } }),
    'pi-e': await home('pi-e', { 'auth.json': {} }),
  };
  const repository = await gitRepo({ label: 'gy-5738-repo', root: join(scratch, 'coordinator'), files: { 'README.md': 'spec\n' } });
  repository.git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  await writeFile(join(repository.root, 'feature.ts'), 'export const ok = true;\n');
  repository.git('add', 'feature.ts');
  repository.git('commit', '-qm', 'head');
  const head = repository.git('rev-parse', 'HEAD'), base = repository.git('rev-parse', 'HEAD~1');
  repository.git('update-ref', 'refs/remotes/origin/main', base);
  const token = join(scratch, 'coordinator.token');
  await writeFile(token, `coordinator-${'t'.repeat(32)}\n`, { mode: 0o600 });
  await mkdir(join(repository.root, '.mainworks'), { recursive: true, mode: 0o700 });
  const worktreeRoot = await temporaryDirectory('gy-5738-checkouts', scratch);
  await writeFile(join(repository.root, '.mainworks', 'master.json'), JSON.stringify({
    version: 1, url: 'http://127.0.0.1:1', hostId, masterAgentName: 'master-a', repository: 'owner/project', baseBranch: 'main',
    credentialFile: token, cliPath: launcher, workers: [], reviewers: [], producers: [],
    run: { intervalSeconds: 20, producerTimeoutMinutes: 120, worktreeRoot },
  } as unknown as MasterConfig), { mode: 0o600 });

  const zai = { name: 'pi-glm', id: 'zai/glm-5.4' }, deepinfra = { name: 'pi-deepinfra-glm', id: 'deepinfra/zai-org/GLM-4.6' };
  const apply = piRegistryApply({ host: hostId, model: zai, accounts: [{ name: 'pi-e', home: homes['pi-e'] }, ...(['pi-a', 'pi-b', 'pi-c'] as const).map(name => ({ name, home: homes[name] }))],
    role: 'reviewer', concurrency: 5, reason: 'GY-5738 fixture' });
  const registry = memoryRegistry();
  registry.mutate('apply', { ...apply, runtimes: [piRuntime()], models: [...apply.models, deepinfra],
    accounts: [...apply.accounts, { name: 'pi-d', runtime: 'pi', model: deepinfra.name, credential: { host: hostId, home: homes['pi-d'], key: { file: 'deepinfra.key', variable: 'DEEPINFRA_API_KEY' } } }],
    roles: apply.roles.map(role => ({ ...role, accounts: [...role.accounts, 'pi-d'] })) });
  const names = ['pi-a', 'pi-b', 'pi-c', 'pi-d', 'pi-e'];
  await registry.client.observe!({ host: hostId, observations: names.map(account => ({ account, quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null } })) });
  for (const entry of registry.current().accounts) entry.smoke = { result: 'pass', reason: null, at: new Date().toISOString(), by: 'test' };
  await saveReviewerProfile(repository.root, { name: 'reviewer-pi', agentName: 'review-pi-1', kind: 'pi', agentArgs: [] });

  const restore = patchEnv({ ZAI_API_KEY: undefined, DEEPINFRA_API_KEY: undefined });
  const ledger: Record<LoopStateKind, Record<string, unknown>[]> = { reviews: [], producers: [], dispatch: [] };
  let serial = 0;
  /** One product review launched on the real launch path; the runtime's environment is captured as it starts. */
  const review = async (probe: { only?: string; exclude?: string[] }) => {
    const n = ++serial, key = `GY-${5738 + n}`, at = new Date().toISOString();
    const candidate = { sha: head, baseSha: base, pr: 5738 + n, branch: `mainworks/gy-${5738 + n}-1`, author: 'mainworks-claude-1' };
    const work = workFixture({
      id: `w-${n}`, key, title: 'Pi product review', stage: 'review', revision: 1, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1,
      criteria: [{ id: 'AC-1', text: 'The product review has its key', proofs: [proof] }],
      candidate, submission: { epoch: 1, pr: candidate.pr }, implementers: ['mainworks-claude-1'],
      workspaces: [{ host: hostId, path: '/w', branch: candidate.branch, epoch: 1, owner: 'mainworks-claude-1' }],
      observation: observationFixture(candidate, { source: 'control-plane', at, protected: false, files: ['feature.ts'], baseTip: base }),
      autoDispatch: { producers: [], history: [], review: null, product: { id: `product-${n}`, kind: 'product', provider: 'github', pr: candidate.pr, sha: head, baseSha: base, policyRevision: 1, state: 'requested', requestedAt: at, reason: 'product review required' } },
    } as never);
    let environment: NodeJS.ProcessEnv | undefined;
    const headless: HeadlessExec = async (_command, _args, options) => { environment = options.env; return new Promise(() => {}); };
    const launched = await launchReview(repository.root, work, 'reviewer-pi', [], at, {
      product: true, requestId: `product-${n}`, headless, browserTool: () => '/usr/bin/true',
      run: (command, args, options) => {
        if (command === 'git') return execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env });
        throw new Error(`no ${command} here`);
      },
      registerLaunch: async () => ({ launch: `launch-${n}` }), recordCouldNotRun: async () => {},
      probe: { registry: registry.client, quota: false, cacheMs: 0, smoke: async () => ({ ok: true, error: null }), ...probe },
      sessionHost: async () => null, headlessStartupMs: 50,
    });
    const deadline = Date.now() + 10_000;
    while (!environment && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    endRun(launched.agentName, { ok: false, reason: 'exit', detail: 'fixture done', startedAt: at, endedAt: at } as never);
    assert.ok(environment, `the ${launched.account?.environment} product review started its runtime`);
    return { launched, environment: environment! };
  };

  try {
    await loopStateContext.run(() => ({
      read: async kind => ledger[kind].map(record => ({ ...record })),
      write: async (kind, records, removed = []) => {
        const drop = new Set(removed);
        const byId = new Map(ledger[kind].filter(record => !drop.has(String(record.id))).map(record => [String(record.id), record]));
        for (const record of records) byId.set(String(record.id), { ...record });
        ledger[kind] = [...byId.values()];
      },
    }), async () => {
      // AC-1: each Pi account in the registry starts its product review with the key its model needs.
      for (const [account, variable, key] of [['pi-a', 'ZAI_API_KEY', 'zai-key-a'], ['pi-b', 'ZAI_API_KEY', 'zai-key-b'], ['pi-c', 'ZAI_API_KEY', 'zai-key-c'], ['pi-d', 'DEEPINFRA_API_KEY', 'deepinfra-key-d']] as const) {
        const { launched, environment } = await review({ only: account });
        assert.equal(launched.account?.environment, account);
        assert.equal(environment.PI_CODING_AGENT_DIR, homes[account], `${account}'s review runs on its own home`);
        assert.equal(environment[variable], key, `${account}'s product review starts with ${variable}`);
      }
      // AC-2: pi-e (no key for its Z.AI model) is chosen first, skipped before launch naming why, and the next eligible account runs the review.
      const { launched, environment } = await review({ exclude: ['pi-b', 'pi-c', 'pi-d'] });
      assert.equal(launched.account?.environment, 'pi-a', 'the review moves to the next eligible account');
      assert.equal(environment.ZAI_API_KEY, 'zai-key-a');
      const skip = launched.account?.skipped.find(entry => entry.environment === 'pi-e');
      assert.ok(skip, `pi-e is reported skipped: ${JSON.stringify(launched.account?.skipped)}`);
      assert.match(skip.reason, /pi-e has no zai key for zai\/glm-5\.4/);
      await assert.rejects(review({ only: 'pi-e' }), /pi-e has no zai key|No .*account|healthy/i, 'with no other eligible account, nothing launches keyless');
    });
  } finally {
    restore();
  }
});
