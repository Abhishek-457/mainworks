import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChildRun } from '../src/child-runner.js';
import { Launcher, runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { readHostReadings, refreshHostHelper } from '../src/hosts.js';
import { loopConfig, loopEffects } from './helpers/loop-fixture.js';
import { outdatedShimAttention } from '../src/merge-writer/remote-shards.js';
import { humanOnlyRows } from '../src/model/human-request.js';
import { encodeLoopHosts, loopHosts, loopPresenceInterval, loopRegistry, loopSupervision } from '../src/model/loop-presence.js';
import HomePage from '../web/pages/home.js';
import HumanRequestsPage from '../web/pages/human-requests.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4278 AC-1 & AC-2: A helper update that fails because the machine's helper cannot read
// MAINWORKS_SIGNERS (KeyError 'MAINWORKS_SIGNERS') raises one Needs-you entry naming the machine
// and the exact one-time host add command, stops retrying that update hourly, and the status line
// says the same instead of 'the loop retries hourly'; the entry clears once the machine reports
// the current helper.

const proof = 'integration:old-helper-asks-owner-once';
const target = 'gy-compute@worker-west-compute';
const login = 'operator@worker-west-compute';
const machine = 'worker-west-compute';
const oldDigest = '4'.repeat(64);
const keyErrorStderr = "Traceback (most recent call last):\n  File \"<stdin>\", line 1, in <module>\nKeyError: 'MAINWORKS_SIGNERS'\n";

const config = loopConfig({ cliPath: '/bin/mainworks', repository: 'fixture/helpers', hostId: 'build-host', masterAgentName: 'mainworks-master-helpers', run: {} });

const baseEffects = (now: () => number) => loopEffects({
  snapshot: async () => ({ work: [], now: new Date(now()).toISOString() }),
  dispatchTick: async () => {},
  recordSession: async () => {},
  removeWorktree: async () => true,
});

interface HostStandIn {
  digest: string;
  verbs: readonly string[];
  updateError: string | null;
  updateAttempts: number;
}

function createHostRun(host: HostStandIn): ChildRun {
  const probeOutput = (digest: string, verbs: readonly string[]) => [
    `shim ${digest}`,
    `verbs ${verbs.join(' ')}`,
    'user 1001 gy-compute',
    'compose 2.fixture',
    'cores 16',
    'load 0.50',
    'cpu 100 0 100 800 0 0 0 0 0 0',
    'runs 0',
    '',
  ].join('\n');

  return async (command, args) => {
    if (command === 'tailscale') throw Object.assign(new Error('tailscale unavailable'), { status: 1, stderr: '' });
    if (command === 'sh' && args[0] === '-c') {
      const script = args[1] ?? '';
      if (script.startsWith('docker info ')) {
        return 'cores 8\nload 0.50\ncpu 100 0 100 800 0 0 0 0 0 0\nruns 0\n';
      }
      if (script.includes('update-shim ')) {
        host.updateAttempts += 1;
        if (host.updateError !== null) {
          throw Object.assign(new Error('update-shim failed'), { status: 1, stderr: host.updateError });
        }
        return '';
      }
    }
    if (command === 'ssh') {
      const remoteCmd = args.at(-1) ?? '';
      if (remoteCmd === 'probe') return probeOutput(host.digest, host.verbs);
      throw Object.assign(new Error('ssh refused'), { status: 1, stderr: `mainworks-host-shim refuses: ${remoteCmd}\n` });
    }
    throw new Error(`Unexpected child command in test: ${command} ${args.join(' ')}`);
  };
}

const mergedWorkFixture = [workFixture({
  id: 'work-merged-1', key: 'GY-1', title: 'Merged task', stage: 'done', epoch: 1,
  createdAt: '2026-11-29T10:00:00.000Z', updatedAt: '2026-11-29T11:00:00.000Z', stageEnteredAt: '2026-11-29T11:00:00.000Z',
  delivery: { outcome: 'merged', mergedAt: '2026-11-29T11:00:00.000Z', prNumber: 1, mergeCommit: 'a'.repeat(40) } as never,
})];

test(`${proof} — missing MAINWORKS_SIGNERS raises one Needs-you entry with host add command, stops hourly retries, updates status line, and clears once current`, async t => {
  patchEnv({ MAINWORKS_CONFIG_HOME: await temporaryDirectory('old-helper-owner-once-config') }, t);
  const root = await temporaryDirectory('old-helper-owner-once');
  const hostsJson = join(root, 'hosts.json');
  const knownHosts = join(root, 'known_hosts');
  await writeFile(hostsJson, JSON.stringify([{ target, login, addedAt: '2026-11-20T00:00:00.000Z' }]));

  // Stand-in pre-GY-3891 helper: update-shim fails with Python KeyError: 'MAINWORKS_SIGNERS' (sshd has no AcceptEnv MAINWORKS_SIGNERS).
  const host: HostStandIn = { digest: oldDigest, verbs: hostShimVerbs, updateError: keyErrorStderr, updateAttempts: 0 };
  const run = createHostRun(host);

  let clock = Date.parse('2026-11-29T16:00:00.000Z');
  const now = () => clock;
  const state = emptyDaemonState(config);
  const launcher = new Launcher();
  const effects = loopEffects({
    ...baseEffects(now),
    hostReadings: previous => readHostReadings(previous, { file: hostsJson, knownHosts, run, local: 'build-host', update: true }),
    refreshHostHelper: (hostTarget, hostLogin) => refreshHostHelper(hostTarget, { run, knownHosts, login: hostLogin }),
  });

  // Pass 1: discovers older helper, attempts update once, fails with KeyError 'MAINWORKS_SIGNERS'.
  await runCycle(config, state, effects, now, launcher, () => {});
  await launcher.idle();
  assert.equal(host.updateAttempts, 1, 'attempts the helper update once');

  const afterFail = state.hosts.find(h => h.host === target)!;
  assert.equal(afterFail.away, false, 'host stays ready');
  assert.equal(afterFail.older, true, 'host is still marked older');
  assert.match(afterFail.updateError ?? '', /KeyError.*MAINWORKS_SIGNERS/, 'records KeyError MAINWORKS_SIGNERS');

  // Status attention line for a listed machine says the exact host add command instead of 'the loop retries hourly'.
  const listed = new Set([machine]);
  const attention = outdatedShimAttention(state.hosts, listed);
  assert.equal(attention.length, 1, 'one attention line for the machine');
  assert.match(attention[0]!.next, /mainworks host add operator@worker-west-compute/, 'status line names the exact host add command');
  assert.doesNotMatch(attention[0]!.next, /the loop retries hourly/i, 'status line does not claim hourly retries');

  // Observe loop hosts through loop-presence and human-request, then render Needs you (both HumanRequestsPage and HomePage).
  const registryOwner = {};
  const buildStatus = () => {
    loopRegistry(registryOwner).observe({
      principal: 'loop',
      intervalSeconds: loopPresenceInterval('15')!,
      supervision: loopSupervision('autonomous'),
      hosts: loopHosts(encodeLoopHosts(state.hosts)),
    }, new Date(clock));
    const liveHosts = loopRegistry(registryOwner).live(new Date(clock))?.hosts ?? [];
    return {
      humanOnly: humanOnlyRows([], liveHosts, clock),
      hosts: liveHosts,
      actor: { id: 'loop', role: 'coordinator' },
      setup: { loop: true, supervision: 'autonomous' },
    };
  };

  const statusAfterFail = buildStatus();
  const needsYouHtml = renderToStaticMarkup(createElement(HumanRequestsPage, { work: [], status: statusAfterFail, observedAt: clock } as never));
  const homeHtml = renderToStaticMarkup(createElement(HomePage, { work: mergedWorkFixture, status: statusAfterFail, observedAt: clock, setView: () => {}, setSelected: () => {}, setCreating: () => {}, api: async () => ({}) } as never));

  assert.equal((needsYouHtml.match(/data-host-owner-add=/g) ?? []).length, 1, 'exactly one Needs-you entry on HumanRequestsPage');
  assert.ok(needsYouHtml.includes(machine), 'Needs-you entry names the machine');
  assert.ok(needsYouHtml.includes('mainworks host add operator@worker-west-compute'), 'Needs-you entry names the exact host add command');
  assert.match(needsYouHtml, /1 action waits on you/, 'Needs-you header counts the entry');
  assert.equal((homeHtml.match(/data-host-owner-add=/g) ?? []).length, 1, 'exactly one Needs-you entry on HomePage');
  assert.ok(homeHtml.includes('mainworks host add operator@worker-west-compute'), 'HomePage Needs-you entry names the exact host add command');
  assert.match(homeHtml, /hidden=""[^>]*>.*data-host-owner-add/, 'machine commands stay behind Details');

  // Pass 2 & 3 (2 hours and 4 hours later — past the 1-hour retry window): NO further update attempts.
  clock += 2 * 3_600_000;
  await runCycle(config, state, effects, now, launcher, () => {});
  await launcher.idle();
  clock += 2 * 3_600_000;
  await runCycle(config, state, effects, now, launcher, () => {});
  await launcher.idle();
  assert.equal(host.updateAttempts, 1, 'stops retrying hourly: no further update attempts after 2h and 4h');
  assert.match(state.hosts.find(h => h.host === target)?.updateError ?? '', /MAINWORKS_SIGNERS/, 'missing-signers error stays standing');

  // Inverse action: owner runs host add, so the machine now reports the current helper.
  host.digest = hostShimDigest;
  host.verbs = hostShimVerbs;
  host.updateError = null;
  clock += 15_000;
  await runCycle(config, state, effects, now, launcher, () => {});
  await launcher.idle();
  assert.equal(host.updateAttempts, 1, 'no extra update attempt once current');

  const afterFixed = state.hosts.find(h => h.host === target)!;
  assert.equal(afterFixed.older, undefined, 'older clears once current');
  assert.equal(afterFixed.updateError, undefined, 'updateError clears once current');
  assert.deepEqual(outdatedShimAttention(state.hosts, listed), [], 'status attention line clears once current');

  const statusAfterFixed = buildStatus();
  const clearedNeedsYou = renderToStaticMarkup(createElement(HumanRequestsPage, { work: [], status: statusAfterFixed, observedAt: clock } as never));
  const clearedHome = renderToStaticMarkup(createElement(HomePage, { work: mergedWorkFixture, status: statusAfterFixed, observedAt: clock, setView: () => {}, setSelected: () => {}, setCreating: () => {}, api: async () => ({}) } as never));
  assert.equal((clearedNeedsYou.match(/data-host-owner-add=/g) ?? []).length, 0, 'Needs-you entry clears on HumanRequestsPage');
  assert.match(clearedNeedsYou, /Nothing is waiting on you/, 'Needs-you page returns to clear');
  assert.equal((clearedHome.match(/data-host-owner-add=/g) ?? []).length, 0, 'Needs-you entry clears on HomePage');
});

test(`${proof} — readHostReadings missing-verb path also stops retrying on missing MAINWORKS_SIGNERS, while other errors still retry hourly`, async t => {
  patchEnv({ MAINWORKS_CONFIG_HOME: await temporaryDirectory('old-helper-owner-once-verbs-config') }, t);
  const root = await temporaryDirectory('old-helper-owner-once-verbs');
  const hostsJson = join(root, 'hosts.json');
  const knownHosts = join(root, 'known_hosts');
  await writeFile(hostsJson, JSON.stringify([{ target, login, addedAt: '2026-11-20T00:00:00.000Z' }]));

  // Missing a non-trial verb (e.g. run-e2e:1) so readHostReadings itself invokes updateHostShim.
  const missingVerbList = hostShimVerbs.filter(v => v !== 'run-e2e:1');
  const host: HostStandIn = { digest: oldDigest, verbs: missingVerbList, updateError: keyErrorStderr, updateAttempts: 0 };
  const run = createHostRun(host);

  const first = await readHostReadings([], { file: hostsJson, knownHosts, run, local: 'build-host', update: true });
  assert.equal(host.updateAttempts, 1);
  const failed = first.find(h => h.host === target)!;
  assert.match(failed.updateError ?? '', /MAINWORKS_SIGNERS/);

  // Simulate 2 hours having passed since updateFailedAt: still must NOT retry!
  const aged = first.map(h => h.host === target ? { ...h, updateFailedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() } : h);
  const second = await readHostReadings(aged, { file: hostsJson, knownHosts, run, local: 'build-host', update: true });
  assert.equal(host.updateAttempts, 1, 'readHostReadings does not retry missing-signers error after 2 hours');
  assert.match(second.find(h => h.host === target)?.updateError ?? '', /MAINWORKS_SIGNERS/);

  // Contrast: a transient error (Disk quota exceeded) DOES retry after 1 hour and keeps 'the loop retries hourly'.
  const transientHost: HostStandIn = { digest: oldDigest, verbs: missingVerbList, updateError: 'Disk quota exceeded\n', updateAttempts: 0 };
  const transientRun = createHostRun(transientHost);
  const t1 = await readHostReadings([], { file: hostsJson, knownHosts, run: transientRun, local: 'build-host', update: true });
  assert.equal(transientHost.updateAttempts, 1);
  const tAttention = outdatedShimAttention(t1, new Set([machine]));
  assert.match(tAttention[0]!.next, /the loop retries hourly/, 'transient error still says the loop retries hourly');
  const tAged = t1.map(h => h.host === target ? { ...h, updateFailedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() } : h);
  await readHostReadings(tAged, { file: hostsJson, knownHosts, run: transientRun, local: 'build-host', update: true });
  assert.equal(transientHost.updateAttempts, 2, 'transient error still retries after 1 hour');
});
