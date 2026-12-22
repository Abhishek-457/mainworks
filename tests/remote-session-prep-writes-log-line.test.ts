import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { runRemoteSession } from '../src/remote-session.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';

// Remote Claude Builders on worker-west-compute were ended as silent launches on 2026-12-05: each session picked the
// newest warm image for its own head, new to the build machine, and spent its 5-minute launch window sending
// ~6.6 GB without a word (one such send was cut short when that image was removed mid-send). A session now takes
// main's warm image, which build machines already hold, and says it is preparing the host before it starts.
test('integration:remote-session-prep-writes-log-line — a remote session says it is preparing the host and takes main\'s warm image', async () => {
  const directory = await temporaryDirectory('remote-prep-line');
  const repo = await gitRepo({ root: join(directory, 'repo'), files: { 'base.txt': 'base' } });
  const main = repo.head;
  repo.git('update-ref', 'refs/remotes/origin/main', main);
  repo.git('commit', '-q', '--allow-empty', '-m', 'branch work');
  const head = repo.git('rev-parse', 'HEAD'), prefix = `mainworks-warm:${'ab'.repeat(6)}-none`;
  let printed = '', atPrepare: string | null = null, prepared = '';
  const sink = { write(text: string) { printed += text; return true; } } as NodeJS.WritableStream;
  const run: ChildRun = async (command, args, options) => {
    // The Lead holds a warm image for this head (newest) and one for main's tip.
    if (command === 'docker') return args[0] === 'images' ? `${prefix}-${head.slice(0, 12)}\n${prefix}-${main.slice(0, 12)}` : `sha256:${'ab'.repeat(32)}`;
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run')) { atPrepare ??= printed; prepared = args.at(-1)!; return 'refused'; }
    if (command === 'ssh') return '';
    return defaultChildRun(command, args, options);
  };
  const code = await runRemoteSession({ target: 'gy-compute@slow', worktree: repo.root, homes: [], cli: join(directory, 'cli'), hostsFile: join(directory, 'hosts.json'), run,
    argv: [process.execPath, '-e', 'process.exit(3)'], localArgv: [process.execPath, '-e', 'process.exit(0)'], env: {}, output: sink, errors: sink });
  assert.equal(code, 0, printed);
  assert.match(atPrepare ?? '', /^Preparing gy-compute@slow: sending this commit and any test image it lacks\n/, printed);
  assert.ok(prepared.endsWith(` ${prefix}-${main.slice(0, 12)}`), `the session asked for main's warm image: ${prepared}`);
});
