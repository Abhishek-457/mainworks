import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import { runAutonomyCommand, type AutonomyDependencies } from '../src/master/autonomy.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { ownerHoldRefusal } from '../src/model/loop-owned.js';
import { emptyProjectMemory, updateProjectMemoryFromWork } from '../src/model/project-memory.js';
import type { Store } from '../src/store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { apiOk } from './helpers/api.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

const repository = 'owner/unblock-closes-request';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const implementer: Principal = { id: 'implementer', role: 'worker', sessionKind: 'ai' };
const roster = [operator, coordinator, implementer];
const credentials = roster.map(principal => ({ ...principal, token: `unblock-req-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
const master = { id: 'master-operator', token: `master-operator-${'m'.repeat(32)}`, capabilities: [] };
let store: Store, engine: Engine, url: string;
let masterRoot: string, credentialDirectory: string, config: MasterConfig;

const call = (credential: string, path: string, body?: unknown) => apiOk(url, credential, path, { body });
const dependencies = (): AutonomyDependencies => ({
  readSecret: async () => '',
  agents: () => [],
  daemonLock: async () => null,
  coordinator: path => call(token(coordinator), path),
});

async function parkedItem(title: string, kind: 'goals-and-priorities' | 'money-or-accounts' | 'credentials-for-people', needed: string, ask: string, recommendation: string) {
  let work = await call(master.token, 'work', {
    why: 'w', simplest: 's', title, type: 'bug', description: `Why ${title}`,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works', 'e2e:fixture'] }],
    reason: 'Operator goal',
  }) as Work;
  work = await engine.execute(operator, 'ready', work.id, { reason: 'Next by priority' }, randomUUID());
  work = await engine.execute(implementer, 'claim', work.id, {}, randomUUID());
  return await call(token(implementer), `work/${work.id}/park`, {
    epoch: work.epoch,
    kind,
    needed,
    ask,
    recommendation,
    why: 'The worker cannot resolve this without guidance.',
    reason: `Parked on ${kind}`,
  }) as Work;
}

const status = () => masterStatusReport(masterRoot, config, path => call(token(coordinator), path));

useTestStore('unblock-closes-requirements-request', { repository, credentials }, async ctx => {
  ({ store, engine, url } = ctx);
  await call(token(operator), 'operator-agents', {
    id: master.id, displayName: master.id, capabilities: master.capabilities,
    scope: { repositories: [repository], workItems: ['*'] }, token: master.token,
    reason: 'Onboarding provisions agent identities',
  });
  masterRoot = await temporaryDirectory('unblock-req-root');
  await gitRepo({ root: masterRoot });
  await writeFile(join(masterRoot, '.gitignore'), '.mainworks/\n');
  ({ directory: credentialDirectory, config } = await loopConfigWithToken('unblock-req-credentials', {
    url, repository, hostId: 'unblock-req-host', masterAgentName: 'mainworks-master-unblock-req',
  }, token(coordinator)));
  const operatorToken = join(credentialDirectory, 'master-operator.token');
  await writeFile(operatorToken, master.token, { mode: 0o600 });
  config = { ...config, operatorAgent: { id: master.id, credentialFile: operatorToken } };
});

test('integration:unblock-closes-requirements-request — lead unblock closes an open goals-and-priorities request with the unblock reason and clears lead status owner ask and waits-on-you', async () => {
  const parked = await parkedItem(
    'Proof rename decision filed as goals-and-priorities',
    'goals-and-priorities',
    'Rebind the proof to the renamed file or allow that one test file to spell the old name',
    'Should we point the proof at the renamed file?',
    'Approve this plan',
  );
  const requestId = parked.humanRequest!.id;

  const beforeStatus = await status();
  assert.ok(beforeStatus.ownerAsks.some(line => line.includes(parked.key)), 'before unblock, lead status lists an owner ask for the item');
  assert.ok(beforeStatus.attention.some(entry => entry.subject === parked.key && /waits on you/i.test(entry.text)), 'before unblock, lead status shows waits on you');

  const reason = 'Lead updated the proof binding in requirements';
  const unblocked = await runAutonomyCommand(masterRoot, config, 'unblock', [parked.key, reason], dependencies()) as Work;

  assert.equal(unblocked.blocker, null, 'blocker is cleared');
  assert.equal(unblocked.humanRequest, null, 'open goals-and-priorities request is closed');
  const closed = unblocked.humanRequests?.find(entry => entry.id === requestId);
  assert.ok(closed?.answer, 'closed request is recorded in humanRequests with an answer');
  assert.equal(closed!.answer!.outcome, 'withdrawn', 'closed as withdrawn, not as an owner answer');
  assert.equal(closed!.answer!.text, reason, 'closed with the unblock reason');
  assert.equal(closed!.answer!.by, master.id, 'recorded as the Lead operator-agent decision');

  const afterStatus = await status();
  assert.equal(afterStatus.ownerAsks.some(line => line.includes(parked.key)), false, 'lead status shows no owner ask for the unblocked item');
  assert.equal(afterStatus.attention.some(entry => entry.subject === parked.key && /waits on you/i.test(entry.text)), false, 'lead status shows no waits-on-you line for the unblocked item');

  const humanRequests = await call(token(operator), 'human-requests') as { requests: { work: string }[] };
  assert.equal(humanRequests.requests.some(row => row.work === parked.key), false, 'human-requests no longer lists the item');

  const board = await call(token(operator), 'board') as { groups: Record<string, { key: string }[]> };
  assert.equal((board.groups['needs-you'] ?? []).some(entry => entry.key === parked.key), false, 'board no longer places the item in needs-you');

  // Closing via lead unblock must not act as an owner answer for owner holds or project memory.
  assert.ok(ownerHoldRefusal({ ...unblocked, title: `Owner hold: ${unblocked.title}` }, { id: master.id, role: 'operator-agent' }), 'withdrawn request does not lift an owner hold');
  const memory = updateProjectMemoryFromWork(emptyProjectMemory(new Date().toISOString()), [unblocked], Date.now());
  assert.equal(memory.notes.some(note => note.id === requestId), false, 'withdrawn request does not enter project memory as an owner answer');
});

test('integration:unblock-closes-requirements-request — lead unblock still closes an open goals-and-priorities request even when blocker is already null', async () => {
  const parked = await parkedItem(
    'Already unblocked item with lingering request',
    'goals-and-priorities',
    'Pick whether the renamed file keeps the legacy helper export',
    'Keep the legacy helper export?',
    'Approve this plan',
  );
  // Simulate the GY-5025 state where blocker was cleared earlier while humanRequest stayed open.
  await store.pool.query("UPDATE work_items SET document=jsonb_set(document,'{blocker}','null'::jsonb) WHERE id=$1", [parked.id]);

  const reason = 'Requirements already updated; closing stale request';
  const unblocked = await runAutonomyCommand(masterRoot, config, 'unblock', [parked.key, reason], dependencies()) as Work;
  assert.equal(unblocked.humanRequest, null);
  assert.equal(unblocked.humanRequests?.at(-1)?.answer?.text, reason);
  assert.equal(unblocked.humanRequests?.at(-1)?.answer?.by, master.id);
});

test('integration:unblock-closes-requirements-request — lead unblock leaves money-or-accounts and credentials-for-people requests open', async () => {
  const money = await parkedItem(
    'Paid provider account needed',
    'money-or-accounts',
    'Approve the $10 monthly cap on the provider account',
    'Approve the $10 monthly cap?',
    'Approve, saying what you approved or set up…',
  );
  const creds = await parkedItem(
    'Operator credential needed',
    'credentials-for-people',
    'Issue a scoped deploy token for the staging operator',
    'Issue a staging deploy token?',
    'Provided credential',
  );

  const moneyAfter = await runAutonomyCommand(masterRoot, config, 'unblock', [money.key, 'Attempted unblock on money request'], dependencies()) as Work;
  const credsAfter = await runAutonomyCommand(masterRoot, config, 'unblock', [creds.key, 'Attempted unblock on credentials request'], dependencies()) as Work;

  assert.equal(moneyAfter.humanRequest?.id, money.humanRequest!.id, 'money-or-accounts request stays open');
  assert.equal(moneyAfter.humanRequest?.answer ?? null, null, 'money-or-accounts request remains unanswered');
  assert.equal(credsAfter.humanRequest?.id, creds.humanRequest!.id, 'credentials-for-people request stays open');
  assert.equal(credsAfter.humanRequest?.answer ?? null, null, 'credentials-for-people request remains unanswered');

  const afterStatus = await status();
  assert.ok(afterStatus.ownerAsks.some(line => line.includes(money.key)), 'lead status still shows owner ask for money-or-accounts');
  assert.ok(afterStatus.attention.some(entry => entry.subject === money.key && /waits on you/i.test(entry.text)), 'lead status still shows waits-on-you for money-or-accounts');
  assert.ok(afterStatus.ownerAsks.some(line => line.includes(creds.key)), 'lead status still shows owner ask for credentials-for-people');
  assert.ok(afterStatus.attention.some(entry => entry.subject === creds.key && /waits on you/i.test(entry.text)), 'lead status still shows waits-on-you for credentials-for-people');

  const humanRequests = await call(token(operator), 'human-requests') as { requests: { work: string }[] };
  assert.ok(humanRequests.requests.some(row => row.work === money.key), 'human-requests still lists money-or-accounts');
  assert.ok(humanRequests.requests.some(row => row.work === creds.key), 'human-requests still lists credentials-for-people');
});

test('integration:unblock-closes-requirements-request — lead unblock refuses an item with no blocker and no closable request', async () => {
  const work = await call(master.token, 'work', {
    why: 'w', simplest: 's', title: 'Unblocked item', type: 'bug', description: 'No blocker',
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works', 'e2e:fixture'] }],
    reason: 'Operator goal',
  }) as Work;
  await assert.rejects(
    runAutonomyCommand(masterRoot, config, 'unblock', [work.key, 'Nothing to clear'], dependencies()),
    /Task has no blocker to clear/,
  );
});
