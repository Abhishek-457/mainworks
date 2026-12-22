import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArchitectureDocument } from '../../src/architecture/extract.js';
import { knowledgeAt, type RuledEdge } from '../../src/architecture/knowledge.js';
import type { AskView, Ruling } from '../../src/architecture/rulings.js';
import { api, apiOk } from './api.js';
import { git, gitRepo } from './git-repo.js';
import { registryApplyFixture } from './registry-fixture.js';
import { until } from './until.js';

// GY-4980: the workspace fixture with one table queue the rulings proofs share. The api service
// inserts into the outbox table the worker job polls with SKIP LOCKED, which static extraction can
// only infer; later revisions add a batch producer, six further queues and a second receipts poller.
export const HOST = 'rulings-host';
export const repository = 'owner/project';
export const json = (value: object) => `${JSON.stringify(value, null, 2)}\n`;
const railway = (build: object, deploy: object) => json({ $schema: 'https://railway.com/railway.schema.json', build, deploy });
export const commit = (repo: Awaited<ReturnType<typeof gitRepo>>, files: Record<string, string>, message: string, remove: string[] = []) => {
  for (const name of remove) git(repo.root, 'rm', '-q', '--ignore-unmatch', name);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo.root, name), text);
  git(repo.root, 'add', '-A');
  git(repo.root, 'commit', '-qam', message);
  return git(repo.root, 'rev-parse', 'HEAD');
};
export const tables = ['tickets', 'receipts', 'notices', 'bills', 'letters', 'posts'];
const schema = (extra: string[]) => "import { pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';\n"
  + "export const outbox = pgTable('outbox', { id: serial('id').primaryKey(), kind: text('kind'), sentAt: timestamp('sent_at') });\n"
  + extra.map(table => `export const ${table} = pgTable('${table}', { id: serial('id').primaryKey() });`).join('\n') + (extra.length ? '\n' : '');

const apiServer = (imports: string[] = []) => [
  ...imports,
  "import { db, outbox } from '@huck/db';",
  "export const enqueue = async () => { await db.insert(outbox).values({ kind: 'job' }); };",
  '',
].join('\n');

const workerIndex = (imports: string[] = []) => [
  "import { runPollLoop } from './poll.js';",
  ...imports,
  'void runPollLoop();',
  '',
].join('\n');

/** Revision 1: the workspace fixture with the outbox table queue (api -> worker). */
export const queueWorkspace = (readme: string) => ({
  'package.json': json({ name: 'huck', private: true }),
  'README.md': readme,
  'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
  'packages/db/package.json': json({ name: '@huck/db', main: 'src/index.ts', description: 'Typed database access.', dependencies: { 'drizzle-orm': '^0.40' } }),
  'packages/db/src/index.ts': "export * from './schema.js';\nexport { db } from './client.js';\n",
  'packages/db/src/client.ts': "import { drizzle } from 'drizzle-orm/node-postgres';\nexport const db = drizzle(process.env.DATABASE_URL!);\n",
  'packages/db/src/schema.ts': schema([]),
  'apps/api/package.json': json({ name: '@huck/api', scripts: { start: 'tsx src/server.ts' }, dependencies: { '@huck/db': 'workspace:*' } }),
  'apps/api/src/server.ts': apiServer(),
  'apps/worker/package.json': json({ name: '@huck/worker', scripts: { start: 'tsx src/index.ts' }, dependencies: { '@huck/db': 'workspace:*' } }),
  'apps/worker/src/index.ts': workerIndex(),
  'apps/worker/src/poll.ts': "import { sql } from 'drizzle-orm';\nimport { db } from '@huck/db';\nexport const runPollLoop = () => db.execute(sql`SELECT id FROM outbox WHERE sent_at IS NULL ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 10`);\n",
  'railway-api.json': railway({ builder: 'RAILPACK' }, { startCommand: 'pnpm --filter @huck/api start', healthcheckPath: '/health' }),
  'railway-worker.json': railway({ builder: 'RAILPACK' }, { startCommand: 'pnpm --filter @huck/worker start', restartPolicyType: 'ON_FAILURE' }),
});

/** Revision 3: a second producer file in api inserts into outbox. */
export const batchProducer = {
  'apps/api/src/batch.ts': "import { db, outbox } from '@huck/db';\nexport const flush = async () => { await db.insert(outbox).values({ kind: 'flush' }); };\n",
  'apps/api/src/server.ts': apiServer(["import { flush } from './batch.js';\nvoid flush;"]),
};

/** Revision 4: six further table queues (api -> worker). */
export const sixQueues = {
  'packages/db/src/schema.ts': schema(tables),
  'apps/api/src/queues.ts': `import { db, ${tables.join(', ')} } from '@huck/db';\n` + tables.map(table => `export const enqueue${table} = async () => { await db.insert(${table}).values({}); };`).join('\n') + '\n',
  'apps/api/src/server.ts': apiServer(["import { flush } from './batch.js';", "import './queues.js';", 'void flush;']),
  'apps/worker/src/queues.ts': `import { sql } from 'drizzle-orm';\nimport { db } from '@huck/db';\n` + tables.map(table => `export const poll${table} = () => db.execute(sql\`SELECT id FROM ${table} ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 10\`);`).join('\n') + '\n',
  'apps/worker/src/index.ts': workerIndex(["import './queues.js';"]),
};

/** Revision 5: a second poller file for receipts changes its evidence. */
export const secondReceiptsPoller = {
  'apps/worker/src/receipts.ts': "import { sql } from 'drizzle-orm';\nimport { db } from '@huck/db';\nexport const pollReceiptsAgain = () => db.execute(sql`SELECT id FROM receipts ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 5`);\n",
  'apps/worker/src/index.ts': workerIndex(["import './queues.js';", "import './receipts.js';"]),
};

export const unparseable = { 'apps/api/src/unparseable.ts': 'export const nothing = true;\n' };
export const evasive = { 'apps/api/src/evasive.ts': 'export const maybe = true;\n' };

// A stand-in Claude investigator: reads its checkout, tries to change it, records what it saw and
// answers by the question and the tree — the outbox link is DENIED once a batch writer exists, an
// evasive file means no verdict, an unparseable file means no JSON at all, else CONFIRMED.
export const standInClaude = `#!${process.execPath}
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
let wrote = 'refused';
try { fs.writeFileSync('scribble.txt', 'x'); wrote = 'written'; } catch {}
const question = /Question: ([\\s\\S]*?)\\nEnd with one JSON object/.exec(input)?.[1] ?? '';
fs.appendFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), question, subject: input.split('\\n')[0], wrote, git: fs.existsSync('.git'), readme: fs.readFileSync('README.md', 'utf8') }) + '\\n');
if (fs.existsSync('apps/api/src/unparseable.ts')) { console.log('I looked around but have no JSON for you.'); process.exit(0); }
const table = /through the (\\w+) table/.exec(question)?.[1];
const verdict = table === 'outbox' && fs.existsSync('apps/api/src/batch.ts') ? 'DENIED' : fs.existsSync('apps/api/src/evasive.ts') ? null : 'CONFIRMED';
const summary = verdict ? verdict + ': ' + (verdict === 'DENIED' ? 'the batch writer drains a different queue.' : 'the api inserts and the worker polls the same table.') : 'The link looks plausible.';
console.log(JSON.stringify({ summary, evidence: ['apps/api/src/server.ts:2', 'apps/worker/src/poll.ts:3'] }));
`;

/** The stand-in on PATH as the registry's one claude runtime, with the account whose home holds its record. */
export async function registerStandIn(ok: (path: string, body?: unknown, token?: string) => Promise<any>, bin: string, home: string, record: string) {
  writeFileSync(join(bin, 'claude'), standInClaude, { mode: 0o755 });
  symlinkSync(process.execPath, join(bin, 'node'));
  await ok('agent-registry/apply', registryApplyFixture({
    runtimes: [{ name: 'claude', description: 'Stand-in investigator', launch: { kind: 'claude', args: [], environment: { PATH: bin, FAKE_RECORD: record }, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: 'CLAUDE_CONFIG_DIR={home} claude, then /login', loginFile: '.credentials.json', toolsFlag: '--allowedTools' } }],
    accounts: [{ name: 'claude-c', home }], roles: {}, host: HOST, reason: 'Register the stand-in investigator',
  }));
}

export const component = (doc: { components: ArchitectureDocument['components'] }, name: string) => doc.components.find(entry => entry.name === name)!;
/** The queue edge on `table` from api to worker, in a document or a view. */
export const queue = (doc: { components: ArchitectureDocument['components']; edges: RuledEdge[] }, table: string) =>
  doc.edges.find(edge => edge.kind === 'event' && edge.table === table && edge.from === component(doc, 'api').id && edge.to === component(doc, 'worker').id);
export const edge = (found: { from: string; to: string; kind: string; table?: string }) => ({ from: found.from, to: found.to, kind: found.kind, table: found.table ?? null });

/** The rulings reads and writes the proofs share, over one server. */
export function rulingsClient(url: string, tokens: { operator: string; viewer: string; coordinator: string }) {
  const ok = (path: string, body?: unknown, token = tokens.operator) => apiOk(url, token, path, { body });
  const call = (path: string, body?: unknown, token = tokens.operator) => api(url, token, path, { body });
  const asks = async () => (await ok(`investigator-asks?repository=${repository}`, undefined, tokens.viewer)).asks as AskView[];
  const rulings = async () => (await ok(`architecture/rulings?repository=${repository}`, undefined, tokens.viewer)).rulings as Ruling[];
  const investigate = (body: unknown, token = tokens.operator) => call('architecture/investigate', body, token);
  /** The loop's pass over a document: at most five asks for inferred edges without a ruling. */
  const pass = async (document: ArchitectureDocument) => {
    const result = await investigate({ repository, document }, tokens.coordinator);
    if (result.status !== 200) throw new Error(`the loop's pass: ${JSON.stringify(result.body)}`);
    return result.body as { asks: AskView[] };
  };
  /** The knowledge base of `document` as the control plane now stands: its links with the rulings and asks the reads return applied. */
  const view = async (document: ArchitectureDocument) => knowledgeAt(document, await rulings(), await asks());
  /** One pass of the host pump: take every open ask, run the investigator on the revision's tree, finish it. Returns the settled asks. */
  const runAsks = async (pump: () => Promise<unknown>) => {
    const settled = () => asks().then(list => list.filter(ask => ask.state === 'answered' || ask.state === 'failed'));
    const before = (await settled()).length;
    await pump();
    await until(async () => (await asks()).every(ask => ask.state !== 'pending' && ask.state !== 'running') && (await settled()).length >= before, 'the pump settles every open ask', 60_000);
    return settled();
  };
  return { ok, call, asks, rulings, investigate, pass, view, runAsks };
}
