import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { legacyName } from '../bin/legacy-names.mjs';

const script = fileURLToPath(new URL('../scripts/rename-to-mainworks.mjs', import.meta.url));
const Old = legacyName[0].toUpperCase() + legacyName.slice(1);
const OLD = legacyName.toUpperCase();

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'rename-script-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  const write = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD').trim(); };
  const run = (...args: string[]) => execFileSync('node', [script, ...args], { cwd: dir, encoding: 'utf8' });
  const read = (path: string) => readFileSync(join(dir, path), 'utf8');
  return { dir, git, write, commit, run, read };
}

test('the rename script renames paths and content in place, keeping case, and is a no-op on a renamed checkout', () => {
  const r = repo();
  try {
    r.write(`src/${legacyName}-cli.ts`, `export const name = '${legacyName}'; // ${Old} reads ${OLD}_HOME\n`);
    r.write(`deploy/${legacyName}/${Old}.md`, `# ${Old}\n`);
    r.write('assets/logo.bin', `\0${legacyName}`);
    r.write('README.md', 'unrelated\n');
    r.commit('old names');
    assert.match(r.run(), /Renamed/);
    r.commit('renamed');
    assert.equal(r.read('src/mainworks-cli.ts'), `export const name = 'mainworks'; // Mainworks reads MAINWORKS_HOME\n`);
    assert.equal(r.read('deploy/mainworks/Mainworks.md'), '# Mainworks\n');
    assert.equal(r.read('assets/logo.bin'), `\0${legacyName}`, 'binary content is left alone');
    assert.equal(existsSync(join(r.dir, `src/${legacyName}-cli.ts`)), false);
    assert.equal(r.git('ls-files').split('\n').filter(path => path.toLowerCase().includes(legacyName)).length, 0);
    assert.match(r.run(), /Nothing to rename/);
    assert.equal(r.git('status', '--porcelain'), '');
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

test('the rename script merges a moved base by renaming it, so only the branch\'s own edits can conflict', () => {
  const r = repo();
  try {
    r.write(`src/${legacyName}.ts`, `export const a = '${legacyName}';\nexport const b = 1;\n\n\n\nexport const c = 2;\n`);
    r.write('bin/legacy-names.mjs', `export const legacyName = '${legacyName}';\n`);
    r.commit('base');
    r.git('checkout', '-q', '-b', 'rename');
    r.run();
    r.write('src/mainworks.ts', `export const a = 'mainworks';\nexport const b = 'hand edit';\n\n\n\nexport const c = 2;\n`);
    r.commit('rename with a hand edit');
    r.git('checkout', '-q', 'main');
    r.write(`src/${legacyName}.ts`, `export const a = '${legacyName}';\nexport const b = 1;\n\n\n\nexport const c = '${Old} moved on';\n`);
    r.write(`src/new-${legacyName}-feature.ts`, `export const d = '${OLD}_NEW';\n`);
    const main = r.commit('main moves on');
    r.git('checkout', '-q', 'rename');
    assert.match(r.run('--onto', 'main'), /Merged main, renamed/);
    assert.equal(r.read('src/mainworks.ts'), `export const a = 'mainworks';\nexport const b = 'hand edit';\n\n\n\nexport const c = 'Mainworks moved on';\n`);
    assert.equal(r.read('src/new-mainworks-feature.ts'), `export const d = 'MAINWORKS_NEW';\n`);
    assert.equal(r.read('bin/legacy-names.mjs'), `export const legacyName = '${legacyName}';\n`, 'the migration module keeps the old name');
    assert.deepEqual(r.git('log', '-1', '--format=%P').trim().split(' ').slice(1), [main], 'the merge records main as a parent');
    assert.equal(r.git('status', '--porcelain'), '');
    assert.deepEqual(r.git('ls-files').split('\n').filter(path => path.toLowerCase().includes(legacyName)), []);
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

test('the rename script stops on a real conflict with markers and MERGE_HEAD for the branch\'s own edit', () => {
  const r = repo();
  try {
    r.write(`src/${legacyName}.ts`, `export const b = 1;\n`);
    r.commit('base');
    r.git('checkout', '-q', '-b', 'rename');
    r.run();
    r.write('src/mainworks.ts', `export const b = 'branch';\n`);
    r.commit('rename with a hand edit');
    r.git('checkout', '-q', 'main');
    r.write(`src/${legacyName}.ts`, `export const b = 'main';\n`);
    r.commit('main edits the same line');
    r.git('checkout', '-q', 'rename');
    assert.throws(() => r.run('--onto', 'main'), (error: { status: number; stdout: string }) => error.status === 1 && /src\/mainworks\.ts/.test(error.stdout));
    assert.match(r.read('src/mainworks.ts'), /<<<<<<<[\s\S]*'branch'[\s\S]*'main'/);
    assert.ok(existsSync(join(r.dir, '.git/MERGE_HEAD')));
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});
