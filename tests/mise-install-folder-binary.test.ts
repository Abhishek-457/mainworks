import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { realRuntimeBinary } from '../src/runtime-binary.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// pi 1.8.0 installs as <version>/pi/pi: the <version>/pi folder passes an X_OK check but cannot be executed (GY-5245).
for (const which of ['fails', 'names the folder'] as const) test(`unit:mise-install-folder-binary — a runtime installed as a folder holding its binary resolves to that binary when mise which ${which}`, async () => {
  // Under the suite's data home: a host's tmpdir may be mounted noexec.
  const dataHome = process.env.MAINWORKS_DATA_HOME!;
  mkdirSync(dataHome, { recursive: true });
  const base = await temporaryDirectory('mise-install-folder', dataHome);
  const mise = join(base, 'mise'), shims = join(mise, 'shims'), version = join(mise, 'installs', 'pi', '1.8.0');
  mkdirSync(shims, { recursive: true });
  mkdirSync(join(version, 'pi'), { recursive: true });
  symlinkSync('1.8.0', join(mise, 'installs', 'pi', 'latest'));
  writeFileSync(join(version, 'pi', 'pi'), '#!/bin/sh\necho pi-ran\n', { mode: 0o755 });
  writeFileSync(join(shims, 'pi'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  writeFileSync(join(shims, 'mise'), which === 'fails' ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\necho ${join(version, 'pi')}\n`, { mode: 0o755 });
  const resolved = realRuntimeBinary('pi', { PATH: `${shims}:/usr/bin:/bin`, MISE_DATA_DIR: mise });
  assert.equal(resolved, join(version, 'pi', 'pi'), 'the binary inside the folder of the real version: never the folder, and never through the latest symlink (GY-5260)');
  assert.equal(execFileSync(resolved, { encoding: 'utf8' }), 'pi-ran\n');
});
