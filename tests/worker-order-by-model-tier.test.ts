import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chooseSession, emptyRegistry, proposedRuntimes, unobservedQuota, type AgentRegistry, type FleetSession } from '../src/model/registry.js';
import { runtimeSchema, modelSchema, accountSchema, roleSchema } from '../src/model-boundary/registry.js';
import { fleetOrder, workerOrder } from '../src/model/worker-preference.js';
import { NoHealthyAccountError } from '../src/master/environments.js';
import { headlessWorkers } from './helpers/headless-workers.js';
import { piHome, piRuntime, writePiStub } from './helpers/pi-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

/**
 * GY-5796: GY-1746 meant `strong` to keep cheap models off sensitive or reworked items, and used the
 * Pi runtime as a proxy for a cheap model. Each model now records its own tier, so the worker order
 * reads that: `strong` offers every strong and frontier account in the role's order (Pi included)
 * and leaves out fast models; `fast` puts fast models first, then the rest in the role's order.
 */
const HOST = 'tier-host';
const now = Date.parse('2026-12-11T06:00:00.000Z');
const iso = (offset: number) => new Date(now + offset).toISOString();

const accounts = [
  { name: 'pi-strong', runtime: 'pi', model: 'pi-strong' },
  { name: 'pi-frontier', runtime: 'pi', model: 'frontier-model' },
  { name: 'pi-fast', runtime: 'pi', model: 'pi-fast' },
  { name: 'claude-strong', runtime: 'claude', model: 'strong-model', maxSessions: null },
  { name: 'claude-frontier', runtime: 'claude', model: 'frontier-model' },
  { name: 'claude-fast', runtime: 'claude', model: 'fast-model' },
  { name: 'codex-strong', runtime: 'codex', model: 'strong-model' },
];

function registry(roleAccounts: string[], concurrency = 4): AgentRegistry {
  const base = emptyRegistry();
  base.runtimes = [
    runtimeSchema.parse({ name: 'pi', launch: { kind: 'pi' } }),
    runtimeSchema.parse({ name: 'claude', launch: { kind: 'claude' } }),
    runtimeSchema.parse({ name: 'codex', launch: { kind: 'codex' } }),
  ];
  base.models = [
    modelSchema.parse({ name: 'strong-model', capability: { tier: 'strong' } }),
    modelSchema.parse({ name: 'frontier-model', capability: { tier: 'frontier' } }),
    modelSchema.parse({ name: 'fast-model', capability: { tier: 'fast' } }),
    modelSchema.parse({ name: 'pi-strong', capability: { tier: 'strong' } }),
    modelSchema.parse({ name: 'pi-fast', capability: { tier: 'fast' } }),
  ];
  base.accounts = accounts.map(entry => ({
    ...accountSchema.parse({ ...entry, credential: { host: HOST, home: `/home/${entry.name}` } }),
    quota: { ...unobservedQuota, loggedIn: true },
    smoke: null,
  }));
  base.roles = [roleSchema.parse({ name: 'worker', accounts: roleAccounts, concurrency })];
  return base;
}

const live = (account: string, work: string): FleetSession => ({
  id: `worker-${account}-${work}`, role: 'worker', account, runtime: account.split('-')[0]!, model: 'strong-model', host: HOST,
  work, principal: null, selectedAt: iso(-60_000), selectedBy: 'master', reason: 'test', skipped: [], endedAt: null, endReason: null,
});

test('unit:tests/worker-order-by-model-tier.test.ts — a strong preference offers strong and frontier accounts, Pi included, in the role\'s order and leaves out every fast-tier model', () => {
  // Stored order mixes tiers and runtimes; fast models are left out and strong/frontier models stay in role order.
  const fleet = registry(['claude-fast', 'pi-strong', 'claude-frontier', 'pi-fast', 'pi-frontier', 'claude-strong']);
  const role = fleet.roles[0]!;
  assert.deepEqual(workerOrder(fleet, role, 'strong'), ['pi-strong', 'claude-frontier', 'pi-frontier', 'claude-strong']);

  // The dispatch selection entrypoint follows the same order: strong-tier Pi first, then frontier, never fast.
  assert.equal(chooseSession(fleet, { role: 'worker', host: HOST, prefer: 'strong' }, now).account?.name, 'pi-strong');
  assert.equal(chooseSession(fleet, { role: 'worker', host: HOST, prefer: 'strong', exclude: ['pi-strong'] }, now).account?.name, 'claude-frontier');
  assert.equal(chooseSession(fleet, { role: 'worker', host: HOST, prefer: 'strong', exclude: ['pi-strong', 'claude-frontier'] }, now).account?.name, 'pi-frontier');

  // Empty role and fast-only role: strong preference returns nothing and chooseSession waits instead of launching fast.
  const emptyRole = registry([]);
  assert.deepEqual(workerOrder(emptyRole, emptyRole.roles[0]!, 'strong'), []);
  assert.equal(chooseSession(emptyRole, { role: 'worker', host: HOST, prefer: 'strong' }, now).account, null);

  const fastOnly = registry(['pi-fast', 'claude-fast']);
  assert.deepEqual(workerOrder(fastOnly, fastOnly.roles[0]!, 'strong'), []);
  assert.equal(chooseSession(fastOnly, { role: 'worker', host: HOST, prefer: 'strong' }, now).account, null);

  // When every strong account is at its session limit and only a fast Pi account is free, strong still waits.
  const onlyFastFree = registry(['claude-strong', 'pi-fast'], 4);
  onlyFastFree.accounts.find(entry => entry.name === 'claude-strong')!.maxSessions = 1;
  onlyFastFree.sessions = [live('claude-strong', 'GY-1')];
  assert.equal(chooseSession(onlyFastFree, { role: 'worker', host: HOST, prefer: 'strong', work: 'GY-2' }, now).account, null);

  // Missing model lookup or unknown account defaults to strong (not silently dropped as fast).
  const missingLookup = registry(['ghost', 'pi-fast', 'pi-strong']);
  missingLookup.models = missingLookup.models.filter(model => model.name !== 'pi-strong');
  assert.deepEqual(workerOrder(missingLookup, missingLookup.roles[0]!, 'strong'), ['ghost', 'pi-strong']);
  const missingChoice = chooseSession(missingLookup, { role: 'worker', host: HOST, prefer: 'strong' }, now);
  assert.equal(missingChoice.skipped[0]?.account, 'ghost');
  assert.match(missingChoice.skipped[0]?.reason ?? '', /not a registered account/);

  // fleetOrder's matching rule: strong worker preference keeps strong/frontier accounts (Pi included) and drops fast models;
  // fast/null preference and non-worker roles keep fast models.
  const onlyStrong = registry(['claude-strong']);
  assert.deepEqual(fleetOrder(onlyStrong, onlyStrong.roles[0]!, 'strong'), ['pi-strong', 'pi-frontier', 'claude-frontier', 'codex-strong']);
  assert.deepEqual(fleetOrder(onlyStrong, onlyStrong.roles[0]!, 'fast'), ['pi-strong', 'pi-frontier', 'pi-fast', 'claude-frontier', 'claude-fast', 'codex-strong']);
  assert.deepEqual(fleetOrder(onlyStrong, onlyStrong.roles[0]!, null), ['pi-strong', 'pi-frontier', 'pi-fast', 'claude-frontier', 'claude-fast', 'codex-strong']);
  assert.deepEqual(fleetOrder(onlyStrong, { name: 'reviewer', accounts: ['claude-strong'] }, 'strong'), ['pi-strong', 'pi-frontier', 'pi-fast', 'claude-frontier', 'claude-fast', 'codex-strong']);
});

test('unit:tests/worker-order-by-model-tier.test.ts — a fast preference puts fast-tier accounts first, then the rest in the role\'s order', () => {
  const fleet = registry(['claude-frontier', 'pi-strong', 'claude-fast', 'pi-fast', 'claude-strong']);
  assert.deepEqual(workerOrder(fleet, fleet.roles[0]!, 'fast'), ['claude-fast', 'pi-fast', 'claude-frontier', 'pi-strong', 'claude-strong']);
  assert.equal(chooseSession(fleet, { role: 'worker', host: HOST, prefer: 'fast' }, now).account?.name, 'claude-fast');

  // Zero fast accounts or all fast accounts preserve the role's order.
  const noFast = registry(['claude-frontier', 'pi-strong', 'claude-strong']);
  assert.deepEqual(workerOrder(noFast, noFast.roles[0]!, 'fast'), ['claude-frontier', 'pi-strong', 'claude-strong']);
  const allFast = registry(['pi-fast', 'claude-fast']);
  assert.deepEqual(workerOrder(allFast, allFast.roles[0]!, 'fast'), ['pi-fast', 'claude-fast']);

  // No preference and non-worker roles keep the stored order untouched.
  assert.deepEqual(workerOrder(fleet, fleet.roles[0]!, null), fleet.roles[0]!.accounts);
  assert.deepEqual(workerOrder(fleet, { name: 'reviewer', accounts: fleet.roles[0]!.accounts }, 'fast'), fleet.roles[0]!.accounts);
  assert.deepEqual(workerOrder(fleet, { name: 'reviewer', accounts: fleet.roles[0]!.accounts }, 'strong'), fleet.roles[0]!.accounts);
});

test('unit:tests/worker-order-by-model-tier.test.ts — a reworked item whose strong accounts are all at their session limit is dispatched to a strong-tier Pi account in the create-work-item flow instead of waiting', { timeout: 120_000 }, async () => {
  const workers = await headlessWorkers('worker-order-by-model-tier', 120, 'tier-builder', false);
  const admin = { id: 'fixture-admin', role: 'admin' as const };
  const coordinator = { id: 'mainworks-master', role: 'coordinator' as const };
  const workerPrincipal = { id: 'worker-a', role: 'worker' as const };
  try {
    const binDir = await temporaryDirectory('pi-bin', workers.root);
    const claudeHome = await temporaryDirectory('claude-a', workers.root);
    const codexHome = await temporaryDirectory('codex-a', workers.root);
    await writeFile(join(claudeHome, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-key' } }));
    await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-key' }));
    const piFastHome = await piHome({ dir: await temporaryDirectory('pi-fast', workers.root), authKey: 'fixture-key' });
    const piStrongHome = await piHome({ dir: await temporaryDirectory('pi-strong', workers.root), authKey: 'fixture-key' });
    await writePiStub({ binDir, expectedKey: 'fixture-key', providerModel: ['zai', 'glm-5.4'], model: 'glm-5.4', mode: 'submit' });

    const runtimes = [
      ...proposedRuntimes.filter(runtime => runtime.name === 'claude' || runtime.name === 'codex').map(runtime => structuredClone(runtime)),
      piRuntime(binDir, `${binDir}:/usr/bin:/bin`),
    ];
    await workers.registry.mutate(coordinator, 'apply', {
      runtimes,
      models: [
        { name: 'opus', id: 'claude-opus-5', capability: { tier: 'strong' } },
        { name: 'gpt', id: 'gpt-5', capability: { tier: 'strong' } },
        { name: 'glm-fast', id: 'zai/glm-5.3-flash', capability: { tier: 'fast' } },
        { name: 'glm-strong', id: 'zai/glm-5.4', capability: { tier: 'strong' } },
      ],
      accounts: [
        { name: 'claude-a', runtime: 'claude', model: 'opus', maxSessions: 1, credential: { host: workers.hostId, home: claudeHome } },
        { name: 'codex-a', runtime: 'codex', model: 'gpt', maxSessions: 1, credential: { host: workers.hostId, home: codexHome } },
        { name: 'pi-fast', runtime: 'pi', model: 'glm-fast', maxSessions: 10, credential: { host: workers.hostId, home: piFastHome } },
        { name: 'pi-strong', runtime: 'pi', model: 'glm-strong', maxSessions: 2, credential: { host: workers.hostId, home: piStrongHome } },
      ],
      roles: [{ name: 'worker', accounts: ['claude-a', 'codex-a', 'pi-fast', 'pi-strong'], concurrency: 4 }],
      reason: 'GY-5796 strong-tier Pi dispatch fixture',
    }, randomUUID());
    await workers.registry.observe(coordinator, {
      host: workers.hostId,
      observations: ['claude-a', 'codex-a', 'pi-fast', 'pi-strong'].map(account => ({
        account, quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null },
      })),
    }, randomUUID());

    // Create a normal-path item through the real create-work-item flow and send it through two submitted rework
    // rounds so workerPreference computes 'strong' from real item history rather than a hardcoded prefer flag.
    const baseHead = execFileSync('git', ['-C', workers.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const createReworked = async (title: string) => {
      const created = await workers.api(admin, 'POST', 'work', {
        title, why: 'Strong-preferred reworked items should use idle strong-tier Pi accounts.',
        simplest: 'Order worker accounts by model tier.',
        description: 'Updates src/model/worker-preference.ts.',
        type: 'bug', priority: 1,
        criteria: [{ id: 'AC-1', text: 'src/model/worker-preference.ts handles model tier', proofs: ['e2e:pi-account-builds'] }],
        policy: { checks: ['test'], review: false },
      });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const ready = await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'release for test' });
      assert.equal(ready.status, 200, JSON.stringify(ready.body));
      const branch = `mainworks/${created.body.key.toLowerCase()}-1`;
      const worktreePath = join(workers.root, '.mainworks', 'worktrees', `${created.body.key}-1`);
      for (const round of [1, 2]) {
        const claimed = await workers.api(workerPrincipal, 'POST', `work/${created.body.id}/claim`, {});
        assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
        const workspace = await workers.api(workerPrincipal, 'POST', `work/${created.body.id}/workspace`, { epoch: claimed.body.epoch, host: workers.hostId, path: worktreePath, branch });
        assert.equal(workspace.status, 200, JSON.stringify(workspace.body));
        const submittedRound = await workers.api(workerPrincipal, 'POST', `work/${created.body.id}/submit`, { epoch: claimed.body.epoch, head: baseHead });
        assert.equal(submittedRound.status, 200, JSON.stringify(submittedRound.body));
        const reworked = await workers.api(admin, 'POST', `work/${created.body.id}/rework`, { reason: `rework round ${round}`, previousWorkerStopped: true });
        assert.equal(reworked.status, 200, JSON.stringify(reworked.body));
      }
      return workers.stored(created.body.id);
    };

    const reworked = await createReworked('Reworked item goes to strong-tier Pi');
    assert.equal(reworked.pipeline?.reworkRounds, 2);

    // Fill both non-Pi strong accounts to their 1-session limit and give pi-strong 1 of its 2 sessions,
    // so plan spread ties in role order and tries claude-a and codex-a before pi-strong while pi-fast sits idle.
    const fill = async (workKey: string, exclude: string[] = []) => {
      const chosen = await workers.registry.select(coordinator, { host: workers.hostId, role: 'worker', work: workKey, principal: workerPrincipal.id, group: null, exclude, observations: [] }, randomUUID());
      assert.equal(chosen.selected, true, chosen.reason);
      return (chosen.account as { name: string }).name;
    };
    assert.deepEqual([await fill('GY-9001'), await fill('GY-9002'), await fill('GY-9003', ['pi-fast'])], ['claude-a', 'codex-a', 'pi-strong']);

    // Dispatching the reworked item passes over capped claude-a and codex-a, excludes pi-fast, selects pi-strong and runs it to submitted.
    const launched = await workers.dispatch(reworked, 5000, { probe: { quota: false, cacheMs: 0 } });
    assert.equal(launched.runtime, 'pi');
    assert.equal(launched.account?.environment, 'pi-strong');
    assert.equal(launched.account?.prefer, 'strong');
    const skippedAccounts = launched.account?.skipped.map(entry => entry.environment) ?? [];
    assert.deepEqual(skippedAccounts, ['claude-a', 'codex-a'], `both capped strong accounts were passed over without trying pi-fast: ${JSON.stringify(launched.account?.skipped)}`);
    const submitted = await workers.submitted(reworked.id, launched.epoch);
    assert.equal(submitted.submission?.epoch, launched.epoch);
    const worktree = submitted.workspaces.at(-1)!.path;
    const head = submitted.candidate?.sha ?? execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(execFileSync('git', ['-C', worktree, 'show', `${head}:change.txt`], { encoding: 'utf8' }), 'built by pi\n');

    // Fill pi-strong to its 2-session limit so every strong account is capped and only pi-fast remains idle:
    // a second reworked strong item waits instead of launching pi-fast.
    assert.equal(await fill('GY-9004', ['pi-fast']), 'pi-strong');
    const waiting = await createReworked('Reworked item waits when only fast Pi is free');
    await assert.rejects(
      () => workers.dispatch(waiting, 5000, { probe: { quota: false, cacheMs: 0 } }),
      error => error instanceof NoHealthyAccountError && /session limit/.test(error.message) && !error.message.includes('pi-fast'),
      'strong-preferred item waits rather than falling back to fast-tier Pi',
    );
    const registryAfter = await workers.registry.document(coordinator);
    const refusal = registryAfter.refusals.at(-1);
    assert.equal(refusal?.work, waiting.key);
    assert.deepEqual(refusal?.skipped.map(entry => entry.account), ['claude-a', 'codex-a', 'pi-strong']);
  } finally {
    await workers.stop();
  }
});
