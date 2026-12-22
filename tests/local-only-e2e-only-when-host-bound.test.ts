import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { heavyTrial } from '../src/daemon/cycle-merge-writer.js';
import {
  acquireVerificationSlot,
  slotHolders,
  slotsDirectoryVariable,
  writeMachines,
  type Machine,
} from '../src/master/verification-slots.js';
import { hostableTrialCase, readShardHosts } from '../src/merge-writer/remote-shards.js';
import { runTrial, type TrialRun } from '../src/merge-writer/trial.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { trialOptionsFixture } from './helpers/merge-writer-cycle.js';
import { trialE2eHosts } from './helpers/trial-e2e-hosts.js';

// GY-4658: e2e cases without a host-bound reason (secrets, non-local environment, Compose stack,
// fixture preview, or sandbox tag) run on the trial's build machine and take no local slot;
// every heavy-job slot holder names its step.

const repoRoot = join(import.meta.dirname, '..');
const machines = (): Machine[] => [
  { name: 'lead-box', local: true, away: false, cores: 6, busy: 0, celsius: 50 },
  { name: 'gy-compute@host-a', away: false, cores: 8, busy: 0, celsius: 50 },
];

let fixture: Awaited<ReturnType<typeof trialE2eHosts>>;
let ranLog: string;

before(async () => {
  const scratch = await temporaryDirectory('gy-4658-log');
  ranLog = join(scratch, 'ran.jsonl');
  const recordStep = (id: string, ref: string) =>
    `node -e "const fs=require('fs'),cp=require('child_process'),path=require('path');`
    + `const gitDir=path.resolve(String(cp.execFileSync('git',['rev-parse','--git-common-dir'])).trim()),alt=path.join(gitDir,'objects','info','alternates');`
    + `fs.appendFileSync(process.argv[1],JSON.stringify({id:'${id}',gitDir:fs.existsSync(alt)?fs.readFileSync(alt,'utf8').trim():gitDir,home:process.env.HOME||null,tmpdir:process.env.TMPDIR||null})+'\\n')" ${JSON.stringify(ranLog)} # ${ref}`;

  fixture = await trialE2eHosts('gy-4658-host-bound', { 'host-a': null }, () => ({
    'tests/setup-master-like.test.ts': '// setupMaster worktreeRoot docker\nexport const ok = true;\n',
    'browser-tests/sample.spec.ts': 'export const ok = true;\n',
    'e2e/cases/needs-durable.json': JSON.stringify({
      id: 'needs-durable',
      title: 'Case referencing setupMaster, worktreeRoot and docker without needing this host',
      tags: ['api'],
      target: 'any',
      required: false,
      steps: [{ kind: 'command', name: 'record needs-durable', run: recordStep('needs-durable', 'tests/setup-master-like.test.ts'), timeoutSeconds: 60 }],
    }),
    'e2e/cases/smoke-like.json': JSON.stringify({
      id: 'smoke-like',
      title: 'Case referencing both a test file and a browser-tests spec',
      tags: ['api'],
      target: 'any',
      required: false,
      steps: [{ kind: 'command', name: 'record smoke-like', run: recordStep('smoke-like', 'tests/setup-master-like.test.ts browser-tests/sample.spec.ts'), timeoutSeconds: 60 }],
    }),
  }));
});

after(() => fixture.restore());

test('integration:local-only-e2e-only-when-host-bound — non-host-bound e2e cases run on the trial build machine without taking a local slot, host-bound cases stay local, and every slot holder names its step', { timeout: 240_000 }, async () => {
  const slots = join(fixture.hosts.root, 'heavy-jobs');
  mkdirSync(slots, { recursive: true });
  writeMachines(slots, machines());

  const restore = patchEnv({
    [slotsDirectoryVariable]: slots,
    MAINWORKS_VERIFICATION_POLL_MS: '20',
  });
  try {
    // Hold the single local slot so any attempt to take a local fallback slot for non-host-bound e2e would block.
    const localBlocker = await acquireVerificationSlot({ directory: slots, label: 'test merge batch-gate', step: 'batch gate' });
    try {
      await rm(ranLog, { force: true });
      const signal = AbortSignal.timeout(45_000);
      const verdict: TrialRun = await heavyTrial('GY-4658', undefined, signal, async trialHost => {
        assert.equal(trialHost, 'gy-compute@host-a', 'trial is placed on the stub build machine');
        const base = await temporaryDirectory('gy-4658-base');
        const run: ChildRun = async (command, args, options) => {
          if (command === 'npm') return '';
          const env = { ...process.env, ...options?.env, PATH: `${fixture.hosts.bin}:${process.env.PATH}` };
          if (command === 'node' && args[0] === 'scripts/select.mjs') return 'tests/unit.test.ts';
          return defaultChildRun(command, args, { ...options, env });
        };
        return runTrial(trialOptionsFixture({
          root: fixture.root, base, mergeSha: execFileSync('git', ['-C', fixture.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
          changedFiles: ['tests/unit.test.ts'], timeoutMs: 45_000, signal, key: 'GY-4658', run, cores: 6, secretScan: false,
          trialHost, slotsDirectory: slots, e2eProofs: ['e2e:needs-durable', 'e2e:smoke-like'],
          remote: {
            hosts: ['gy-compute@host-a'],
            read: async (named, transport) => (await readShardHosts(named, run, 6, transport)).map((reading, index) => index === 0
              ? { ...reading, cores: 6, busy: 6, steal: 0, celsius: null }
              : { ...reading, cores: 8, busy: 0, steal: 0, celsius: null, away: false }),
          },
        }));
      });

      assert.equal(verdict.build, 'pass', verdict.logTail);
      assert.equal(verdict.tests.failed.length, 0, verdict.logTail);
      assert.equal(verdict.e2e?.length, 2, `both e2e cases ran with none dropped: ${JSON.stringify(verdict.e2e)}\n${verdict.logTail}`);
      for (const id of ['needs-durable', 'smoke-like']) {
        const entry: NonNullable<TrialRun['e2e']>[number] | undefined = verdict.e2e?.find(item => item.case === id);
        assert.deepEqual([entry?.executed, entry?.failed, entry?.host], [1, 0, 'gy-compute@host-a'], `${id} ran on the trial build machine: ${JSON.stringify(entry)}\n${verdict.logTail}`);
      }
      const records = existsSync(ranLog)
        ? (await readFile(ranLog, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string; gitDir: string; home: string | null; tmpdir: string | null })
        : [];
      for (const id of ['needs-durable', 'smoke-like']) {
        const rec = records.find(item => item.id === id);
        assert.ok(rec && rec.gitDir.includes('/hosts/host-a/'), `${id} executed inside host-a checkout: ${JSON.stringify(rec)}`);
        assert.ok(rec.home && rec.home !== '/tmp', `${id} receives a durable HOME on the build machine, not tmpfs /tmp: ${JSON.stringify(rec)}`);
        assert.ok(rec.tmpdir && rec.tmpdir !== '/tmp', `${id} receives a durable TMPDIR on the build machine, not tmpfs /tmp: ${JSON.stringify(rec)}`);
      }
      // Only the pre-existing local blocker held a local slot during the trial.
      const remainingHolders = slotHolders(slots);
      assert.equal(remainingHolders.length, 1, `no local slot was left or leaked: ${JSON.stringify(remainingHolders)}`);
      assert.equal(remainingHolders[0]?.step, 'batch gate');
    } finally {
      localBlocker.release();
    }

    // A genuinely host-bound case (declaring secrets) still runs locally and is never dropped or skipped.
    const mixed = await fixture.trial(['gy-compute@host-a'], ['e2e:needs-durable', 'e2e:delta']);
    const remoteCase = mixed.result.e2e?.find(item => item.case === 'needs-durable');
    const localCase = mixed.result.e2e?.find(item => item.case === 'delta');
    assert.deepEqual([remoteCase?.executed, remoteCase?.failed, remoteCase?.host], [1, 0, 'gy-compute@host-a'], mixed.result.logTail);
    assert.deepEqual([localCase?.executed, localCase?.host], [1, undefined], mixed.result.logTail);
    assert.ok(!mixed.where('delta').some(host => host !== 'here'), `delta stays on this machine: ${JSON.stringify(mixed.where('delta'))}`);

    // Real repository e2e cases: smoke, headless-workers, quota-live-check, and verification-uses-remote-hosts
    // have no host-bound reason and are hostable; only compose/fixture/sandbox cases stay local-only.
    for (const id of ['smoke', 'headless-workers', 'quota-live-check', 'verification-uses-remote-hosts']) {
      assert.equal(await hostableTrialCase(repoRoot, id), true, `${id} should run on the trial's build machine`);
    }
    for (const id of ['fixture-compose-app', 'fixture-node-home', 'fixture-static-home', 'preview-isolation-cleanup', 'previews-for-declared-apps', 'headless-pinned-binary', 'muse-writable-session-state', 'pi-account-builds']) {
      assert.equal(await hostableTrialCase(repoRoot, id), false, `${id} has a host-bound reason and stays local-only`);
    }

    // AC-3: every slot holder names its step, including unstepped callers and legacy owner records (like GY-4643).
    const unstepped = await acquireVerificationSlot({ directory: slots, label: 'test merge GY-4643' });
    try {
      const holders = slotHolders(slots);
      assert.equal(holders.length, 1);
      assert.equal(holders[0]?.label, 'test merge GY-4643');
      assert.equal(holders[0]?.step, 'merge trial', `unstepped merge trial holder names its step: ${JSON.stringify(holders[0])}`);
      assert.ok(typeof holders[0]?.stepSince === 'string' && !Number.isNaN(Date.parse(holders[0]!.stepSince!)));
    } finally {
      unstepped.release();
    }

    // Even a pre-GY-4640 owner.json on disk without a step field reports a non-null step in slotHolders.
    const legacySlot = join(slots, 'slot-0');
    mkdirSync(legacySlot, { recursive: true });
    const legacyAt = new Date().toISOString();
    writeFileSync(join(legacySlot, 'owner.json'), JSON.stringify({ pid: process.pid, label: 'test merge GY-4643', cwd: process.cwd(), at: legacyAt }));
    try {
      const holders = slotHolders(slots);
      assert.equal(holders[0]?.label, 'test merge GY-4643');
      assert.equal(holders[0]?.step, 'merge trial', `legacy owner.json without step still names its step: ${JSON.stringify(holders[0])}`);
      assert.equal(holders[0]?.stepSince, legacyAt);
    } finally {
      await rm(legacySlot, { recursive: true, force: true });
    }
  } finally {
    restore();
  }
});
