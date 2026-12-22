// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confinedRuntimeArgs } from '../src/worker-sandbox.js';
import { headlessArgs } from '../src/headless-argv.js';
import { launchCommand } from '../src/master/launch.js';
import { detachedLaunch } from '../src/runner/pi.js';

// GY-5084: in the 6 h before filing (2026-12-06T07:35:55Z..13:35:55Z), all 21 code-0 live-lease
// exits (17 over 2 min, 4 quick <= 2 min) were Muse Builders running inside Mainworks's outer
// bubblewrap/Landlock confinement. Because confinedRuntimeArgs only disabled Codex's inner
// sandbox, Muse kept its own nested bubblewrap on, so every muse.bash call failed with
// "bubblewrap setup failed before command execution: bwrap: Failed to make / slave: Operation
// not permitted" and the Builder stopped with code 0 without committing or submitting.

/** Replay a confined Muse session: without --disable-sandbox its inner sandbox hits the recorded error and exits 0 without working; with it, shell commands run inside the outer confinement and the item keeps working. */
function replayConfinedMuseSession(argv: readonly string[]): { ok: boolean; exitCode: number; lastOutput: string } {
  if (!argv.includes('--disable-sandbox')) {
    return {
      ok: false,
      exitCode: 0,
      lastOutput: 'Environment failure blocks GY-5048: `muse.bash` fails before execution with `bubblewrap setup failed before command execution: bwrap: Failed to make / slave: Operation not permitted`, and unsandboxed retry requires human approval with prompts disabled.',
    };
  }
  return { ok: true, exitCode: 0, lastOutput: 'muse.bash ran inside the outer confinement; work continues.' };
}

test('unit:live-lease-exit-cause-fixed — confined Muse launches disable Muse inner bubblewrap so Builders keep working', () => {
  const outerWrapper = ['bwrap', '--ro-bind', '/', '/', '--die-with-parent', '--'];
  const baseArgs = ['--approval-mode', 'never', '--trust-workspace'];

  // Headless Builder entrypoint: prepareHeadlessRun passes confinedRuntimeArgs('muse', args) into headlessArgs.
  const headlessConfined = headlessArgs('muse', confinedRuntimeArgs('muse', baseArgs), 'Implement GY-5048');
  const replayed = replayConfinedMuseSession(headlessConfined);
  assert.equal(replayed.ok, true, `replayed confined Muse session should keep working instead of stopping with: ${replayed.lastOutput}`);
  assert.deepEqual(headlessConfined, ['exec', '--approval-mode', 'never', '--trust-workspace', '--disable-sandbox', 'Implement GY-5048']);

  // Interactive / Herdr pane entrypoint: launchCommand wraps with outer confinement.
  const files = { stem: '/tmp/gy-5084-stem', role: null, request: '/tmp/gy-5084-stem.request' };
  const confinedCmd = launchCommand('muse', baseArgs, files, [], outerWrapper);
  assert.match(confinedCmd, /--disable-sandbox\b/, 'confined launchCommand disables Muse inner sandbox');
  const unconfinedCmd = launchCommand('muse', baseArgs, files, [], []);
  assert.doesNotMatch(unconfinedCmd, /--disable-sandbox\b/, 'unconfined launchCommand keeps Muse own sandbox');

  // Detached runner entrypoint: detachedLaunch passes confinedRuntimeArgs when confinement is present.
  const detachedConfined = detachedLaunch('/tmp/gy-5084-run', 'run-1', '/usr/local/bin/muse', ['exec', ...baseArgs, '--', 'Implement GY-5048'], 'setsid', outerWrapper);
  const detachedArgs = detachedConfined.args;
  const disableAt = detachedArgs.indexOf('--disable-sandbox');
  const sepAt = detachedArgs.indexOf('--');
  assert.ok(disableAt > 0, 'detachedLaunch with confinement adds --disable-sandbox for full-path muse');
  assert.ok(sepAt > disableAt, '--disable-sandbox is placed before -- separator');

  const detachedUnconfined = detachedLaunch('/tmp/gy-5084-run', 'run-2', '/usr/local/bin/muse', ['exec', ...baseArgs], 'setsid', []);
  assert.ok(!detachedUnconfined.args.includes('--disable-sandbox'), 'detachedLaunch without confinement leaves Muse args unchanged');

  // Deduplication and stripping conflicting sandbox-network flags; control cases for codex and claude.
  assert.deepEqual(
    confinedRuntimeArgs('muse', ['--approval-mode', 'never', '--sandbox-network', 'restricted', '--sandbox-network=proxy-only', '--disable-sandbox', '--trust-workspace']),
    ['--approval-mode', 'never', '--trust-workspace', '--disable-sandbox'],
  );
  assert.deepEqual(
    confinedRuntimeArgs('codex', ['--sandbox', 'workspace-write', '--model', 'gpt-5']),
    ['--model', 'gpt-5', '--sandbox', 'danger-full-access'],
  );
  assert.deepEqual(
    confinedRuntimeArgs('claude', ['--permission-mode', 'bypassPermissions']),
    ['--permission-mode', 'bypassPermissions'],
  );
});
