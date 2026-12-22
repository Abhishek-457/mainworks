import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyInstall, buildPlan, coreEnv, installRequestFromArgs, prepareInstall, redeployArguments } from '../src/install/index.js';
import { databaseBoundFromHeadroom, databaseBoundMaxBytes } from '../src/install/adapters.js';
import { installDirectory, readInstallRecord } from '../src/install/secrets.js';
import { planeVerdict } from '../src/server/plane-health.js';
import { harness } from './install-harness.js';

// GY-3646: the daily control-plane upgrade failed at restart because the deploy watch's
// `install ... --plan` of an existing install ran the GitHub CLI preflight, and the watch's
// service environment had no working gh login ("gh is missing or not authenticated"). The
// restart of an install whose deploy key is registered needs nothing from gh.

const GH_FAILING = { match: 'gh ', result: { stdout: '', stderr: 'gh: not logged in', code: 1 } };

test('unit:control-plane-upgrade-pinned — the deploy watch\'s restart plan of an existing install passes preflight and runs no gh when gh is signed out', async () => {
  const initial = await harness({ provider: 'compose', serverUrl: 'http://127.0.0.1:4310' });
  try {
    const { request } = installRequestFromArgs(['--provider', 'compose', '--repo', 'owner/project', '--apply']);
    const session = await prepareInstall(initial.root, request, initial.deps, 'apply');
    await applyInstall(session, await buildPlan(session));
    const record = await readInstallRecord(installDirectory('owner-project', initial.configHome));
    assert.ok(record, 'the first install wrote its record');

    const restart = await harness({
      provider: 'compose', serverUrl: 'http://127.0.0.1:4310',
      root: initial.root, configHome: initial.configHome, installed: true,
      extraResponses: [GH_FAILING],
    });
    // The exact argv the watch's restart port runs first (src/cli/upgrade.ts watchPorts).
    const args = redeployArguments(record, 'mainworks-local:abcdef123456');
    const planned = await prepareInstall(restart.root, installRequestFromArgs([...args.slice(0, -1), '--plan']).request, restart.deps, 'plan');
    const plan = await buildPlan(planned);
    assert.deepEqual(plan.preflight.filter(item => !item.ok), [], 'the restart plan passes preflight without a gh login');
    assert.deepEqual(restart.allCommandLines().filter(line => line.startsWith('gh ')), [], 'the restart never asks gh');
  } finally { await initial.cleanup(); }
});

// GY-5155: redeploying an existing install sized MAINWORKS_DATABASE_MAX_BYTES from only the
// volume's remaining free space (half of 18 GB = 9 GB), ignoring the 10.5 GB the database already
// occupied on that volume. The restarted server immediately answered /healthz unhealthy and stuck
// every control-plane upgrade (and rollback) at restart.
test('unit:control-plane-upgrade-pinned — redeploying an existing install sizes the database bound above its current size using remaining headroom, and still fails when the volume is full', async () => {
  const usedBytes = 10_525_603_507;
  const dfFree18Gb = `/dev/mapper/root 998244352 980244352 18000000 99% /var/lib/docker\n`;
  const initial = await harness({ provider: 'compose', serverUrl: 'http://127.0.0.1:4310' });
  try {
    const { request } = installRequestFromArgs(['--provider', 'compose', '--repo', 'owner/project', '--apply']);
    const session = await prepareInstall(initial.root, request, initial.deps, 'apply');
    await applyInstall(session, await buildPlan(session));
    const record = await readInstallRecord(installDirectory('owner-project', initial.configHome));
    assert.ok(record, 'the first install wrote its record');

    // Simulate the live server before and after redeploy: /healthz evaluates planeVerdict against
    // whatever MAINWORKS_DATABASE_MAX_BYTES is written to server.env (starting at the broken 9 GB).
    let activeBound = 9_000_000_000;
    const restart = await harness({
      provider: 'compose', serverUrl: 'http://127.0.0.1:4310',
      root: initial.root, configHome: initial.configHome, installed: true,
      extraResponses: [
        { match: 'docker info --format', result: '/var/lib/docker' },
        { match: 'df -Pk', result: dfFree18Gb },
      ],
    });
    const baseFetch = restart.deps.fetch!;
    const liveFetch = (async (input: any, init: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/healthz')) {
        const envText = restart.transport.files.get(`${installDirectory('owner-project', initial.configHome)}/compose/server.env`)?.content;
        const match = envText?.match(/^MAINWORKS_DATABASE_MAX_BYTES=(\d+)$/m);
        if (match) activeBound = Number(match[1]);
        const reading = { used: usedBytes, bound: activeBound, advisory: false };
        const verdict = planeVerdict(null, { database: reading });
        return new Response(JSON.stringify({ ok: verdict.healthy, healthy: verdict.healthy, causes: verdict.causes, resources: { database: reading } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    const args = redeployArguments(record, 'mainworks-local:abcdef123456');
    const applySession = await prepareInstall(restart.root, installRequestFromArgs(args).request, { ...restart.deps, fetch: liveFetch }, 'apply');
    const written = Object.fromEntries(coreEnv(applySession).map(entry => [entry.name, entry.value]));
    assert.equal(written.MAINWORKS_DATABASE_MAX_BYTES, '19000000000', 'the bound keeps the database\'s 10.5 GB plus half of the 18 GB still free on /var/lib/docker');
    assert.match(written.MAINWORKS_DATABASE_MAX_BYTES_REASON ?? '', /10 GB used plus half of the 18 GB free on \/var\/lib\/docker at install/);

    const summary = await applyInstall(applySession, await buildPlan(applySession));
    assert.equal(summary.health, true, 'the restarted control plane becomes healthy with the re-sized bound');

    // Inverse: a genuinely full volume (< 1 GB free) still yields a bound at or below usedBytes so health fails.
    const fullDisk = databaseBoundFromHeadroom({ path: '/var/lib/docker', freeBytes: 500_000_000 }, usedBytes);
    assert.ok(fullDisk && fullDisk.bytes <= usedBytes, 'a full volume keeps the bound at or below used bytes');
    assert.equal(planeVerdict(null, { database: { used: usedBytes, bound: fullDisk!.bytes, advisory: false } }).healthy, false, 'a full volume still reports unhealthy');

    // Cap: used + half of free still never exceeds databaseBoundMaxBytes.
    const capped = databaseBoundFromHeadroom({ path: '/var/lib/docker', freeBytes: 300e9 }, usedBytes);
    assert.equal(capped?.bytes, databaseBoundMaxBytes, 'the bound still respects the stated maximum');
  } finally { await initial.cleanup(); }
});
