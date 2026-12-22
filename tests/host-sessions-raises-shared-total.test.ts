import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { setHostSessions } from '../src/hosts.js';
import { remoteSessionHost } from '../src/remote-session.js';
import { shardHosts, type ShardHostsFixture } from './helpers/shard-hosts.js';
import { patchEnv } from './helpers/env.js';

// GY-5502 AC-1: 'host sessions gy-compute@HOST 8' raises totals.sessions in the host's shares.json through its real helper,
// so the next remote placement admits a fifth Builder whatever the host's load (GY-5749).
const proof = 'unit:host-sessions-raises-shared-total';
const target = 'gy-compute@shared-box';
let hosts: ShardHostsFixture, restoreEnv: (() => void) | undefined;

before(async () => {
  hosts = await shardHosts('host-sessions-raises-shared-total', ['shared-box']);
  restoreEnv = patchEnv({ PATH: `${hosts.bin}:${process.env.PATH}` });
  await mkdir(join(hosts.home('shared-box'), '.mainworks'), { recursive: true });
  await writeFile(join(hosts.home('shared-box'), '.mainworks', 'shares.json'), JSON.stringify({
    totals: { shards: 22, containers: 12, sessions: 4 }, owner: { shards: 12, containers: 6, sessions: 2 }, default: { shards: 10, containers: 6, sessions: 2 }, installs: {},
  }));
});
after(() => restoreEnv?.());

test(`${proof} — host sessions 8 lets placement admit a fifth Builder whatever the host's load`, { timeout: 60_000 }, async () => {
  const withLoad = (load: string): ChildRun => async (command, args, options) =>
    String(await defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}`, FAKE_SSH_KEY: '' } }))
      .replace(/^cores \d+$/m, 'cores 24').replace(/^load \S+$/m, `load ${load}`).replace(/^temp.*$/gm, '');
  const file = join(hosts.root, 'hosts.json');
  await writeFile(file, JSON.stringify([{ target, addedAt: new Date().toISOString(), sessions: 4 }]));
  const fourRunning = () => [target, target, target, target];

  const before: string[] = [];
  assert.equal(await remoteSessionHost('codex', fourRunning, withLoad('3.00'), file, { considered: before }), null);
  assert.deepEqual(before, [`${target} slots (4/4 used)`]);

  await setHostSessions(target, 8, { file, run: withLoad('3.00') });
  const considered: string[] = [];
  assert.equal(await remoteSessionHost('codex', fourRunning, withLoad('3.00'), file, { considered }), target, `a fifth Builder is placed: ${considered.join('; ')}`);
  const loaded: string[] = [];
  assert.equal(await remoteSessionHost('codex', fourRunning, withLoad('30.00'), file, { considered: loaded }), target, `GY-5749: a host over its cores still takes it under its session count: ${loaded.join('; ')}`);

  const shares = JSON.parse(await readFile(join(hosts.home('shared-box'), '.mainworks', 'shares.json'), 'utf8'));
  assert.equal(shares.totals.sessions, 8, 'the helper wrote the new total into shares.json');
  assert.equal(shares.totals.shards, 22, 'the other totals stay');
});
