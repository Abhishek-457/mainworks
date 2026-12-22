import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ChildRun } from '../src/child-runner.js';
import type { TrialE2eCase } from '../src/merge-writer/e2e-trial.js';
import { catalogHosts, shardReportMs, type HostReading } from '../src/merge-writer/remote-shards.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5062: the post-verify e2e-catalog at b4e2b079 filed "shard 1 on gy-compute@…: remote shard timed out
// after 2404729 ms" with no case named. scripts/e2e-shard.mjs started its BUDGET_MS clock only after its
// checkout, install and build, so its cases ran past the coordinator's kill of the same length and the
// shard was killed before it wrote a record. The shard now counts its budget from its own start, so it
// stops its cases inside the budget and names each one it did not finish.

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const shardScript = join(repoRoot, 'scripts', 'e2e-shard.mjs');
const tsxLoader = join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs');

const freePort = () => new Promise<number>((done, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => done(port)); });
});

test('unit:e2e-catalog-pinned — a catalog shard whose build eats its budget stops its cases inside the budget and names the unfinished case', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('e2e-catalog-shard-budget'), port = await freePort();
  await gitRepo({ root, files: {
    'package.json': JSON.stringify({ name: 'shard-budget', private: true, scripts: { build: 'node -e "setTimeout(() => {}, 6000)"' } }),
    'mainworks.json': JSON.stringify({ e2e: { serve: { command: 'node serve.mjs', url: `http://127.0.0.1:${port}/healthz`, readySeconds: 10 } } }),
    'serve.mjs': `import { createServer } from 'node:http';\ncreateServer((_req, res) => { res.writeHead(200); res.end('ok'); }).listen(${port}, '127.0.0.1');\n`,
    'e2e/cases/slow-case.json': JSON.stringify({ id: 'slow-case', title: 'Slow case', target: 'any', required: false,
      steps: [{ kind: 'command', name: 'outlasts the budget', run: 'sleep 60', timeoutSeconds: 120 }] }),
  } });
  const io = join(root, '.shard-io');
  mkdirSync(io, { recursive: true });
  const list = join(io, 'list.txt'), records = join(io, 'records.jsonl'), budgetMs = 12_000;
  writeFileSync(list, 'e2e/cases/slow-case.json\n');

  const started = Date.now();
  await promisify(execFile)(process.execPath, ['--import', tsxLoader, shardScript, list, records, String(budgetMs)], { cwd: root, env: process.env, timeout: 90_000 }).catch(() => undefined);
  const elapsed = Date.now() - started;

  assert.ok(elapsed < budgetMs + 4_000, `the shard ended ${elapsed} ms after it started; its budget was ${budgetMs} ms, so a coordinator kill at the budget would leave no record`);
  const entries = readFileSync(records, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TrialE2eCase);
  assert.equal(entries.length, 1, 'the shard writes a record for its unfinished case');
  assert.equal(entries[0]!.proof, 'e2e:slow-case');
  assert.equal(entries[0]!.failed, 1);
  assert.match(entries[0]!.failingStep ?? '', /outlasts the budget/, `the record names the step the budget stopped: ${entries[0]!.failingStep}`);
});

test('unit:e2e-catalog-pinned — catalogHosts gives a remote shard a budget, read after the host is prepared, that ends before the coordinator kills its ssh run', { timeout: 60_000 }, async () => {
  const sent: { budgetMs: number; killMs: number }[] = [];
  const reading = (name: string): HostReading => ({ name, cores: 8, busy: 0, steal: 0, celsius: 50, limit: 92, away: false });
  const run: ChildRun = async (command, args, options) => {
    if (command === 'ssh' && args.includes('-G')) return 'hostname box\nuser gy-compute\n';
    if (command === 'docker' && args[0] === 'image' && args[1] === 'inspect') return `sha256:${'a'.repeat(64)}`;
    if (command === 'git') return 'a'.repeat(40);
    // The host takes 3 s to receive the commit and warm image, as a cold host takes minutes.
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run ')) { await new Promise(done => setTimeout(done, 3_000)); return 'run trial-cat05062'; }
    const payload = command === 'sh' ? /printf '%s' '([^']+)'/.exec(args[1] ?? '') : null;
    if (payload) {
      const body = JSON.parse(payload[1]!) as { argv: string[]; nonce?: string };
      // GY-5559: the request's argv starts with the repository the trial hands the container, so the budget is read where the shard reads it: after its records file.
      sent.push({ budgetMs: Number(body.argv[body.argv.indexOf('{records}') + 1]), killMs: options?.timeoutMs ?? Infinity });
      const record = JSON.stringify({ proof: 'e2e:alpha', case: 'alpha', executed: 1, failed: 0 });
      return body.nonce ? `mainworks-verdict:${body.nonce} ${JSON.stringify({ status: 0, records: `${record}\n` })}\n` : '';
    }
    return '';
  };
  const catalog = await catalogHosts({ root: repoRoot, commit: 'a'.repeat(40), image: 'mainworks-trial:local', hosts: ['gy-compute@box'],
    deadline: Date.now() + 40 * 60_000, run, read: async () => [reading('local'), reading('gy-compute@box')] });
  try { await catalog.run('gy-compute@box', 1, ['e2e:alpha']); } finally { await catalog.close(); }
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.budgetMs <= sent[0]!.killMs - shardReportMs + 1_000, `the shard's ${sent[0]!.budgetMs} ms budget leaves under ${shardReportMs} ms before the ${sent[0]!.killMs} ms kill`);
});
