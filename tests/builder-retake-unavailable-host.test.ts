import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { gitRepo } from './helpers/git-repo.js';
import { runBuilderTrial } from '../src/merge-writer/worker-check.js';
import { heldSlots, hostSlot, hostTrialSlot, queueDirectory, writeMachines, type Machine } from '../src/master/verification-slots.js';
import type { runMergeTrial } from '../src/merge-writer/executor.js';

const hostA = 'gy-compute@build-a', hostB = 'gy-compute@build-b';
const machines = (a: Partial<Machine>): Machine[] => [
  { name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 },
  { name: hostA, away: false, cores: 32, busy: 0, celsius: 40, ...a },
  { name: hostB, away: false, cores: 16, busy: 0, celsius: 40 },
];
const priorityTickets = (slots: string) => { try { return readdirSync(queueDirectory(slots)).filter(name => name.endsWith('-p0-builder')); } catch { return []; } };
const builderOn = (slots: string, key: string) => heldSlots(slots).find(entry => entry.slot >= hostTrialSlot && entry.slot < hostSlot && entry.owner?.label === `builder trial check ${key}`)?.owner?.host;

async function yard(name: string) {
  const root = await temporaryDirectory(name, process.cwd());
  const slots = await temporaryDirectory('slots', root);
  const repo = await gitRepo({ root: `${root}/repo`, files: { 'a.txt': 'a\n' } });
  repo.git('commit', '-q', '--allow-empty', '-m', 'head');
  writeMachines(slots, machines({}));
  return { root, slots, repo, head: repo.git('rev-parse', 'HEAD') };
}

// The lower-priority check runs on whichever build machine it takes and passes.
const passing = (slots: string) => (async (input: Parameters<typeof runMergeTrial>[0]) => {
  assert.ok(builderOn(slots, input.key!), `${input.key} runs holding a build-machine slot`);
  return { build: 'pass', tests: { passed: ['a.test.ts'], failed: [], files: 1 }, logTail: `log ${input.key}` };
}) as unknown as typeof runMergeTrial;

test('e2e:builder-retake-unavailable-host — a priority-0 check whose build machine went away while it yielded ends at once with a retryable error, frees its ticket, and a queued check runs on the other machine', { timeout: 30_000 }, async () => {
  const { root, slots, repo, head } = await yard('builder-retake-away');
  let lower: Promise<Awaited<ReturnType<typeof runBuilderTrial>>> | null = null;
  const started = Date.now();
  const trial = (async (input: Parameters<typeof runMergeTrial>[0]) => {
    assert.equal(input.trialHost, hostA, 'the priority-0 check starts on host A');
    // The real trial's local part: it yields A, A goes away meanwhile, and a lower-priority check queues; then it takes A back.
    input.yieldHost!.release('waiting for a free trial slot on this machine');
    writeMachines(slots, machines({ away: true, reason: 'unreachable' }));
    lower = runBuilderTrial({ root: repo.root, base: root, baseBranch: 'main', head, work: { key: 'GY-2', criteria: [], priority: 2 }, trial: passing(slots), slots, pollMs: 10 });
    await input.yieldHost!.retake();
    throw new Error('the retake took a slot on an away machine');
  }) as unknown as typeof runMergeTrial;
  await assert.rejects(runBuilderTrial({ root: repo.root, base: root, baseBranch: 'main', head, work: { key: 'GY-1', criteria: [], priority: 0 }, trial, slots, pollMs: 10 }),
    /build-a went away while this check waited to take it back: run check trial again/);
  assert.deepEqual(priorityTickets(slots), [], 'its priority-0 ticket is gone');
  const result = await lower!;
  assert.equal(result.passed, true);
  assert.equal(result.host, hostB, 'the queued check ran on the ready machine');
  assert.ok(Date.now() - started < 20_000, 'everything ended without waiting for the trial timeout');
  assert.equal(heldSlots(slots).filter(entry => entry.slot >= hostTrialSlot && entry.slot < hostSlot).length, 0, 'no build-machine slot is left held');
});

test('e2e:builder-retake-unavailable-host — cancelling a priority-0 check while it waits to take its machine back frees its ticket, so a queued check goes on', { timeout: 30_000 }, async () => {
  const { root, slots, repo, head } = await yard('builder-retake-cancel');
  const controller = new AbortController();
  let lower: Promise<Awaited<ReturnType<typeof runBuilderTrial>>> | null = null, lowerLine = '';
  const trial = (async (input: Parameters<typeof runMergeTrial>[0]) => {
    assert.equal(input.trialHost, hostA);
    input.yieldHost!.release('waiting for a free trial slot on this machine');
    // A stays up but too hot to take a trial: the check waits for it, holding its priority-0 ticket.
    writeMachines(slots, machines({ celsius: 99, limit: 90 }));
    const retake = input.yieldHost!.retake();
    await until(() => priorityTickets(slots).length === 1, 'the waiting check holds its priority-0 ticket', 10_000);
    lower = runBuilderTrial({ root: repo.root, base: root, baseBranch: 'main', head, work: { key: 'GY-2', criteria: [], priority: 2 }, trial: passing(slots), slots, pollMs: 10, onWait: line => { lowerLine = line; } });
    await until(() => /priority-0 fix goes first/.test(lowerLine), 'the queued check yields to the ticket', 10_000);
    controller.abort(new Error('the item closed'));
    await retake;
    throw new Error('the retake took a slot after cancellation');
  }) as unknown as typeof runMergeTrial;
  await assert.rejects(runBuilderTrial({ root: repo.root, base: root, baseBranch: 'main', head, work: { key: 'GY-1', criteria: [], priority: 0 }, trial, slots, pollMs: 10, signal: controller.signal }),
    /the item closed/);
  assert.deepEqual(priorityTickets(slots), [], 'its priority-0 ticket is gone');
  const result = await lower!;
  assert.equal(result.passed, true);
  assert.equal(result.host, hostB);
});
