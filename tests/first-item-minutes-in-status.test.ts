import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { api, apiOk } from './helpers/api.js';
import { loopConfigWithToken } from './helpers/loop-fixture.js';
import { masterStatus } from '../src/cli/master-status.js';
import { defaultChildRun } from '../src/child-runner.js';
import { isHerdrCommand } from '../src/master/herdr.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { mergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { mergeOne } from '../src/merge-writer/executor.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { firstTaskInput } from '../src/model/first-run.js';
import type { Engine } from '../src/engine.js';
import type { Work } from '../src/model.js';

const admin = { id: 'owner', role: 'admin' as const }, worker = { id: 'builder', role: 'worker' as const };
const adminToken = 'a'.repeat(40), loopToken = 'l'.repeat(40);
let engine: Engine, url: string, root: string, scratch: string;
useTestStore('first-item-minutes', { repository: 'owner/new-install', credentials: [
  { ...admin, token: adminToken }, { ...worker, token: 'w'.repeat(40) }, { id: 'loop', role: 'coordinator', token: loopToken },
] }, async ctx => {
  ({ engine, url } = ctx);
  scratch = await temporaryDirectory('first-item-minutes');
  ({ root } = await gitRepo({ root: join(scratch, 'checkout'), files: { 'README.md': '# New repository\n' } }));
  git(root, 'init', '--bare', '-q', join(scratch, 'origin.git'));
  git(root, 'remote', 'add', 'origin', join(scratch, 'origin.git'));
  git(root, 'push', '-qu', 'origin', 'main');
  engine.gitRunner = gitRunnerFor(root); engine.baseBranch = 'main';
});
const call = (path: string, body?: unknown) => apiOk(url, loopToken, path, { body });
const execute = (actor: typeof admin | typeof worker, command: Parameters<Engine['execute']>[1], id: string | null, body: unknown) => engine.execute(actor, command, id, body, randomUUID());

test('unit:first-item-minutes-in-status — a new repository lands its first released item; status reads real release and merge events, including holds, refused writes and later items', async () => {
  const policy = repositoryPolicy();
  setRepositoryPolicy({ ...policy, e2e: { ...policy.e2e, pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  try {
    const { config } = await loopConfigWithToken('first-item-status', { url, repository: 'owner/new-install', hostId: 'test-host', run: { mergeWriter: { deployKeyFile: join(scratch, 'unused-local-key') } } });
    const report = async (read = call) => await masterStatus(root, config, read,
      (command, args, options) => isHerdrCommand(command) ? JSON.stringify({ agents: [] }) : defaultChildRun(command, args, options)) as any;
    const waiting = 'First item: no first item has merged yet';
    assert.equal((await report()).firstItem, waiting);
    const create = (title: string) => execute(admin, 'create', null, { type: 'chore', title, why: 'Show the installed version.', simplest: 'One text file.', criteria: [{ id: 'AC-1', text: 'Version is shown', proofs: ['unit:version', `e2e:${title.toLowerCase().replaceAll(' ', '-')}`] }] });
    const draft = await create('An older unreleased draft');
    await call('first-run/issues', { issues: [{ number: 1, title: 'Show version', body: 'Show the version in a file.', labels: ['small'], url: 'https://github.com/owner/new-install/issues/1' }] });
    const offered = await call('first-run/issues');
    const first = await apiOk(url, adminToken, 'work', { body: firstTaskInput(offered.issues[0]) });
    const refused = await api(url, 'w'.repeat(40), `work/${first.id}/ready`, { body: {} });
    assert.equal(refused.status, 403);
    assert.equal((await report()).firstItem, waiting);
    await execute(admin, 'ready', first.id, {});
    await delay(3100);
    await execute(admin, 'hold', first.id, { reason: 'Pause before implementation' });
    await execute(admin, 'ready', first.id, {});
    const submit = async (item: Work, name: string) => {
      const claimed = await execute(worker, 'claim', item.id, {});
      const branch = `mainworks/${item.key.toLowerCase()}-1`;
      const workspace = await temporaryDirectory(`first-item-${name}`, scratch);
      await execute(worker, 'workspace', item.id, { epoch: claimed.epoch, host: 'test-host', path: workspace, branch });
      git(root, 'worktree', 'add', '-qb', branch, workspace, 'origin/main');
      await writeFile(join(workspace, `${name}.txt`), 'v1\n');
      await mkdir(join(workspace, 'e2e/cases'), { recursive: true });
      for (const proof of item.criteria.flatMap(c => c.proofs).filter(p => p.startsWith('e2e:'))) {
        const id = proof.slice(4);
        await writeFile(join(workspace, 'e2e/cases', `${id}.json`), JSON.stringify({ id, title: name, steps: [{ kind: 'command', name: 'version file', run: `test -s ${name}.txt` }] }));
      }
      git(workspace, 'add', '.'); git(workspace, 'commit', '-qm', name);
      const submitted = await execute(worker, 'submit', item.id, { epoch: claimed.epoch, head: git(workspace, 'rev-parse', 'HEAD') });
      if (item.type === 'feature') {
        assert.equal(git(workspace, 'show', `HEAD:${name}.txt`), 'v1');
        await call(`work/${item.id}/product-review`, { reviewer: 'product-reviewer', sha: submitted.candidate!.sha, baseSha: submitted.candidate!.baseSha, verdict: 'approved', findings: 'The committed version file shows v1.' });
      }
      return (await engine.store.workItem(item.id))!;
    };
    const writer = mergeWriterReads(config, root, defaultChildRun, { base: scratch,
      record: (item, event) => call(`work/${item.id}/merge-record`, event) });
    const later = await create('Later release');
    await execute(admin, 'ready', later.id, {});
    assert.equal((await mergeOne(writer, await submit(later, 'later'))).outcome, 'merged');
    assert.equal((await report()).firstItem, waiting, 'a later item merging does not replace the first release');
    assert.equal((await mergeOne(writer, await submit(first, 'first'))).outcome, 'merged');
    const released = await call(`events?work=${first.id}&kind=ready&order=asc&limit=1`);
    const merged = await call(`events?work=${first.id}&kind=merge-writer.delivered&order=asc&limit=1&payload=details`);
    const minutes = Math.round((Date.parse(merged[0].details.mergedAt) - Date.parse(released[0].created_at)) / 6000) / 10;
    assert.ok(minutes > 0, 'includes the real delay before hold and re-release');
    const line = `First item: ${minutes} min from release to merge`;
    assert.equal((await report()).firstItem, line);
    const delivered = (await engine.store.workItem(first.id))!;
    assert.equal(git(root, '--git-dir', join(scratch, 'origin.git'), 'rev-parse', 'main'), delivered.delivery!.mergeSha);
    await execute(admin, 'ready', draft.id, {});
    assert.equal((await mergeOne(writer, await submit(draft, 'draft'))).outcome, 'merged');
    assert.equal((await report()).firstItem, line, 'later merges do not change the first release');
    for (const kind of ['ready', 'merge-writer.delivered']) {
      const failedRead = await report(async path => { if (path.startsWith('events?') && path.includes(`kind=${kind}`)) throw new Error('ledger unavailable'); return call(path); });
      assert.equal(failedRead.firstItem, 'First item: timing unavailable; retry status');
    }
    assert.equal((await report()).firstItem, line, 'a recovered history read shows the recorded timing again');
  } finally { setRepositoryPolicy(policy); }
});
