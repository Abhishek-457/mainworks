import { loopEffects } from './helpers/loop-fixture.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Principal } from '../src/model.js';
import { ensureTokens, installDirectory, plannedPrincipals, prepareInstallDirectory, tokenFile, Vault, writeInstallRecord } from '../src/install/secrets.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import { caretakerInboxDirectory } from '../src/master/caretaker.js';
import { credentialMaskFor, masterCredentialMask, readOnlyMountWrapper } from '../src/master/confinement.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const runCli = (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) =>
  exec(process.execPath, [cli, ...args], { cwd: options.cwd, env: options.env, encoding: 'utf8' })
    .then(({ stdout, stderr }) => ({ status: 0, stdout, stderr }), (error: any) => ({ status: error.code ?? 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }));
const closers: (() => Promise<void>)[] = [];
after(async () => { for (const close of closers.reverse()) await close(); });
let engine: Engine;
useTestStore('brief_delivers_to_inbox', { repository: 'owner/factory' }, ctx => { engine = ctx.engine; });

/** A brief's environment: nothing from this session chooses the install or the control plane. */
const briefEnv = (configHome: string, home: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(MAINWORKS_|HERDR_)/.test(name))),
  HOME: home, XDG_CONFIG_HOME: join(home, '.config'), MAINWORKS_CONFIG_HOME: configHome,
});

/** The files in a repository's master inbox, or none when it was never written. */
const inboxFiles = (root: string) => readdir(join(root, '.mainworks', 'master-inbox')).catch(() => [] as string[]);

type StubPost = { method: string | undefined; url: string | undefined; body: string };
/** A control plane that records what reaches it and answers what the test needs. */
async function stubControlPlane(respond: (post: StubPost) => { status: number; body: unknown }) {
  const posts: StubPost[] = [];
  const bound = await listen((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const post = { method: request.method, url: request.url, body };
      posts.push(post);
      const answer = respond(post);
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer.body));
    });
  });
  closers.push(bound.close);
  return { url: bound.url, posts };
}

/** An isolated install under CONFIG_HOME: its directory, principals, tokens and a writer for its record. */
async function newInstall(configHome: string, installId: string, repository: string) {
  const dir = installDirectory(installId, configHome);
  await prepareInstallDirectory(dir, null);
  const principals = plannedPrincipals(installId, { workers: 1 });
  const vault = new Vault();
  const tokens = await ensureTokens(dir, principals, vault);
  const writeRecord = (url: string) => writeInstallRecord(dir, {
    version: 1, installId, repository, provider: 'local', selfContained: true,
    migratedFrom: null, baseBranch: 'main', reviewPolicy: 'agent', domain: null, service: null,
    url, deployment: null,
    principals: principals.map(p => ({ id: p.id, role: p.role, ...(p.sessionKind ? { sessionKind: p.sessionKind } : {}), fingerprint: 'a'.repeat(12) })),
    github: null, noGithubApp: true, merger: 'control-plane', reviewers: [], profiles: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }, vault);
  return { dir, principals, tokens, writeRecord };
}

/** Record ROOT as the install's checkout the way an installed compose provider does: its /repo mount names it. */
async function recordComposeRoot(dir: string, root: string) {
  await mkdir(join(dir, 'compose'), { recursive: true });
  await writeFile(join(dir, 'compose', 'compose.yaml'), `services:\n  server:\n    volumes:\n      - "${root}:/repo"\n`);
}

test('unit:tests/brief-delivers-to-inbox.test.ts — mainworks brief saves into the repository\'s .mainworks/master-inbox, names that path to the Lead, writes nothing under the install directory, and still refuses over 1 MB', async () => {
  const scratch = await temporaryDirectory('brief-master-inbox');
  const root = await temporaryDirectory('repo', scratch);
  const configHome = await temporaryDirectory('config', scratch);
  (await gitRepo({ root, files: { 'README.md': 'Fixture.\n' } })).git('remote', 'add', 'origin', 'https://github.com/owner/factory.git');
  const masterInbox = join(root, '.mainworks', 'master-inbox');

  // Install tokens, install.json and a real control plane on the test database.
  const installId = 'owner-factory';
  const dir = installDirectory(installId, configHome);
  await prepareInstallDirectory(dir, root);
  const principals = plannedPrincipals(installId, { workers: 1 });
  const vault = new Vault();
  const tokens = await ensureTokens(dir, principals, vault);
  const coordinator = principals.find(p => p.role === 'coordinator')!;
  const operator = principals.find(p => p.role === 'admin' && p.sessionKind === 'human')!;
  const serverPrincipals: (Principal & { token: string })[] = principals.map(p => ({ id: p.id, role: p.role, ...(p.sessionKind ? { sessionKind: p.sessionKind } : {}), token: tokens.get(p.id)! }));

  const plane = await listen(server(engine, serverPrincipals));
  closers.push(() => plane.close());

  await writeInstallRecord(dir, {
    version: 1, installId, repository: 'owner/factory', provider: 'local', selfContained: true,
    migratedFrom: null, baseBranch: 'main', reviewPolicy: 'agent', domain: null, service: null,
    url: plane.url, deployment: null,
    principals: principals.map(p => ({ id: p.id, role: p.role, ...(p.sessionKind ? { sessionKind: p.sessionKind } : {}), fingerprint: 'a'.repeat(12) })),
    github: null, noGithubApp: true, merger: 'control-plane', reviewers: [], profiles: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }, vault);

  await setupMaster(root, {
    url: plane.url, token: tokens.get(coordinator.id)!, cliPath: cli,
    credentialDirectory: dir,
    run: { worktreeRoot: await temporaryDirectory('worktrees', scratch) },
  });
  const config = await loadMasterConfig(root);

  // The install still creates its inbox beside tokens, and the Lead and caretaker confinements
  // keep it readable; the brief now lands in the repository inbox the Lead's harness allows.
  const inbox = join(dir, 'inbox');
  const inboxStat = await stat(inbox);
  assert.ok(inboxStat.isDirectory(), 'install creates <install config>/inbox/');
  assert.equal(inboxStat.mode & 0o777, 0o700);
  const leadMask = masterCredentialMask(config, [], configHome);
  assert.ok(!leadMask.hostPaths?.includes(dir), 'Lead keeps its own install directory (including inbox) readable');
  assert.ok(!leadMask.hostPaths?.includes(inbox), 'Lead does not mask its own inbox');
  const caretakerDir = join(dir, 'tokens', 'caretaker');
  await mkdir(caretakerDir, { recursive: true, mode: 0o700 });
  assert.equal(caretakerInboxDirectory(config), inbox, 'caretaker resolves the install inbox beside tokens');
  const caretakerMask = credentialMaskFor(config, { credentialFile: caretakerDir, readonly: [caretakerInboxDirectory(config)] }, configHome);
  const caretakerWrapper = readOnlyMountWrapper({ coordinatorRoot: root, sessionDirectory: root, credentialMask: caretakerMask });
  const maskIdx = caretakerWrapper.findIndex((word, i) => word === '--tmpfs' && caretakerWrapper[i + 1] === configHome);
  const inboxBindIdx = caretakerWrapper.findIndex((word, i) => word === '--ro-bind' && caretakerWrapper[i + 1] === inbox && caretakerWrapper[i + 2] === inbox);
  assert.ok(maskIdx >= 0, 'caretaker masks configHome');
  assert.ok(inboxBindIdx > maskIdx, 'caretaker re-exposes <install config>/inbox/ read-only after the configHome mask');

  const installTree = async () => (await readdir(dir, { recursive: true })).map(String).sort();
  const installBefore = await installTree();

  // Files over 1 MB are refused before anything is copied or messaged.
  const tooBig = join(scratch, 'huge.bin');
  await writeFile(tooBig, Buffer.alloc(1024 * 1024 + 1, 0x41));
  const refused = await runCli(['brief', tooBig, '--install', installId], { cwd: root, env: { ...process.env, MAINWORKS_CONFIG_HOME: configHome } });
  assert.notEqual(refused.status, 0, 'files over 1 MB must be refused');
  assert.match(refused.stderr + refused.stdout, /1 MB/i);
  assert.deepEqual(await readdir(masterInbox).catch(() => []), [], 'refused file is not copied to the master inbox');
  assert.equal((await apiOk(plane.url, tokens.get(coordinator.id)!, 'master/messages')).messages.length, 0, 'refused file sends no Lead message');

  // mainworks brief FILE --install NAME saves under the repository and sends one Lead input naming it.
  const briefFile = join(scratch, 'launch-plan.md');
  const briefContent = '# Launch plan\nShip the master inbox brief command.\n';
  await writeFile(briefFile, briefContent, 'utf8');

  const delivered = await runCli(['brief', briefFile, '--install', installId], { cwd: root, env: { ...process.env, MAINWORKS_CONFIG_HOME: configHome } });
  assert.equal(delivered.status, 0, delivered.stderr || delivered.stdout);
  const result = JSON.parse(delivered.stdout);
  assert.ok(result.path.startsWith(`${masterInbox}/`), `delivered path should be under ${masterInbox}: ${delivered.stdout}`);

  const files = await readdir(masterInbox);
  assert.equal(files.length, 1, 'exactly one file saved to the repository master inbox');
  const deliveredPath = join(masterInbox, files[0]!);
  assert.equal(result.path, deliveredPath);
  assert.equal(await readFile(deliveredPath, 'utf8'), briefContent);
  assert.equal((await stat(deliveredPath)).isFile(), true);
  assert.deepEqual(await installTree(), installBefore, 'nothing is written under the install directory');

  // The control plane recorded one message and the loop delivers one Lead input naming the saved path.
  const api = (path: string, body?: unknown) => apiOk(plane.url, tokens.get(coordinator.id)!, path, { body });
  const messages = (await api('master/messages')).messages;
  assert.equal(messages.length, 1);
  assert.ok(messages[0].text.includes(deliveredPath), `message should name ${deliveredPath}: ${messages[0].text}`);

  const state = emptyDaemonState(config);
  const inputs: string[] = [];
  const effects = loopEffects({ herdr: undefined,
    snapshot: () => api('work-snapshot'),
    agents: () => [{ name: config.masterAgentName, pane_id: 'factory:master', agent: 'claude', agent_status: 'idle' }],
    masterMessages: async () => (await api('master/messages')).messages,
    masterSession: {
      wake: async (_pane, text) => { inputs.push(text); },
      launch: async () => { throw new Error('the Lead session is live'); },
    },
  });
  for (let cycle = 0; cycle < 3; cycle++) await runCycle(config, state, effects);
  const woke = inputs.filter(input => input.includes(deliveredPath));
  assert.equal(woke.length, 1, `expected exactly one Lead input naming ${deliveredPath}, got: ${JSON.stringify(inputs)}`);
  assert.match(woke[0]!, /from the owner .*brief delivered to the master inbox/i);
  assert.ok(tokenFile(dir, operator.id));

  // mainworks brief FILE without --install, run from a subdirectory, resolves the install and the
  // repository root the Lead reads, not the subdirectory.
  const secondFile = join(scratch, 'followup.md');
  await writeFile(secondFile, 'Followup brief.\n', 'utf8');
  const subdirectory = join(root, 'docs');
  await mkdir(subdirectory, { recursive: true });
  const deliveredDefault = await runCli(['brief', secondFile], { cwd: subdirectory, env: { ...process.env, MAINWORKS_CONFIG_HOME: configHome } });
  assert.equal(deliveredDefault.status, 0, deliveredDefault.stderr || deliveredDefault.stdout);
  const secondResult = JSON.parse(deliveredDefault.stdout);
  assert.ok(secondResult.path.startsWith(`${masterInbox}/`));
  assert.equal(await readFile(secondResult.path, 'utf8'), 'Followup brief.\n');
  assert.deepEqual(await installTree(), installBefore, 'the default path writes nothing under the install directory');
});

test('unit:tests/brief-delivers-to-inbox.test.ts — brief --install B from repository A saves and delivers only to B, including a source file relative to A and an invocation from an A worktree', async () => {
  const scratch = await temporaryDirectory('brief-cross-install');
  const configHome = await temporaryDirectory('config', scratch);
  const home = await temporaryDirectory('home', scratch);

  // Repository A: the owner's checkout and a linked worktree of it, with the source files in both.
  const alpha = await gitRepo({
    root: await temporaryDirectory('alpha-repo', scratch),
    files: { 'README.md': 'Alpha fixture.\n', 'docs/plan.md': '# Alpha plan\nDeliver this to beta.\n', 'docs/from-worktree.md': '# From an A worktree\nExact bytes.\n' },
  });
  alpha.git('remote', 'add', 'origin', 'https://github.com/owner/alpha.git');
  const alphaWorktree = join(scratch, 'alpha-worktree');
  alpha.git('worktree', 'add', '-q', '-b', 'brief-from-worktree', alphaWorktree);

  // A's install names a control plane that must receive nothing.
  const alphaStub = await stubControlPlane(() => ({ status: 200, body: { id: 'alpha' } }));
  const alphaInstall = await newInstall(configHome, 'owner-alpha', 'owner/alpha');
  await alphaInstall.writeRecord(alphaStub.url);
  const alphaOperator = alphaInstall.principals.find(p => p.role === 'admin' && p.sessionKind === 'human')!;

  // Installation B: its own repository root, install record, tokens and real control plane.
  const beta = await gitRepo({ root: await temporaryDirectory('beta-repo', scratch), files: { 'README.md': 'Beta fixture.\n' } });
  beta.git('remote', 'add', 'origin', 'https://github.com/owner/beta.git');
  const betaId = 'owner-beta';
  const betaInstall = await newInstall(configHome, betaId, 'owner/beta');
  const betaCoordinator = betaInstall.principals.find(p => p.role === 'coordinator')!;
  const betaServerPrincipals: (Principal & { token: string })[] = betaInstall.principals.map(p => ({ id: p.id, role: p.role, ...(p.sessionKind ? { sessionKind: p.sessionKind } : {}), token: betaInstall.tokens.get(p.id)! }));
  const betaPlane = await listen(server(new Engine(engine.store, 120, 'owner/beta'), betaServerPrincipals));
  closers.push(() => betaPlane.close());
  await betaInstall.writeRecord(betaPlane.url);
  // B's checkout is recorded by its compose mount, which is where `mainworks paths --install B` finds it.
  await recordComposeRoot(betaInstall.dir, beta.root);
  await setupMaster(beta.root, {
    url: betaPlane.url, token: betaInstall.tokens.get(betaCoordinator.id)!, cliPath: cli,
    credentialDirectory: betaInstall.dir,
    run: { worktreeRoot: await temporaryDirectory('beta-worktrees', scratch) },
  });
  const betaConfig = await loadMasterConfig(beta.root);

  const betaApi = (path: string) => apiOk(betaPlane.url, betaInstall.tokens.get(betaCoordinator.id)!, path);
  const messagesBefore = (await betaApi('master/messages')).messages.length;
  const betaInbox = join(beta.root, '.mainworks', 'master-inbox');
  const alphaInbox = join(alpha.root, '.mainworks', 'master-inbox');
  // A's session carries its own plane URL and credential; --install B must still reach B.
  const env = { ...briefEnv(configHome, home), MAINWORKS_URL: alphaStub.url, MAINWORKS_TOKEN: alphaInstall.tokens.get(alphaOperator.id)! };

  // The source is relative to A's checkout; B receives its exact bytes.
  const plan = await readFile(join(alpha.root, 'docs', 'plan.md'));
  const fromCheckout = await runCli(['brief', 'docs/plan.md', '--install', betaId], { cwd: alpha.root, env });
  assert.equal(fromCheckout.status, 0, fromCheckout.stderr || fromCheckout.stdout);
  const first = JSON.parse(fromCheckout.stdout);
  assert.equal(first.install, betaId);
  assert.ok(first.path.startsWith(`${betaInbox}/`), `the brief lands in B's inbox, not A's: ${fromCheckout.stdout}`);

  // Invoked from A's linked worktree with a source relative to that worktree, B still receives it.
  const fromWorktreeBytes = await readFile(join(alphaWorktree, 'docs', 'from-worktree.md'));
  const fromWorktree = await runCli(['brief', 'docs/from-worktree.md', '--install', betaId], { cwd: alphaWorktree, env });
  assert.equal(fromWorktree.status, 0, fromWorktree.stderr || fromWorktree.stdout);
  const second = JSON.parse(fromWorktree.stdout);
  assert.ok(second.path.startsWith(`${betaInbox}/`), `the worktree invocation lands in B's inbox: ${fromWorktree.stdout}`);

  const saved = await readdir(betaInbox);
  assert.equal(saved.length, 2, 'B receives exactly the two briefs');
  const savedBytes = await Promise.all(saved.map(name => readFile(join(betaInbox, name))));
  assert.ok(savedBytes.some(bytes => bytes.equals(plan)), 'A relative source file reaches B byte for byte');
  assert.ok(savedBytes.some(bytes => bytes.equals(fromWorktreeBytes)), 'the worktree source file reaches B byte for byte');

  // Nothing — file or message — is written to A, from its checkout or its worktree.
  assert.deepEqual(await inboxFiles(alpha.root), [], 'A main checkout receives no brief file');
  assert.deepEqual(await inboxFiles(alphaWorktree), [], 'A worktree receives no brief file');
  assert.equal(alphaStub.posts.length, 0, 'A control plane receives no brief message');

  const messagesAfter = (await betaApi('master/messages')).messages;
  const delivered = messagesAfter.filter((message: any) => message.text.includes(first.path) || message.text.includes(second.path));
  assert.equal(delivered.length, 2, 'B records both delivered paths');
  assert.ok(delivered.every((message: any) => message.text.includes(betaInbox)), 'every message names B\'s inbox');
  assert.ok(!messagesAfter.some((message: any) => message.text.includes(alphaInbox)), 'no message names A\'s inbox');
  assert.ok(messagesAfter.length >= messagesBefore + 2);

  // B's own Lead reads both messages; the wake carries both delivered paths and neither A path.
  const inputs: string[] = [];
  const effects = loopEffects({ herdr: undefined,
    snapshot: async () => ({ work: [], now: new Date().toISOString() }),
    agents: () => [{ name: betaConfig.masterAgentName, pane_id: 'beta:master', agent: 'claude', agent_status: 'idle' }],
    masterMessages: async () => (await betaApi('master/messages')).messages,
    masterSession: {
      wake: async (_pane, text) => { inputs.push(text); },
      launch: async () => { throw new Error('the Lead session is live'); },
    },
  });
  const state = emptyDaemonState(betaConfig);
  for (let cycle = 0; cycle < 3; cycle++) await runCycle(betaConfig, state, effects);
  const leadText = inputs.filter(text => text.includes(first.path) || text.includes(second.path)).join('\n');
  assert.ok(leadText.includes(first.path), `B's Lead is told the first delivered path: ${JSON.stringify(inputs)}`);
  assert.ok(leadText.includes(second.path), `B's Lead is told the worktree brief's path: ${JSON.stringify(inputs)}`);
  assert.ok(!leadText.includes(alphaInbox), 'B\'s Lead is never told an A path');
});

test('unit:tests/brief-delivers-to-inbox.test.ts — an unresolved target root, an inaccessible target inbox and a refused target delivery each fail precisely without falling back to A', async () => {
  const scratch = await temporaryDirectory('brief-cross-install-failures');
  const configHome = await temporaryDirectory('config', scratch);
  const home = await temporaryDirectory('home', scratch);
  const alpha = await gitRepo({ root: await temporaryDirectory('alpha-repo', scratch), files: { 'README.md': 'Alpha.\n', 'docs/plan.md': 'Only B may receive this.\n' } });
  alpha.git('remote', 'add', 'origin', 'https://github.com/owner/alpha.git');
  const alphaStub = await stubControlPlane(() => ({ status: 200, body: { id: 'alpha' } }));
  const alphaInstall = await newInstall(configHome, 'owner-alpha', 'owner/alpha');
  await alphaInstall.writeRecord(alphaStub.url);
  const alphaOperator = alphaInstall.principals.find(p => p.role === 'admin' && p.sessionKind === 'human')!;
  const env = { ...briefEnv(configHome, home), MAINWORKS_URL: alphaStub.url, MAINWORKS_TOKEN: alphaInstall.tokens.get(alphaOperator.id)! };

  // 1. B has no recorded repository root: no loop unit, no compose mount, no checkout.
  const unusedStub = await stubControlPlane(() => ({ status: 200, body: { id: 'unused' } }));
  const missing = await newInstall(configHome, 'owner-beta-missing', 'owner/beta-missing');
  await missing.writeRecord(unusedStub.url);
  const unresolved = await runCli(['brief', 'docs/plan.md', '--install', 'owner-beta-missing'], { cwd: alpha.root, env });
  assert.notEqual(unresolved.status, 0, 'an unresolved target root is refused');
  assert.match(unresolved.stderr, /repository root for install owner-beta-missing/i, unresolved.stderr);
  assert.equal(unusedStub.posts.length, 0, 'an unresolved target receives no delivery');
  assert.deepEqual(await inboxFiles(alpha.root), [], 'the source checkout receives no file');

  // 2. B's recorded root is real, but its .mainworks path is a file, so the inbox cannot be created.
  const lockedRoot = await temporaryDirectory('beta-locked-repo', scratch);
  await gitRepo({ root: lockedRoot, files: { 'README.md': 'Beta locked.\n' } });
  const locked = await newInstall(configHome, 'owner-beta-locked', 'owner/beta-locked');
  await locked.writeRecord(unusedStub.url);
  await recordComposeRoot(locked.dir, lockedRoot);
  await writeFile(join(lockedRoot, '.mainworks'), 'not a directory\n');
  const inaccessible = await runCli(['brief', 'docs/plan.md', '--install', 'owner-beta-locked'], { cwd: alpha.root, env });
  assert.notEqual(inaccessible.status, 0, 'an inaccessible target inbox is refused');
  assert.match(inaccessible.stderr, /Cannot save the brief to the master inbox in .*beta-locked-repo/i, inaccessible.stderr);
  assert.equal(unusedStub.posts.length, 0, 'an inaccessible inbox sends no message');
  assert.deepEqual(await inboxFiles(alpha.root), [], 'the source checkout receives no file for an inaccessible target');

  // 3. B's root and inbox are writable, but B's control plane refuses the message: the failure names B.
  const refusedRoot = await temporaryDirectory('beta-refused-repo', scratch);
  await gitRepo({ root: refusedRoot, files: { 'README.md': 'Beta refused.\n' } });
  const refusing = await stubControlPlane(() => ({ status: 403, body: { error: 'The target Lead refused this brief' } }));
  const refused = await newInstall(configHome, 'owner-beta-refused', 'owner/beta-refused');
  await refused.writeRecord(refusing.url);
  await recordComposeRoot(refused.dir, refusedRoot);
  const refusedRun = await runCli(['brief', 'docs/plan.md', '--install', 'owner-beta-refused'], { cwd: alpha.root, env });
  assert.notEqual(refusedRun.status, 0, 'a refused target delivery is a failure');
  assert.match(refusedRun.stderr, /owner-beta-refused.*The target Lead refused this brief/i, refusedRun.stderr);
  assert.equal(refusing.posts.length, 1, 'the one delivery attempt goes to B');
  assert.equal((await inboxFiles(refusedRoot)).length, 1, 'only B receives the exact bytes before B refuses the message');
  assert.deepEqual(await inboxFiles(alpha.root), [], 'the source checkout still receives no file');
  assert.equal(alphaStub.posts.length, 0, 'no failure falls back to A\'s control plane');

  // 4. B's install record is unreadable (or has no URL): never fall back to A's MAINWORKS_URL.
  const noUrlRoot = await temporaryDirectory('beta-no-url-repo', scratch);
  await gitRepo({ root: noUrlRoot, files: { 'README.md': 'Beta no url.\n' } });
  const noUrl = await newInstall(configHome, 'owner-beta-no-url', 'owner/beta-no-url');
  await writeFile(join(noUrl.dir, 'install.json'), '{not-json\n');
  await recordComposeRoot(noUrl.dir, noUrlRoot);
  const noUrlRun = await runCli(['brief', 'docs/plan.md', '--install', 'owner-beta-no-url'], { cwd: alpha.root, env });
  assert.notEqual(noUrlRun.status, 0, 'an unreadable or URL-less B record is refused');
  assert.match(noUrlRun.stderr, /No control plane URL.*owner-beta-no-url/i, noUrlRun.stderr);
  assert.deepEqual(await inboxFiles(noUrlRoot), [], 'B receives no file when its control plane URL is missing');
  assert.deepEqual(await inboxFiles(alpha.root), [], 'A receives no file when B has no URL');
  assert.equal(alphaStub.posts.length, 0, 'unreadable B record never falls back to A\'s control plane');

  // 5. B has a recorded URL but no readable operator token: never fall back to A's MAINWORKS_TOKEN or MAINWORKS_TOKEN_FILE.
  const noTokenRoot = await temporaryDirectory('beta-no-token-repo', scratch);
  await gitRepo({ root: noTokenRoot, files: { 'README.md': 'Beta no token.\n' } });
  const noToken = await newInstall(configHome, 'owner-beta-no-token', 'owner/beta-no-token');
  await noToken.writeRecord(unusedStub.url);
  await recordComposeRoot(noToken.dir, noTokenRoot);
  const noTokenOperator = noToken.principals.find(p => p.role === 'admin' && p.sessionKind === 'human')!;
  await rm(tokenFile(noToken.dir, noTokenOperator.id));
  const envWithTokenFile = { ...env, MAINWORKS_TOKEN_FILE: tokenFile(alphaInstall.dir, alphaOperator.id) };
  const noTokenRun = await runCli(['brief', 'docs/plan.md', '--install', 'owner-beta-no-token'], { cwd: alpha.root, env: envWithTokenFile });
  assert.notEqual(noTokenRun.status, 0, 'a missing B operator token is refused');
  assert.match(noTokenRun.stderr, /No operator credential.*owner-beta-no-token/i, noTokenRun.stderr);
  assert.deepEqual(await inboxFiles(noTokenRoot), [], 'B receives no file when its operator token is missing');
  assert.deepEqual(await inboxFiles(alpha.root), [], 'A receives no file when B has no operator token');
  assert.equal(unusedStub.posts.length, 0, 'B\'s control plane receives no message with A\'s token');
  assert.equal(alphaStub.posts.length, 0, 'missing B token never falls back to A\'s control plane');
});
