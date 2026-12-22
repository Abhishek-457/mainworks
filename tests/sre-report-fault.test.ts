import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Principal } from '../src/model.js';
import type { Store } from '../src/store.js';
import { setupMaster } from '../src/master/config.js';
import { loadMasterConfig } from '../src/master/config.js';
import { writeFile } from 'node:fs/promises';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { mainworksRepository } from '../src/release.js';
import { legacyPrefix } from '../bin/legacy-names.mjs';

// GY-5230: `mainworks sre report-fault TITLE DESCRIPTION [--reason TEXT]` files one anonymised
// fault upstream through the install's configured upstream peer using redactUpstreamFault and
// upstreamFiler, refuses any identity without the SRE role, and is documented in `mainworks guide sre`.

const exec = promisify(execFile);
const checkout = fileURLToPath(new URL('..', import.meta.url));
const launcher = join(checkout, 'bin', 'mainworks.mjs');
const token = (id: string) => `${id}-token-${'x'.repeat(32)}`;
const closers: (() => Promise<void>)[] = [];
after(async () => { for (const close of closers.reverse()) await close(); });

async function startControlPlane(label: string, repository: string, principals: (Principal & { token: string })[]) {
  const store: Store = await withDatabase(label);
  await store.init();
  const engine = new Engine(store, 120, repository);
  const { url, close } = await listen(server(engine, principals));
  closers.push(async () => { await close(); await store.close(); });
  return { url, store };
}

function cliEnv(url: string, bearer: string): NodeJS.ProcessEnv {
  // GY-5615: clear only what could override these two — a token file, under either name the CLI still reads.
  const env: NodeJS.ProcessEnv = { ...process.env, MAINWORKS_URL: url, MAINWORKS_TOKEN: bearer };
  for (const key of ['MAINWORKS_TOKEN_FILE', `${legacyPrefix}_URL`, `${legacyPrefix}_TOKEN`, `${legacyPrefix}_TOKEN_FILE`]) delete env[key];
  return env;
}

test('unit:sre-report-fault — SRE identity files one redacted fault upstream via upstream peer; non-SRE identities and missing upstream are refused; SRE guide documents it', { timeout: 180_000 }, async t => {
  // Real upstream Mainworks control plane with a reporter identity for this project.
  const upstreamAdmin: Principal = { id: 'mainworks-admin', role: 'admin' };
  const upstreamReporter: Principal = { id: 'api-backend', role: 'reporter' };
  const upstream = await startControlPlane('sre_report_fault_upstream', mainworksRepository, [
    { ...upstreamAdmin, token: token(upstreamAdmin.id) },
    { ...upstreamReporter, token: token(upstreamReporter.id) },
  ]);

  // Recording proxy in front of the real upstream control plane so we assert exact payload & count.
  const recorded: { method: string; url: string; idempotencyKey: string | undefined; body: Record<string, unknown> }[] = [];
  let failNextUpstream = false;
  const proxy = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    recorded.push({
      method: req.method ?? '',
      url: req.url ?? '',
      idempotencyKey: typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined,
      body: raw ? JSON.parse(raw) : {},
    });
    if (failNextUpstream) {
      failNextUpstream = false;
      res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'upstream unavailable' }));
      return;
    }
    const forwarded = await fetch(`${upstream.url}${req.url}`, {
      method: req.method,
      headers: {
        Authorization: String(req.headers.authorization ?? ''),
        'Content-Type': 'application/json',
        ...(req.headers['idempotency-key'] ? { 'Idempotency-Key': String(req.headers['idempotency-key']) } : {}),
      },
      body: raw || undefined,
    });
    res.writeHead(forwarded.status, { 'Content-Type': 'application/json' }).end(await forwarded.text());
  }, t);

  // Real local project control plane with SRE and non-SRE principals.
  const srePrincipal = { id: 'install-sre', role: 'sre' as Principal['role'] };
  const adminPrincipal: Principal = { id: 'install-admin', role: 'admin' };
  const coordinatorPrincipal: Principal = { id: 'install-coordinator', role: 'coordinator' };
  const workerPrincipal: Principal = { id: 'install-worker', role: 'worker' };
  const readerPrincipal: Principal = { id: 'install-reader', role: 'reader' };
  const producerPrincipal: Principal = { id: 'install-producer', role: 'producer' };
  const reporterPrincipal: Principal = { id: 'install-reporter', role: 'reporter' };

  const local = await startControlPlane('sre_report_fault_local', 'demo-team/api-backend', [
    { ...srePrincipal, token: token(srePrincipal.id) },
    { ...adminPrincipal, token: token(adminPrincipal.id) },
    { ...coordinatorPrincipal, token: token(coordinatorPrincipal.id) },
    { ...workerPrincipal, token: token(workerPrincipal.id) },
    { ...readerPrincipal, token: token(readerPrincipal.id) },
    { ...producerPrincipal, token: token(producerPrincipal.id) },
    { ...reporterPrincipal, token: token(reporterPrincipal.id) },
  ]);

  // Seed one real work item on the local plane so redactUpstreamFault also redacts its key & title.
  const seeded = await apiOk(local.url, token(adminPrincipal.id), 'work', {
    body: {
      title: 'Fix customer invoices',
      description: 'Customer invoice totals drift on retry.',
      why: 'Invoices must match line items.',
      simplest: 'Round per line before summing.',
      type: 'bug',
      priority: 2,
      criteria: [{ id: 'AC-1', text: 'Invoice totals match line items', proofs: ['e2e:create-work-item'] }],
    },
  }) as { key: string };

  // Set up a real project checkout with master.json pointing at the upstream proxy.
  const root = await temporaryDirectory('sre-report-fault-repo');
  const secretsDir = await temporaryDirectory('sre-report-fault-secrets');
  (await gitRepo({ root, files: { 'README.md': 'Project.\n' } })).git('remote', 'add', 'origin', 'https://github.com/demo-team/api-backend.git');
  await setupMaster(root, {
    url: local.url,
    token: token(coordinatorPrincipal.id),
    cliPath: launcher,
    hostId: 'billing-host',
    credentialDirectory: secretsDir,
    run: { worktreeRoot: await temporaryDirectory('sre-report-fault-worktrees') },
  });
  const upstreamTokenFile = join(secretsDir, 'upstream-mainworks.token');
  writeFileSync(upstreamTokenFile, `${token(upstreamReporter.id)}\n`, { mode: 0o600 });

  // Without upstream configured, sre report-fault refuses with one clear line and sends nothing.
  await assert.rejects(
    exec(process.execPath, [launcher, 'sre', 'report-fault', 'Title', 'Description'], { cwd: root, env: cliEnv(local.url, token(srePrincipal.id)) }),
    (error: any) => {
      assert.match(String(error.stderr ?? error.message), /upstream/i);
      return true;
    },
  );
  assert.equal(recorded.length, 0, 'no upstream request is sent when upstream is unconfigured');

  // Wire upstream and install identities into master.json.
  const masterFile = join(root, '.mainworks', 'master.json');
  const config = await loadMasterConfig(root);
  await writeFile(masterFile, JSON.stringify({
    ...config,
    operatorLogin: 'operator-alice',
    masterAgentName: 'billing-lead',
    environments: [{ name: 'billing-codex', kind: 'codex', home: '/home/billing' }],
    upstream: { url: proxy.url, credentialFile: upstreamTokenFile },
  }, null, 2), { mode: 0o600 });

  // AC-2: Every non-SRE identity is refused and sends nothing upstream.
  for (const principal of [adminPrincipal, coordinatorPrincipal, workerPrincipal, readerPrincipal, producerPrincipal, reporterPrincipal]) {
    await assert.rejects(
      exec(process.execPath, [launcher, 'sre', 'report-fault', 'Fault title', 'Fault description'], { cwd: root, env: cliEnv(local.url, token(principal.id)) }),
      (error: any) => {
        assert.match(String(error.stderr ?? error.message), /SRE/i, `${principal.role} refusal names the SRE role`);
        return true;
      },
    );
  }
  assert.equal(recorded.length, 0, 'refused non-SRE identities never contact upstream');

  // AC-1: SRE identity files one redacted fault upstream through the upstream peer.
  const rawTitle = `Loop stall on demo-team/api-backend during ${seeded.key} on billing-host`;
  const rawDescription = `Worker billing-codex failed on ${seeded.key}: Fix customer invoices at /home/billing/code/api-backend/.mainworks/worktrees/${seeded.key}-1 and /srv/worktrees/${seeded.key}-1 for operator-alice.`;
  const rawReason = `Diagnosed by billing-lead on billing-host for demo-team/api-backend (${seeded.key})`;

  const { stdout } = await exec(
    process.execPath,
    [launcher, 'sre', 'report-fault', rawTitle, rawDescription, '--reason', rawReason],
    { cwd: root, env: cliEnv(local.url, token(srePrincipal.id)) },
  );
  const output = JSON.parse(stdout);
  assert.match(output.key, /^GY-\d+$/, 'prints the filed upstream item key');
  assert.equal(recorded.length, 1, 'submits the fault exactly once');
  assert.equal(recorded[0]!.method, 'POST');
  assert.equal(recorded[0]!.url, '/api/work');
  assert.ok(recorded[0]!.idempotencyKey, 'sends an Idempotency-Key');

  const payloadText = JSON.stringify(recorded[0]!.body);
  for (const sensitive of ['demo-team', 'api-backend', seeded.key, 'Fix customer invoices', 'billing-codex', 'billing-host', 'billing-lead', 'operator-alice', '/home/billing', '/srv/worktrees']) {
    assert.ok(!payloadText.includes(sensitive), `redacted payload must not leak ${sensitive}: ${payloadText}`);
  }
  assert.match(String(recorded[0]!.body.title), /\[repository\]/);
  assert.match(String(recorded[0]!.body.title), /\[item\]/);
  assert.match(String(recorded[0]!.body.description), /\[account\]/);
  assert.match(String(recorded[0]!.body.description), /\[path\]/);
  assert.match(String(recorded[0]!.body.reason), /\[host\]/);

  // Re-running the same fault uses the same Idempotency-Key so the upstream plane holds only one item.
  const replay = await exec(
    process.execPath,
    [launcher, 'sre', 'report-fault', rawTitle, rawDescription, '--reason', rawReason],
    { cwd: root, env: cliEnv(local.url, token(srePrincipal.id)) },
  );
  assert.equal(JSON.parse(replay.stdout).key, output.key, 'replaying the same fault returns the same upstream item');
  const upstreamItems = await apiOk(upstream.url, token(upstreamAdmin.id), 'work') as { key: string; reportedBy?: string }[];
  assert.equal(upstreamItems.filter(item => item.reportedBy === 'api-backend').length, 1, 'upstream holds exactly one filed fault');

  // Upstream failure surfaces once without silent retry.
  const countBeforeFailure = recorded.length;
  failNextUpstream = true;
  await assert.rejects(
    exec(process.execPath, [launcher, 'sre', 'report-fault', 'Another fault', 'Something else broke'], { cwd: root, env: cliEnv(local.url, token(srePrincipal.id)) }),
    (error: any) => {
      assert.match(String(error.stderr ?? error.message), /503/);
      return true;
    },
  );
  assert.equal(recorded.length, countBeforeFailure + 1, 'upstream failure is attempted once');

  // AC-2: `mainworks guide sre` documents `mainworks sre report-fault`, and `mainworks guide` lists `sre`.
  const guideOut = (await exec(process.execPath, [launcher, 'guide', 'sre'], { cwd: checkout })).stdout;
  assert.match(guideOut, /mainworks sre report-fault/);
  assert.match(guideOut, /redactUpstreamFault/);
  const listOut = (await exec(process.execPath, [launcher, 'guide'], { cwd: checkout })).stdout;
  assert.match(listOut, /\bsre\b/);
});
