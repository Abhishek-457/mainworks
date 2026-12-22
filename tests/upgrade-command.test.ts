import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliChangesOf, healthVerdict, liveEffects, renderPlan, resolveTarget, runUpgrade, schemaAt, upgradePlan, type UpgradeInputs, type UpgradeStep } from '../src/cli/upgrade.js';
import { installRequestFromArgs, redeployArguments } from '../src/install/index.js';
import type { InstallRecord } from '../src/install/secrets.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-1962: `mainworks upgrade` moves CLI, server, loop and managed files to one release, in order.
const order = ['checks', 'backup', 'checkout', 'npm-ci', 'redeploy', 'restart', 'refresh', 'health'];
const releaseSource = (generations: string[]) => `export const schemaGenerations: readonly (string | null)[] = [\n  ${generations.join(', ')},\n];\n`;
type Entry = InstallRecord['principals'][number];
const principal = (id: string, role: Entry['role'], extra: Partial<Entry> = {}): Entry => ({ id: `acme-app-${id}`, role, fingerprint: 'f'.repeat(12), ...extra });
const record = { installId: 'acme-app', repository: 'acme/app', provider: 'compose', selfContained: false, baseBranch: 'main', service: 'mainworks', domain: null, deployment: null,
  reviewPolicy: 'github', noGithubApp: false, principals: [principal('operator', 'admin'), principal('master', 'coordinator'), principal('worker-1', 'worker'), principal('dashboard', 'reader')] } as unknown as InstallRecord;

function inputs(overrides: Partial<UpgradeInputs> = {}): UpgradeInputs {
  return { cliRoot: '/opt/mainworks', repoRoot: '/work/app', current: { version: '2026.10.16', revision: 'a'.repeat(40), released: true },
    target: { version: '2026.10.17', revision: 'b'.repeat(40), schema: 4 }, databaseSchema: 4, install: record, url: 'https://gy.example',
    backupFile: '/home/op/.config/mainworks/acme-app/backups/before-2026.10.17.json', cliChanges: [], ...overrides };
}

test('unit:upgrade-command-plan — the plan lists the ordered steps without acting, and refuses a target older than the database\'s schema', async () => {
  const plan = upgradePlan(inputs());
  assert.deepEqual(plan.steps.map(step => step.id), order);
  assert.match(plan.steps[2].command, /git -C "\/opt\/mainworks" checkout --detach b{40}/);
  assert.match(plan.steps[3].command, /^npm ci/);
  assert.match(plan.steps[4].command, /install --repo acme\/app --provider compose --base-branch main --server-name mainworks --review-policy agent --workers 1 --image ghcr\.io\/cryptob1\/mainworks:2026\.10\.17 --source-root \/opt\/mainworks --plan && .*install --repo acme\/app .* --source-root \/opt\/mainworks --apply$/, 'the install preview runs before the apply, both building from the checkout the upgrade checked out (GY-2168)');
  assert.match(plan.steps[5].command, /master restart$/);
  assert.match(plan.steps[6].command, /init --scan --url https:\/\/gy\.example && .*init --scan --apply --url https:\/\/gy\.example$/, 'the scan refreshes the stored proposal before it is applied');
  assert.equal(plan.rollback, 'mainworks upgrade --to 2026.10.16');
  assert.match(renderPlan(plan), /^upgrade 2026\.10\.16 -> 2026\.10\.17/);
  assert.match(upgradePlan(inputs({ current: { version: 'unreleased aaaaaaaaaaaa', revision: 'a'.repeat(40), released: false } })).rollback, /checkout --detach a{40}/, 'an unreleased previous rolls back by commit');
  assert.deepEqual(redeployArguments({ ...record, deployment: { local: false, port: 4317, image: null } }, 'img').slice(0, 4), ['--repo', 'acme/app', '--provider', 'compose']);
  assert.ok(redeployArguments({ ...record, deployment: { local: false, port: 4317, image: null } }, 'img').join(' ').includes('--port 4317'), 'the recorded port is kept');
  // The redeploy is a full apply, so it replans exactly the recorded roster and mode: extra workers and the CI producer's grants stay
  // authorized, a principal added by mainworks principal add is reconciled in by install itself, and nothing reverts to defaults.
  const fleet = redeployArguments({ ...record, reviewPolicy: 'agent', noGithubApp: true, principals: [...record.principals, principal('worker-2', 'worker'), principal('worker-3', 'worker'),
    principal('ci', 'producer', { proofs: ['e2e:checkout', 'unit:pay'] }), principal('observer', 'producer', { grants: ['delivery:observe-sha'], source: 'principal' })] }, 'img');
  // A record from before GY-2010 that chose no App redeploys with no App flag: install registers none.
  assert.deepEqual(fleet.slice(fleet.indexOf('--review-policy'), fleet.indexOf('--image')), ['--review-policy', 'agent', '--workers', '3', '--producer-proof', 'e2e:checkout', '--producer-proof', 'unit:pay']);
  assert.deepEqual((({ workers, producerProofs, reviewPolicy }) => ({ workers, producerProofs, reviewPolicy }))(installRequestFromArgs(fleet).request), { workers: 3, producerProofs: ['e2e:checkout', 'unit:pay'], reviewPolicy: 'agent' }, 'install parses the recorded choices back');
  const observed = redeployArguments({ ...record, noGithubApp: true, principals: record.principals.filter(entry => entry.role !== 'worker') }, 'img');
  assert.ok(observed.includes('--observe-only') && !observed.includes('--workers'), 'an installation with no installer worker redeploys observation-only');
  assert.equal(installRequestFromArgs(observed).request.observeOnly, true);

  assert.throws(() => upgradePlan(inputs({ target: { version: '2026.10.1', revision: 'c'.repeat(40), schema: 3 } })), /Refusing 2026\.10\.1: its schema generation 3 is older than the database's \(4\)/);
  assert.equal(plan.rollforward, null, 'a target at the database generation migrates nothing');
  const migrating = upgradePlan(inputs({ target: { version: '2026.10.18', revision: 'd'.repeat(40), schema: 5 } }));
  assert.match(migrating.rollforward ?? '', /migrates the database from generation 4 to 5 .* rerun mainworks upgrade --to 2026\.10\.18, or restore .*before-2026\.10\.17\.json with mainworks db restore/, 'a newer generation migrates forward');
  assert.match(renderPlan(migrating), /from the redeploy on: /);

  // The target and its generation come from the CLI checkout's tags and that revision's release.ts, read without moving HEAD.
  const { root: cli } = await gitRepo({ label: 'upgrade-command', files: { 'src/release.ts': 'export const schemaVersion = 3;\n' }, message: 'old' }); git(cli, 'tag', '2026.9.1');
  await writeFile(join(cli, 'src/release.ts'), releaseSource(['null', 'null', 'null', 'null', "'sha256:59c9'"])); git(cli, 'commit', '--quiet', '-am', 'new');
  git(cli, 'tag', '2026.10.17'); git(cli, 'tag', '2026.10.17.1');
  const head = git(cli, 'rev-parse', 'HEAD');
  await mkdir(join(cli, 'src/store'));
  await writeFile(join(cli, 'src/store/schema-lineage.ts'), releaseSource(['null', 'null', 'null', 'null', "'sha256:59c9'", "'sha256:abcd'"]));
  await writeFile(join(cli, 'src/release.ts'), "export { schemaVersion } from './store/schema-lineage.js';\n");
  git(cli, 'add', '.'); git(cli, 'commit', '--quiet', '-m', 'store lineage'); git(cli, 'tag', '2026.10.18');
  const movedHead = git(cli, 'rev-parse', 'HEAD');
  git(cli, 'checkout', '--quiet', '--detach', '2026.9.1');
  assert.deepEqual(resolveTarget(cli, '2026.10.18'), { version: '2026.10.18', revision: movedHead, schema: 5 });
  assert.deepEqual(resolveTarget(cli, '2026.10.17.1'), { version: '2026.10.17.1', revision: head, schema: 4 });
  const old = resolveTarget(cli, '2026.9.1');
  assert.equal(old.schema, 3);
  assert.throws(() => upgradePlan(inputs({ target: old })), /older than the database's \(4\)/);
  assert.equal(git(cli, 'rev-parse', 'HEAD'), old.revision, 'planning never moves the checkout');
  assert.throws(() => resolveTarget(cli, 'stable'), /dated release/);
  assert.equal(schemaAt('nothing here'), null);
  assert.deepEqual(cliChangesOf(cli), []);
  await writeFile(join(cli, 'src/release.ts'), 'export const schemaVersion = 9;\n'); await writeFile(join(cli, 'scratch.txt'), 'untracked');
  assert.deepEqual(cliChangesOf(cli), ['src/release.ts'], 'a tracked edit makes the checkout dirty; untracked files do not');
  assert.match(renderPlan(upgradePlan(inputs({ cliChanges: ['src/release.ts'] }))), /refused until the CLI checkout is clean: src\/release\.ts/);
});

test('unit:upgrade-command-run — steps run in order, the previous release is recorded first, npm ci follows every checkout, and a failure stops naming the step and rollback', async () => {
  const calls: string[] = [];
  const effects = (failAt?: string) => ({
    async record(entry: { previous: { version: string }; rollback: string }) { calls.push(`record ${entry.previous.version} ${entry.rollback}`); },
    async run(step: UpgradeStep) { calls.push(step.id); if (step.id === failAt) throw new Error(`${step.id} broke`); },
  });
  const plan = upgradePlan(inputs());
  assert.deepEqual(await runUpgrade(plan, effects()), { ok: true, steps: order });
  assert.deepEqual(calls, ['record 2026.10.16 mainworks upgrade --to 2026.10.16', ...order], 'the record precedes every change');
  calls.forEach((call, index) => { if (call === 'checkout') assert.equal(calls[index + 1], 'npm-ci', 'npm ci runs right after each checkout move'); });

  calls.length = 0;
  const stopped = await runUpgrade(plan, effects('redeploy'));
  assert.deepEqual(stopped, { ok: false, steps: ['checks', 'backup', 'checkout', 'npm-ci'], failed: 'redeploy', error: 'redeploy broke', rollback: 'mainworks upgrade --to 2026.10.16' });
  assert.deepEqual(calls.slice(1), ['checks', 'backup', 'checkout', 'npm-ci', 'redeploy'], 'nothing runs after the failing step');

  // Once a migrating redeploy has run, the previous release refuses the database, so the failure names the roll forward instead.
  const migrating = upgradePlan(inputs({ target: { version: '2026.10.18', revision: 'd'.repeat(40), schema: 5 } }));
  const early = await runUpgrade(migrating, effects('backup'));
  assert.equal(!early.ok && early.rollback, 'mainworks upgrade --to 2026.10.16', 'before the redeploy nothing migrated');
  for (const failAt of ['redeploy', 'health']) {
    const late = await runUpgrade(migrating, effects(failAt));
    assert.equal(!late.ok && late.rollback, migrating.rollforward, `${failAt} fails after the migration`);
  }

  // The health step passes only on a successful, healthy answer at the target version.
  const answer = (status: number, body: object) => ({ ok: status < 300, status, json: async () => body });
  await healthVerdict(answer(200, { ok: true, healthy: true, version: '2026.10.17' }), '2026.10.17');
  await assert.rejects(healthVerdict(answer(200, { ok: false, healthy: false, version: '2026.10.17', causes: ['database refuses writes'] }), '2026.10.17'), /unhealthy: database refuses writes/);
  await assert.rejects(healthVerdict(answer(503, { ok: false, healthy: false, version: '2026.10.17' }), '2026.10.17'), /HTTP 503/);
  await assert.rejects(healthVerdict(answer(200, { ok: true, healthy: true, version: '2026.10.16' }), '2026.10.17'), /reports 2026\.10\.16, not 2026\.10\.17/);
  // Through the real health effect, an unhealthy answer stops runUpgrade at health rather than escaping it.
  const healthOnly = { ...plan, steps: plan.steps.filter(step => step.id === 'health') };
  const recordFile = join(await temporaryDirectory('upgrade-health-'), 'upgrade.json');
  const live = (status: number, body: object) => runUpgrade(healthOnly, liveEffects(inputs(), recordFile, async () => answer(status, body)));
  assert.deepEqual(await live(200, { ok: true, healthy: true, version: '2026.10.17' }), { ok: true, steps: ['health'] });
  for (const [status, body, error] of [[503, { ok: false, healthy: false, version: '2026.10.17' }, /HTTP 503/], [200, { ok: false, healthy: false, version: '2026.10.17' }, /unhealthy/], [200, { ok: true, healthy: true, version: '2026.10.16' }, /not 2026\.10\.17/]] as const) {
    const result = await live(status, body);
    assert.equal(result.ok, false, `HTTP ${status} ${JSON.stringify(body)} stops the upgrade`);
    assert.ok(!result.ok && result.failed === 'health' && error.test(result.error) && result.rollback === 'mainworks upgrade --to 2026.10.16');
  }

  calls.length = 0;
  await assert.rejects(runUpgrade(upgradePlan(inputs({ cliChanges: ['src/store.ts'] })), effects()), /CLI checkout has modified tracked files \(src\/store\.ts\).*Nothing was changed/);
  assert.deepEqual(calls, [], 'a dirty CLI checkout changes nothing, not even the record');
  await assert.rejects(runUpgrade(upgradePlan(inputs({ databaseSchema: null })), effects()), /schema generation could not be read/);
  assert.deepEqual(calls, [], 'an unreadable database generation changes nothing, not even the record');
});
