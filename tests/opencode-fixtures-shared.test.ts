import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const files = ["opencode-builder-starts-with-reserved-cpus.test.ts", "opencode-live-check.test.ts", "opencode-login-probe.test.ts", "opencode-model-available.test.ts", "opencode-model-preservation.test.ts", "opencode-probe-current-model-catalog.test.ts", "opencode-probe-limit-sentence.test.ts", "opencode-run-flags.test.ts", "opencode-standalone.test.ts", "opencode-unauthenticated-account.test.ts", "opencode-worker-starts.test.ts"];
test('OpenCode home and binary fixtures share their setup', () => {
  const sources = files.map(file => readFileSync(new URL(file, import.meta.url), 'utf8'));
  for (const [index, source] of sources.entries())
    assert.match(source, /from ['"]\.\/helpers\/opencode-fixture\.js['"]/, files[index]);
});
