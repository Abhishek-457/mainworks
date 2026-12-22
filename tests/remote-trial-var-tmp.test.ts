import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun } from '../src/child-runner.js';
import { remoteShardSession } from '../src/merge-writer/remote-shards.js';
import { patchEnv } from './helpers/env.js';
import { dockerCreates, shardHosts, shardRepository } from './helpers/shard-hosts.js';

for (const confined of [false, true]) test(`integration:remote-trial-var-tmp — remote e2e gives each launch private writable var/tmp${confined ? ' under a read-only root' : ''}`, { timeout: 60_000 }, async () => {
  const image = 'mainworks-trial:var-tmp';
  const hosts = await shardHosts('remote-var-tmp', ['box'], { [image]: `sha256:${'ab'.repeat(32)}` });
  await mkdir(hosts.state('box'), { recursive: true });
  if (confined) await writeFile(join(hosts.state('box'), 'read-only-root'), '');
  const { root, sha } = await shardRepository('remote-var-tmp-repo', []);
  const restore = patchEnv({ PATH: `${hosts.bin}:${process.env.PATH}` });
  const session = remoteShardSession({ root, sha, image, run: defaultChildRun, deadline: Date.now() + 50_000 });
  const scratch: string[] = [];
  try {
    for (let index = 0; index < 2; index++) {
      const command = confined ? `
        const fs = require('node:fs'), assert = require('node:assert/strict');
        assert.equal(fs.existsSync('/var/tmp/previous-launch'), false);
        const dir = fs.mkdtempSync('/var/tmp/login-home-token-mask-');
        fs.writeFileSync(dir + '/token', 'own');
        fs.renameSync(dir + '/token', dir + '/moved');
        assert.equal(fs.readFileSync(dir + '/moved', 'utf8'), 'own');
        fs.rmSync(dir, { recursive: true });
        fs.writeFileSync('/var/tmp/previous-launch', 'private');
        assert.throws(() => fs.writeFileSync('/outside', 'bad'), { code: 'EROFS' });
      ` : '';
      const result = await session.step('gy-compute@box', index + 1, ['node', '-e', command], 1, { network: true });
      assert.equal(result.ok, true, result.out);
      const create = (await dockerCreates(hosts.state('box'))).at(-1)!;
      const mount = create.find(word => /,dst=\/var\/tmp(?:,|$)/.test(word));
      assert.ok(mount, 'remote e2e must mount writable private /var/tmp before launching the smoke command');
      assert.ok(!mount.endsWith(',readonly'));
      const source = /src=([^,]+)/.exec(mount)![1]!;
      assert.ok(source.includes('/.mainworks/runs/trial-'), 'scratch belongs to the disposable remote run');
      assert.equal((await stat(source)).mode & 0o7777, 0o1777);
      assert.ok(!scratch.includes(source), 'each container has its own scratch');
      scratch.push(source);
      // Exercise the actual mounted source as well as inspecting the Docker boundary.
      await writeFile(join(source, 'write'), 'private');
      await rename(join(source, 'write'), join(source, 'renamed'));
      assert.equal(await readFile(join(source, 'renamed'), 'utf8'), 'private');
      await rm(join(source, 'renamed'));
    }
  } finally { await session.close(); restore(); }
  for (const source of scratch) assert.equal(existsSync(source), false, 'closing the remote run reclaims its scratch');
});
