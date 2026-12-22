// GY-5416: the serving and health readers left deploy-watch.ts for deploy-serving.ts, and deploy-watch.ts re-exports them.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
// The new module loads first: it and deploy-watch.ts import each other, and a status read that reaches it before the deploy loop must still load.
import * as serving from '../src/deploy-serving.js';
import * as deployWatch from '../src/deploy-watch.js';
import { deployOnce } from '../src/deploy-watch.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import type { Work } from '../src/model/work.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
/** A declaration of `name` in a module, not its mention in a re-export list. */
const declaration = (name: string) => new RegExp(`^(?:export\\s+)?(?:async\\s+)?(?:function|const|let|interface|type)\\s+${name}\\b`, 'm');

test('unit:deploy-serving-readers — every reader is declared in deploy-serving.ts alone, and deploy-watch.ts re-exports this same module', () => {
  const moved = source('deploy-serving.ts'), watch = source('deploy-watch.ts');
  const types = [...moved.matchAll(/^export (?:interface|type) (\w+)/gm)].map(match => match[1]!);
  for (const name of [...Object.keys(serving), ...types]) {
    assert.match(moved, declaration(name), `deploy-serving.ts declares ${name}`);
    assert.doesNotMatch(watch, declaration(name), `deploy-watch.ts no longer declares ${name}`);
  }
  for (const name of Object.keys(serving)) assert.equal((deployWatch as Record<string, unknown>)[name], (serving as Record<string, unknown>)[name], `${name} is one function under both import paths, so its caches are shared`);
});

test('integration:deploy-serving-readers — a real deploy pass leaves the records the readers report through deploy-serving.ts: the served tip behind main, main\'s declaration, the toplevel, and the health endpoint while it answers', async () => {
  let answer = '';
  const { url, close } = await listen((request, response) => {
    if (request.url === '/version' && answer) response.end(answer);
    else { response.statusCode = 500; response.end('down'); }
  });
  try {
    const repository = 'owner/app';
    const appConfig = (healthUrl?: string) => JSON.stringify({
      ...(healthUrl ? { app: { healthUrl } } : {}),
      e2e: { serve: { command: 'node server.mjs', url: 'http://127.0.0.1:43911/' } },
      featureMap: [{ name: 'Ledger', url: '/ledger', traps: [] }],
    });
    const { root } = await gitRepo({ label: 'deploy-serving-readers', files: { 'README.md': 'base\n', 'mainworks.json': appConfig() } });
    const base = git(root, 'rev-parse', 'HEAD');
    writeFileSync(join(root, 'README.md'), 'one more\n');
    git(root, 'commit', '-qam', 'one more');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'and another');
    const main = git(root, 'rev-parse', 'HEAD');
    const runner = gitRunnerFor(root);
    const read = async (args: readonly string[]) => git(root, ...args);
    const failing = async () => { throw new Error('git died'); };
    const done = (mergeSha: string) => ({ key: 'GY-9', stage: 'done', delivery: { mergeSha } }) as unknown as Pick<Work, 'key' | 'stage' | 'delivery'>;
    const onboarding = { onboarded: true, fault: null, features: [{ name: 'Ledger', url: '/ledger', traps: [] }] };

    // Nothing deployed and no endpoint declared: unconfigured and nothing live, while main's tip and declaration already read.
    assert.deepEqual(await serving.managedDeploy(repository, 'main', root, runner), { repository, configured: false, tip: null, at: null, main, pending: null });
    const before = await serving.servingReport(root, repository, 'main', read);
    assert.deepEqual([before.unconfigured, before.commit, before.deployedAt, before.main, before.pending, before.failedDeploy, before.serve], [true, null, null, main, null, null, null]);
    assert.deepEqual(before.onboarding, onboarding, "main's declaration, read from its commit");
    assert.equal(serving.healthUrlIn(root), null);
    assert.equal(await serving.observedServing(root), null);
    assert.equal(await serving.liveRelease(root, null, main, [done(main)], read), null);
    assert.equal(serving.repositoryToplevel(root), git(root, 'rev-parse', '--show-toplevel'));

    // One real deploy pass writes this repository's deploy record at the base commit.
    assert.equal(await deployOnce(deployWatch.deployRecordPath(root), deployPorts(base, ''), () => {}, repository), 'deployed');
    const at = deployWatch.readDeployRecord(deployWatch.deployRecordPath(root))!.at;
    assert.deepEqual(await serving.managedDeploy(repository, 'main', root, runner), { repository, configured: true, tip: base, at, main, pending: 2 });
    const after = await serving.servingReport(root, repository, 'main', read);
    assert.deepEqual([after.unconfigured, after.commit, after.deployedAt, after.atMain, after.pending, after.failedDeploy, after.serve], [false, base, at, false, 2, null, null]);
    assert.deepEqual(after.onboarding, onboarding);
    assert.deepEqual(await serving.liveRelease(root, base, main, [done(main)], read), { commit: base, waiting: ['GY-9'] }, 'the deploy record names the live commit while no endpoint does');

    // The app declares app.healthUrl and it answers main: it names the live commit over the deploy record.
    answer = main;
    writeFileSync(join(root, 'mainworks.json'), appConfig(`${url}/version`));
    assert.equal(serving.healthUrlIn(root), `${url}/version`);
    const observed = await serving.observedServing(root);
    assert.deepEqual([observed?.commit, observed?.stale], [main, false]);
    assert.equal(await serving.countedServing(root, base), main);
    assert.deepEqual(await serving.liveRelease(root, base, main, [done(main)], read), { commit: main, waiting: [] });

    // The endpoint fails: no observation stands in for it, and the served commit is what remains.
    writeFileSync(join(root, 'mainworks.json'), appConfig(`${url}/down`));
    assert.equal(await serving.observedServing(root), null);
    assert.equal(await serving.countedServing(root, base), base);
    // A git that fails reads as no main and no live commit, never as a guess.
    assert.deepEqual(await serving.readMainAndPending(root, 'main', base, failing), { main: null, pending: null });
    assert.equal(await serving.liveRelease(root, base, main, [done(main)], failing), null);
    assert.deepEqual(await serving.managedDeploy(repository, 'main', root, failing), { repository, configured: true, tip: base, at, main: null, pending: null });
    assert.equal(await serving.configJsonAt(failing, main), appConfig(), "a commit's declaration is read once, so a later git failure cannot change it");
    await assert.rejects(serving.configJsonAt(failing, 'c'.repeat(40)), /git died/);
  } finally { await close(); }
});
