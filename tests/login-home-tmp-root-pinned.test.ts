import { legacyPrefix } from "../bin/legacy-names.mjs";
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { credentialMaskFor, masterCredentialMask, readOnlyMountWrapper, sessionMountNamespaceWorks } from '../src/master/confinement.js';

// GY-4817: trial shards run under /tmp/g-* or /var/tmp/g-* roots, and confinement binds scratch over
// /tmp and /var/tmp. A session whose checkout lives there keeps its checkout; tokens beside it stay hidden.
for (const parent of ['/tmp', '/var/tmp']) test(`integration:login-home-tmp-root-pinned — a confined session under ${parent} reads its checkout and no login-home token`, async () => {
  const dir = await temporaryDirectory('login-home-tmp-root', parent);
  const home = join(dir, 'home'), checkout = join(dir, 'checkout');
  const secret = join(home, '.config', 'mainworks', 'login-home.token'), own = join(checkout, 'worker', 'token');
  for (const path of [secret, own]) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, path === own ? 'worker-token' : 'login-home-secret', { mode: 0o600 }); }
  await withEnv({ HOME: home, [legacyPrefix + "_LOGIN_HOME_TOKEN_FILE"]: undefined, MAINWORKS_LOGIN_HOME_TOKEN_FILE: undefined }, async () => {
    assert.equal(await sessionMountNamespaceWorks(), true, 'mount namespaces work on this host');
    for (const mask of [credentialMaskFor({}, { credentialFile: own }, join(home, '.config', 'installation')), masterCredentialMask({}, [], join(home, '.config', 'installation'))]) {
      const wrapper = readOnlyMountWrapper({ coordinatorRoot: checkout, sessionDirectory: checkout, credentialMask: mask, secretsBus: null });
      const script = `const fs = require('node:fs'); try { fs.readFileSync(${JSON.stringify(secret)}); process.exit(21); } catch {} if (fs.readFileSync(${JSON.stringify(own)}, 'utf8') !== 'worker-token') process.exit(22);`;
      const result = spawnSync(wrapper[0]!, [...wrapper.slice(1), process.execPath, '-e', script], { cwd: checkout, encoding: 'utf8' });
      const child = `confined child exit ${result.status}, stderr: ${result.stderr || '(empty)'}`;
      assert.notEqual(result.status, 21, `login-home token was readable; ${child}`);
      assert.notEqual(result.status, 22, `worker token was hidden; ${child}`);
      assert.equal(result.status, 0, child);
    }
  });
});
