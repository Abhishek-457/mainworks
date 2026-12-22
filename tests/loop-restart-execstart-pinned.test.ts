import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { restartMasterLoop } from '../src/master/loop-restart.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { untilWritten } from './helpers/until.js';

// GY-4716: tests/loop-restart-execstart.test.ts read launched.txt as soon as it existed; the detached child creates it before it writes.
test('unit:loop-restart-execstart-pinned — the detached launch is read once its content is written, not as soon as the file exists', async () => {
  const { root } = await gitRepo({ label: 'execstart-pinned' }), home = await temporaryDirectory('execstart-pinned-home');
  const launched = join(root, 'launched.txt'), cliPath = join(root, 'cli.mjs');
  await writeFile(cliPath, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(launched)}, process.argv.slice(2).join(' '));\n`);
  const config = { hostId: 'this-host', cliPath, repository: 'owner/execstart', installDir: join(home, 'install'), run: { intervalSeconds: 20 } } as unknown as MasterConfig;
  const systemctl = (args: string[]) => args[0] !== 'show' ? '' : `LoadState=loaded\nActiveState=active\nMainPID=4242\nWorkingDirectory=${root}\nExecStart={ path=/bin/echo ; argv[]=/bin/echo master run ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }\n`;
  // Seam: the file the wait watches already exists, empty — what a reader sees between the child's open and its write.
  await writeFile(launched, '');
  const restarted = await restartMasterLoop(root, config, null, { systemctl, host: { home }, platform: 'linux' });
  assert.equal(restarted.supervisor, null);
  assert.equal(await untilWritten(launched, `${launched} is written by detached launch`, 5_000, 100), 'master run');
});
