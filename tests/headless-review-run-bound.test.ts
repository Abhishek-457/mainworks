import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnHeadless, startHeadlessSession, type HeadlessExec } from '../src/headless-session.js';
import { roleSessionMaximumMs } from '../src/model/sessions.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5547: every headless review run — product reviews included — was SIGKILLed at the 25-minute
// headless bound, well inside the reviewer's one-hour allowance and token. GY-5361's product review
// of 6803844c020e started its runtime at 11:41:51Z and was killed at 12:06:51Z without a verdict, so
// the loop launched a second reviewer from scratch and the review gate waited on it.
test('unit:sre-fault-pinned — a headless review run is bounded by the reviewer session allowance, not the 25-minute headless bound', { timeout: 60_000 }, async () => {
  // The stub runtime must be executable, so its directory sits under the checkout, not a noexec tmpdir.
  await mkdir(join(process.cwd(), '.mainworks'), { recursive: true });
  const scratch = await temporaryDirectory('gy-5547-review-bound', join(process.cwd(), '.mainworks'));
  const [bin, directory, root] = [join(scratch, 'bin'), join(scratch, 'checkout'), join(scratch, 'root')];
  for (const path of [bin, directory, root]) await mkdir(path, { recursive: true });
  await writeFile(join(bin, 'opencode'), '#!/bin/sh\necho \'{"verdict":"approve"}\'\n', { mode: 0o755 });
  const bounds: number[] = [];
  const exec: HeadlessExec = (command, args, options) => { bounds.push(options.timeoutMs); return spawnHeadless(command, args, options); };
  const session = await startHeadlessSession({ name: 'review-bound-5547', work: 'GY-9547', subject: 'product review', kind: 'opencode', account: 'opencode-a', args: [],
    environment: { PATH: `${bin}:/usr/bin:/bin` }, directory, root, route: 'review', context: {}, prompt: 'Review GY-9547.', exec,
    answer: async output => JSON.parse(output.trim()).verdict as string });
  assert.equal(await session.settled, 'approve');
  assert.deepEqual(bounds, [roleSessionMaximumMs.review], 'the review run may last as long as a reviewer session is allowed');
});
