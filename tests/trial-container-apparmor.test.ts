import { test } from 'node:test';
import { withEnv } from './helpers/env.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod,mkdir,readFile,unlink,writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialContainerLaunch } from '../src/merge-writer/trial-container.js';
import { formerTrialAppArmorProfile,trialAppArmorProfile,trialAppArmorProfilePath,trialAppArmorProfileOnHost,trialAppArmorProfileText } from '../src/merge-writer/trial-apparmor.js';
import { provisionTrialAppArmor,trialAppArmorPlan } from '../src/install/trial-image.js';
import type { AdapterContext } from '../src/install/adapters.js';
import { setupFromZeroChecks,setupLine } from '../src/setup-from-zero.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-3339: on an AppArmor host (Ubuntu 26.04) Docker's docker-default profile denied the nested
// bubblewrap sandbox trial tests start ("Failed to make / slave"), and apparmor=unconfined is denied a
// user namespace ("setting up uid map"). Install loads a dedicated unconfined profile with userns, trial
// containers run under it, doctor says when a nested sandbox still cannot start, and a trial whose
// nested sandbox is denied is a trial-host fault, never a verdict on the head or a base failure.

const slave = 'bwrap: Failed to make / slave: Permission denied';
const uidMap = 'bwrap: setting up uid map: Permission denied';

/** A host whose AppArmor answer is `enabled`, and a docker stub on PATH: create refuses the trial profile until the stub apparmor_parser loaded it; start prints STUB_SANDBOX_ERROR. */
async function host(enabled: boolean) {
  const root = await temporaryDirectory('trial-apparmor', tmpdir());
  const bin = join(root, 'bin'), log = join(root, 'docker.log'), loaded = join(root, 'loaded');
  await mkdir(bin);
  await writeFile(join(root, 'enabled'), enabled ? 'Y\n' : 'N\n');
  await writeFile(join(bin, 'docker'), `#!/bin/sh
echo "$*" >> '${log}'
case " $* " in
  *" create "*) case " $* " in *apparmor=${trialAppArmorProfile}*|*apparmor=${formerTrialAppArmorProfile}*) [ -f '${loaded}' ] || { echo "docker: Error response from daemon: AppArmor enabled on system but the ${trialAppArmorProfile} profile could not be loaded." >&2; exit 125; } ;; esac ;;
  *" start "*) [ -n "$STUB_SANDBOX_ERROR" ] && { echo "$STUB_SANDBOX_ERROR" >&2; exit 1; } ;;
esac
exit 0
`);
  await writeFile(join(bin, 'apparmor_parser'), `#!/bin/sh\necho "$*" >> '${log}.parser'\ntouch '${loaded}'\n`);
  await chmod(join(bin, 'docker'), 0o755); await chmod(join(bin, 'apparmor_parser'), 0o755);
  const profile = join(root, 'profile');
  process.env.MAINWORKS_APPARMOR_ENABLED_FILE = join(root, 'enabled');
  process.env.MAINWORKS_APPARMOR_PROFILE_FILE = profile;
  process.env.PATH = `${bin}:${process.env.PATH!.split(':').filter(entry => entry !== bin).join(':')}`;
  return { root, log, loaded, profile, createArgs: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(line => / create /.test(line)) };
}

/** A transport that runs sudo's command from PATH, recording each command and its input. */
const stubTransport = (calls: { program: string; args: string[]; input?: string }[]) => ({ transport: {
  description: 'stub', putFile: async () => {},
  exec: async (program: string, args: string[], options: { input?: string } = {}) => {
    calls.push({ program, args, input: options.input });
    const [command, ...rest] = program === 'sudo' ? args.filter(arg => arg !== '-n') : [program, ...args];
    if (command === 'tee') return { stdout: '', stderr: '', code: 0 };
    execFileSync(command!, rest, { env: process.env });
    return { stdout: '', stderr: '', code: 0 };
  },
} } as unknown as AdapterContext);

test('e2e:trial-container-apparmor — on an AppArmor host install plans and loads the dedicated trial profile and trial containers run under it; without AppArmor neither happens', async () => {
  const apparmor = await host(true);
  const [action] = trialAppArmorPlan();
  assert.equal(action?.id, 'provider.trial-apparmor');
  assert.match(action!.command!, new RegExp(`profile ${trialAppArmorProfile} flags=\\(unconfined\\) \\{\\s+userns,\\s+\\}`));
  assert.match(action!.command!, new RegExp(`sudo apparmor_parser -r -W ${trialAppArmorProfilePath}`));
  const calls: { program: string; args: string[]; input?: string }[] = [];
  await provisionTrialAppArmor(stubTransport(calls));
  assert.deepEqual(calls.map(call => [call.program, ...call.args].join(' ')), [`sudo -n tee ${trialAppArmorProfilePath}`, `sudo -n apparmor_parser -r -W ${trialAppArmorProfilePath}`]);
  assert.match(calls[0]!.input!, /flags=\(unconfined\)/); assert.match(calls[0]!.input!, /^\s+userns,$/m);
  assert.ok(existsSync(apparmor.loaded), 'the stub apparmor_parser loaded the profile');

  // GY-4521: once the profile is already in place with the same content, install plans no sudo
  // action and provision skips sudo; when changed, install plans and reloads it again.
  const written = calls[0]!.input!;
  await writeFile(apparmor.profile, written);
  assert.deepEqual(trialAppArmorPlan(), [], 'no sudo action planned when the profile already matches');
  const untouched: typeof calls = [];
  await provisionTrialAppArmor({ transport: {
    description: 'no-sudo', putFile: async () => {},
    exec: async (program: string, args: string[]) => { untouched.push({ program, args }); throw new Error('sudo not available'); },
  } } as unknown as AdapterContext);
  assert.deepEqual(untouched, [], 'an installed matching profile needs no sudo');

  await writeFile(apparmor.profile, written.replace('userns,', '# stale'));
  const [changedAction] = trialAppArmorPlan();
  assert.equal(changedAction?.id, 'provider.trial-apparmor', 'a changed profile is planned again');
  const reloadCalls: typeof calls = [];
  await provisionTrialAppArmor(stubTransport(reloadCalls));
  assert.deepEqual(reloadCalls.map(call => [call.program, ...call.args].join(' ')), [`sudo -n tee ${trialAppArmorProfilePath}`, `sudo -n apparmor_parser -r -W ${trialAppArmorProfilePath}`], 'a changed profile is reloaded');

  const [command, ...args] = trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [], network: 'none' });
  execFileSync(command!, [...args, 'true'], { cwd: '/', env: process.env });
  const [created] = await apparmor.createArgs();
  assert.match(created!, new RegExp(`--security-opt=apparmor=${trialAppArmorProfile} `));
  assert.doesNotMatch(created!, /apparmor=unconfined/);

  const plain = await host(false);
  assert.deepEqual(trialAppArmorPlan(), []);
  calls.length = 0;
  await provisionTrialAppArmor(stubTransport(calls));
  assert.deepEqual(calls, [], 'nothing is loaded without AppArmor');
  const [again, ...rest] = trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [], network: 'none' });
  execFileSync(again!, [...rest, 'true'], { cwd: '/', env: process.env });
  const [createdPlain] = await plain.createArgs();
  assert.ok(createdPlain, 'the trial container was created');
  assert.doesNotMatch(createdPlain!, /--security-opt=apparmor/);
});

// GY-5025: an install under the former name loaded the same profile under that name. A host that holds it and has
// no root (sudo refused) keeps running trials after the rename: install asks for nothing and trial containers run under it.
test('e2e:trial-container-apparmor — a host that loaded the profile under its former name needs no root: install is satisfied and trial containers run under that profile; other rules, or none, are loaded again', async () => {
  const apparmor = await host(true);
  const former = join(apparmor.root, formerTrialAppArmorProfile);
  await writeFile(former, trialAppArmorProfileText.replace(`profile ${trialAppArmorProfile} `, `profile ${formerTrialAppArmorProfile} `));
  assert.equal(trialAppArmorProfileOnHost(), formerTrialAppArmorProfile);
  assert.deepEqual(trialAppArmorPlan(), [], 'no sudo action is planned: the former profile holds the same rules');
  const asked: unknown[] = [];
  const noRoot = { transport: { description: 'no-sudo', putFile: async () => {}, exec: async (...call: unknown[]) => { asked.push(call); throw new Error('sudo not available'); } } } as unknown as AdapterContext;
  await provisionTrialAppArmor(noRoot);
  assert.deepEqual(asked, [], 'a host with the former profile needs no root');
  await writeFile(apparmor.loaded, '');
  const [command, ...args] = trialContainerLaunch({ image: 'mainworks-trial:local', mounts: [], network: 'none' });
  execFileSync(command!, [...args, 'true'], { cwd: '/', env: process.env });
  const [created] = await apparmor.createArgs();
  assert.match(created!, new RegExp(`--security-opt=apparmor=${formerTrialAppArmorProfile} `));

  // This release's profile, once installed, is the one named.
  await writeFile(apparmor.profile, trialAppArmorProfileText);
  assert.equal(trialAppArmorProfileOnHost(), trialAppArmorProfile);

  // A former profile with other rules, or none left, is loaded again as for a new host: that needs root.
  await writeFile(apparmor.profile, '');
  await unlink(apparmor.profile);
  await writeFile(former, trialAppArmorProfileText.replace('userns,', '# stale').replace(`profile ${trialAppArmorProfile} `, `profile ${formerTrialAppArmorProfile} `));
  assert.equal(trialAppArmorPlan()[0]?.id, 'provider.trial-apparmor', 'other rules are planned again');
  await assert.rejects(provisionTrialAppArmor(noRoot), /needs root .*sudo not available.*Run: /);
  await unlink(former);
  assert.equal(trialAppArmorProfileOnHost(), trialAppArmorProfile, 'with no profile on the host the new one is named, and install says the one command');
  assert.equal(trialAppArmorPlan()[0]?.id, 'provider.trial-apparmor');
});

const doctorLines = async (root: string) => (await setupFromZeroChecks({ root, status: null, environments: root, sandbox: () => null, loopCode: null, systemctl: () => '', platform: 'darwin' }))
  .filter(check => check.id === 'trial-apparmor').map(setupLine);

test('e2e:trial-container-apparmor — doctor prints a FAIL line naming AppArmor and the fix when the profile is not loaded or the nested sandbox is denied, PASS when it starts', async () => {
  const apparmor = await host(true);
  const [notLoaded] = await doctorLines(apparmor.root);
  assert.match(notLoaded!, new RegExp(`^FAIL trial-apparmor: AppArmor .*${trialAppArmorProfile} profile could not be loaded.*\\(fix: rerun mainworks up, which writes the ${trialAppArmorProfile} AppArmor profile .*apparmor_parser -r -W`));
  await writeFile(apparmor.loaded, '');
  for (const denied of [slave, uidMap]) {
    await withEnv({ STUB_SANDBOX_ERROR: denied }, async () => {
      const [line] = await doctorLines(apparmor.root);
      assert.ok(line!.startsWith('FAIL trial-apparmor: AppArmor denies a nested sandbox'), line);
      assert.ok(line!.includes(denied), line);
      assert.match(line!, /\(fix: rerun mainworks up/);
    });
  }
  assert.deepEqual(await doctorLines(apparmor.root), [`PASS trial-apparmor: merge-trial containers start nested sandboxes under the ${trialAppArmorProfile} AppArmor profile`]);
  const plain = await host(false);
  assert.deepEqual(await doctorLines(plain.root), [], 'no AppArmor, no line');
});

