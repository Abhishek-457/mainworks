import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultChildRun } from '../src/child-runner.js';
import { remoteShardSession } from '../src/merge-writer/remote-shards.js';
import { patchEnv } from './helpers/env.js';
import { shardHosts, shardRepository } from './helpers/shard-hosts.js';

test('integration:remote-trial-has-git-identity', { timeout: 60_000 }, async () => {
  const image = 'mainworks-trial:git-identity';
  const hosts = await shardHosts('remote-git-identity', ['box'], { [image]: `sha256:${'ab'.repeat(32)}` });
  const { root, sha } = await shardRepository('remote-git-identity-repo', []);
  const restore = patchEnv({ PATH: `${hosts.bin}:${process.env.PATH}` });
  const session = remoteShardSession({ root, sha, image, run: defaultChildRun, deadline: Date.now() + 50_000 });
  try {
    const result = await session.step('gy-compute@box', 1, ['node', '-e', `
      const { execFileSync } = require('node:child_process');
      const { mkdirSync, writeFileSync, rmSync } = require('node:fs');
      const assert = require('node:assert/strict');
      const scratch = process.cwd() + '/scratch';
      mkdirSync(scratch);
      const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      const git = (...args) => execFileSync('git', args, { cwd: scratch, env, encoding: 'utf8' }).trim();
      try {
        git('init', '-q');
        writeFileSync(scratch + '/file', 'trial write');
        git('add', 'file');
        git('commit', '-qm', 'scratch commit');
        assert.equal(git('show', 'HEAD:file'), 'trial write');
        assert.equal(git('log', '-1', '--format=%an <%ae>|%cn <%ce>'), 'Mainworks <mainworks@localhost>|Mainworks <mainworks@localhost>');
        git('revert', '--no-edit', 'HEAD');
        assert.equal(git('ls-tree', '--name-only', 'HEAD'), '');
      } finally { rmSync(scratch, { recursive: true, force: true }); }
    `], 1, { network: true });
    assert.equal(result.ok, true, result.out);
  } finally { await session.close(); restore(); }
});
