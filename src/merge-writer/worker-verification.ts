// Worker self-checks use the merge trial's private root, never the worker namespace.
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { availableParallelism, homedir } from 'node:os';
import { defaultChildRun, type ChildProcessError, type ChildRun, type ChildRunOptions } from '../child-runner.js';
import { trialContainerDependencies, trialContainerWords, trialHarness, trialImage } from './trial-container.js';
import { launcherLines, trialContainerFault, trialLoad } from './trial-load.js';
import { trialEnvironment, trialHomeVariables, trialTemporaryVariables } from './trial-environment.js';
import { HostDroppedError, remoteShardSession } from './remote-shards.js';
import { tempOwnerMarker, writeTempOwner } from '../tmp-reclaim.js';
import { npmCiEnvironment } from '../cli/test-isolation.js';
import { installArgv, packageManager } from '../package-manager.js';
import { pinnedNodePath } from '../node-pin.js';
import { heavyJobsDirectory, projectVariable, tryTakeOffloadHostTrialSlot, withHeavyJob, workerVerificationLabel } from '../master/verification-slots.js';
import { machineName } from '../model/machine-load.js';
import { setting } from '../setting.js';
import { maskSecrets } from '../redaction.js';
import { verifyWorkingTree, type RemoteVerifyRunner } from '../cli/verify.js';
import type { WorkerVerificationResult } from '../cli/worker-verification.js';
import type { Work } from '../model.js';

export interface WorkerVerificationInput { head: string; epoch: number; mode: 'verify' | 'complete' | 'check' | 'trial'; preserves?: string[]; check?: string }
export interface WorkerVerificationOptions { run?: ChildRun; image?: string; onHost?: (host?: string) => void }
export const workerVerificationTimeoutMs = 55 * 60_000;
/** Where worker verifications make their `verify-` allocations, each marked with its owner so the loop's sweep takes back a crashed one's (GY-3188). */
export const workerVerificationRoot = () => join(homedir(), '.gy', 'trials');
export const workerVerificationPrefix = 'verify-';

/**
 * One child of a verification in its trial container (GY-3332): the launcher's lines reach `progress` as
 * they happen, and a start that gave up waiting fails in the launcher's own words, never as a bare failed command.
 * GY-3506: any other failure keeps its exit status/signal and masked stdout/stderr before cleanup removes the allocation.
 */
export async function verificationStep(command: string, args: string[], options: ChildRunOptions, progress: (line: string) => void, key?: string, run: ChildRun = defaultChildRun): Promise<string> {
  if (key) runningVerificationChildren.set(key, (runningVerificationChildren.get(key) ?? 0) + 1);
  try { return await run(command, args, { ...options, onStderr: launcherLines(progress) }); }
  catch (error) {
    const failed = error as Partial<ChildProcessError>;
    const fault = trialContainerFault(String(failed.stderr ?? ''));
    if (fault) throw new Error(`The verification could not start: ${fault}`);
    if (failed.status == null && !failed.signal && !failed.timedOut) throw error;
    const ended = failed.status === 124 ? 'exit status 124: the trial container reached its deadline and was stopped'
      : failed.status != null ? `exit status ${failed.status}`
        : failed.signal ? `stopped by ${failed.signal}`
          : 'timed out';
    const header = maskSecrets(String(failed.message ?? `Command failed: ${command}`)).split('\n')[0];
    const stderr = maskSecrets(String(failed.stderr ?? '')).trim().slice(-4000);
    const stdout = maskSecrets(String(failed.stdout ?? '')).trim().slice(-4000);
    const streams = [stderr ? `stderr:\n${stderr}` : '', stdout ? `stdout:\n${stdout}` : ''].filter(Boolean).join('\n');
    throw new Error(`${header} (${ended})${streams ? `\n${streams}` : ''}`);
  } finally {
    if (key) { const left = runningVerificationChildren.get(key)! - 1; if (left) runningVerificationChildren.set(key, left); else runningVerificationChildren.delete(key); }
  }
}
/** GY-3528: each item's worker verification children running now in this process; their slot is kept while any runs. */
export const runningVerificationChildren = new Map<string, number>();

/**
 * `progress` receives each launcher line (waiting, starting) as it happens, for the worker's optional `verify` to show (GY-3332).
 * GY-3447: a worker's own verification takes no host heavy-job slot; the trial load cap bounds it. GY-3446: under a host strict cap it does.
 * GY-5187: while this machine's one-minute load is at or over its cores, take a ready, cool test machine's free trial slot and run there; without one (or if it drops) run here.
 */
export async function runWorkerVerification(root: string, work: Work, input: WorkerVerificationInput, baseBranch: string, parent = workerVerificationRoot(),
  progress: (line: string) => void = () => {}, options: WorkerVerificationOptions = {}): Promise<WorkerVerificationResult> {
  const label = workerVerificationLabel(work.key), directory = heavyJobsDirectory();
  // A completion's flake rerun runs only here, so `complete` stays on this machine.
  const machine = input.mode === 'complete' ? null : await tryTakeOffloadHostTrialSlot(directory, label, setting(projectVariable), 'worker verification');
  if (machine) {
    try {
      options.onHost?.(machine.host);
      return await verifyOnRemote(root, work, input, baseBranch, parent, machine.host, options);
    } catch (error) {
      // A failing test comes back as a record; anything thrown is the test machine's fault, so the run moves here.
      const reason = error instanceof HostDroppedError ? error.reason : error instanceof Error ? error.message : String(error);
      progress(`test machine ${machineName(machine.host)} could not run it (${reason.slice(-300)}); running on this machine`);
      options.onHost?.(undefined);
    } finally { machine.release(); }
  }
  return withHeavyJob(label, () => verifyOnHost(root, work, input, baseBranch, parent, progress, options.run), { onWait: progress, strictOnly: true, step: 'worker verification' });
}

// A base tree that cannot be extracted ends the step, instead of running the proof against an empty tree and reading as a base failure.
const remoteBaseScript = `
set -e
base="$1"; shift
count="$1"; shift
tmp=$(mktemp -d "$PWD/.verify-base.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
git archive --format=tar "$base" | tar -x -C "$tmp"
i=0
while [ "$i" -lt "$count" ]; do
  status="$1"; path="$2"; shift 2; i=$((i + 1))
  if [ "$status" = "D" ]; then rm -f "$tmp/$path"
  else mkdir -p "$(dirname "$tmp/$path")" && cp "$path" "$tmp/$path"; fi
done
if [ -e node_modules ]; then ln -sfn "$(realpath node_modules)" "$tmp/node_modules"; fi
cd "$tmp"
"$@"
`;

async function verifyOnRemote(root: string, work: Work, input: WorkerVerificationInput, baseBranch: string, parent: string,
  host: string, options: WorkerVerificationOptions): Promise<WorkerVerificationResult> {
  await mkdir(parent, { recursive: true });
  const allocation = await mkdtemp(join(parent, workerVerificationPrefix));
  await writeTempOwner(allocation);
  const tree = join(allocation, 'checkout'), deadline = Date.now() + workerVerificationTimeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const run = options.run ?? defaultChildRun;
  const baseTip = (await defaultChildRun('git', ['-C', root, 'merge-base', `refs/remotes/origin/${baseBranch}`, input.head]).catch(() => '')).trim();
  const session = remoteShardSession({ root, sha: input.head, ...(baseTip ? { baseTip } : {}), image: options.image ?? trialImage(), run, deadline });
  let stepIndex = 0;
  const cpus = Math.max(1, Math.min(4, availableParallelism()));
  try {
    await defaultChildRun('git', ['init', '-q', tree], { timeoutMs: remaining() });
    const objects = (await defaultChildRun('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim() + '/objects';
    await writeFile(join(tree, '.git', 'objects', 'info', 'alternates'), objects + '\n');
    await defaultChildRun('git', ['checkout', '-q', '--detach', input.head], { cwd: tree, timeoutMs: remaining() });
    const base = await defaultChildRun('git', ['-C', root, 'rev-parse', `refs/remotes/origin/${baseBranch}`]).catch(() => '');
    if (base.trim()) await defaultChildRun('git', ['update-ref', `refs/remotes/origin/${baseBranch}`, base.trim()], { cwd: tree });
    await session.ready(host);
    const remote: RemoteVerifyRunner = {
      run: async (argv, stepOptions) => {
        const command = stepOptions?.base
          ? ['/bin/sh', '-c', remoteBaseScript, 'sh', stepOptions.base, String(stepOptions.changedTests?.length ?? 0),
            ...(stepOptions.changedTests ?? []).flatMap(change => [change.status, change.path]), ...argv]
          : argv;
        const ended = await session.step(host, ++stepIndex, command, cpus);
        return { stdout: ended.out, stderr: '', status: ended.status ?? (ended.ok ? 0 : 1), signal: null };
      },
    };
    const record = await verifyWorkingTree({ key: work.key, criteria: work.criteria }, tree, undefined, { baseBranch, preserves: input.preserves, remote });
    return { record, rerun: { flaked: [], baseFailures: [] } };
  } finally {
    await session.close().catch(() => {});
    await rm(allocation, { recursive: true, force: true });
    await rm(tempOwnerMarker(allocation), { force: true });
  }
}

async function verifyOnHost(root: string, work: Work, input: WorkerVerificationInput, baseBranch: string, parent: string,
  progress: (line: string) => void, run: ChildRun = defaultChildRun): Promise<WorkerVerificationResult> {
  await mkdir(parent, { recursive: true });
  const allocation = await mkdtemp(join(parent, workerVerificationPrefix));
  await writeTempOwner(allocation);
  const tree = join(allocation, 'checkout'), home = join(allocation, 'home'), temporary = join(allocation, 'tmp');
  const deadline = Date.now() + workerVerificationTimeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  try {
    await mkdir(home); await mkdir(temporary);
    // Objects borrowed through alternates: candidate tests cannot write the shared repository.
    await defaultChildRun('git', ['init', '-q', tree], { timeoutMs: remaining() });
    const objects = (await defaultChildRun('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim() + '/objects';
    await writeFile(join(tree, '.git', 'objects', 'info', 'alternates'), objects + '\n');
    await defaultChildRun('git', ['checkout', '-q', '--detach', input.head], { cwd: tree, timeoutMs: remaining() });
    const base = await defaultChildRun('git', ['-C', root, 'rev-parse', `refs/remotes/origin/${baseBranch}`]).catch(() => '');
    if (base.trim()) await defaultChildRun('git', ['update-ref', `refs/remotes/origin/${baseBranch}`, base.trim()], { cwd: tree });
    const env: Record<string, string> = { ...trialEnvironment(), ...trialHomeVariables(home, process.env, true), ...trialTemporaryVariables(temporary), PATH: '/usr/local/bin:/usr/bin:/bin' };
    delete env.NODE_TEST_CONTEXT;
    const wrapper = trialContainerWords([allocation], trialContainerDependencies(root), undefined, undefined, deadline, { ...await trialLoad(root, 'verification'), holder: `verification ${input.head.slice(0, 12)}` });
    // GY-3207: the candidate's install and checks run under the Node major it declares.
    env.PATH = (await pinnedNodePath(tree, env.PATH, (command, args) => verificationStep(command, args, { cwd: tree, env: npmCiEnvironment(env), wrapper, timeoutMs: remaining() }, progress, work.key, run)))!;
    const lock = (path: string) => readFile(join(path, 'package-lock.json'), 'utf8').catch(() => null);
    const [own, candidate] = await Promise.all([lock(root), lock(tree)]);
    if (own !== null && own === candidate && existsSync(join(root, 'node_modules'))) await symlink(join(root, 'node_modules'), join(tree, 'node_modules'));
    else if (candidate !== null || packageManager(tree).name === 'pnpm') {
      const [command, ...args] = installArgv(packageManager(tree));
      await verificationStep(command!, args, { cwd: tree, env: npmCiEnvironment(env), wrapper, timeoutMs: remaining() }, progress, work.key, run);
    }
    const result = join(allocation, 'result.json'), script = join(allocation, 'verify.mjs');
    await writeFile(script, `
import { verifyWorkingTree } from '${trialHarness}/src/cli/verify.ts';
${input.mode === 'complete' ? `import { completionRerun } from '${trialHarness}/src/cli/complete.ts';` : ''}
import { writeFileSync } from 'node:fs';
const work = ${JSON.stringify({ key: work.key, criteria: work.criteria, mergeLedger: work.mergeLedger })};
const record = await verifyWorkingTree(work, ${JSON.stringify(tree)}, undefined, ${JSON.stringify({ baseBranch, preserves: input.preserves })});
const rerun = ${input.mode === 'complete' ? `await completionRerun(${JSON.stringify(tree)}, work)` : '{ flaked: [], baseFailures: [] }'};
writeFileSync(${JSON.stringify(result)}, JSON.stringify({ record, rerun }));
`);
    await verificationStep('node', ['--import', `${trialHarness}/node_modules/tsx/dist/loader.mjs`, script], { cwd: tree, env, wrapper, timeoutMs: remaining(), group: true }, progress, work.key, run);
    return JSON.parse(await readFile(result, 'utf8'));
  } finally { await rm(allocation, { recursive: true, force: true }); await rm(tempOwnerMarker(allocation), { force: true }); }
}
