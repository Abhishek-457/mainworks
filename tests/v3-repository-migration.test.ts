import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('e2e:v3-repository-migration builds V3 and rehearses a legacy backup without changing it', async () => {
  const scratch = await temporaryDirectory('v3-rehearsal');
  const cli = join(scratch, 'mw');
  const fixture = 'v3/internal/migrate/testdata/schema1.json';
  const original = await readFile(fixture);
  const destination = join(scratch, 'inventory');
  // A network-isolated trial can resolve the pinned modules from its image.
  const proxy = '/opt/mw-v3/modules/cache/download';
  const env = {
    ...process.env, GOTOOLCHAIN: 'go1.27.5', GOCACHE: join(scratch, 'build'),
    ...(existsSync(proxy) ? { GOFLAGS: '-modcacherw', GOPROXY: 'file://' + proxy, GOMODCACHE: join(scratch, 'modules') } : {}),
  };
  const tool = existsSync(proxy) ? '/usr/local/go/bin/go' : 'go';
  const go = (...args: string[]) => execFileSync(tool, args, {
    cwd: 'v3', env, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let version: string;
  try {
    version = go('env', 'GOVERSION').trim();
  } catch (cause) {
    throw new Error(`V3 requires Go 1.27.5 and offline modules from the repository trial image. ${String(cause)}`, { cause });
  }
  assert.equal(version, 'go1.27.5');
  go('build', '-mod=readonly', '-o', cli, './cmd/mw');
  go('test', '-mod=readonly', '-count=1', './...');
  const report = JSON.parse(execFileSync(cli, ['migrate', fixture, destination], { encoding: 'utf8' }));
  assert.equal(report.mode, 'quarantine');
  assert.equal(report.work_items, 2);
  const inventory = JSON.parse(await readFile(join(destination, 'inventory.json'), 'utf8'));
  assert.equal(inventory.digest, JSON.parse(original.toString()).digest);
  assert.equal(inventory.work.length, 2);
  assert.deepEqual(await readFile(fixture), original);
});
