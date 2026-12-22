// GY-5482: every mainworks CLI start names its release through checkoutRelease (src/release.ts), which asked git for
// every tag at HEAD — 1987 of them, 2.4 CPU-s on a loaded host — and kept the dated ones in JS. It now asks git for the
// dated-version shape alone (`git tag -l '[0-9][0-9][0-9][0-9].*' --points-at HEAD`, 0.04 CPU-s); the JS filter stays, and
// `mainworks upgrade` reads the dated tag of the commit it moves to the same way (src/cli/upgrade.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { legacyPrefix } from '../bin/legacy-names.mjs';
import { checkoutRelease } from '../src/release.js';
import { resolveTarget } from '../src/cli/upgrade.js';
import { withEnv } from './helpers/env.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const launcher = resolve('bin/mainworks.mjs');
/** The one tag listing git may be asked for: the dated-version shape, four digits and a dot, at one commit. */
const datedTagListing = (commit: string) => `tag -l '[0-9][0-9][0-9][0-9].*' --points-at ${commit}`;

/** The git commands `fn` ran, as git's own trace names each built-in (`trace: built-in: git rev-parse HEAD`); the real git, unshimmed. */
async function gitCommands(fn: () => unknown | Promise<unknown>): Promise<string[]> {
  const file = join(await temporaryDirectory('git-trace'), 'trace.log');
  await withEnv({ GIT_TRACE: file }, fn);
  return (await readFile(file, 'utf8')).split('\n').flatMap(line => /^.*trace: built-in: git (.*)$/.exec(line)?.slice(1) ?? []);
}

test('unit:checkout-release-reads-dated-tags-only — checkoutRelease asks git for the dated shape alone and reports the newest dated tag on a HEAD that also carries rc/, rc-uat/ and v tags; an untagged HEAD is unreleased <sha>', async () => {
  const { root } = await gitRepo({ label: 'dated-tags', files: { a: '1' }, message: 'one' });
  const head = git(root, 'rev-parse', 'HEAD');
  // The other shapes the repository carries beside its dated tags: release candidates (annotated too), and the v tags and stable channel of the archived predecessor.
  git(root, 'tag', 'v1.0.0'); git(root, 'tag', 'stable'); git(root, 'tag', 'rc/20261018T001627Z'); git(root, 'tag', '-a', 'rc-uat/20261018T001627Z', '-m', 'candidate');
  git(root, 'tag', '2026.9.1'); git(root, 'tag', '2026.10.17'); git(root, 'tag', '-a', '2026.10.18', '-m', 'promoted');
  let release: ReturnType<typeof checkoutRelease> | undefined;
  const commands = await gitCommands(() => { release = checkoutRelease(root); });
  assert.deepEqual(release, { version: '2026.10.18', revision: head, released: true }, 'the newest dated tag on HEAD, whatever else points there');
  assert.deepEqual(commands, ['rev-parse HEAD', datedTagListing('HEAD')], 'git is asked for the dated shape only, once');

  // A commit after the release carries no tag: unreleased, by its own short sha, read the same way.
  await writeFile(join(root, 'a'), '2'); git(root, 'commit', '--quiet', '-am', 'two');
  const next = git(root, 'rev-parse', 'HEAD');
  let after: ReturnType<typeof checkoutRelease> | undefined;
  const again = await gitCommands(() => { after = checkoutRelease(root); });
  assert.deepEqual(after, { version: `unreleased ${next.slice(0, 12)}`, revision: next, released: false }, 'an untagged HEAD is unreleased');
  assert.deepEqual(again, ['rev-parse HEAD', datedTagListing('HEAD')]);

  // Through the real entrypoint: a CLI start names the checkout it runs from the same way and lists no other tags.
  const trace = join(await temporaryDirectory('git-trace'), 'trace.log');
  const env = { ...process.env, GIT_TRACE: trace } as Record<string, string | undefined>;
  for (const name of ['MAINWORKS_URL', `${legacyPrefix}_URL`, 'MAINWORKS_TOKEN', `${legacyPrefix}_TOKEN`]) delete env[name];
  const { stdout } = await promisify(execFile)(process.execPath, [launcher, 'version', '--json'], { cwd: root, env });
  const own = checkoutRelease(resolve('.'));
  assert.deepEqual(JSON.parse(stdout), { cli: { version: own.version, commit: own.revision }, server: null }, 'the version this checkout of Mainworks is');
  const listed = (await readFile(trace, 'utf8')).split('\n').flatMap(line => /^.*trace: built-in: git (.*)$/.exec(line)?.slice(1) ?? []).filter(command => command.startsWith('tag '));
  assert.deepEqual(listed, [datedTagListing('HEAD')], 'a CLI start lists the dated shape only');
});

test('unit:checkout-release-reads-dated-tags-only — mainworks upgrade with no --to names the dated tag on main\'s tip, reading dated tags only', async () => {
  const base = await temporaryDirectory('upgrade-dated-tags');
  const { root: pusher, origin: bare } = await gitRepo({ root: join(base, 'pusher'), label: 'upgrade-dated', origin: true, files: { 'src/release.ts': 'export const schemaVersion = 4;\n' } });
  const tip = git(pusher, 'rev-parse', 'HEAD');
  git(pusher, 'tag', 'v1.0.0'); git(pusher, 'tag', 'rc/20261018T001627Z'); git(pusher, 'tag', '-a', 'rc-uat/20261018T001627Z', '-m', 'candidate');
  git(pusher, 'tag', '2026.10.17'); git(pusher, 'tag', '2026.10.18');
  git(pusher, 'push', '-q', 'origin', '--tags');
  const cli = join(base, 'cli');
  git(base, 'clone', '-q', bare, cli);
  let target: ReturnType<typeof resolveTarget> | undefined;
  const commands = await gitCommands(() => { target = resolveTarget(cli); });
  assert.deepEqual(target, { version: '2026.10.18', revision: tip, schema: 4 }, 'the dated tag on the tip upgrade moves to, not the v tag or a candidate');
  assert.deepEqual(commands.filter(command => command.startsWith('tag ')), [datedTagListing(tip)], 'git is asked for the dated shape only');
});
