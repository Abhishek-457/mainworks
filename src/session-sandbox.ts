import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { defaultChildRun, type ChildRun } from './child-runner.js';
import { launcherCoordinatorRoot, sessionConfinement } from './master/launch.js';
import { sharedGitDirectory } from './master/environments.js';
import { sessionSlotsGrant } from './master/harness.js';
import type { MasterConfig } from './master/profiles.js';
import { insideMasterConfinement, type CredentialMask } from './master/confinement.js';
import { underTestRunner } from './runtime-environment.js';
import { runtimeSandboxes, sessionWritablePaths, verifyWorkerSandbox, type SandboxExec } from './worker-sandbox.js';

export async function anchorSessionCheckout(root: string, directory: string, run: ChildRun = defaultChildRun): Promise<void> {
  try {
    const raw = await Promise.resolve().then(() => run('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).then(s => String(s).trim(), () => '');
    const gitDir = (raw && !raw.startsWith('{') ? raw : null) ?? await sharedGitDirectory(root) ?? (existsSync(join(root, '.git')) ? resolve(root, '.git') : null);
    if (gitDir) {
      await mkdir(join(gitDir, 'worktrees'), { recursive: true });
      await writeFile(join(directory, '.git'), `gitdir: ${gitDir}\n`);
    }
  } catch { /* the session still starts outside the coordinator checkout */ }
}

export async function sessionWritable(root: string, config: MasterConfig, directory: string) {
  return [...sessionWritablePaths(directory, await sharedGitDirectory(root)), ...sessionSlotsGrant()];
}
export const sessionCoordinatorRoot = (root: string, dependencies: { coordinatorRoot?: string; sandbox?: SessionSandboxProbe }) =>
  dependencies.coordinatorRoot ?? (dependencies.sandbox || launcherCoordinatorRoot() ? root : undefined);
export type SessionSandboxProbe = SandboxExec | 'host' | null;

export async function verifySessionSandbox(role: 'reviewer' | 'producer', launch: { kind?: string; args: string[]; environment?: Record<string, string> }, directory: string, writable: string[], probe: SessionSandboxProbe | undefined, ownGitHubCredential = false, credentialMask?: CredentialMask, coordinatorRoot?: string) {
  const run = probe === undefined ? (underTestRunner() || insideMasterConfinement() ? null : 'host') : probe;
  const sandbox = launch.kind ? runtimeSandboxes[launch.kind] : undefined;
  if (!run || !sandbox || sandbox.mode(launch.args) === null) return null;
  const confinement = await sessionConfinement(launch.kind!, launch.args, { directory, cwd: directory, writable: writable.filter(path => sessionSlotsGrant().includes(path)), ownGitHubCredential, credentialMask }, coordinatorRoot);
  return verifyWorkerSandbox({ ...launch, role, ...(confinement?.wrapper.length ? { confinement: confinement.wrapper } : {}) }, directory, writable, run === 'host' ? undefined : run);
}
