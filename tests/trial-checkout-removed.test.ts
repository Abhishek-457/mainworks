// GY-4971: a trial's checkout under ~/.gy/trials goes with the trial however it ends — verdict,
// cancellation or timeout — and the disk reclaim takes back any checkout there with no live owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { until } from './helpers/until.js';
import { trialCheckoutPrefix } from '../src/merge-writer/trial-checkouts.js';
import { trialCheckoutRoots } from '../src/merge-writer/trial-environment.js';
import { stopTrialRun } from '../src/merge-writer/trial-run.js';
import { processIdentity, runFiles } from '../src/runner/pi.js';
import { processPidNamespace, processStartTicks, tempOwnerMarker } from '../src/tmp-reclaim.js';
import { pathsBytes } from '../src/daemon/leftovers.js';
import { diskHeadroomStep, diskHeadroomSummary, reclaimMainworksLeftovers } from '../src/daemon/disk-headroom.js';
import type { DaemonState } from '../src/daemon/state.js';
import type { DaemonEffects } from '../src/daemon/effects.js';

const standIn = join(import.meta.dirname, 'fixtures', 'trial-stand-in.ts');

/** Run the stand-in trial process to its verdict, to its deadline, or until the loop stops it (trial-run.ts stopTrialRun: SIGTERM, SIGKILL 5 s later). */
async function trialProcess(mode: 'complete' | 'cancel' | 'timeout') {
  const repo = await gitRepo({ label: `stand-in-${mode}`, files: { 'package.json': '{"name":"stand-in","version":"1.0.0"}\n', 'package-lock.json': '{"name":"stand-in","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"stand-in","version":"1.0.0"}}}\n' } });
  const base = await temporaryDirectory('stand-in-base', tmpdir()), temporary = await temporaryDirectory('stand-in-tmp', tmpdir());
  const home = await temporaryDirectory('stand-in-home', homedir());
  const [trials] = trialCheckoutRoots(home);
  mkdirSync(trials!, { recursive: true });
  const ready = join(temporary, 'ready');
  const child = spawn(process.execPath, ['--import', 'tsx', standIn, repo.root, repo.head, base, trials!, temporary, mode === 'complete' ? 'complete' : 'hang', ready], {
    detached: true, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...(mode === 'timeout' ? { STAND_IN_TIMEOUT_MS: '4000' } : {}) },
  });
  let out = '';
  child.stdout!.on('data', chunk => { out += String(chunk); });
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  let held: string[] = [];
  if (mode !== 'complete') {
    await until(() => existsSync(ready), 'the stand-in trial reached its hanging step', 60_000, 50);
    held = readdirSync(trials!);
  }
  if (mode === 'cancel') {
    // The loop's own stop of a detached run, from the run's meta as launchTrialRun records it.
    const run = await temporaryDirectory('stand-in-run', tmpdir());
    writeFileSync(runFiles(run).meta, JSON.stringify({ version: 1, id: 'stand-in', command: 'trial', pid: child.pid, identity: processIdentity(child.pid!), containment: 'setsid', unit: null, startedAt: new Date().toISOString(), timeoutMs: 120_000, exitGraceMs: 0 }));
    await stopTrialRun({ directory: run }, [trials!]);
    await exited;
    await until(() => !readdirSync(trials!).length, 'the stopped run\'s checkout is taken back', 20_000, 100).catch(() => {});
  } else await exited;
  return { trials: trials!, held, out, left: readdirSync(trials!) };
}

for (const mode of ['complete', 'cancel', 'timeout'] as const) {
  test(`integration:trial-checkout-removed — a trial that ends by ${mode} leaves no checkout or .owner under ~/.gy/trials`, { timeout: 120_000 }, async () => {
    const ended = await trialProcess(mode);
    if (mode !== 'complete') assert.ok(ended.held.some(name => name.startsWith(trialCheckoutPrefix)) && ended.held.some(name => name.endsWith('.owner')), `the running trial held its checkout and owner: ${ended.held.join(', ')}`);
    assert.match(ended.out, mode === 'complete' ? /verdict/ : mode === 'cancel' ? /^(ended: \w+\n)?$/ : /TrialTimeoutError/);
    assert.deepEqual(ended.left, [], `after ${mode} the trials folder holds ${ended.left.join(', ')}`);
  });
}

test('integration:trial-checkout-removed — the disk reclaim pass takes back an unowned checkout older than an hour and a dead owner\'s, keeps a live owner\'s and a fresh one, and reports the bytes under diskHeadroom.reclaimed', { timeout: 60_000 }, async () => {
  const home = await temporaryDirectory('reclaim-home', homedir());
  const [trials] = trialCheckoutRoots(home);
  const checkout = (name: string, owner?: { pid: number; startedAt: number | null }, ageMs = 0) => {
    const directory = join(trials!, name);
    mkdirSync(join(directory, 'checkout', 'node_modules'), { recursive: true });
    writeFileSync(join(directory, 'checkout', 'node_modules', 'blob'), Buffer.alloc(1 << 20));
    if (owner) writeFileSync(tempOwnerMarker(directory), `${JSON.stringify({ ...owner, pidNamespace: processPidNamespace(), at: new Date().toISOString() })}\n`);
    if (ageMs) { const at = new Date(Date.now() - ageMs); utimesSync(directory, at, at); }
    return directory;
  };
  const unowned = checkout(`${trialCheckoutPrefix}unowned`, undefined, 2 * 3_600_000);
  const keptBuild = checkout('gy-bunowned', undefined, 2 * 3_600_000);
  const fresh = checkout(`${trialCheckoutPrefix}fresh`);
  // A kept built tree an entry still links (trial.ts acquireKeptBaseBuild) stays whatever its age.
  const linked = checkout('gy-blinked', undefined, 2 * 3_600_000), entry = join(home, 'mainworks-base-build-entry');
  symlinkSync(join(linked, 'checkout'), entry); writeFileSync(`${linked}.entry`, entry);
  utimesSync(linked, new Date(Date.now() - 2 * 3_600_000), new Date(Date.now() - 2 * 3_600_000));
  const dead = checkout(`${trialCheckoutPrefix}dead`, { pid: 2 ** 22 + 4971, startedAt: 1 });
  const live = checkout(`${trialCheckoutPrefix}live`, { pid: process.pid, startedAt: processStartTicks(process.pid) });
  // The volume's free bytes, as statfs would report them: a fixed size less what the trials folder holds.
  const total = 100e9, floor = 30e9;
  const volume = async () => [{ path: '/', freeBytes: total - 75e9 - (await pathsBytes([trials!]) ?? 0) }];
  const before = (await volume())[0]!.freeBytes;
  const state = { cycle: 1, actions: {}, diskHeadroom: null, diskUse: null, leftovers: { counts: { reclaimed: 0 } } } as unknown as DaemonState;
  const effects = { diskVolumes: volume, persist: async () => {}, reclaimDisk: () => reclaimMainworksLeftovers(async () => '', { temporary: [], verification: [], checkouts: [trials!] }) } as unknown as DaemonEffects;
  await diskHeadroomStep({ config: { run: { diskFloorGb: floor / 1e9 } } as never, state, effects, now: Date.now, performed: [] });
  assert.deepEqual([unowned, keptBuild, dead].map(existsSync), [false, false, false], 'an unowned checkout older than an hour and a dead owner\'s go');
  assert.deepEqual([unowned, dead].map(path => existsSync(tempOwnerMarker(path))), [false, false]);
  assert.deepEqual([live, fresh, linked].map(existsSync), [true, true, true], 'a live owner\'s, an unowned one younger than an hour and a linked kept build stay');
  const summary = diskHeadroomSummary(state.diskHeadroom, state.diskUse) as { reclaimed?: { bytes: number; removed: string[] } };
  assert.ok(summary?.reclaimed, 'master status shows the reclaim');
  assert.ok(summary.reclaimed.bytes >= 3 << 20, `${summary.reclaimed.bytes} bytes reported for three 1 MiB checkouts`);
  assert.equal(summary.reclaimed.bytes, (await volume())[0]!.freeBytes - before);
  assert.deepEqual([...summary.reclaimed.removed].sort(), [dead, keptBuild, unowned].sort());
});
