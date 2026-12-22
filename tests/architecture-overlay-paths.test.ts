import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runCycle } from '../src/daemon/cycle.js';
import type { ArchitectureEffects } from '../src/daemon/architecture-step.js';
import type { Principal } from '../src/model.js';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { apiOk, api } from './helpers/api.js';
import { gitRepo, git } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import type { Engine } from '../src/engine.js';

// GY-3037: items filed here owe an e2e proof; declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-4976: the loop posts the paths each live attempt worktree on its host changed, and the
// overlays read places the item at the component those paths fall in; an item whose worktree is
// on another host waits in the lobby with the reason.

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
const coordinator: Principal = { id: 'loop-a', role: 'coordinator' };
const viewer: Principal = { id: 'viewer', role: 'reader' };
const credentials = [operator, coordinator, viewer].map(principal => ({ ...principal, token: `${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(entry => entry.id === principal.id)!.token;

let url = '', engine: Engine;
useTestStore('architecture-overlay-paths', { leaseSeconds: 7200, repository: 'owner/project', principals: [operator, worker, coordinator, viewer], credentials }, ctx => { ({ url, engine } = ctx); });

test('integration:architecture-overlay-paths — a live worktree\'s uncommitted and unpushed changes under src/merge-writer place its item at the merge-writer component within one cycle; a remote item is in the lobby with the reason', async () => {
  const repo = await gitRepo({ label: 'overlay-base', files: {
    'package.json': '{"name":"fixture"}\n',
    'src/merge-writer/push.ts': "export const push = 1;\n",
    'src/merge-writer/trial.ts': "export const trial = 1;\n",
    'src/store/rows.ts': "export const rows = 1;\n",
  } });
  const proofs = ['integration:fixture', 'e2e:fixture'];
  const local = await lifecycle(engine, operator, { type: 'feature', title: 'Teach the merge writer to retry', criteria: [{ id: 'AC-1', text: 'Retries', proofs }] }, { claim: worker });
  const space = join(await temporaryDirectory('overlay-worktree'), `${local.key}-1`);
  repo.git('worktree', 'add', '-q', '-b', `mainworks/${local.key.toLowerCase()}-1`, space, 'main');
  await engine.execute(worker, 'workspace', local.id, { epoch: local.epoch, host: 'machine-a', path: space, branch: `mainworks/${local.key.toLowerCase()}-1` }, `ws-${local.id}`);
  // One commit not on the base (unpushed) and one uncommitted edit, both under src/merge-writer.
  mkdirSync(join(space, 'src/merge-writer'), { recursive: true });
  writeFileSync(join(space, 'src/merge-writer/retry.ts'), 'export const retry = 1;\n');
  git(space, 'add', '-A'); git(space, 'commit', '-qm', 'retry');
  writeFileSync(join(space, 'src/merge-writer/push.ts'), 'export const push = 2;\n');

  const remote = await lifecycle(engine, operator, { type: 'feature', title: 'Tidy the store', criteria: [{ id: 'AC-1', text: 'Tidy', proofs }] }, { claim: { ...worker, id: 'agent-b' } as Principal, workspace: { host: 'remote-b' } });

  const posted: unknown[] = [];
  const effects: ArchitectureEffects = {
    repo: repo.root, ref: 'refs/heads/main', repository: 'owner/project', cacheDir: await temporaryDirectory('overlay-cache'),
    postGraph: async () => {},
    postOverlays: async body => { posted.push(body); await apiOk(url, token(coordinator), 'architecture/overlays', { body }); },
  };
  const config = loopConfig({ hostId: 'machine-a' });
  const snapshot = async () => { const read = await apiOk(url, token(coordinator), 'work-snapshot?view=coordination'); return { work: read.work, now: read.now ?? new Date().toISOString() }; };
  await runCycle(config, loopState(config), loopEffects({ snapshot, architecture: effects }), Date.now, undefined, () => {});
  assert.equal(posted.length, 1, 'one cycle posts the overlays');

  const read = await apiOk(url, token(viewer), 'architecture/overlays');
  const placed = read.items.find((entry: { key: string }) => entry.key === local.key);
  assert.deepEqual(placed.paths, ['src/merge-writer/push.ts', 'src/merge-writer/retry.ts']);
  assert.deepEqual(placed.components.map((entry: { name: string }) => entry.name), ['src/merge-writer']);
  assert.equal(placed.lobby, null);
  assert.equal(placed.host, 'machine-a');
  const lobby = read.items.find((entry: { key: string }) => entry.key === remote.key);
  assert.deepEqual({ components: lobby.components, paths: lobby.paths, lobby: lobby.lobby },
    { components: [], paths: [], lobby: 'No files observed: no loop has read its worktree on remote-b' });

  // The worktree's edits are discarded: the next cycle's post clears its placement.
  git(space, 'checkout', '-q', '--', '.'); git(space, 'reset', '-q', '--hard', 'main');
  await runCycle(config, loopState(config), loopEffects({ snapshot, architecture: effects }), Date.now, undefined, () => {});
  const after = (await apiOk(url, token(viewer), 'architecture/overlays')).items.find((entry: { key: string }) => entry.key === local.key);
  assert.deepEqual({ paths: after.paths, lobby: after.lobby }, { paths: [], lobby: 'Its worktree has no changes yet' });

  assert.equal((await api(url, token(viewer), 'architecture/overlays', { body: { repository: 'owner/project', host: 'machine-a', overlays: [] } })).status, 403, 'only the loop posts overlays');
});
