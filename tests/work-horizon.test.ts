import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import type { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { MasterConfig, WorkerProfile } from '../src/master/profiles.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { runAutonomyCommand } from '../src/master/autonomy.js';
import type { Principal, Work } from '../src/model.js';
import { coordinationViewHeader } from '../src/server/work-view.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';

// Work items carry a now / next / later horizon: only 'now' items are released and dispatched.
const repository = 'owner/work-horizon';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const worker: Principal = { id: 'worker-a', role: 'worker', sessionKind: 'ai' };
const credentials = [operator, coordinator, worker].map(principal => ({ ...principal, token: `horizon-${principal.id}-${'x'.repeat(32)}` }));
const token = (id: string) => credentials.find(credential => credential.id === id)!.token;
const loopId = 'work-horizon-operator';
let engine: Engine, close: (() => Promise<void>) | undefined, url: string, checkout: string, config: MasterConfig, agentToken: string;

const call = (bearer: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
  apiOk(url, bearer, path, { method, body, headers: path === 'work-snapshot' ? { [coordinationViewHeader]: 'coordination' } : {} as Record<string, string> });
const reload = async (id: string): Promise<Work> => call(token(operator.id), 'GET', `work/${id}`);
const lead = (id: string, ...args: string[]) => runAutonomyCommand(checkout, config, id, args, {
  coordinator: path => call(token(coordinator.id), 'GET', path), readSecret: async () => '', agents: () => [], daemonLock: async () => null });

useTestStore('work-horizon', { leaseSeconds: 300, repository }, async ctx => {
  const root = await realpath(await temporaryDirectory('work-horizon'));
  ({ root: checkout } = await gitRepo({ root: join(root, 'checkout'), files: { 'README.md': '# Fixture\n' }, origin: true }));
  ({ engine } = ctx); engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  const secrets = await realpath(await temporaryDirectory('work-horizon-secrets'));
  agentToken = `loop-agent-${randomUUID()}`; const credentialFile = join(secrets, 'operator.token');
  await mkdir(secrets, { recursive: true }); await writeFile(credentialFile, agentToken); await chmod(credentialFile, 0o600);
  const profile = { name: 'one', principal: worker.id, agentName: 'agent-one', mode: 'launch', kind: 'claude', credentialFile: '/srv/one.token', agentArgs: [], approvals: 'auto', environment: {} } as WorkerProfile;
  ({ url, close } = await listen(server(engine, credentials)));
  config = loopConfig({ url, credentialFile: '/outside/c.token', cliPath: '/outside/mainworks.mjs', repository, hostId: 'h', masterAgentName: 'm', autoMerge: true, mergeMethod: 'merge',
    operatorAgent: { id: loopId, credentialFile }, workers: [profile, { ...profile, name: 'two', agentName: 'agent-two' }] });
  await call(token(operator.id), 'POST', 'operator-agents', { id: loopId, displayName: 'Loop', capabilities: [], scope: { repositories: [repository], workItems: ['*'] }, token: agentToken, reason: 'the loop applies its decisions' });
});
after(async () => { await close?.(); });

test('integration:work-horizon — a next item is never released or dispatched while a lower-priority now item is; lead horizon now makes it dispatchable with an attributed history event; an in-flight item stays now', async () => {
  const file = (title: string, priority: number, horizon?: string) => call(token(operator.id), 'POST', 'work', { why: 'w', simplest: 's', title, type: 'chore', description: 'A fixture item', priority,
    ...(horizon ? { horizon } : {}), criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:work-horizon', 'e2e:fixture'] }], policy: { checks: ['test'], review: true } }) as Promise<Work>;
  const now = await file('Low priority, now', 3), next = await file('Top priority, next', 0, 'next');
  assert.equal(now.horizon, undefined, 'an item filed without a horizon is now');
  assert.equal(next.horizon, 'next');

  const dispatched: string[] = [];
  const effects = loopEffects({
    snapshot: async () => { const snapshot = await call(token(coordinator.id), 'GET', 'work-snapshot'); return { work: snapshot.work as Work[], now: snapshot.now }; },
    release: (work, reason) => call(agentToken, 'POST', `work/${work.id}/ready`, { expectedRevision: work.revision, reason, by: 'loop' }),
    dispatch: async work => { dispatched.push(work.key); return undefined; },
  });
  const state = emptyDaemonState(config);

  // (a) The loop releases and dispatches the now item and leaves the next item in backlog.
  await runCycle(config, state, effects);
  assert.deepEqual(dispatched, [now.key]);
  assert.equal((await reload(next.id)).ready, false, 'a next item is not released');
  await assert.rejects(lead('release', next.key, 'Start it'), /on the next horizon/);

  // (b) Moving it to now makes it dispatchable, and history names the actor and reason.
  const moved = await lead('horizon', next.key, 'now', 'The owner wants it started');
  assert.equal(moved.horizon, 'now');
  await runCycle(config, state, effects);
  assert.ok(dispatched.includes(next.key), 'the item moved to now is dispatched');
  const event = (await call(token(operator.id), 'GET', `events?work=${next.id}&view=rows`)).find((row: { kind: string }) => row.kind === 'horizon');
  assert.ok(event, 'the horizon change is a history event');
  assert.match(JSON.stringify(event), new RegExp(loopId));
  assert.match(JSON.stringify(event), /The owner wants it started/);

  // (c) An item a worker holds cannot leave now.
  await call(token(worker.id), 'POST', `work/${now.id}/claim`, {});
  await assert.rejects(lead('horizon', now.key, 'later', 'Not yet'), /in flight, so it stays on the now horizon/);
  assert.equal((await reload(now.id)).horizon, undefined, 'a refused move writes nothing');
});
