import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { extractArchitecture, type ArchitectureDocument } from '../src/architecture/extract.js';
import { knowledgeAt, knowledgeDigest } from '../src/architecture/knowledge.js';
import type { Principal } from '../src/model.js';

// GY-5113: an ask starts with the repository digest — the one `mainworks map` prints — on the road
// that runs the investigator in the caller's own process and on the road that hands it to a host
// coordinator; with no knowledge base stored, the request is what it was.

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const repository = 'owner/project';
const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const master: Principal = { id: 'master', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: [repository], workItems: ['*'] } } as Principal;
const worker: Principal = { id: 'worker', role: 'worker' };
const coordinator: Principal = { id: 'coordinator', role: 'coordinator' };
const tokens = { operator: 'operator-' + 'o'.repeat(32), master: 'master-' + 'm'.repeat(32), worker: 'worker-' + 'w'.repeat(32), coordinator: 'coordinator-' + 'c'.repeat(32) };
const question = 'Where is the work scheduled?';

// A stand-in investigator runtime: it records the request it was given and answers with one JSON object.
const standIn = `#!/usr/bin/env node
import('node:fs').then(fs => {
  fs.writeFileSync(process.env.FAKE_RECORD, fs.readFileSync(0, 'utf8'));
  console.log('Here is what I found.\\n' + JSON.stringify({ summary: 'The readme names the fixture.', evidence: ['README.md:1'] }));
});
`;

let url = '';
useTestStore('ask-knowledge-digest', { repository, credentials: [operator, master, worker, coordinator].map(principal => ({ ...principal, token: tokens[principal.id as keyof typeof tokens] })) }, ctx => { ({ url } = ctx); });

test('integration:ask-knowledge-digest — an ask starts with the digest mainworks map prints, locally and on a host coordinator; with no knowledge base stored it starts as before', async () => {
  const { root: repo, git } = await gitRepo({ label: 'ask-knowledge-digest-repo', files: {
    'README.md': 'Fixture.\n',
    'src/alpha/core.ts': '/** Schedules the work. */\nexport function schedule(): number { return 1; }\n',
    'src/beta/api.ts': "/** Serves the HTTP API. */\nimport { schedule } from '../alpha/core.js';\nexport const handler = () => schedule();\n",
  } });
  const document: ArchitectureDocument = await extractArchitecture({ repo, revision: 'main' });
  const digest = knowledgeDigest(knowledgeAt(document, [], []));
  assert.deepEqual(digest.split('\n'), ['src/alpha: Schedules the work.', 'src/beta: Serves the HTTP API.'], 'the fixture digest names each component once');

  const item = await apiOk(url, tokens.operator, 'work', { body: { title: 'Ask with the digest', type: 'chore', priority: 3, why: 'w', simplest: 's', criteria: [{ id: 'AC-1', text: 'Asked', proofs: ['e2e:create-work-item'] }] } });
  await apiOk(url, tokens.operator, `work/${item.id}/ready`, { body: { reason: 'Ready' } });
  const claimed = await apiOk(url, tokens.worker, `work/${item.id}/claim`, { body: {} });
  git('checkout', '-qb', `mainworks/${item.key.toLowerCase()}-${claimed.epoch}`); git('checkout', '-q', 'main');
  await apiOk(url, tokens.worker, `work/${item.id}/workspace`, { body: { epoch: claimed.epoch, host: 'test-host', path: '/tmp/ask-knowledge-digest-worktree', branch: `mainworks/${item.key.toLowerCase()}-${claimed.epoch}` } });

  const bin = await temporaryDirectory('ask-knowledge-digest-bin'), scratch = await temporaryDirectory('ask-knowledge-digest-tmp');
  writeFileSync(join(bin, 'claude'), standIn, { mode: 0o755 });
  symlinkSync(process.execPath, join(bin, 'node'));
  const record = join(bin, 'record.txt');
  // Whether a host coordinator polls this server for asks: once one does, every ask is its job.
  let coordinating = false;
  /** The real `mainworks ask` as the Builder runs it; a polling coordinator takes the job and answers it with `note`. */
  const ask = async (note: { summary: string; evidence: string[] }) => {
    let job: any = null;
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: [bin, '/usr/bin', '/bin'].join(':'), TMPDIR: scratch, NODE_COMPILE_CACHE: join(bin, 'compile-cache'), FAKE_RECORD: record,
      MAINWORKS_URL: url, MAINWORKS_TOKEN: tokens.worker, MAINWORKS_HOST_ID: 'test-host' };
    const kept = ['MAINWORKS_URL', 'MAINWORKS_TOKEN', 'MAINWORKS_HOST_ID'];
    for (const key of Object.keys(env)) if (/^MAINWORKS_(URL|TOKEN|TOKEN_FILE|HOST_ID|REQUEST_ID|.*CLI_MARK|REPOSITORY_ROOT|ASK_.*)$/.test(key) && !kept.includes(key)) delete env[key];
    const taking = (async () => {
      for (let waits = 0; coordinating && !job && waits < 400; waits++) {
        job = (await apiOk(url, tokens.coordinator, 'investigator-asks/take', { body: { host: 'test-host' } }))[0] ?? null;
        if (!job) await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (job) await apiOk(url, tokens.coordinator, 'investigator-asks/finish', { body: { id: job.id, note } });
      return job;
    })();
    const [answer, taken] = await Promise.all([exec(process.execPath, [cli, 'ask', item.key, ...question.split(' ')], { cwd: repo, env, maxBuffer: 10 * 1024 * 1024 }), taking]);
    return { reply: JSON.parse(answer.stdout), job: taken, request: readFileSync(record, 'utf8') };
  };

  // No knowledge base stored: the investigator's request is what it was.
  let { reply, job, request } = await ask({ summary: 'unused', evidence: ['README.md:1'] });
  assert.equal(job, null, 'with no host coordinator polling, the Builder runs the investigator itself');
  assert.equal(reply.summary, 'The readme names the fixture.', 'the local investigator\'s answer is noted on the item');
  assert.ok(request.startsWith('You are a read-only investigator on a copy of '), `no knowledge base, no prefix:\n${request}`);

  // The loop stores the graph: the request starts with the digest `mainworks map` prints — the card's, the one read the Builder's own `map` reads.
  await apiOk(url, tokens.master, 'architecture/graphs', { body: { repository, revision: git('rev-parse', 'HEAD'), document } });
  const card = await apiOk(url, tokens.worker, 'architecture/card');
  assert.equal(card.digest, digest, 'the card answers the digest of the stored graph');
  ({ job, request } = await ask({ summary: 'unused', evidence: ['README.md:1'] }));
  assert.equal(job, null, 'still no coordinator polling: the Builder runs the investigator itself');
  assert.ok(request.startsWith(`Repository map:\n${digest}\n\nYou are a read-only investigator on a copy of `), `the local investigator's request starts with the digest:\n${request}`);
  assert.ok(request.includes(`Question: ${question}`), 'the question follows the digest');

  // A polling host coordinator is handed the same digest on the job, with the question alone as before.
  coordinating = true;
  const delegated = await ask({ summary: 'src/alpha schedules it.', evidence: ['src/alpha/core.ts:2'] });
  assert.equal(delegated.reply.summary, 'src/alpha schedules it.', 'the coordinator\'s answer, not a local run, is noted on the item');
  assert.equal(delegated.job.question, question);
  assert.equal(delegated.job.knowledgeDigest, digest, 'the job the coordinator runs carries the digest');
});
