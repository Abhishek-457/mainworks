import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { acquireVerificationSlot,requestHeavyDrain,resumeHeavyDrain,slotsDirectoryVariable } from '../src/master/verification-slots.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { join } from 'node:path';

/** The host lock directory this process reads the drain from (GY-3290), inside the test's own directory. */
const hostDirectory = (base: string) => process.env[slotsDirectoryVariable] = join(base, 'heavy-jobs');

// GY-3304: the Chief drains the host's heavy work for another project's verification window. A job
// already running finishes; new merge trials, declared checks, host worker verification and
// sessions' own suites wait (GY-3450: never the batch gate, the deploy path), while the loop keeps cycling and reporting. Resume admits what
// waited with every gate it had; a restart keeps the drain and who asked for it.

const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));


test('e2e:heavy-work-drain — declared checks and worker verification stay queued, and a session suite waits while one already running finishes', { timeout: 30_000 }, async () => {
  const base = await temporaryDirectory('heavy-drain-host'), directory = hostDirectory(base);
  const takes: unknown[] = [];
  const pump = workerVerificationPump(base, () => 'machine-a', async (path, body) => { if (path === 'worker-verifications/take') takes.push(body); return []; }, () => base);

  const running = await acquireVerificationSlot({ directory, slots: 2, label: 'npm test (running)', drainable: true });
  requestHeavyDrain(directory, 'Huck quiet window', 'huck-chief');
  await pump();
  assert.equal(takes.length, 0, 'no declared check or worker verification is taken from the control plane while drained');

  const lines: string[] = [];
  let started = false;
  const waiting = acquireVerificationSlot({ directory, slots: 2, label: 'npm test (new)', drainable: true, pollMs: 20, onWait: line => lines.push(line) }).then(held => { started = true; return held; });
  await settle(150);
  assert.equal(started, false, 'a new session suite waits though a slot is free');
  assert.match(lines[0]!, /npm test \(new\) waits: Heavy work is drained .* by huck-chief: Huck quiet window/);
  running.release();
  await settle(100);
  assert.equal(started, false, 'the running suite finished; the new one still waits for resume');

  assert.equal(resumeHeavyDrain(directory)?.requestedBy, 'huck-chief');
  (await waiting).release();
  assert.equal(started, true, 'resume admits the waiting suite');
  await pump();
  assert.equal(takes.length, 1, 'resume takes queued worker verification and declared checks again');
});
