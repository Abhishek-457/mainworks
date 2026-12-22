// Concern: one merge-trial attempt's environment — runTrialAttempt's lifted steps for hosts, checkout, kept base build, image, install, build and services.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, matchesGlob, resolve } from 'node:path';
import { inheritedVariables } from '../child-runner.js';
import { allocateSessionCheckout, removeTree } from '../install/worktree-root.js';
import { npmCiEnvironment } from '../cli/test-isolation.js';
import { affectedPackages, affectedPackagesFrom, buildArgv, buildStepFailure, declaredBuildArgvFromText, installArgv, packageManager, packageManagerFrom } from '../package-manager.js';
import { pinnedNodePath } from '../node-pin.js';
import { tempOwnerMarker, writeTempOwner } from '../tmp-reclaim.js';
import { clearTrialCheckout, trialCheckoutPrefix } from './trial-checkouts.js';
import { machineName } from '../model/machine-load.js';
import { assertIsolatableHostControlEndpoints } from '../master/confinement.js';
import { trialContainerBoundary, trialContainerDependencies, trialImage } from './trial-container.js';
import { commitDependencies, dependencyKey, warmDependencies } from './trial-caches.js';
import { shellQuote } from '../shell-quote.js';
import { supportsCheckImages, supportsNetworkedE2e } from '../host-shim.js';
import { HostDroppedError, isOverloadedHost, overloadedHostReason, readShardHosts, recordHeatFallback, rereadHotHosts, shardSshSession, type ShardSshSession, realFreeCores, remoteShardSession, shardHosts, underHeatLimit, readyHost, hostNotReadyReason, type HostReading } from './remote-shards.js';
import { repositoryTrialImage, trialDockerfile, TrialRepositoryImageError } from './repository-trial-image.js';
import { checkServiceVariables, startCheckServices, tcpAcceptProbe, type CheckServices } from '../compose-preview.js';
import { gateTrialKey, trialStartLoad } from './trial-load.js';
import { setting } from '../setting.js';
import { errorMessage, networkPoolFault, type Ended } from './trial-log.js';
import { type TrialAttempt } from './trial-attempt-log.js';
import type { TrialRun } from './trial.js';
import { readConfig } from '../model/repository-policy.js';
import { acquireKeptBaseBuild, durableTemporaryRoot, keptBaseBuildMarker, trialEnvironment, trialHomeVariables, trialTemporaryMode, trialTemporaryPrefix, trialTemporaryRoot, trialTemporaryVariables, type RepositoryTrialCheck } from './trial-environment.js';

/** runTrialAttempt's environment: hosts, checkout, kept base build, image, install and build, and services. */
export function trialAttemptEnvironment(a: TrialAttempt) {
  const makeGate = () => { let wait: Promise<void> | null = null; return async (fn: () => Promise<void>) => { while (wait) await wait; let done!: () => void; wait = new Promise<void>(resolve => { done = resolve; }); try { await fn(); } finally { wait = null; done(); } }; };
  const readHostsFor = (transport: ShardSshSession, cores = a.cpu.cores(), hostsFile?: string) =>
    (named: readonly string[]) => (a.input.remote?.read ?? ((targets, shared) => readShardHosts(targets, a.run, cores, shared, hostsFile)))(named, transport);
  const rereadHot = (readHosts: (named: readonly string[]) => Promise<HostReading[]>, initial: readonly HostReading[], eligible?: (reading: HostReading) => boolean) =>
    rereadHotHosts(initial, async named => (await readHosts(named)).slice(1), { delayMs: a.input.remote?.heatRereadMs, sleep: a.input.remote?.heatSleep, ...(eligible ? { eligible } : {}), signal: a.signal });
  const readRemoteHost = async (transport: ShardSshSession, target: string, shortHost: string, extra?: (reading: HostReading) => string | null): Promise<{ reading: HostReading } | { why: string }> => {
    const reading = (await readHostsFor(transport)([target]))[1];
    const why = !reading ? 'away' : !readyHost(reading) ? hostNotReadyReason(reading) : extra?.(reading) ?? null;
    if (!why) return { reading: reading! };
    if (reading && isOverloadedHost(reading)) a.input.onTiming?.(`placement: skipped ${shortHost} (${overloadedHostReason(reading)})`, 0);
    return { why };
  };
  const openRemoteSession = (transport: ShardSshSession | undefined, hosts: HostReading[], extra: Partial<Parameters<typeof remoteShardSession>[0]> = {}) =>
    remoteShardSession({ root: a.input.root, sha: a.input.mergeSha, baseTip: a.input.baseTip, image: a.runImage ?? trialImage(), run: a.run, deadline: a.deadline, signal: a.signal, transport, hosts, onWait: a.imageWait, silenceMs: a.input.remote?.silenceMs, silencePollMs: a.input.remote?.silencePollMs, hostsFile: a.input.remote?.hostsFile,
      withHostStep: (target, body) => a.hostSteps.run(target, a.stepLabel, body), ...extra });
  const recordHeat = (kind: 'check' | 'shard', count: number, hosts: string[]) =>
    recordHeatFallback(a.input.root, { kind, count, at: new Date().toISOString(), hosts }).catch(() => {});
  const initDependencyCache = async (chosenImage: string, withWarm: boolean) => {
    if (!a.input.caches) return;
    const lockfile = await a.gitShow('package-lock.json').catch(() => a.gitShow('pnpm-lock.yaml')).catch(() => null);
    if (lockfile === null) return;
    a.caches = resolve(a.input.root, (await a.gitRoot(['rev-parse', '--git-common-dir'])).trim());
    a.dependencies = dependencyKey(chosenImage, lockfile);
    if (withWarm) a.warm = warmDependencies(a.caches, a.dependencies);
  };
  const enterKeptTree = async (): Promise<boolean> => {
    a.e2eOverlay = a.input.e2eProofs?.length ? await a.diffFromE2e(a.input.root, ['e2e/', 'tests/']) : [];
    a.proofOverlay = await a.editedProofFiles(a.input.root);
    a.needsExclusive = a.e2eOverlay.length > 0 || a.proofOverlay.length > 0;
    let waited = false; const held = await acquireKeptBaseBuild({ base: a.input.base, sha: a.keptSha!, entry: a.keptEntry!, needsExclusive: a.needsExclusive, deadline: a.deadline, now: a.now, signal: a.signal, nearRoot: a.nearCheckoutRoot, gitAt: a.gitAt, gitRoot: a.gitRoot, onTimeout: detail => a.timeoutError('install', detail), onWait: () => { if (!waited) { waited = true; a.input.onStep?.('waiting for base build'); } } });
    if (waited) a.input.onStep?.(a.stepLabel);
    if (!held) { a.needsExclusive = false; a.e2eOverlay = []; a.proofOverlay = []; return false; }
    ({ tree: a.worktree, reused: a.reused, releaseLock: a.releaseKeptLock, releaseUse: a.releaseKeptUse } = held);
    a.kept = a.worktree;
    return true;
  };
  const clear = async (directory: string) => {
    if (directory === a.place) return clearTrialCheckout(directory);
    try { await removeTree(directory); } finally { await rm(tempOwnerMarker(directory), { force: true }).catch(() => {}); }
  };
  const sweepLeadSlot = async (directory: string, slots: typeof import('../master/verification-slots.js'), step: string) => {
    for (let waited = false; ;) {
      a.signal?.throwIfAborted();
      const held = await slots.tryTakeHeavySlot(directory, slots.sweepLabel, { project: setting(slots.projectVariable), step });
      if (held) return held;
      if (!waited) { waited = true; a.enterStep(slots.waitStep(directory)); }
      await sleep(slots.envPollMs() ?? 1000, undefined, { signal: a.signal });
    }
  };
  // GY-4176: acquire a Lead heavy-job slot only for local-only parts or host-drop fallbacks of a remote trial.
  const withLocalFallbackSlot = async <T>(step: string, part: () => Promise<T>): Promise<T> => {
    if (!a.input.trialHost) return part();
    const slots = await import('../master/verification-slots.js');
    await a.slotGate(async () => {
      if (a.localFallbackSlotDepth > 0) { a.localFallbackSlotDepth++; return; }
      a.localFallbackPreviousStep = a.stepLabel;
      const directory = a.input.slotsDirectory ?? setting(slots.slotsDirectoryVariable);
      if (directory) {
        a.localFallbackSlot = a.input.keepGoing ? await slots.takeIdleSlot(directory, a.input.localSlot ?? 'builder trial check', setting(slots.projectVariable), a.signal, undefined,
          { ahead: a.input.ahead, onWait: line => { if (!a.hostYielded && a.input.yieldHost) { a.hostYielded = true; a.input.yieldHost.release(line); } } })
          // GY-5795: the diagnostics sweep's part that only runs here takes a free slot on this machine and never queues, so no waiting job yields to it.
          : a.input.sweep ? await sweepLeadSlot(directory, slots, step) : await slots.acquireVerificationSlot({
          directory, label: a.input.localSlot ?? slots.testMergeLabel(a.input.key ?? a.input.mergeSha.slice(0, 12)), project: setting(slots.projectVariable), step,
          onWait: () => a.enterStep(slots.waitStep(directory)),
          signal: a.signal, drainable: true,
        });
      }
      a.enterStep(`${step} on this machine`);
      a.localFallbackSlotDepth++;
    });
    let finished = false;
    try { const result = await (a.localFallbackSlot ? inheritedVariables.run({ ...inheritedVariables.getStore(), [slots.heldVariable]: '1' }, part) : part()); finished = true; return result; } // a nested heavy job takes no second slot
    finally {
      if (--a.localFallbackSlotDepth === 0) {
        a.localFallbackSlot?.release(); a.localFallbackSlot = null; a.enterStep(a.localFallbackPreviousStep);
        // The build machine is taken back only when the run goes on there: not after a host-drop fallback finished it here, a failure or an abort.
        if (a.hostYielded) { a.hostYielded = false; if (finished && step !== 'host-drop fallback' && !a.input.signal?.aborted) await a.input.yieldHost!.retake(); }
      }
    }
  };
  const runLocalFallback = <T>(build: boolean, step: string, part: () => Promise<T>) =>
    withLocalFallbackSlot(step, async () => { await ensureLocalReady({ build }); return part(); });
  const prepare = async () => {
    if (a.localPrepared) return;
    a.checkout ??= await allocateSessionCheckout(a.input.base, 'trial', a.input.key ?? 'trial', a.input.mergeSha, randomUUID());
    a.worktree = a.checkout.worktree;
    if (!a.input.temporaryRoots) await mkdir(durableTemporaryRoot(), { recursive: true }).catch(() => {});
    const root = trialTemporaryRoot(a.checkout.directory, a.roots);
    if (root !== a.checkout.directory) a.guarded = root;
    a.temporary = await mkdtemp(join(root, trialTemporaryPrefix)); await chmod(a.temporary, trialTemporaryMode); await writeTempOwner(a.temporary);
    a.home = await mkdtemp(join(root, 'gy-h')); await writeTempOwner(a.home);
    const { XDG_RUNTIME_DIR: _runtime, DBUS_SESSION_BUS_ADDRESS: _bus, ...hostEnv } = trialEnvironment(a.input.environment);
    a.env = { ...hostEnv, ...trialTemporaryVariables(a.temporary!), ...trialHomeVariables(a.home, a.input.environment, true) };
    assertIsolatableHostControlEndpoints({ ...process.env, ...a.input.environment });
    if (!a.keptEntry || !await enterKeptTree()) {
      const near = await a.nearCheckoutRoot();
      if (near) { a.place = await mkdtemp(join(near, trialCheckoutPrefix)); await writeTempOwner(a.place); a.worktree = join(a.place, 'checkout'); }
      await a.gitRoot(['worktree', 'add', '--detach', a.worktree, a.input.mergeSha], a.signal);
    }
    a.localPrepared = true;
  };
  // GY-3275, GY-3420: build repository trial Dockerfile image (base tip, or head when introducing/replacing/gating).
  const image = async (options?: { keepStep?: boolean }): Promise<TrialRun | undefined> => {
    const buildImg = (tip: string) => repositoryTrialImage({ root: a.input.root, tip, scratch: a.temporary!, env: a.env, run: a.run, timeoutMs: a.remaining(),
      log: line => a.log.push(line), ...(options?.keepStep ? {} : { onStep: (label: string) => a.enterStep(label) }) });
    const changed = a.input.changedFiles.includes(trialDockerfile);
    let own: string | null = null;
    if (changed) {
      try { own = await buildImg(a.input.mergeSha); }
      catch (error) {
        if (!(error instanceof TrialRepositoryImageError)) throw error;
        a.log.push(`this head's ${trialDockerfile} does not build: ${error.detail}`);
        a.enter('build');
        return a.failBuild([trialDockerfile]);
      }
    }
    const deleted = changed && own === null;
    let imageTip = a.input.key === gateTrialKey ? a.input.mergeSha : deleted ? null : a.input.baseTip ?? null;
    if (imageTip === null && !deleted) imageTip = (await a.gitRoot(['rev-parse', '--verify', '--quiet', `${a.input.mergeSha}^1`]).catch(() => '')).trim().toLowerCase() || null;
    let chosen: string | null = null;
    try { chosen = (imageTip ? await buildImg(imageTip) : null) ?? own; }
    catch (error) {
      if (!changed || !(error instanceof TrialRepositoryImageError)) throw error;
      a.log.push(`the base tip's ${trialDockerfile} does not build and this head replaces it: the trial runs in this head's image`);
      chosen = own;
    }
    await initDependencyCache(chosen ?? trialImage(), true);
    // GY-4226: give concurrent local trials sharing a kept tree their own private .mainworks bind mount.
    const keptOverlays: [string, string][] = a.kept ? [[await mkdtemp(join(a.checkout!.directory, 'state-')), join(a.kept, '.mainworks')]] : [];
    if (a.kept) await mkdir(join(a.kept, '.mainworks'), { recursive: true });
    a.boundary = trialContainerBoundary([a.checkout!.directory, a.place, a.kept, a.temporary, a.home], [...trialContainerDependencies(a.input.root), ...(a.warm ? [a.warm] : [])], Date.now() + a.remaining(), await trialStartLoad(a.input.root, a.input), chosen ?? undefined, keptOverlays);
    a.wrapper = a.boundary(); a.unqueued = a.boundary(undefined, false); a.runImage = chosen ?? undefined;
  };
  const prepareRemote = async (): Promise<TrialRun | boolean> => {
    const target = a.input.trialHost!, shortHost = machineName(target);
    a.enterStep(`checkout on ${shortHost}`);
    const transport = a.input.remote?.transport ?? shardSshSession(a.run);
    let session: ReturnType<typeof remoteShardSession> | null = null;
    const closeTransport = () => (session ? session.close() : !a.input.remote?.transport ? transport.close() : Promise.resolve()).catch(() => {});
    try {
      const checked = await readRemoteHost(transport, target, shortHost, reading => supportsNetworkedE2e(reading.verbs) ? null : 'helper lacks run-e2e:1');
      if ('why' in checked) { a.log.push(`[remote] trial host ${target} is not ready (${checked.why}); falling back to this machine`); await closeTransport(); return false; }
      if (a.input.changedFiles.includes(trialDockerfile) || await a.holds(trialDockerfile)) {
        const imaged = await withLocalFallbackSlot('trial image build', async () => { await prepare(); return image(); });
        if (imaged) { await closeTransport(); return imaged; }
      } else await initDependencyCache(a.runImage ?? trialImage(), false);
      session = openRemoteSession(transport, [checked.reading], { onLog: a.onRemoteLog });
      await session.ready(target);
      a.remoteTrial = { host: target, shortHost, reading: checked.reading, transport, session, stepIndex: a.firstRemoteStepIndex }; a.trialRunHost = shortHost;
      return true;
    } catch (error) {
      await closeTransport();
      if (error instanceof HostDroppedError) { a.log.push(`[remote] trial host ${target} dropped checkout (${error.reason}); falling back to this machine`); return false; }
      throw error;
    }
  };
  const cachedPnpmBin = (version: string): string | null => {
    for (const cache of [a.env.npm_config_cache, ...(a.input.run ? [a.input.environment?.npm_config_cache] : [])]) {
      if (!cache) continue;
      const npx = join(cache, '_npx');
      try {
        for (const entry of readdirSync(npx)) {
          const bin = join(npx, entry, 'node_modules', '.bin', 'pnpm');
          const pkg = join(npx, entry, 'node_modules', 'pnpm', 'package.json');
          if (existsSync(bin) && existsSync(pkg) && JSON.parse(readFileSync(pkg, 'utf8')).version === version) return bin;
        }
      } catch { /* cache missing or unreadable */ }
    }
    return null;
  };
  const resolvePnpmArgv = (argv: readonly string[], baseEnv: NodeJS.ProcessEnv = a.env, allowTurbo = false) => {
    if (a.manager.name === 'pnpm' && argv[0] === 'npm' && argv[1] === 'exec' && argv[2] === '--yes' && argv[3] === '--' && argv[4] === `pnpm@${a.manager.version}`) {
      const cached = cachedPnpmBin(a.manager.version);
      if (cached) {
        const rest = argv.slice(5), nextEnv = { ...baseEnv, PATH: `${dirname(cached)}${delimiter}${baseEnv.PATH}` };
        const turboBin = allowTurbo && rest[0] === 'exec' && rest[1] === 'turbo' ? join(a.worktree, 'node_modules', '.bin', 'turbo') : null;
        return turboBin && existsSync(turboBin) ? { command: turboBin, args: rest.slice(2), env: nextEnv } : { command: cached, args: rest, env: nextEnv };
      }
    }
    return { command: argv[0]!, args: argv.slice(1), env: baseEnv };
  };
  const affectedFromGit = async () => {
    const yaml = await a.gitShow('pnpm-workspace.yaml').catch(() => '');
    const tree = (await a.gitRoot(['ls-tree', '-r', '--name-only', a.input.mergeSha]).catch(() => '')).split('\n').filter(f => f === 'package.json' || f.endsWith('/package.json'));
    let pkgDirs: string[] = [];
    const manifests = new Map<string, Record<string, unknown>>();
    const initial = affectedPackagesFrom(a.input.changedFiles, yaml, patterns => {
      const pos = patterns.filter(p => !p.startsWith('!')).map(p => `${p.replace(/\/+$/, '')}/package.json`);
      const neg = ['**/node_modules/**', ...patterns.filter(p => p.startsWith('!')).map(p => `${p.slice(1).replace(/\/+$/, '')}/package.json`)];
      return (pkgDirs = tree.filter(f => pos.some(p => matchesGlob(f, p)) && !neg.some(n => matchesGlob(f, n))).map(dirname));
    }, dir => manifests.get(dir) ?? {});
    if (!pkgDirs.length) return initial;
    await Promise.all(pkgDirs.map(async dir => { try { manifests.set(dir, JSON.parse(await a.gitShow(`${dir}/package.json`)) ?? {}); } catch { manifests.set(dir, {}); } }));
    return affectedPackagesFrom(a.input.changedFiles, yaml, () => pkgDirs, dir => manifests.get(dir) ?? {});
  };
  const installAndBuild = async (options: { remote?: boolean; build?: boolean; keepStep?: boolean } = {}): Promise<TrialRun | undefined> => {
    const remote = !!options.remote, wantBuild = options.build !== false, keepStep = !!options.keepStep;
    const runStep = async (stepPhase: 'install' | 'build', argv: readonly string[], baseEnv: NodeJS.ProcessEnv, allowTurbo = false) => {
      const ran = await a.fetching(stepPhase, remote
        ? () => a.remoteStep(stepPhase, argv, undefined, { network: true })
        : () => { const resolved = resolvePnpmArgv(argv, baseEnv, allowTurbo); return a.child(stepPhase, resolved.command, resolved.args, { env: resolved.env }); });
      if (!remote) {
        if (a.hostEnded(ran) || a.toolchainStartFailed(ran)) throw a.runnerFailure(stepPhase, ran);
        a.readOnly(stepPhase, ran);
      }
      if (!ran.ok) return a.failBuild([], { failingCase: buildStepFailure(`the ${stepPhase} step ${argv.join(' ')}`, ran).failingStep });
    };
    if (remote || !a.localDepsReady) {
      if (!keepStep) a.enterStep(a.stepLabelFor('install', !remote));
      a.nodePackage = await a.holds('package.json');
      if (a.nodePackage) {
        const manifest = await a.readCheckoutFile('package.json', remote).catch(() => undefined);
        a.manager = remote
          ? packageManagerFrom({ pnpmLock: await a.holds('pnpm-lock.yaml'), workspace: await a.holds('pnpm-workspace.yaml'), turboJson: await a.holds('turbo.json'), manifest })
          : packageManager(a.worktree);
        if (a.manager.name === 'pnpm' && a.manager.workspace) {
          const selected = remote ? await affectedFromGit() : affectedPackages(a.worktree, a.input.changedFiles);
          a.log.push(`affected packages: ${selected.summary}`);
          a.affected = selected.packages;
        }
        const scriptsParsed = () => { try { a.packageScripts = manifest === undefined ? undefined : JSON.parse(manifest)?.scripts; return true; } catch { a.enter('build'); return false; } };
        if (remote && !scriptsParsed()) return a.failBuild();
        if (!remote) a.env = { ...a.env, PATH: (await pinnedNodePath(a.worktree, a.env.PATH, async (command, args) => { const ran = await a.child('install', command, args, { env: npmCiEnvironment(a.env) }); if (!ran.ok) throw a.runnerFailure('install', ran); return ran.out; }))! };
        if (!remote && a.reused) {
          a.log.push(`build of ${a.input.mergeSha.slice(0, 12)} reused: an earlier pass already built this commit`);
          if (!keepStep) { a.enter('build'); a.enterStep('build: reused'); }
          a.localBuilt = true;
        } else {
          const hasNpmLock = a.manager.name === 'npm' && await a.holds('package-lock.json');
          let skippedLocal = false;
          if (!remote && a.manager.name === 'npm') {
            const lockfile = (dir: string) => readFile(join(dir, 'package-lock.json'), 'utf8').catch(() => null);
            const [own, merged] = await Promise.all([lockfile(a.input.root), lockfile(a.worktree)]);
            if (!a.kept && existsSync(join(a.input.root, 'node_modules')) && own !== null && own === merged) { await symlink(join(a.input.root, 'node_modules'), join(a.worktree, 'node_modules')); skippedLocal = true; }
            else if (a.warm) {
              await (a.kept ? cp(a.warm, join(a.worktree, 'node_modules'), { recursive: true, verbatimSymlinks: true }) : symlink(a.warm, join(a.worktree, 'node_modules')));
              a.log.push(`dependency image ${a.dependencies!.slice(0, 12)} reused: the same trial image and lockfile installed before, so nothing is installed`);
              skippedLocal = true;
            }
          }
          if (remote && hasNpmLock) a.log.push('dependency image reused in warm image');
          else if (!skippedLocal && (a.manager.name === 'pnpm' || hasNpmLock)) {
            const failed = await runStep('install', installArgv(a.manager), npmCiEnvironment(a.env));
            if (failed) return failed;
            if (!remote && a.manager.name === 'npm' && a.dependencies) {
              await commitDependencies(a.caches, a.dependencies, join(a.worktree, 'node_modules'))
                .then(() => a.log.push(`dependency image ${a.dependencies!.slice(0, 12)} committed for later trials with the same trial image and lockfile`),
                  error => a.log.push(`the dependency image was not committed (the next trial installs again): ${errorMessage(error)}`));
            }
          }
        }
        if (!remote && !scriptsParsed()) return a.failBuild();
      }
      if (!remote) a.localDepsReady = true;
    }
    if (!wantBuild || (!remote && a.localBuilt)) return;
    if (a.nodePackage && (remote || !a.reused)) {
      const declaredBuild = declaredBuildArgvFromText(await readConfig(file => a.readCheckoutFile(file, remote)).catch(() => null), a.manager);
      const argv = declaredBuild ?? buildArgv(a.manager, !remote && a.kept ? null : a.affected);
      if (argv && (declaredBuild || a.packageScripts === undefined || a.packageScripts?.build || (a.manager.name === 'pnpm' && a.manager.workspace))) {
        if (!keepStep) { a.enter('build'); a.enterStep(a.stepLabelFor('build', !remote)); }
        const failed = await runStep('build', argv, a.env, true);
        if (failed) return failed;
      }
    }
    if (!remote) {
      if (a.kept && !a.reused) { await writeFile(keptBaseBuildMarker(a.keptEntry!), `${new Date().toISOString()}\n`).catch(() => {}); if (!a.needsExclusive) await a.releaseKeptLock(); }
      a.localBuilt = true;
    }
  };
  const ensureLocalReady = async (options?: { build?: boolean }) => {
    const wantBuild = options?.build !== false;
    if (a.localDepsReady && (!wantBuild || a.localBuilt)) return;
    await a.readyGate(async () => {
      if (a.localDepsReady && (!wantBuild || a.localBuilt)) return;
      const keepStep = a.remoteTrial !== null;
      await prepare();
      if (!a.boundary) await image({ keepStep });
      await installAndBuild({ remote: false, build: wantBuild, keepStep });
    });
  };
  // GY-3209: run a check beside its declared Compose services, tearing the project down afterwards.
  const withServices = async <T>(check: RepositoryTrialCheck, body: () => Promise<T>): Promise<T | { services: string }> => {
    if (!check.services?.length) return body();
    a.enterStep(`services: ${check.check}`);
    let started: CheckServices;
    try { started = await (a.input.services ?? startCheckServices)({ checkout: a.worktree, services: check.services, scratch: a.temporary!, env: a.env, key: a.input.key ?? 'trial', timeoutMs: a.remaining() }); }
    catch (error) {
      const fault = await networkPoolFault(error, a.env);
      if (fault) throw fault;
      const why = `the services of check ${check.check} did not start: ${errorMessage(error)}`;
      a.log.push(why);
      return { services: why };
    }
    const outer = { env: a.env, wrapper: a.wrapper };
    try {
      a.env = { ...a.env, ...checkServiceVariables(check.services) };
      a.wrapper = a.boundary(started.network);
      const [command, ...args] = tcpAcceptProbe(check.services.map(({ service, port }) => ({ host: service, port })), Math.min(120_000, a.remaining()));
      const ready = await a.child('tests', command!, args);
      if (a.hostEnded(ready)) throw a.runnerFailure('tests', ready);
      if (!ready.ok) return { services: `the services of check ${check.check} accepted no TCP connection: ${ready.out.trim().slice(-300)}` };
      return await body();
    } finally { ({ env: a.env, wrapper: a.wrapper } = outer); await started.close(); }
  };
  const remoteTrialReady = async (checkLabel: string): Promise<boolean> => {
    if (!a.remoteTrial) return false;
    const checked = await readRemoteHost(a.remoteTrial.transport, a.remoteTrial.host, a.remoteTrial.shortHost);
    if ('why' in checked) { a.log.push(`[remote] check ${checkLabel} runs on this machine: ${a.remoteTrial.host} is ${checked.why}`); return false; }
    a.remoteTrial.reading = checked.reading;
    return true;
  };
  // GY-3645: run a Compose-service check without selection whole on a ready compute host, else fall back locally.
  const onHost = async (check: RepositoryTrialCheck): Promise<Ended | null> => {
    const here = (reason: string, from: readonly string[] = []) => {
      a.log.push(`[remote] check ${check.check} runs on this machine: ${reason}`);
      for (const host of from) a.input.onHostCheck?.({ check: check.check, host, fallback: reason.slice(0, 500) });
      return null;
    };
    const runCheckOnHost = async (session: ReturnType<typeof remoteShardSession>, hostName: string, stepHost: string, hostCores: number): Promise<Ended | null> => {
      try {
        a.enterStep(`tests: ${check.check} on ${stepHost}`);
        const services = check.services!.map(({ service, port }) => ({ service, port }));
        const probe = tcpAcceptProbe(services.map(({ service, port }) => ({ host: service, port })), 120_000);
        const ended = await session.check(hostName, { file: check.services![0]!.file, services, cpus: Math.max(1, hostCores),
          argv: ['/bin/sh', '-c', `${probe.map(shellQuote).join(' ')} && exec ${check.argv.map(shellQuote).join(' ')}`] });
        a.input.onHostCheck?.({ check: check.check, host: hostName });
        for (const { step, ms } of ended.steps) a.input.onTiming?.(`${step}: ${check.check} on ${hostName}`, ms);
        a.log.push(`[remote] check ${check.check} ran on ${hostName}: ${ended.steps.map(({ step, ms }) => `${step} ${a.stepSeconds(ms)}`).join(', ')}`, `$ [${hostName}] ${check.argv.join(' ')}\n${ended.out}`);
        return a.remoteEnded({ ok: ended.status === 0, out: ended.out, status: ended.status });
      } catch (error) {
        if (error instanceof HostDroppedError) { if (/CPU sensor|too hot/i.test(error.reason)) await recordHeat('check', 1, [error.host]); return here(error.message, [error.host]); }
        if (a.isTimedOut(error)) throw a.timeoutError('tests');
        throw error;
      }
    };
    if (a.remoteTrial?.reading.compose) return await remoteTrialReady(check.check) ? runCheckOnHost(a.remoteTrial.session, a.remoteTrial.host, a.remoteTrial.shortHost, a.remoteTrial.reading.cores) : null;
    const hosts = a.input.remote?.hosts ?? await shardHosts();
    if (!hosts.length) return here('no compute host is added');
    const transport = a.input.remote?.transport ?? shardSshSession(a.run);
    let session: ReturnType<typeof remoteShardSession> | null = null;
    try {
      const readHosts = readHostsFor(transport);
      const readings = await rereadHot(readHosts, (await readHosts(hosts)).slice(1), reading => Boolean(reading.compose));
      session = openRemoteSession(transport, readings, { onLog: a.onRemoteLog });
      const host = readings.filter(reading => readyHost(reading) && reading.compose)
        .sort((a, b) => Number(supportsCheckImages(b.verbs)) - Number(supportsCheckImages(a.verbs)) || realFreeCores(b) - realFreeCores(a))[0];
      if (!host) {
        const hotHosts = readings.filter(reading => !reading.away && reading.compose && !underHeatLimit(reading)).map(reading => reading.name);
        if (hotHosts.length) await recordHeat('check', 1, hotHosts);
        return here(`no host is ready (${readings.map(reading => `${reading.name}: ${reading.away ? reading.reason ?? 'away' : !reading.compose ? 'no Docker Compose plugin: install docker-compose-plugin there' : isOverloadedHost(reading) ? overloadedHostReason(reading) : reading.reason ?? 'too hot'}`).join('; ')})`, readings.map(reading => reading.name));
      }
      return await runCheckOnHost(session, host.name, host.name, host.cores);
    } finally { await (session ? session.close() : transport.close()); }
  };
  return { makeGate, readHostsFor, rereadHot, openRemoteSession, recordHeat, clear, withLocalFallbackSlot, runLocalFallback, prepare, image, prepareRemote, installAndBuild, ensureLocalReady, withServices, remoteTrialReady, onHost };
}
