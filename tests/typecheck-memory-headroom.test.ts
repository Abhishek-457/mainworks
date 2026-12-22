import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// GY-5647: `npm run build` fails when the type check uses more than 80% of its memory cap, naming the
// usage, the cap and the setting to change, so growth toward the cap fails the change that causes it.

const root = fileURLToPath(new URL('..', import.meta.url));
const build = (cap?: number) => {
  const env = { ...process.env };
  delete env.TYPECHECK_HEAP_MB;
  if (cap) env.TYPECHECK_HEAP_MB = String(cap);
  const run = spawnSync('npm', ['run', 'build'], { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 2 ** 20 });
  return { status: run.status, output: run.stdout + run.stderr };
};

test('e2e:typecheck-memory-headroom — the build prints the type check\'s usage and cap, and fails over 80% of a lowered cap', () => {
  const main = build();
  assert.equal(main.status, 0, main.output);
  const usage = main.output.match(/Type check used (\d+) MB of its 6144 MB memory cap\./);
  assert.ok(usage, `the build names the type check's usage and its 6144 MB cap:\n${main.output}`);

  // A cap about 10% above the usage at 6144 MB puts the check over 80% but leaves it room to finish.
  const cap = Math.round(Number(usage[1]) / 0.9);
  const lowered = build(cap);
  assert.notEqual(lowered.status, 0, lowered.output);
  assert.match(lowered.output, new RegExp(`Type check used \\d+ MB of its ${cap} MB memory cap, over 80%\\. Raise TYPECHECK_HEAP_MB`));
  assert.doesNotMatch(lowered.output, /vite v\d/, 'the build stops at the type check');
});
