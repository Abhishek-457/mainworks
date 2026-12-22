import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentStartCeilingMs, awaitRuntimeStart, startedStates } from '../src/master/launch.js';
import { recoveredLaunchBounds } from './helpers/runtime-launch-session.js';

test('unit:e2e-runtime-launch-real-progress-pinned — the real-PTY Codex launch waits out a cold start the production bound accepts', async () => {
  // The 1aaa54bf8 run: Codex held the pane's foreground and printed nothing for 10 s; production waits up to its ceiling.
  const coldMs = 30_000;
  let now = 0;
  const run = (_command: string, args: string[]) => {
    const json = (result: unknown) => JSON.stringify({ result });
    if (args[0] === 'agent') return json({ agent: { agent: 'codex', agent_status: 'idle' } });
    if (args[1] === 'read') return now < coldMs ? 'GY-PTY> </.mainworks/launch/recovered-worker; . "$GY.launch"' : 'OpenAI Codex v0.166.0\n--------\nworkdir: /repo';
    if (args[1] === 'process-info') return json({ process_info: { shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [{ argv: ['/usr/local/bin/codex', 'exec'] }] } });
    throw new Error(`Unexpected ${args}`);
  };
  const started = await awaitRuntimeStart('pty', 'codex', 'codex', run, { ...recoveredLaunchBounds, readyStates: startedStates, clock: () => now, wait: ms => { now += ms; } });
  assert.equal(started.state, 'ready');
  assert.ok(started.waitedMs >= coldMs && started.waitedMs < agentStartCeilingMs, `started after ${started.waitedMs} ms`);
});
