import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { applyInstall, buildPlan, materializeInstall, prepareInstall } from '../src/install/index.js';
import { readToken } from '../src/install/secrets.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import { peerTokenDirectory } from '../src/master/confinement.js';
import { runCycle } from '../src/daemon/cycle.js';
import { upstreamFiler } from '../src/daemon/control-plane.js';
import { serveCaretakerRequests } from '../src/master/caretaker.js';
import { caretakerRequestsFile } from '../src/master/caretaker-prompt.js';
import { controlPlaneRecordPath, writeControlPlaneRecord } from '../src/deploy-watch.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import { withDatabase } from './helpers/postgres.js';
import { harness } from './install-harness.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { freePort, listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
import { loopEffects, loopState } from './helpers/loop-fixture.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { mainworksRepository } from '../src/release.js';

/** A peer is named after its repository: Mainworks's own is the repository this code ships from. */
const mainworksPeer = mainworksRepository.split('/')[1]!;

// GY-5088: installing a project on a host that runs Mainworks's own install records that install
// as the project's upstream and peers the two Leads through `master peer issue`, so the project's
// loop files Mainworks faults to Mainworks. An install with no upstream fails one doctor line.

const exec = promisify(execFile);
const checkout = fileURLToPath(new URL('..', import.meta.url));
const launcher = join(checkout, 'bin', 'mainworks.mjs');
const token = (principal: Principal) => `${principal.id}-token-${'x'.repeat(32)}`;
const closers: (() => Promise<void>)[] = [];
after(async () => { for (const close of closers.reverse()) await close(); });

/** A real control plane on its own temporary Postgres, serving PRINCIPALS (each with its token). */
async function controlPlane(name: string, repository: string, principals: (Principal & { token: string })[], port?: number) {
  const store: Store = await withDatabase(`install_upstream_peer_${name}`);
  await store.init();
  const engine = new Engine(store, 120, repository);
  const { url, close } = await listen(server(engine, principals), port);
  closers.push(async () => { await close(); await store.close(); });
  return { url, store };
}

test('e2e:install-records-upstream-peer — installing a project beside Mainworks\'s install records it as upstream, peers both Leads, and the loop\'s host fault arrives on Mainworks', { timeout: 600_000 }, async t => {
  // HOME and worktrees live under this checkout, never a tmpfs the worktree root refuses; the
  // systemd user directory stays under the system temporary directory, the only one tests read units from.
  mkdirSync(join(checkout, '.mainworks'), { recursive: true });
  const home = await temporaryDirectory('upstream-peer-home', join(checkout, '.mainworks'));
  const configHome = join(home, '.config', 'mainworks');
  const xdg = await temporaryDirectory('upstream-peer-xdg');
  patchEnv({ HOME: home, MAINWORKS_CONFIG_HOME: configHome, XDG_CONFIG_HOME: xdg }, t);

  // Mainworks's own install on this host: its control plane, checkout, master.json and loop unit.
  const mainworksCoordinator: Principal = { id: 'cryptob1-mainworks-master', role: 'coordinator' };
  const mainworks = await controlPlane('mainworks', mainworksRepository, [{ ...mainworksCoordinator, token: token(mainworksCoordinator) }]);
  const mainworksRoot = await temporaryDirectory('upstream-peer-mainworks', home);
  (await gitRepo({ root: mainworksRoot, files: { 'README.md': 'Mainworks.\n' } })).git('remote', 'add', 'origin', `https://github.com/${mainworksRepository}.git`);
  await setupMaster(mainworksRoot, { url: mainworks.url, token: token(mainworksCoordinator), cliPath: launcher, hostId: 'fixture-host',
    credentialDirectory: join(configHome, 'cryptob1-mainworks'), run: { worktreeRoot: await temporaryDirectory('upstream-peer-mainworks-worktrees', home) } });
  const registerMainworksLoop = () => {
    const units = join(xdg, 'systemd', 'user');
    mkdirSync(units, { recursive: true });
    writeFileSync(join(units, 'mainworks-master-cryptob1-mainworks.service'), `[Service]\nWorkingDirectory=${mainworksRoot}\nExecStart=${process.execPath} ${launcher} master run\n`);
  };

  // The second project's install, through the real install --apply, against its own real control plane.
  const fixture = await harness({ provider: 'compose', configHome });
  closers.push(() => fixture.cleanup());
  const port = await freePort();
  const deps = { ...fixture.deps, detectHerdr: async () => ({ available: false, version: null, reason: 'no herdr in this fixture' }) };
  delete deps.registerProfiles;
  let project: { url: string; store: Store } | undefined;
  const install = async () => {
    const session = await prepareInstall(fixture.root, { repository: 'owner/project', provider: 'compose', port }, deps, 'apply');
    await materializeInstall(session);
    if (!project) project = await controlPlane('project', 'owner/project', await Promise.all(session.principals.map(async principal => ({ id: principal.id, role: principal.role, token: await readToken(session.directory, principal.id) }) as Principal & { token: string })), port);
    const summary = await applyInstall(session, await buildPlan(session));
    assert.equal(summary.profiles.master.configured, true, summary.profiles.master.detail);
    return { session, summary };
  };

  // With no Mainworks install on the host, the project records no upstream, and doctor fails one line naming the fix.
  await install();
  assert.equal((await loadMasterConfig(fixture.root)).upstream, undefined);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, MAINWORKS_CONFIG_HOME: configHome };
  for (const key of ['MAINWORKS_URL', 'MAINWORKS_TOKEN', 'MAINWORKS_TOKEN_FILE']) delete env[key];
  const doctorLines = async () => JSON.parse((await exec(process.execPath, [launcher, 'doctor'], { cwd: fixture.root, env, timeout: 180_000 })).stdout).setupFromZero.lines as string[];
  const failing = (await doctorLines()).filter(line => /^(PASS|FAIL) upstream:/.test(line));
  assert.equal(failing.length, 1, `doctor prints exactly one upstream line: ${failing.join(' | ')}`);
  assert.match(failing[0]!, /^FAIL upstream: .*\(fix: rerun this install's mainworks install --apply on the host that runs Mainworks's own install.*\)$/);

  // Mainworks's install runs on this host: the next install --apply (the fix doctor names) records it as upstream and peers both sides.
  registerMainworksLoop();
  const { session, summary } = await install();
  const projectConfig = await loadMasterConfig(fixture.root);
  const reporterToken = join(peerTokenDirectory(session.directory), `${mainworksPeer}.token`);
  assert.deepEqual(projectConfig.upstream, { url: mainworks.url, credentialFile: reporterToken }, summary.profiles.master.detail);
  assert.ok(existsSync(reporterToken), `the reporter token is under the project's config directory: ${reporterToken}`);
  assert.equal(statSync(reporterToken).mode & 0o777, 0o600, 'the reporter token has mode 0600');
  assert.match(readFileSync(reporterToken, 'utf8'), /^gyr_/);
  assert.deepEqual(projectConfig.peers?.map(peer => [peer.name, peer.url]), [[mainworksPeer, mainworks.url]], 'the project peers Mainworks');
  const mainworksConfig = await loadMasterConfig(mainworksRoot);
  assert.deepEqual(mainworksConfig.peers?.map(peer => [peer.name, peer.url]), [['project', project!.url]], 'Mainworks peers the project');
  assert.ok(existsSync(join(peerTokenDirectory(join(configHome, 'cryptob1-mainworks')), 'project.token')), 'Mainworks holds the project\'s reporter token');
  assert.equal(mainworksConfig.upstream, undefined, 'Mainworks itself has no upstream');
  assert.ok((await doctorLines()).includes(`PASS upstream: Mainworks faults go to ${mainworks.url}`), 'doctor passes the upstream line once recorded');

  // The project's loop sees a host fault (a stuck control-plane upgrade) and files it to Mainworks as an item.
  await writeControlPlaneRecord(controlPlaneRecordPath(fixture.root), { commit: 'b'.repeat(40), verified: 'c'.repeat(40), verifiedSeenAt: new Date().toISOString(), failedStep: 'health', failedReason: 'health failed: /healthz reports the server unhealthy', failedAt: new Date().toISOString() });
  const local: string[] = [];
  const effects = loopEffects({ fileUpstream: upstreamFiler(projectConfig.upstream!),
    mergeWriter: mergeWriterReadsFixture({ gate: { root: fixture.root, repository: 'owner/project' }, createWork: async (_input, key) => { local.push(key); return { key: 'GY-1' }; } }) });
  const state = loopState(projectConfig);
  await runCycle(projectConfig, state, effects, Date.now, undefined, () => {});
  assert.deepEqual(local, [], 'nothing is filed into the project');
  assert.match(state.actions['control-plane-upgrade:health']?.detail ?? '', /Filed GY-\d+ to the upstream install/);
  const items = await apiOk(mainworks.url, token(mainworksCoordinator), 'work') as { key: string; title: string; reportedBy?: string }[];
  const filed = items.filter(item => item.reportedBy === 'project');
  assert.equal(filed.length, 1, `one item on Mainworks reported by the project: ${JSON.stringify(items.map(item => item.title))}`);

  // GY-5247: the project's caretaker finds one Mainworks fault (a launcher loop, reported twice) and one fault in the project's
  // own code. The Mainworks fault goes upstream once, redacted, and becomes no project item; the project fault stays a project item.
  const coordinatorToken = readFileSync(projectConfig.credentialFile, 'utf8').trim();
  const caretakerDirectory = await temporaryDirectory('upstream-peer-caretaker', home), caretakerToken = join(caretakerDirectory, 'caretaker.token');
  writeFileSync(caretakerToken, `${(await apiOk(project!.url, coordinatorToken, 'caretaker-identity', { body: {} }) as { token: string }).token}\n`, { mode: 0o600 });
  const caretakerEnv: NodeJS.ProcessEnv = { ...env, MAINWORKS_URL: project!.url, MAINWORKS_TOKEN_FILE: caretakerToken };
  const caretaker = async (...args: string[]) => JSON.parse((await exec(process.execPath, [launcher, ...args], { cwd: caretakerDirectory, env: caretakerEnv, timeout: 120_000 })).stdout);
  const launcherFault = ['Claude launcher loops on the folder trust prompt', `Every Builder run on owner/project at ${join(home, 'worktrees', 'GY-7')} stops at the trust prompt on ${projectConfig.hostId}.`];
  await caretaker('caretaker', 'fault', ...launcherFault);
  await caretaker('caretaker', 'fault', ...launcherFault);
  writeFileSync(join(caretakerDirectory, 'project-fault.json'), JSON.stringify({ title: 'Checkout form drops the postcode', type: 'bug', priority: 1, why: 'Orders ship to the wrong place.', simplest: 'Keep the postcode field in the submitted form.',
    criteria: [{ id: 'AC-1', text: 'The submitted order carries the postcode', proofs: ['unit:checkout-postcode', 'e2e:checkout'] }] }));
  await caretaker('create', join(caretakerDirectory, 'project-fault.json'));
  const served = await serveCaretakerRequests(fixture.root, projectConfig, caretakerRequestsFile(caretakerToken));
  assert.match(served, /Filed GY-\d+ to the upstream install/, served);
  const upstreamItems = (await apiOk(mainworks.url, token(mainworksCoordinator), 'work') as Work[]).filter(item => item.reportedBy === 'project' && item.title === launcherFault[0]);
  assert.equal(upstreamItems.length, 1, 'the Mainworks fault is filed upstream once');
  assert.doesNotMatch(upstreamItems[0]!.description, /owner\/project|GY-7|\/worktrees\//, 'the upstream item is redacted');
  assert.ok(!upstreamItems[0]!.description.includes(projectConfig.hostId), 'the upstream item names no host');
  const projectItems = await apiOk(project!.url, coordinatorToken, 'work') as Work[];
  assert.deepEqual(projectItems.map(item => item.title), ['Checkout form drops the postcode'], 'only the project-code fault is a project item');
  // GY-5436: the project's Caretaker list shows where it went — Mainworks's item, opening on Mainworks, and no item here — once
  // for the fault the caretaker reported twice.
  type Filing = { faultKey: string; title: string; key: string | null; href: string | null; reason: string | null; at: string };
  const filings = async () => (await apiOk(project!.url, coordinatorToken, 'status')).caretakerFilings as Filing[];
  const recorded = (await filings())[0]!;
  assert.equal((await filings()).length, 1, 'the fault reported twice keeps one row');
  assert.deepEqual([recorded.title, recorded.key, recorded.href, recorded.reason], [launcherFault[0], upstreamItems[0]!.key, `${mainworks.url}/#${upstreamItems[0]!.key}`, null]);
  assert.equal(recorded.faultKey, `caretaker-fault:${createHash('sha256').update(`${launcherFault[0]}\0${launcherFault[1]}`).digest('hex').slice(0, 16)}`);

  // A second fault is filed with a credential Mainworks refuses: the loop keeps the refusal with the fault, and nothing lands there.
  const refusedToken = join(caretakerDirectory, 'refused.token');
  writeFileSync(refusedToken, `${`gyr_${'z'.repeat(40)}`}\n`, { mode: 0o600 });
  const secondFault = ['Claude launcher exits at once on a build machine', 'Every Builder run on a build machine exits 1 before it reads the prompt.'];
  await caretaker('caretaker', 'fault', ...secondFault);
  const refusedLine = await serveCaretakerRequests(fixture.root, { ...projectConfig, upstream: { ...projectConfig.upstream!, credentialFile: refusedToken } }, caretakerRequestsFile(caretakerToken));
  assert.match(refusedLine, /^Mainworks fault not filed: 401 .+\. $/, refusedLine);
  const listed = await filings();
  assert.deepEqual(listed.map(filing => [filing.title, filing.key, filing.href]), [
    [secondFault[0], null, null],
    [launcherFault[0], upstreamItems[0]!.key, `${mainworks.url}/#${upstreamItems[0]!.key}`],
  ], 'the refused filing leads, newest first, with no key');
  assert.match(listed[0]!.reason!, /^401 /, 'the row says the status Mainworks answered');
  assert.equal(listed[1]!.reason, null);
  assert.equal(listed[1]!.faultKey, recorded.faultKey);
  const after = (await apiOk(mainworks.url, token(mainworksCoordinator), 'work') as Work[]).filter(item => item.reportedBy === 'project');
  assert.equal(after.length, 2, 'Mainworks still holds the loop\'s fault and the caretaker\'s first fault, and nothing for the refused one');
});
