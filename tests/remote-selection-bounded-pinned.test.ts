import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun } from '../src/child-runner.js';
import { HostDroppedError, remoteShardSession } from '../src/merge-writer/remote-shards.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5132: the scheduled full run on main d08873ff failed tests/remote-selection-bounded.test.ts with
// "remote step timed out after 1500 ms: remote selection hanging on host-a": the selection step's fallback
// to local selection never ran, so a build machine whose selection hangs ends the trial instead of it going
// on. GY-5049 made executeRemote throw remoteRunTimeoutError, a plain Error, where it rethrew the runner's
// own error for a run killed at its bound. That error no longer said `timedOut` and carried no output, and
// trial.ts reads both: a step that hit its own bound is rethrown as it is (trial-log.ts remoteStep) and the
// selection fallback runs only for `isTimedOut(error)`, logging the host's last output from its stderr.
// A shard or step that runs to the trial's deadline is the trial's timeout by the same reading.
const proof = 'unit:remote-selection-bounded-pinned';

test(`${proof} — a remote step killed at its own bound throws an error that still says it timed out and carries the host's last output`, { timeout: 30_000 }, async () => {
  const root = await temporaryDirectory('remote-selection-bounded-pinned');
  const bin = join(root, 'bin'), hostsFile = join(root, 'hosts.json'), runDirectory = join(root, 'run'), target = 'gy-compute@host-a';
  await mkdir(bin);
  await writeFile(hostsFile, JSON.stringify([{ target, sessions: 1, addedAt: new Date().toISOString() }]));
  // A build machine that prepares a run and then hangs on the step, saying so on stderr as the fixture's selection script does on host-a.
  const ssh = join(bin, 'ssh');
  await writeFile(ssh, `#!/bin/sh
for arg; do case "$arg" in -G|-fNM|-O) exit 0 ;; esac; done
for last; do :; done
case "$last" in
  prepare-run*) echo "run ${runDirectory}" ;;
  clean*) exit 0 ;;
  run-shard*|run-e2e*) echo 'remote selection hanging on host-a' >&2; exec sleep 60 ;;
  *) exit 1 ;;
esac
`);
  await chmod(ssh, 0o755);
  const restoreEnv = patchEnv({ PATH: `${bin}:${process.env.PATH}` });
  // The real session over the real runner: the hung step is a real child the runner kills at the step's own bound.
  const session = remoteShardSession({ root, sha: 'a'.repeat(40), image: 'mainworks-trial:pinned', run: defaultChildRun, deadline: Date.now() + 20_000, hostsFile, warm: async () => 'mainworks-warm:pinned' });
  try {
    const error = await session.step(target, 0, ['node', 'scripts/select.mjs', 'src/example.ts'], 4, { network: true, timeoutMs: 1_500 }).then(() => null, (error: unknown) => error as (Error & { timedOut?: unknown; stdout?: unknown; stderr?: unknown }) | null);
    assert.ok(error, 'a step that never returns ends in an error');
    assert.ok(!(error instanceof HostDroppedError), `a step killed at its bound is a timeout, not a dropped host: ${error.message}`);
    assert.equal(error.message, 'remote step timed out after 1500 ms: remote selection hanging on host-a', 'GY-5049: the message names the bound and the stderr tail');
    assert.equal(error.timedOut, true, 'the selection fallback (trial.ts isTimedOut) must see that the step hit its own bound');
    assert.equal(error.stdout, '', "the host's stdout travels with the error");
    assert.match(String(error.stderr), /remote selection hanging on host-a/, "the fallback logs the host's last output from the error's stderr");
  } finally {
    await session.close();
    restoreEnv();
  }
});
