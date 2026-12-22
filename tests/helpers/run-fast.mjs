// GY-4133: run standalone TypeScript test files in one Node process without tsx's per-file
// transpilation and cold TMPDIR cache cost (esbuild bundles their shared module graph once).
// GY-4733: a module keeps its own source path (import.meta.url and import.meta.dirname), so a test
// that finds the repository from its file runs unchanged, and the suite's data home is the one a
// directly-run test file uses (tests/helpers/temp-dirs.ts), never the real ~/.local/share.
import { legacyPrefix } from '../../bin/legacy-names.mjs';
import { build } from 'esbuild';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath, pathToFileURL } from 'node:url';

const files = process.argv.slice(2).map(file => resolve(file));
if (files.length === 0) {
  console.error('usage: node tests/helpers/run-fast.mjs <test-file> [...]');
  process.exit(1);
}

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
if (!process.env.MAINWORKS_DATA_HOME && !process.env[`${legacyPrefix}_DATA_HOME`]) process.env.MAINWORKS_DATA_HOME = join(repoRoot, '.mainworks', 'test-data');
const outdir = mkdtempSync(join(tmpdir(), 'gy-fast-test-'));
try {
  symlinkSync(join(repoRoot, 'node_modules'), join(outdir, 'node_modules'));
  const outfile = join(outdir, 'bundle.mjs');
  await build({
    stdin: {
      contents: files.map(file => `import ${JSON.stringify(file)};`).join('\n'),
      resolveDir: repoRoot,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    packages: 'external',
    logLevel: 'warning',
    define: { 'import.meta.url': '__moduleUrl', 'import.meta.dirname': '__moduleDir' },
    plugins: [{ name: 'source-paths', setup(context) {
      context.onLoad({ filter: /\.(ts|mjs|js)$/ }, async ({ path }) => ({
        contents: `const __moduleUrl = ${JSON.stringify(pathToFileURL(path).href)}; const __moduleDir = ${JSON.stringify(dirname(path))};\n${await readFile(path, 'utf8')}`,
        loader: path.endsWith('.ts') ? 'ts' : 'js',
      }));
    } }],
  });
  const stream = run({ files: [outfile], isolation: 'none' });
  let failed = false;
  stream.on('test:fail', () => { failed = true; });
  stream.on('error', () => { failed = true; });
  stream.compose(spec).pipe(process.stdout);
  await new Promise(done => stream.on('end', done));
  if (failed) process.exitCode = 1;
} finally {
  rmSync(outdir, { recursive: true, force: true });
}
