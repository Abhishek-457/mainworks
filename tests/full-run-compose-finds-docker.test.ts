import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bootstrapGate, runDiagnostics } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { runTrialE2eCases, type TrialE2eCase } from '../src/merge-writer/e2e-trial.js';
import type { HostReading } from '../src/merge-writer/remote-shards.js';
import { trialEnvironment, trialHomeVariables } from '../src/merge-writer/trial-environment.js';
import { onSearchPath } from '../src/runtime-binary.js';
import { withEnv } from './helpers/env.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5086: hello-huck/huck's scheduled full run failed six cases with "the Compose application did not
// start: docker compose --env-file failed: spawn docker ENOENT" while its app was fine. The repository
// declares one application, Compose, and binds no case, so the merge trial serves every case against it
// (e2e-trial.ts) and keeps those cases on this machine, where Docker is (remote-shards.ts
// `localOnlyTrialCaseReason`). The daily run placed only delivery.cases-bound Compose cases here and
// shipped the rest to a compute host's shard, whose trial image has no Docker at all.

/**
 * A file-backed Docker stand-in (a script named `docker` on the PATH): the Compose calls
 * compose-preview.ts makes bring one service up — a node HTTP server on a free loopback port answering
 * `{"message":"up"}` — publish it, and take it down. Every call is appended to `calls.log`.
 */
const dockerStandIn = (state: string) => `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');
const state = ${JSON.stringify(state)}, args = process.argv.slice(2), flag = name => args[args.indexOf(name) + 1];
fs.mkdirSync(state, { recursive: true });
fs.appendFileSync(path.join(state, 'calls.log'), args.join(' ') + '\\n');
const exists = name => fs.existsSync(path.join(state, name));
const verb = ['up', 'down', 'port', 'config'].find(word => args.includes(word));
if (verb === 'config') process.stdout.write(fs.readFileSync(flag('-f'), 'utf8'));
else if (verb === 'up') {
  spawn(process.execPath, [path.join(__dirname, 'serve.cjs'), state], { detached: true, stdio: 'ignore' }).unref();
  for (const until = Date.now() + 15_000; !exists('port') && Date.now() < until;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  if (!exists('port')) { console.error('the service did not come up'); process.exit(1); }
} else if (verb === 'port') process.stdout.write('127.0.0.1:' + fs.readFileSync(path.join(state, 'port'), 'utf8').trim() + '\\n');
else if (verb === 'down' && exists('pid')) {
  try { process.kill(Number(fs.readFileSync(path.join(state, 'pid'), 'utf8')), 'SIGKILL'); } catch { /* already gone */ }
  for (const name of ['pid', 'port']) fs.unlinkSync(path.join(state, name));
}
`;
const service = `
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const server = http.createServer((request, response) => { response.setHeader('content-type', 'application/json'); response.end('{"message":"up"}'); });
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(path.join(process.argv[2], 'port'), String(server.address().port));
  fs.writeFileSync(path.join(process.argv[2], 'pid'), String(process.pid));
});
`;
const verbs = (calls: string) => calls.split('\n').filter(Boolean).map(call => ['up', 'down', 'port', 'config'].find(word => call.split(' ').includes(word)) ?? 'leftovers');

const reading = (name: string): HostReading => ({ name, cores: 8, busy: 0, steal: 0, celsius: null, limit: 90, away: false });
const shardScript = fileURLToPath(new URL('../scripts/e2e-shard.mjs', import.meta.url));

test('integration:full-run-compose-finds-docker — the daily run keeps a case served as the only Compose application on this machine, where its Docker is found, and no shard reports spawn docker ENOENT', { timeout: 240_000 }, async () => {
  const scratch = await temporaryDirectory('full-run-compose');
  // A repository shaped like hello-huck/huck: one declared application, Compose, no e2e.serve and no binding.
  const { root, head } = await gitRepo({ label: 'full-run-compose-repo', files: {
    'mainworks.json': JSON.stringify({ delivery: { mode: 'local', applications: [{ id: 'app', kind: 'compose', file: 'compose.json', service: 'web', port: 3000 }] } }),
    'compose.json': JSON.stringify({ services: { web: { image: 'fixture/web', ports: ['3000'] } } }),
    'e2e/cases/falls-back.json': JSON.stringify({ id: 'falls-back', title: 'The Compose application answers', target: 'any', required: false,
      steps: [{ kind: 'http', name: 'the service answers', method: 'GET', path: '/', status: 200, expect: [{ path: 'message', equals: 'up' }] }] }),
  } });
  // The interactive PATH: this machine's, where Docker is installed — the stand-in's directory stands for where it is installed.
  const bin = join(scratch, 'interactive-bin'), standIn = join(scratch, 'stand-in');
  await mkdir(bin);
  await writeFile(join(bin, 'docker'), dockerStandIn(standIn), { mode: 0o755 });
  await writeFile(join(bin, 'serve.cjs'), service);
  // The loop unit's environment: the bare one a systemd unit hands the loop and a compute host's shim hands a shard, with none of the
  // interactive PATH's directories. A shard's trial image carries node and git but no Docker, so its PATH here is a directory with those two alone.
  const unitBin = join(scratch, 'loop-unit-bin');
  await mkdir(unitBin);
  await symlink(process.execPath, join(unitBin, 'node'));
  await symlink(onSearchPath('git', process.env.PATH)!, join(unitBin, 'git'));
  const loopUnit = { PATH: unitBin, HOME: join(scratch, 'shard-home'), TMPDIR: join(scratch, 'shard-tmp'), MAINWORKS_E2E_ROOT: join(scratch, 'shard-root') };
  for (const path of [loopUnit.HOME, loopUnit.TMPDIR, loopUnit.MAINWORKS_E2E_ROOT]) await mkdir(path, { recursive: true });
  // What a compute host's shard does with its cases: scripts/e2e-shard.mjs as the host shim runs it, over the commit's checkout, in the loop unit's environment.
  const shardRuns: string[][] = [];
  const shard = async (cases: readonly string[]): Promise<TrialE2eCase[]> => {
    shardRuns.push([...cases]);
    const list = join(scratch, 'list'), records = join(scratch, `records-${shardRuns.length}`);
    await writeFile(list, `${cases.map(proof => `e2e/cases/${proof.slice(4)}.json`).join('\n')}\n`);
    await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), shardScript, list, records, '120000', 'none'], { cwd: root, env: loopUnit }).catch(error => error);
    return (await readFile(records, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as TrialE2eCase);
  };
  // This machine's lane: the merge trial's e2e run of the case, in the interactive environment the loop's own PATH reaches it with.
  const local: string[] = [];
  const reads = mergeWriterReadsFixture({
    git: async args => git(root, ...args),
    trial: async (_commit, files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      local.push(...proofs);
      const e2e = proofs.length ? await runTrialE2eCases({ worktree: root, mergeSha: head, proofs, env: { ...trialEnvironment(), ...trialHomeVariables(join(scratch, 'lane-home')) }, scratch: join(scratch, 'lane'), budgetMs: 120_000, holds: async () => true, log: () => {} }) : [];
      return mergeTrialRunFixture({ e2e, tests: { passed: 1, failed: [], files: files.length } });
    },
    gate: { root, repository: 'o/r', catalogHosts: async () => ({ hosts: [reading('box')], run: async (_host, _index, cases) => shard(cases), close: async () => {} }) },
  });
  const ports = batchGatePorts({ ...reads, git: reads.git! }, []);
  const record = { ...bootstrapGate('o/r', head), verified: head };
  // The scheduled full run: runDiagnostics on the verified commit, as the loop runs it nightly.
  const failed = await withEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }, () => runDiagnostics(ports, record));
  // Whatever the run left of the stand-in's service ends with the test.
  try {
    // The case ran here, against the service the stand-in brought up, and passed: the day's run files nothing.
    assert.deepEqual(failed, [], `the day's run fails nothing: ${JSON.stringify(record.diagnosticFailures)}`);
    assert.deepEqual(shardRuns, [], 'no compute host is asked to run it: a shard has no Docker');
    assert.deepEqual(record.diagnosticFailures, {}, JSON.stringify(record.diagnosticFailures));
    assert.equal(record.diagnosticsRun?.outcome, 'passed');
    assert.doesNotMatch(JSON.stringify(record), /spawn docker ENOENT/, 'no spawn docker ENOENT is reported');
    assert.deepEqual(local, ['e2e:falls-back'], 'the case served as the only Compose application runs on this machine');
    const calls = verbs(await readFile(join(standIn, 'calls.log'), 'utf8'));
    assert.deepEqual(calls, ['config', 'config', 'up', 'port', 'down', 'leftovers', 'leftovers', 'leftovers'], `the stand-in was found, brought the service up, published it and took it down: ${calls.join(' ')}`);
    assert.deepEqual(await readdir(standIn), ['calls.log'], 'the service is gone once the run took it down');
    assert.equal(existsSync(join(unitBin, 'docker')), false, 'the loop unit\'s environment never held the stand-in');
    // The same case given to a shard, whose environment has no Docker: the failure the Lead saw, from the shard harness itself.
    const roaming = await shard(['e2e:falls-back']);
    assert.match(roaming[0]?.failingStep ?? '', /the Compose application did not start: docker compose --env-file failed: spawn docker ENOENT/);
    assert.deepEqual(await readdir(standIn), ['calls.log'], 'and the shard never reached the stand-in');
  } finally {
    const pid = join(standIn, 'pid');
    if (existsSync(pid)) { try { process.kill(Number(await readFile(pid, 'utf8')), 'SIGKILL'); } catch { /* already gone */ } }
  }
});
