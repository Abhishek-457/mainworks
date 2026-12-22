import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { coolSessionHost, type HostRecord } from '../src/hosts.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { holdLeadLaunches, leadSessionsRunning, reserveLeadSession } from '../src/headless-session.js';
import { builderSessionCounts, loadRefusal, loadWaitPhrase, remoteFallbackExit, runRemoteSession } from '../src/remote-session.js';
import { computeLaneHosts } from '../src/merge-writer/remote-shards.js';
import { runFiles } from '../src/runner/pi.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5749: Builders run on the compute hosts first, whatever their load or shard use; the lead host,
// which serves the control plane and the release check, takes a builder or review only when every
// compute host is full or away, and at most run.leadSessions (default 2) at once. A launch past the cap
// waits (a load wait the loop records, not an error) and starts on the next pass with room. The lead
// host's load hold (GY-5698) stops only launches there, and test work goes to a ready compute host first.

const proof = 'e2e:builders-prefer-compute-hosts';
let next = 0;
const added = '2026-12-01T00:00:00.000Z';

interface ProbeSeed {
  cores: number;
  load: number;
  runs?: number;
  celsius?: number;
  away?: boolean;
}

const probeLines = ({ cores, load, runs = 0, celsius = 50 }: ProbeSeed) => [
  `shim ${hostShimDigest}`,
  `verbs ${hostShimVerbs.join(' ')}`,
  'user 1001 gy-compute',
  `cores ${cores}`,
  `load ${load.toFixed(2)}`,
  `temp-median ${celsius}`,
  'cpu 100 0 100 800 0 0 0 0 0 0',
  `runs ${runs}`,
  'launch-check claude-b pass',
].join('\n');

async function fixture(
  hosts: (HostRecord & { probe: ProbeSeed; cooldown?: string })[],
  options: { withAgyFirst?: boolean; repository?: string; leadSessions?: number } = {},
) {
  const root = await temporaryDirectory('gy-5749-placement');
  const machine = join(root, 'config', 'mainworks', 'machine');
  await mkdir(machine, { recursive: true });
  const file = join(machine, 'hosts.json');
  await writeFile(
    file,
    JSON.stringify(hosts.map(({ probe: _p, cooldown: _c, ...record }) => record)),
  );
  for (const host of hosts) {
    if (host.cooldown) await coolSessionHost(host.target, host.cooldown, file);
  }
  const bin = join(root, 'bin');
  const probes = join(root, 'probes');
  await mkdir(bin, { recursive: true });
  await mkdir(probes, { recursive: true });

  const setProbe = async (target: string, seed: ProbeSeed) => {
    const path = join(probes, target);
    if (seed.away) await writeFile(path, '__AWAY__');
    else await writeFile(path, probeLines(seed));
  };
  for (const host of hosts) await setProbe(host.target, host.probe);

  await writeFile(
    join(bin, 'ssh'),
    `#!/bin/sh
for arg; do case "$arg" in gy-compute@*) target="$arg";; esac; done
file=${JSON.stringify(probes)}/"$target"
if [ -f "$file" ]; then
  if [ "$(cat "$file")" = "__AWAY__" ]; then
    echo "ssh: connect to host $target: Connection refused" >&2
    exit 255
  fi
  cat "$file"
  exit 0
fi
exit 255
`,
    { mode: 0o755 },
  );
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(bin, 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const repo = await gitRepo({ root: join(root, 'repo'), files: { 'README.md': '# repo\n' } });
  const base = execFileSync('git', ['-C', repo.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const claudeHome = join(root, 'claude-b-home');
  const agyHome = join(root, 'agy-home');
  await mkdir(claudeHome, { recursive: true });
  await mkdir(agyHome, { recursive: true });
  await writeFile(join(claudeHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok' } }), { mode: 0o600 });
  const tokenFile = join(root, 'worker.token');
  const cli = join(root, 'mainworks.mjs');
  await writeFile(tokenFile, `${'a'.repeat(40)}\n`, { mode: 0o600 });
  await writeFile(cli, '#!/usr/bin/env node\n', { mode: 0o755 });

  const profile = {
    name: 'worker-claude',
    mode: 'launch' as const,
    agentName: 'worker-claude',
    principal: 'worker-claude',
    credentialFile: tokenFile,
    kind: 'claude' as const,
    args: ['claude', '-p', '{prompt}'],
    environment: { CLAUDE_CONFIG_DIR: claudeHome, PATH: `${bin}:${process.env.PATH}` },
  };
  await mkdir(join(repo.root, '.mainworks'), { recursive: true });
  await writeFile(
    join(repo.root, '.mainworks', 'master.json'),
    JSON.stringify({
      version: 1,
      url: 'http://127.0.0.1:1',
      hostId: 'build-host',
      masterAgentName: 'lead',
      repository: options.repository ?? 'cryptob1/mainworks',
      baseBranch: 'main',
      credentialFile: tokenFile,
      cliPath: cli,
      workers: [profile],
      reviewers: [],
      producers: [],
      run: { intervalSeconds: 20, producerTimeoutMinutes: 120, ...(options.leadSessions !== undefined ? { leadSessions: options.leadSessions } : {}) },
    }),
    { mode: 0o600 },
  );

  const claudeModel = { name: 'claude-sonnet', id: 'claude-sonnet', tier: 'strong' as const };
  const agyModel = { name: 'agy-pro', id: 'agy-pro', tier: 'strong' as const };
  const claudeAccount = {
    name: 'claude-b',
    runtime: 'claude',
    model: 'claude-sonnet',
    enabled: true,
    credential: { host: 'build-host', home: claudeHome },
    quota: { loggedIn: true, state: 'available' as const, usage: [], resetsAt: null, reason: null, since: added },
    smoke: { result: 'pass' as const, reason: null },
  };
  const agyAccount = {
    name: 'agy',
    runtime: 'agy',
    model: 'agy-pro',
    enabled: true,
    credential: { host: 'build-host', home: agyHome },
    quota: { loggedIn: true, state: 'available' as const, usage: [], resetsAt: null, reason: null, since: added },
    smoke: { result: 'pass' as const, reason: null },
  };
  const claudeRuntime = {
    name: 'claude',
    launch: { kind: 'claude', command: join(bin, 'claude'), args: ['-p', '{prompt}'], headlessArgs: ['-p', '{request}'], homeVariable: 'CLAUDE_CONFIG_DIR', environment: { PATH: `${bin}:${process.env.PATH}` } },
  };
  const agyRuntime = {
    name: 'agy',
    launch: { kind: 'agy', command: join(bin, 'agy'), args: ['-p', '{prompt}'], headlessArgs: ['-p', '{request}'], homeVariable: 'AGY_HOME', environment: { PATH: `${bin}:${process.env.PATH}` } },
  };

  const accounts = options.withAgyFirst ? [agyAccount, claudeAccount] : [claudeAccount];
  const runtimes = options.withAgyFirst ? [agyRuntime, claudeRuntime] : [claudeRuntime];
  const models = options.withAgyFirst ? [agyModel, claudeModel] : [claudeModel];
  const releases: string[] = [];

  const probe = {
    cacheMs: 0,
    registry: {
      document: async () => ({
        version: 1,
        revision: 1,
        runtimes,
        accounts,
        models,
        sessions: [],
        roles: [{ name: 'worker', accounts: accounts.map(a => a.name), runtimes: runtimes.map(r => r.name) }],
      }),
      select: async (input: { exclude?: string[] }) => {
        const excluded = new Set(input.exclude ?? []);
        const picked = accounts.find(a => !excluded.has(a.name));
        if (!picked) return { selected: false, reason: 'no eligible accounts', skipped: [], revision: 1 };
        const runtime = runtimes.find(r => r.name === picked.runtime)!;
        const model = models.find(m => m.name === picked.model)!;
        return {
          selected: true,
          account: picked,
          runtime,
          model,
          session: { id: `sess-${picked.name}`, role: 'worker', account: picked.name, host: 'build-host', startedAt: added },
          reason: `selected ${picked.name}`,
          skipped: [],
          revision: 1,
        };
      },
      end: async (_session: string, reason?: string) => { if (reason) releases.push(reason); },
    } as any,
  };

  // Each launch's runtime keeps running, as a real session does, until `end` writes its exit.
  const runs: string[] = [];
  async function launch() {
    const key = `GY-${9000 + ++next}`;
    const work = workFixture({ id: `w-${key}`, key, title: 'Placement', stage: 'build', criteria: [{ id: 'AC-1', text: 'places', proofs: [] }] });
    let claims = 0;
    let launched: string[] | null = null;
    const error = await withEnv(
      { MAINWORKS_CLUSTER_HOME: dirname(file), PATH: `${bin}:${process.env.PATH}` },
      () =>
        dispatchWork(repo.root, work, { ...profile, name: `worker-${next}`, agentName: `worker-${next}` } as any, {
          probe,
          allWork: [work],
          observedAt: new Date().toISOString(),
          verificationMaps: async () => [],
          startupMs: 0,
          prepare: async () => { claims++; return { epoch: 1, path: repo.root, branch: `mainworks/${key.toLowerCase()}-1`, base }; },
          release: async () => {},
          headless: async (_command, args, options: any) => {
            launched = args;
            runs.push(options.run);
            await writeFile(runFiles(options.run).meta, JSON.stringify({ version: 1, id: key, command: 'claude', pid: process.pid, identity: null, containment: 'setsid', unit: null, startedAt: new Date().toISOString(), timeoutMs: 60_000, exitGraceMs: 0 }));
            return new Promise<string>(() => {});
          },
        }),
    ).then(() => null, (err: unknown) => err);
    const args: string[] = launched ?? [];
    const at = args.indexOf('session');
    const host = at > 0 && args[at - 1] === 'host' ? args[at + 1] : launched ? 'lead' : null;
    return { error, claims, host, args };
  }
  const end = async (count: number) => { for (const run of runs.splice(0, count)) await writeFile(runFiles(run).exit, '0'); };

  return { launch, setProbe, end, root: repo.root, file };

}


const msi = 'gy-compute@worker-west-compute';
const omarchy = 'gy-compute@worker-east-compute';

test(`${proof} — AC-1: with two ready compute hosts, ten new builders all start there whatever their load or shard use, none on the lead host`, async () => {
  // One host is opened to 6 sessions and runs at twice its cores; the other has no session count and no shard room (load 23 of 24).
  const yard = await fixture([
    { target: msi, addedAt: added, sessions: 6, factories: ['cryptob1/mainworks'], probe: { cores: 24, load: 48, runs: 0 } },
    { target: omarchy, addedAt: added, factories: ['cryptob1/mainworks'], probe: { cores: 24, load: 23, runs: 0 } },
  ]);
  const placed: (string | null)[] = [];
  for (let launch = 0; launch < 10; launch++) {
    const run = await yard.launch();
    assert.equal(run.error, null, String(run.error));
    placed.push(run.host);
  }
  assert.equal(placed.filter(host => host === 'lead').length, 0, `no builder starts on the lead host: ${placed.join(', ')}`);
  assert.equal(placed.filter(host => host === msi).length, 6, 'the host opened to six sessions takes six');
  assert.equal(placed.filter(host => host === omarchy).length, 4, 'the host with no session count takes one per six cores');
  assert.equal(leadSessionsRunning(yard.root), 0);

  // Both full now: the slots check stays, so the next builder is the lead host's.
  const eleventh = await yard.launch();
  assert.equal(eleventh.error, null, String(eleventh.error));
  assert.equal(eleventh.host, 'lead', 'with every compute host full the lead host takes it');
});

test(`${proof} — AC-2: with no compute host free, the lead host takes builders only up to run.leadSessions; the next waits unclaimed and starts once one ends`, async () => {
  const yard = await fixture([
    { target: msi, addedAt: added, sessions: 1, factories: ['cryptob1/mainworks'], probe: { cores: 24, load: 1, runs: 0 } },
    { target: omarchy, addedAt: added, sessions: 4, factories: ['cryptob1/mainworks'], probe: { cores: 24, load: 1, away: true } },
  ]);
  const first = await yard.launch();
  assert.equal(first.host, msi, 'the free compute host takes the first');
  const second = await yard.launch(), third = await yard.launch();
  assert.deepEqual([second.host, third.host], ['lead', 'lead'], 'the lead host takes two once every compute host is full or away');
  const fourth = await yard.launch();
  assert.equal(fourth.host, null, 'a third builder does not start on the lead host');
  assert.equal(fourth.claims, 0, 'the wait spends no attempt');
  const wait = loadRefusal(fourth.error);
  assert.ok(wait, `the launch waits rather than fails: ${String(fourth.error)}`);
  assert.match(String((fourth.error as Error).message), new RegExp(loadWaitPhrase), 'the loop records it as a load wait');
  assert.match(wait!, /lead host runs 2 of 2/);

  // Ending the compute host's builder lets it take the next; ending a lead builder makes room there.
  await yard.end(1);
  assert.equal((await yard.launch()).host, msi, 'a compute host with room comes before the lead host');
  await yard.end(1);
  assert.equal(leadSessionsRunning(yard.root), 1);
  assert.equal((await yard.launch()).host, 'lead', 'the next pass with room starts it on the lead host');

  // The cap is lead config leadSessions.
  const one = await fixture([{ target: msi, addedAt: added, sessions: 4, factories: ['cryptob1/mainworks'], probe: { cores: 24, load: 1, away: true } }], { leadSessions: 1 });
  assert.equal((await one.launch()).host, 'lead');
  assert.ok(loadRefusal((await one.launch()).error), 'leadSessions=1 holds the second builder');
});

test(`${proof} — AC-2: reviews running on the lead host count against the same cap`, async () => {
  const yard = await fixture([{ target: msi, addedAt: added, sessions: 4, factories: ['cryptob1/mainworks'], probe: { cores: 24, load: 1, away: true } }]);
  assert.equal((await yard.launch()).host, 'lead');
  const review = reserveLeadSession(yard.root, 2);
  assert.throws(() => reserveLeadSession(yard.root, 2), (error: unknown) => !!loadRefusal(error), 'a review launch waits while a builder and a review hold both places');
  const held = await yard.launch();
  assert.ok(loadRefusal(held.error), 'a builder waits while a review launch holds the second place');
  review();
  assert.equal((await yard.launch()).host, 'lead');
});

test(`${proof} — AC-3: a session whose host preparation fails runs on the lead host only under its cap, else ends for a retry elsewhere`, async () => {
  const yard = await fixture([{ target: msi, addedAt: added, sessions: 4, factories: ['cryptob1/mainworks'], probe: { cores: 24, load: 1 } }]);
  await coolSessionHost(msi, 'image stream short read', yard.file);
  const marker = join(yard.root, 'ran-here');
  const session = (leadRoom: boolean) => runRemoteSession({ target: msi, hostsFile: yard.file, worktree: yard.root, cli: 'mainworks', argv: ['sh', '-c', `echo here >> ${marker}`], env: {}, leadRoom: () => leadRoom, errors: { write: () => true } as any, output: { write: () => true } as any });
  assert.equal(await session(false), remoteFallbackExit, 'with the lead host full the attempt ends for a retry instead of running here');
  await assert.rejects(readFile(marker, 'utf8'), 'nothing ran on the lead host');
  assert.equal(await session(true), 0, 'with room it runs here');
  assert.equal(await readFile(marker, 'utf8'), 'here\n');
});

test(`${proof} — AC-4: the lead host's load hold stops only launches there; compute hosts keep taking builders`, async () => {
  const yard = await fixture([{ target: msi, addedAt: added, sessions: 1, factories: ['cryptob1/mainworks'], probe: { cores: 24, load: 1 } }]);
  holdLeadLaunches('New sessions held: load 61 on 24 cores');
  try {
    const remote = await yard.launch();
    assert.equal(remote.error, null, String(remote.error));
    assert.equal(remote.host, msi, 'a hot lead host does not stop a builder on a compute host');
    const lead = await yard.launch();
    assert.equal(lead.host, null);
    assert.match(loadRefusal(lead.error) ?? '', /lead host is held \(load 61 on 24 cores\)/, 'a launch that only the lead host could take waits on the hold');
  } finally { holdLeadLaunches(null); }
  assert.equal((await yard.launch()).host, 'lead', 'once the hold clears the lead host takes it');
});

test(`${proof} — AC-5: e2e lanes go to ready compute hosts whatever the lead host's load, and stay here only when none is ready`, async () => {
  const reading = (name: string, busy: number, away = false) => ({ name, cores: 24, busy, steal: 0, celsius: 50, limit: 90, away });
  const lanes = (lead: number, hostAway = false) => computeLaneHosts({ run: (() => '') as any, cores: 24, hosts: [msi, omarchy], read: async () => [reading('lead', lead), reading(msi, 2, hostAway), reading(omarchy, 2, hostAway)], transport: { close: async () => {} } as any });
  assert.deepEqual(await lanes(1), [msi, omarchy], 'an idle lead host still sends its e2e cases to the compute hosts');
  assert.deepEqual(await lanes(40), [msi, omarchy]);
  assert.deepEqual(await lanes(1, true), [], 'with no compute host ready they stay here');
});

test(`${proof} — AC-6: lead status counts the lead host's builders and reviews against run.leadSessions, and each compute host's builders and room`, async () => {
  const counts = builderSessionCounts([null, msi, msi, omarchy], { running: 2, limit: 2 }, [{ target: msi, sessions: 6 }, { target: omarchy }, { target: 'gy-compute@shards-only', sessions: 0 }]);
  assert.deepEqual(counts.lead, { running: 2, limit: 2 });
  assert.deepEqual(counts.hosts, [{ host: msi, running: 2, room: 6 }, { host: omarchy, running: 1, room: null }]);
});
