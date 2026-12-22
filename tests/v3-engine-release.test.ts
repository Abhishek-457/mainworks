import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('unit:tests/v3-engine-release.test.ts — exercise full release and rollback in combined and standalone V3 layouts', async () => {
  const scratch = await temporaryDirectory('v3-engine-release');
  const proxy = '/opt/mw-v3/modules/cache/download';
  const env = {
    ...process.env, MW_RELEASE_TRIAL: '1', GOTOOLCHAIN: 'go1.27.5', GOCACHE: join(scratch, 'build'),
    ...(existsSync(proxy) ? { GOFLAGS: '-modcacherw', GOPROXY: 'file://' + proxy, GOMODCACHE: join(scratch, 'modules') } : {}),
  };
  const run = (cwd: string) => {
    const output = execFileSync(existsSync(proxy) ? '/usr/local/go/bin/go' : 'go',
      ['test', '-mod=readonly', '-count=1', '-v', '-run', '^TestEngineTrial$', './cmd/mw-release'], { cwd, env, encoding: 'utf8' });
    assert.match(output, /--- PASS: TestEngineTrial/);
  };
  run('v3');

  const standalone = await temporaryDirectory('standalone', scratch);
  const archive = join(scratch, 'module.tar');
  execFileSync('git', ['archive', '-o', archive, 'HEAD:v3']);
  execFileSync('tar', ['-xf', archive, '-C', standalone]);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: standalone });
  git('init', '-q');
  git('add', '-f', '.');
  git('-c', 'user.name=Trial', '-c', 'user.email=trial@test.invalid', 'commit', '-qm', 'Standalone engine');
  run(standalone);
});
