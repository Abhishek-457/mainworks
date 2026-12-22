import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { coordinatorConfinement } from '../src/master/confinement.js';
import { sessionConfinement } from '../src/master/launch.js';
import { seatbeltPlan } from '../bin/seatbelt.mjs';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';

async function fixture(insideCheckout = false) {
  // Outside /tmp, which the production wrapper replaces with private scratch.
  const parent = resolve('.mainworks');
  mkdirSync(parent, { recursive: true });
  const base = realpathSync(await temporaryDirectory('symlinked-agent-home', parent));
  const { root } = await gitRepo({ root: join(base, 'repo'), files: { 'tracked': 'protected' } });
  const target = join(insideCheckout ? root : base, 'real-home'), link = join(base, 'codex-home'), session = join(base, 'session');
  mkdirSync(target); mkdirSync(session); symlinkSync(target, link);
  const environment = { CODEX_HOME: link };
  const confinement = await coordinatorConfinement({ kind: 'codex', args: [], coordinatorRoot: root,
    sessionDirectory: session, writable: [link], environment, mountNamespaceWorks: true, secretsBus: null });
  return { root, target, link, session, environment, wrapper: confinement!.wrapper };
}

test('unit:confined-session-symlinked-home — bind destinations resolve links and Seatbelt grants the target', async () => {
  for (const insideCheckout of [false, true]) {
    const { wrapper, target, link, environment, root } = await fixture(insideCheckout);
    const words = wrapper.slice(0, wrapper.indexOf('--'));
    for (let i = 0; i < words.length; i++) if (words[i] === '--bind' || words[i] === '--ro-bind') {
      for (const path of words.slice(i + 1, i + 3)) if (existsSync(path)) {
        assert.equal(lstatSync(path).isSymbolicLink(), false, `bind path must not be a symlink: ${path}`);
        assert.equal(path, realpathSync(path));
      }
      i += 2;
    }
    assert.ok(words.some((word, i) => word === '--bind' && words[i + 1] === target && words[i + 2] === target));
    if (insideCheckout) assert.ok(words.lastIndexOf(target) > words.indexOf(root), 'the writable target is bound after the read-only checkout');
    assert.equal(realpathSync(link), target, 'the host link reaches the bound target');
    const plan = seatbeltPlan([...wrapper.slice(1), '/bin/true'], environment);
    assert.ok(plan.profile.includes(`(allow file-read* file-write* (subpath "${target}"))`));
  }
});

test('integration:confined-session-symlinked-home — a confined command writes, reads, renames and removes through both home paths', async () => {
  for (const insideCheckout of [false, true]) {
    const { link, target, root, session, environment } = await fixture(insideCheckout);
    const { wrapper } = (await sessionConfinement('codex', [], { directory: session, writable: [link], environment, secretsBus: null }, root))!;
    const run = spawnSync(wrapper[0], [...wrapper.slice(1), '/bin/sh', '-ec', `
      printf started > "$1/from-link"
      test "$(cat "$2/from-link")" = started
      mv "$2/from-link" "$2/from-target"
      test "$(cat "$1/from-target")" = started
      rm "$1/from-target"
      test ! -e "$2/from-target"
      if touch "$3/forbidden" 2>/dev/null; then exit 9; fi
      printf finished > "$2/result"
      test "$(cat "$1/result")" = finished
    `, 'sh', link, target, root], { env: { ...process.env, ...environment }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 0, `${run.error ?? ''}\n${run.stderr}`);
    assert.equal(readFileSync(join(link, 'result'), 'utf8'), 'finished');
    assert.equal(readFileSync(join(target, 'result'), 'utf8'), 'finished');
    assert.equal(existsSync(join(root, 'forbidden')), false);
  }
});
