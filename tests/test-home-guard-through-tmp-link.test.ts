import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { testSuiteHomeGuard } from '../src/install/loop-unit.js';
import { withEnv } from './helpers/env.js';

// GY-4688: e2e shards run with TMPDIR behind a short /tmp link (GY-4685). A unit directory not yet
// created under that TMPDIR is still temp-rooted, so the test suite's home guard lets it through
// (smoke step 8 was refused this way on 12-03).
test('unit:test-home-guard-through-tmp-link — a not-yet-created unit directory under a symlinked TMPDIR passes the guard', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-')));
  try {
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'link'));
    withEnv({ TMPDIR: join(root, 'link') }, () => {
      assert.doesNotThrow(() => testSuiteHomeGuard(join(root, 'link', 'home/.config/systemd/user')));
      assert.throws(() => testSuiteHomeGuard(join(root, 'elsewhere/.config/systemd/user')), /test suite may not write/);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
