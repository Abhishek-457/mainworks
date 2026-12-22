import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { legacyName } from '../bin/legacy-names.mjs';

const source = new URL('..', import.meta.url).pathname;
const postinstall = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).scripts.postinstall;

function checkout(root: string) {
  mkdirSync(join(root, 'bin'), { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  copyFileSync(join(source, 'bin/legacy-names.mjs'), join(root, 'bin/legacy-names.mjs'));
  writeFileSync(join(root, 'bin/mainworks.mjs'), "console.log('current', process.argv.slice(2).join(' '));\n");
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'checkout', private: true, scripts: { postinstall } }));
  execFileSync('npm', ['run', '--silent', 'postinstall'], { cwd: root });
  return join(root, `bin/${legacyName}.mjs`);
}

test('unit:forward-handover-any-cli-releases-root — the old entry is written for every pinned CLI checkout and only there', () => {
  const base = mkdtempSync(join(tmpdir(), 'handover-'));
  const sha = 'a'.repeat(40);
  const upgrade = join(base, 'upgrading');
  mkdirSync(join(upgrade, `.${legacyName}`), { recursive: true });
  writeFileSync(join(upgrade, `.${legacyName}`, 'upgrade.json'), '{}');
  for (const root of [join(base, 'install/deploy/build/.mainworks/cli-releases', sha), join(base, `install/.${legacyName}/cli-releases`, sha), upgrade]) {
    const entry = checkout(root);
    assert.equal(execFileSync('node', [entry, 'status', 'X-1'], { encoding: 'utf8' }), 'current status X-1\n', root);
    assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=all', 'bin'], { encoding: 'utf8' }).includes(`${legacyName}.mjs`), false, root);
    execFileSync('git', ['-C', root, 'check-ignore', '-q', `bin/${legacyName}.mjs`]);
  }
  assert.equal(existsSync(checkout(join(base, 'repo/.mainworks/worktrees/GY-1-1'))), false, 'a Builder worktree gets no old entry');
});
