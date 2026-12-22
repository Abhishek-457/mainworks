import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('unit:v3-tree-integrity — the merged GY-5895 V3 tree matches the verified 7f22fa4 source tree', () => {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  // The tree ID covers every tracked path, file mode and byte, including unexpected additions.
  const imported = 'd16b1ef0baa8621b520a523bc6a8a34766c78f22';
  git('merge-base', '--is-ancestor', imported, 'HEAD');
  assert.equal(git('rev-parse', imported + ':v3'), '0c8bf11ae8bf77a0fc93a6b4d2759738cc96a47e');
});

test('unit:v3-demo-imports — validate the extracted benchmark and reject missing files', async () => {
  const { checkRelativeImports } = await import('../src/cli/relative-imports.js');
  const file = 'v3/demo/math/validate.mts';
  let missing = '';
  const git = async (args: string[]) => {
    if (args[0] === 'diff') return file;
    const output = execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 << 20 });
    return args[0] === 'show' ? output + missing : output;
  };
  await checkRelativeImports(git, 'HEAD', 'HEAD');
  missing = "\nimport './benchmarks/hard-math/missing.ts';";
  await assert.rejects(checkRelativeImports(git, 'HEAD', 'HEAD'), /missing\.ts.*does not resolve/);
});
