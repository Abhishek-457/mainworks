import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5655: tests/typecheck-memory-headroom.test.ts lowers the type check's cap to about 10% above the usage its first build
// printed and expects the second build to fail over 80% of it. tsc's "Memory used" line samples its heap at the end, garbage
// not yet collected included, and a lowered cap leaves less of it there. On the batch gate the first reading carried enough
// garbage to set the cap barely above the live heap, the second fell under 80% and the build passed; on its rerun it did not.
// The seam decides that on every run instead of the collector's timing: it keeps 512 MB in the type check's heap until tsc
// reads its memory on the first build, so that reading is the flaky run's, and the second build runs clean. The type check
// now runs tsc with --expose-gc, and tsc collects before it reads.

const root = fileURLToPath(new URL('..', import.meta.url));
const seam = new URL('./helpers/typecheck-garbage-seam.mjs', import.meta.url).href;

test('unit:e2e-typecheck-memory-headroom-pinned — uncollected garbage in the type check\'s heap at its reading does not move the usage the e2e case lowers the cap from', async () => {
  const directory = await temporaryDirectory('typecheck-garbage');
  await writeFile(join(directory, 'pin.ts'), 'export const answer: number = 42;\n');
  const project = join(directory, 'tsconfig.json');
  await writeFile(project, JSON.stringify({ compilerOptions: { noEmit: true, types: [] }, files: ['pin.ts'] }));
  // The build's type check (`npm run typecheck`) on one small project, the way `npm run build` runs it.
  const typecheck = ({ garbage = false, cap }: { garbage?: boolean; cap?: number } = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''}${garbage ? ` --import=${seam}` : ''}`.trim() };
    delete env.TYPECHECK_HEAP_MB;
    if (cap) env.TYPECHECK_HEAP_MB = String(cap);
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tests/helpers/run-tests.ts', '--typecheck', '--project', project], { cwd: root, env, encoding: 'utf8' });
    return { status: run.status, output: run.stdout + run.stderr };
  };
  const first = typecheck({ garbage: true });
  assert.equal(first.status, 0, first.output);
  assert.match(first.output, /\[garbage seam\] released its 512 MB as the type check read its memory/, `the seam holds garbage in the type check's heap until it reads:\n${first.output}`);
  const usage = first.output.match(/Type check used (\d+) MB of its 6144 MB memory cap\./);
  assert.ok(usage, `the build names the type check's usage and its 6144 MB cap:\n${first.output}`);

  // The e2e case's own step: a cap about 10% above that usage puts the check over 80% but leaves it room to finish.
  const cap = Math.round(Number(usage[1]) / 0.9);
  const lowered = typecheck({ cap });
  assert.notEqual(lowered.status, 0, `a cap about 10% above the usage the build read over garbage (${cap} MB) fails the type check:\n${lowered.output}`);
  assert.match(lowered.output, new RegExp(`Type check used \\d+ MB of its ${cap} MB memory cap, over 80%\\. Raise TYPECHECK_HEAP_MB`));
});
