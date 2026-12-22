import { legacyPrefix } from "../bin/legacy-names.mjs";
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, writeFile, access } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { checkoutRepositoryPolicy, parseRepositoryPolicyText } from '../src/model-boundary/repository-policy.js';
import { commandApplication, serveHead } from '../src/merge-writer/serve-head.js';
import { serveReviewHead } from '../src/review-serve.js';
import { trialEnvironment } from '../src/merge-writer/trial-environment.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { serveStarter } from '../src/reviewer.js';
import { freePort } from '../src/serve-app.js';
import { listen } from './helpers/http-server.js';

// Exercise both local launch paths with the repository's real control plane command.
test('integration:e2e-serve-free-port — concurrent e2e and product-review serves get distinct free ports and clean up independently', { timeout: 300_000 }, async t => {
  const checkout = process.cwd(), root = await temporaryDirectory('e2e-serve-free-port');
  const declared = checkoutRepositoryPolicy(checkout).e2e.serve!;
  const serve = { ...declared, command: `test '{port}' = "$MAINWORKS_E2E_SERVE_PORT" && ${declared.command}` };
  const occupied = await listen((_request, response) => response.end('another application'), t);
  const env = { ...trialEnvironment(process.env), MAINWORKS_E2E_SERVE_PORT: String(occupied.port), PORT: String(occupied.port), [legacyPrefix + "_SERVE_PORT"]: String(occupied.port), MAINWORKS_E2E_TOKEN: 'free-port-proof-token-at-least-32-characters' };
  const trial = serveHead(checkout, commandApplication(serve), { sha: 'a'.repeat(40), env, scratch: root, budgetMs: 240_000 });
  const launches = await Promise.allSettled([
    trial.ready.then(url => ({ url, close: () => trial.close() })),
    serveReviewHead({ root, id: 'free-port-review', worktree: checkout, serve, env, containment: 'setsid' }),
  ]);
  const running = launches.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  try {
    assert.deepEqual(launches.filter(result => result.status === 'rejected'), [], 'both real commands become ready concurrently');
    assert.deepEqual(parseRepositoryPolicyText(JSON.stringify({ e2e: { serve } })).e2e.serve, serve, 'the policy accepts the placeholder configuration');
    assert.equal(running.length, 2);
    assert.notEqual(running[0].url, running[1].url);
    for (const run of running) {
      assert.notEqual(new URL(run.url).port, String(occupied.port), 'an inherited occupied port is replaced');
      const health = await fetch(`${run.url}/healthz?ready&strict`);
      assert.equal(health.status, 200);
      const scenarios = await fetch(`${run.url}/api/scenarios`, { headers: { authorization: `Bearer ${env.MAINWORKS_E2E_TOKEN}` } });
      assert.equal(scenarios.status, 200, 'the responding app belongs to this launch');
      const seed = join(checkout, '.mainworks', `e2e-serve-${new URL(run.url).port}.json`);
      assert.ok(JSON.parse(await readFile(seed, 'utf8')).databaseUrl);
    }
    await running[0].close();
    await assert.rejects(access(join(checkout, '.mainworks', `e2e-serve-${new URL(running[0].url).port}.json`)));
    assert.equal((await fetch(`${running[1].url}/healthz?ready`)).status, 200, 'stopping one leaves the other ready');
    assert.equal(await fetch(occupied.url).then(response => response.text()), 'another application');
  } finally { await Promise.all(running.map(run => run.close())); }
  const failed = serveHead(checkout, commandApplication({ ...serve, command: 'echo deliberate-serve-failure >&2; exit 7' }), { sha: 'a'.repeat(40), env, scratch: root, budgetMs: 10_000 });
  await assert.rejects(failed.ready, /deliberate-serve-failure/);
  await failed.close();
});

// GY-5141: a port chosen for a serve is no one's until the command binds it, and a busy host hands it
// to the next listen(0) first. Each local launcher then starts the command again on a fresh port. The
// command's first run gives its port up to a holder outside its process group, which no cleanup of the
// command's own can reach; every later run serves.
test('unit:e2e-smoke-pinned — a serve whose port another process took before it could bind it starts again on a fresh port', { timeout: 120_000 }, async t => {
  const checkout = process.cwd(), root = await temporaryDirectory('e2e-serve-port-taken');
  const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
  const holder = join(root, 'holder.mjs'), script = join(root, 'take-once.mjs'), markers = [join(root, 'trial.taken'), join(root, 'review.taken')];
  const taken = (port: string) => new Promise<boolean>(done => { const probe = connect(Number(port), '127.0.0.1'); probe.once('connect', () => { probe.destroy(); done(true); }); probe.once('error', () => done(false)); });
  await writeFile(holder, "import { createServer } from 'node:net';\ncreateServer().listen(Number(process.argv[2]), '127.0.0.1');\nsetTimeout(() => process.exit(0), 60_000);\n");
  await writeFile(script, [
    "import { createServer } from 'node:http';", "import { spawn } from 'node:child_process';", "import { existsSync, writeFileSync } from 'node:fs';", "import { connect } from 'node:net';",
    "const [port, marker, holder] = process.argv.slice(2), taken = () => new Promise(done => { const probe = connect(Number(port), '127.0.0.1'); probe.once('connect', () => { probe.destroy(); done(true); }); probe.once('error', () => done(false)); });",
    "if (existsSync(marker)) createServer((_request, response) => response.end('served on a fresh port')).listen(Number(port), '127.0.0.1');",
    "else {",
    "  writeFileSync(marker, ''); writeFileSync(`${marker}.port`, port);",
    "  writeFileSync(`${marker}.pid`, String(spawn(process.execPath, [holder, port], { detached: true, stdio: 'ignore' }).pid));",
    "  for (const end = Date.now() + 10_000; !await taken();) { if (Date.now() > end) process.exit(2); await new Promise(done => setTimeout(done, 20)); }",
    "  console.error(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`); process.exit(1);",
    "}",
  ].join('\n'));
  const serve = (marker: string) => ({ command: `${quoted(process.execPath)} ${quoted(script)} "$MAINWORKS_E2E_SERVE_PORT" ${quoted(marker)} ${quoted(holder)}`, url: 'http://127.0.0.1:{port}/', readySeconds: 30 });
  const env = { PATH: process.env.PATH ?? '' };
  const trial = serveHead(checkout, commandApplication(serve(markers[0])), { sha: 'a'.repeat(40), env, scratch: root, budgetMs: 60_000 });
  t.after(async () => {
    for (const marker of markers) await readFile(`${marker}.pid`, 'utf8').then(pid => process.kill(Number(pid), 'SIGKILL')).catch(() => {});
    await trial.close();
  });
  const [served, reviewed] = await Promise.all([
    trial.ready.then(url => ({ trial: url, close: () => trial.close() })),
    serveReviewHead({ root, id: 'port-taken-review', worktree: checkout, serve: serve(markers[1]), env, containment: 'setsid' }),
  ]);
  t.after(() => reviewed.close());
  for (const [marker, url] of [[markers[0], served.trial], [markers[1], reviewed.url]] as const) {
    const lost = await readFile(`${marker}.port`, 'utf8');
    assert.notEqual(new URL(url).port, lost, 'the serve answers on a port other than the one taken from it');
    assert.equal(await fetch(url).then(response => response.text()), 'served on a fresh port');
    assert.ok(await taken(lost), 'the process that took the first port keeps it');
  }
});

// GY-4890: this repository's own serve takes a free port per launch, so an orphan on 4391 blocks nothing.
test('integration:e2e-serve-free-port — mainworks.json e2e.serve names its port only with the {port} placeholder', async () => {
  const { e2e: { serve } } = JSON.parse(await readFile(join(process.cwd(), 'mainworks.json'), 'utf8'));
  assert.equal(new URL(serve.url.replaceAll('{port}', '1')).port, '1', 'the URL port is the placeholder');
  assert.doesNotMatch(`${serve.url} ${serve.command}`.replaceAll('{port}', ''), /:\d+|\b\d{4,5}\b/, 'no fixed port number remains');
});

// The remote review launcher executes this same shell prefix on the selected host.
test('integration:e2e-serve-free-port — remote review substitutes the command and fixed configurations stay unchanged', async () => {
  const port = String(await freePort()), url = `http://127.0.0.1:${port}`;
  const serve = { command: `node -e "require('http').createServer((q,r)=>r.end(process.env.MAINWORKS_E2E_SERVE_PORT)).listen({port}, '127.0.0.1')" & wait`, url: 'http://127.0.0.1:{port}', readySeconds: 10 };
  const attempts = [
    { config: serve, status: 0 },
    { config: { ...serve, url, command: serve.command.replaceAll('{port}', port) }, status: 0 },
    { config: serve, status: 7 },
    { config: { ...serve, command: serve.command.replace('r.end(', 'r.writeHead(503).end('), readySeconds: 1 }, status: 1 },
  ];
  for (const { config, status } of attempts) {
    const [command, ...prefix] = serveStarter(config, url, port, null);
    const run = promisify(execFile)(command, [...prefix, process.execPath, '-e',
      `fetch('${url}').then(r=>r.text()).then(body=>{if(body!=='${port}')process.exit(99);process.exit(${status === 1 ? 99 : status})})`], { timeout: 15_000 });
    if (status) await assert.rejects(run, { code: status });
    else await run;
    await assert.rejects(fetch(url));
  }
});
