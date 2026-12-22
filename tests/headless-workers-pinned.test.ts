import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { startHeadlessWorker } from '../src/headless-session.js';
import { clearRuns } from '../src/runner/registry.js';
import { startupOn } from './helpers/headless-workers.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4825: tests/headless-workers.test.ts closed the account handoff's startup window on a 5 s clock. On a slow trial host the
// spent account's limit exit (or the successor's start) came after it, so dispatch listed the limit run as live, never handed off,
// and the test failed reading the successor's started.json. The seam: mocked timers move the clock far past any window while
// the run has not ended yet; the window must still be open, and the late limit exit must end it.
after(() => { mock.timers.reset(); clearRuns(); });

const pending = Symbol('pending');
const settled = async <T>(promise: Promise<T>) => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); return Promise.race([promise, Promise.resolve(pending)]); };

test('unit:headless-workers-pinned — the handoff startup window stays open past any clock until the limit run exits or the successor starts', async () => {
  const base = await temporaryDirectory('headless-workers-pinned');
  await mkdir(join(base, 'bin'));
  await writeFile(join(base, 'bin', 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const successorStarted = join(base, 'started.json');
  const startup = startupOn(account => account === 'successor' ? successorStarted : null);
  const start = (account: string, exec: Parameters<typeof startHeadlessWorker>[0]['exec']) => startHeadlessWorker({ name: `eng-${account}`, work: 'GY-4825', subject: 'GY-4825: pinned', epoch: 1,
    principal: 'worker-a', account, kind: 'pi', args: [], environment: { PATH: `${join(base, 'bin')}:${process.env.PATH}` }, directory: base, supervisor: [], prompt: 'Implement it.',
    root: base, timeoutMs: 600_000, startupMs: startup, exec });

  // The spent account's limit run exits only after the clock has passed every startup window.
  let exit!: (error: Error) => void;
  const spent = start('spent', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    return new Promise<string>((_, reject) => { exit = reject; });
  });
  try {
    while (!exit) await new Promise(resolve => setImmediate(resolve));
    mock.timers.tick(600_000);
    assert.equal(await settled(spent), pending, 'no clock closes the window while the limit run is still running');
    exit(Object.assign(new Error("You've hit your session limit · resets 11pm"), { code: 1 }));
    const result = await spent;
    assert.ok(result.ended, 'the late limit exit ended the startup window, so dispatch can hand the item to the next account');
    assert.equal(result.ended.ok, false);
  } finally { mock.timers.reset(); }

  // The successor starts only after the clock has passed every startup window: the window waits for its started file.
  let launched = false;
  const successor = start('successor', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    launched = true;
    return new Promise<string>(() => {});
  });
  try {
    while (!launched) await new Promise(resolve => setImmediate(resolve));
    mock.timers.tick(600_000);
    assert.equal(await settled(successor), pending, 'no clock closes the window before the successor has started');
    await writeFile(successorStarted, '{}');
    mock.timers.tick(10);
    const result = await successor;
    assert.equal(result.ended, null, 'the started successor is listed live');
  } finally { mock.timers.reset(); clearRuns(); }
});
