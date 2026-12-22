import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { listen } from './helpers/http-server.js';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('unit:tests/v3-dashboard-service.test.ts — dashboard release, live, rollback and deactivation', async t => {
  const dir = await temporaryDirectory('dashboard-service');
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  let revision = a;
  const { port, close } = await listen((req, res) => {
    res.writeHead(req.url === '/api/version' ? 200 : 404, { 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ revision }));
  }, t);
  const current = join(dir, 'current'), observed = join(dir, 'observed');
  for (const sha of [a, b]) await symlink(process.execPath, join(dir, sha));
  // The disposable HTTP server stands in for systemd's MainPID in a trial container.
  await writeFile(join(dir, 'systemctl'), `#!/bin/sh
set -eu
test "$1" = --user
case "$2" in
  show) cat "$HOME/pid" ;;
  restart) echo restart >> "$HOME/actions"; echo ${process.pid} > "$HOME/pid" ;;
  stop) echo stop >> "$HOME/actions" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const run = (stop = false) => promisify(execFile)('v3/scripts/dashboard-service', ['test.service', String(port)], {
    env: { HOME: dir, PATH: dir + ':/usr/bin:/bin', MW_ACTIVE_BINARY: current,
      MW_OBSERVED_REVISION: observed, MW_DEACTIVATE: stop ? '1' : '0' },
  });
  for (const sha of [a, b, a]) {
    await symlink(sha, current);
    await writeFile(join(dir, 'pid'), '0');
    revision = sha;
    await run();
    assert.equal(await readFile(observed, 'utf8'), sha + '\n');
    await unlink(observed);
    await run();
    await unlink(observed);
    revision = 'c'.repeat(40);
    await assert.rejects(run(), /does not match/);
    await assert.rejects(readFile(observed), { code: 'ENOENT' });
    await unlink(current);
  }
  await assert.rejects(run(true), /still listening/);
  await close();
  await run(true);
  assert.equal(await readFile(join(dir, 'actions'), 'utf8'), 'restart\nrestart\nrestart\nstop\nstop\n');
});
