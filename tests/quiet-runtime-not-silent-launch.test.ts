// A pi Builder runs `pi -p`, which prints nothing until its task is done: its run log stays empty
// while it works, so the GY-4719 silent-launch check must not read it as a failed launch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { runHasLog, workerRunsDirectory } from '../src/headless-session.js';

async function workerRun(root: string, kind: string) {
  const id = randomUUID(), directory = join(workerRunsDirectory(root), id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'session.json'), JSON.stringify({ id, name: 'mainworks-opencode-1', work: 'GY-4973', epoch: 1, principal: 'mainworks-opencode-1',
    account: `${kind}-b`, kind, subject: 'GY-4973: a Builder task', startedAt: new Date().toISOString() }));
  return id;
}

test('unit:quiet-runtime-not-silent-launch — an empty run log is silence for a streaming runtime and unknown for pi, agy and cursor, whose one-task forms print only at the end', async () => {
  const root = await temporaryDirectory('quiet-runtime');
  assert.equal(runHasLog(root, await workerRun(root, 'opencode')), false, 'an opencode run with no log line is silent');
  for (const kind of ['pi', 'agy', 'cursor']) assert.equal(runHasLog(root, await workerRun(root, kind)), null, `a ${kind} run with no log line is not judged silent`);
});
