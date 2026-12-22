import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimDigest, hostShimVerbs } from '../src/host-shim.js';
import { readHostAccountReadiness } from '../src/host-account-readiness.js';
import { remoteSessionHost, runRemoteSession } from '../src/remote-session.js';
import { dispatchWork } from '../src/master/dispatch.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { withEnv } from './helpers/env.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4725: an account is placed on a compute host only when its launch readiness on that host passes.
// Registers a stub host where an account fails its launch check and verifies:
// 1. Placement skips that host for that account and places it on another ready host (or locally when none is ready).
// 2. Real Builder dispatch (dispatchWork) places a Builder for that account elsewhere, never on the unready host.
// 3. Another account whose launch check passes on that host is still placed there.
// 4. Once the account's launch check passes (after readiness expires/clears), placement uses the host again.
// 5. A remote session that hangs silently past startup timeout falls back locally and marks that account unready on that host.

const proof = 'integration:host-account-readiness-gates-placement';
const unready = 'gy-compute@unready-host';
const ready = 'gy-compute@ready-host';
const added = '2026-12-01T00:00:00.000Z';

function probeLines(extra: readonly string[] = []) {
  return [
    `shim ${hostShimDigest}`,
    `verbs ${hostShimVerbs.join(' ')}`,
    'user 1001 gy-compute',
    'cores 32',
    'load 1.00',
    'temp-median 50',
    'cpu 100 0 100 800 0 0 0 0 0 0',
    'runs 0',
    ...extra,
  ].join('\n');
}

async function registerStubHosts(targets: readonly string[]) {
  const root = await temporaryDirectory('host-account-readiness');
  const configHome = join(root, 'config');
  const hostsDir = join(configHome, 'mainworks', 'machine');
  await mkdir(hostsDir, { recursive: true });
  const file = join(hostsDir, 'hosts.json');
  await writeFile(file, JSON.stringify(targets.map(target => ({ target, sessions: 3, addedAt: added }))));
  return { root, configHome, file };
}

test(`${proof} — skips a stub host where an account fails its launch check, places elsewhere, allows other accounts, and recovers when readiness passes`, async () => {
  const { file } = await registerStubHosts([unready, ready]);
  let unreadyFailsClaude = true;
  const run: ChildRun = async (command, args) => {
    if (command !== 'ssh') throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    const target = args.find(arg => arg.startsWith('gy-compute@'));
    if (target === unready) {
      return probeLines(unreadyFailsClaude ? ['launch-check claude-a fail missing login on host'] : ['launch-check claude-a pass']);
    }
    if (target === ready) {
      return probeLines(['launch-check claude-a pass']);
    }
    throw new Error(`unexpected target: ${target}`);
  };

  // Account claude-a fails its launch check on unready-host -> placed on ready-host.
  const placed = await remoteSessionHost('claude', () => [], run, file, { account: 'claude-a', readinessTtlMs: 0 });
  assert.equal(placed, ready, 'claude-a must skip unready-host and be placed on ready-host');

  // Another account (codex) has no failing launch check on unready-host -> still placed on unready-host.
  const otherAccount = await remoteSessionHost('codex', () => [], run, file, { account: 'codex', readinessTtlMs: 0 });
  assert.equal(otherAccount, unready, 'codex passes launch readiness on unready-host and can still be placed there');

  // When only unready-host is registered, claude-a falls back to the coordinator (null).
  const onlyUnready = await registerStubHosts([unready]);
  const fallback = await remoteSessionHost('claude', () => [], run, onlyUnready.file, { account: 'claude-a', readinessTtlMs: 0 });
  assert.equal(fallback, null, 'with no other ready host, claude-a must run on the coordinator');

  // Inverse action: once unready-host passes claude-a's launch check, claude-a is placed there again.
  unreadyFailsClaude = false;
  const recovered = await remoteSessionHost('claude', () => [], run, file, { account: 'claude-a', readinessTtlMs: 0 });
  assert.equal(recovered, unready, 'once launch readiness passes, claude-a is eligible for unready-host again');
});

test(`${proof} — a Builder whose launch names no login home to hand over stays on the Lead; with a signed-in home it goes to the build machine`, async () => {
  const { root, file } = await registerStubHosts([ready]);
  const run: ChildRun = async () => probeLines();
  assert.equal(await remoteSessionHost('cursor', () => [], run, file, { account: 'cursor', homes: [], readinessTtlMs: 0 }), null, 'no home means no login handed over: the session would start signed out');
  const home = join(root, 'cursor-home');
  await mkdir(join(home, 'cursor'), { recursive: true });
  await writeFile(join(home, 'cursor', 'auth.json'), '{}');
  assert.equal(await remoteSessionHost('cursor', () => [], run, file, { account: 'cursor', homes: [home], readinessTtlMs: 0 }), ready);
});

test(`${proof} — dispatchWork places a Builder for an unready account on another ready host instead of the failing stub host`, async () => {
  const { root, file } = await registerStubHosts([unready, ready]);
  const repo = await gitRepo({ root: join(root, 'repo'), files: { 'README.md': '# repo\n' } });
  const baseHead = (await import('node:child_process')).execFileSync('git', ['-C', repo.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });

  // Stub ssh on PATH: unready-host fails claude-a's launch check; ready-host passes.
  await writeFile(join(bin, 'ssh'), `#!/bin/sh
for arg; do
  case "$arg" in
    *unready-host*)
      cat <<'EOF'
${probeLines(['launch-check claude-a fail claude login prompt waiting'])}
EOF
      exit 0
      ;;
    *ready-host*)
      cat <<'EOF'
${probeLines(['launch-check claude-a pass'])}
EOF
      exit 0
      ;;
  esac
done
exit 1
`, { mode: 0o755 });

  // Stub claude binary on PATH so dispatchWork's runtime resolution finds it.
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const accountHome = join(root, 'claude-a-home');
  await mkdir(accountHome, { recursive: true });
  await writeFile(join(accountHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok' } }), { mode: 0o600 });

  const tokenFile = join(root, 'worker.token');
  await writeFile(tokenFile, `${'a'.repeat(40)}\n`, { mode: 0o600 });
  const fakeCli = join(root, 'mainworks.mjs');
  await writeFile(fakeCli, '#!/usr/bin/env node\n', { mode: 0o755 });

  const workerProfile = {
    name: 'worker-claude',
    mode: 'launch' as const,
    agentName: 'worker-claude',
    principal: 'worker-claude',
    credentialFile: tokenFile,
    kind: 'claude' as const,
    args: ['claude', '-p', '{prompt}'],
    environment: { CLAUDE_CONFIG_DIR: accountHome, PATH: `${bin}:${process.env.PATH}` },
  };

  await mkdir(join(repo.root, '.mainworks'), { recursive: true });
  await writeFile(join(repo.root, '.mainworks', 'master.json'), JSON.stringify({
    version: 1,
    url: 'http://127.0.0.1:1',
    hostId: 'lead-host',
    masterAgentName: 'lead',
    repository: 'owner/project',
    baseBranch: 'main',
    credentialFile: tokenFile,
    cliPath: fakeCli,
    workers: [workerProfile],
    reviewers: [],
    producers: [],
    run: { intervalSeconds: 20, producerTimeoutMinutes: 120 },
  }), { mode: 0o600 });

  const work = workFixture({ id: 'w-4725', key: 'GY-4725', title: 'Placement readiness test', stage: 'build', criteria: [{ id: 'AC-1', text: 'placed elsewhere', proofs: [] }] });

  const registryModel = { name: 'claude-sonnet', id: 'claude-sonnet', tier: 'strong' as const };
  const registryAccount = {
    name: 'claude-a',
    runtime: 'claude',
    model: 'claude-sonnet',
    enabled: true,
    credential: { host: 'lead-host', home: accountHome },
    quota: { loggedIn: true, state: 'available' as const, usage: [], resetsAt: null, reason: null, since: added },
    smoke: { result: 'pass' as const, reason: null },
  };
  const registryRuntime = {
    name: 'claude',
    launch: {
      kind: 'claude',
      command: join(bin, 'claude'),
      args: ['-p', '{prompt}'],
      headlessArgs: ['-p', '{request}'],
      homeVariable: 'CLAUDE_CONFIG_DIR',
      environment: { PATH: `${bin}:${process.env.PATH}` },
    },
  };
  const probe = {
    cacheMs: 0,
    registry: {
      document: async () => ({ version: 1, revision: 1, runtimes: [registryRuntime], accounts: [registryAccount], models: [registryModel], sessions: [], roles: [{ name: 'worker', accounts: ['claude-a'], runtimes: ['claude'] }] }),
      select: async () => ({
        selected: true,
        account: registryAccount,
        runtime: registryRuntime,
        model: registryModel,
        session: { id: 'sess-4725', role: 'worker', account: 'claude-a', host: 'lead-host', startedAt: added },
        reason: 'selected claude-a',
        skipped: [],
        revision: 1,
      }),
      end: async () => {},
    } as any,
  };

  let launchedArgs: string[] = [];
  await withEnv({ MAINWORKS_CLUSTER_HOME: dirname(file), PATH: `${bin}:${process.env.PATH}` }, async () => {
    await dispatchWork(repo.root, work, workerProfile as any, {
      probe,
      allWork: [work],
      observedAt: new Date().toISOString(),
      prepare: async () => ({ epoch: 1, path: repo.root, branch: 'mainworks/gy-4725-1', base: baseHead }),
      release: async () => {},
      verificationMaps: async () => [],
      startupMs: 0,
      headless: async (_command, args) => {
        launchedArgs = args;
        return 'done';
      },
    });
  });

  const sessionIdx = launchedArgs.indexOf('session');
  assert.ok(sessionIdx >= 0 && launchedArgs[sessionIdx - 1] === 'host', `expected Builder to be placed on a remote host, got: ${launchedArgs.join(' ')}`);
  assert.equal(launchedArgs[sessionIdx + 1], ready, `expected Builder for claude-a to be placed on ${ready}, never ${unready}`);
});

test(`${proof} — a silent remote session startup times out, falls back locally, and blocks subsequent placement of that account on that host`, async () => {
  const { root, file } = await registerStubHosts([unready, ready]);
  const repo = await gitRepo({ root: join(root, 'repo'), files: { 'base.txt': 'base\n' } });
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });

  // Stub ssh whose run-session hangs silently (never emits mainworks-started or stdout).
  await writeFile(join(bin, 'ssh'), `#!/bin/sh
for arg; do case "$arg" in -fNM|-O) exit 0;; esac; done
exec sleep 10
`, { mode: 0o755 });

  const imageId = `sha256:${'cd'.repeat(32)}`;
  const run: ChildRun = async (command, args, options) => {
    if (command === 'docker') return args[0] === 'images' ? '' : imageId;
    if (command === 'ssh' && args.at(-1) === 'probe') return probeLines();
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run')) return 'run trial-silent-hang';
    if (command === 'ssh') return '';
    return defaultChildRun(command, args, options);
  };

  const localRan = join(root, 'local-ran');
  let fellBack = false;
  let printed = '';
  const sink = { write(text: string) { printed += text; return true; } } as NodeJS.WritableStream;

  const started = Date.now();
  const code = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () =>
    runRemoteSession({
      target: unready,
      account: 'claude-a',
      startupTimeoutMs: 250,
      worktree: repo.root,
      hostsFile: file,
      homes: [],
      cli: join(root, 'cli.mjs'),
      argv: [process.execPath, '-e', 'process.exit(0)'],
      localArgv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(localRan)}, 'ok'); process.exit(0)`],
      env: {},
      run,
      onLocal: () => { fellBack = true; },
      output: sink,
      errors: sink,
    }),
  );

  assert.equal(code, 0, `expected local fallback to succeed: ${printed}`);
  assert.ok(Date.now() - started < 5_000, 'startup timeout must abort the hung remote session quickly');
  assert.equal(fellBack, true, 'silent remote session must fall back locally');
  assert.equal(await readFile(localRan, 'utf8'), 'ok');
  assert.match(printed, /before startup timeout|wrote no output/i, printed);

  const recorded = await readHostAccountReadiness(unready, 'claude-a', file);
  assert.equal(recorded?.ok, false, 'failed startup must persist claude-a as unready on that host');
  assert.equal(await readHostAccountReadiness(unready, 'codex', file), null, 'other accounts remain unaffected');

  // Subsequent placement for claude-a must skip unready-host and choose ready-host.
  const next = await remoteSessionHost('claude', () => [], run, file, { account: 'claude-a' });
  assert.equal(next, ready, 'after silent startup failure, claude-a must be placed on ready-host');
});
