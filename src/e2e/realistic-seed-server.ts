// GY-5264 seed's Postgres side (split from src/e2e/realistic-seed.ts, which generates the seed): the
// seeded template cluster built once beside the migrated one (src/e2e/warm-postgres.ts) and restored
// with `CREATE DATABASE … TEMPLATE`, and the real control plane serving the dashboard over a copy.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, chmod, cp, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Engine } from '../engine.js';
import { server } from '../server/index.js';
import { coordinationViewHeader } from '../server/work-view.js';
import { encodeLoopHosts, encodeLoopLastReview, loopHostsHeader, loopLastReviewHeader, loopPresenceHeader, type LoopHost } from '../model/loop-presence.js';
import { reserveTestPorts } from '../cli/test-isolation.js';
import { tempOwnerMarker, writeTempOwner } from '../tmp-reclaim.js';
import { postgresBinaries, startCluster, type LocalPaths } from '../install/local-runtime.js';
import { Store } from '../store.js';
import { templateCluster, templateDatabase, warmPassword, warmUser } from './warm-postgres.js';

/** The seeded database each seeded cluster holds, for `CREATE DATABASE … TEMPLATE`. */
const seedDatabase = 'mainworks_realistic_seed';

/** What a seeded cluster is built from: the seed's sources, which key its template, and how it fills a migrated database at a URL. */
export interface SeedTemplate { source: string; fill(url: string): Promise<void> }

const hour = 3_600_000, day = 24 * hour;
const iso = (at: number) => new Date(at).toISOString();

/** This file is a source of the seed too: a change to it is a new template. */
const serverSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');
/** The template is rebuilt every six hours, so its latest week stays the latest: a screenshot the day after shows the same pace. */
const bucket = Math.floor(Date.now() / (6 * 3_600_000));
const seedDigest = (seed: SeedTemplate) => createHash('sha256').update(`${seed.source}\n${serverSource}\n${bucket}`).digest('hex').slice(0, 12);

/** How long a seed template an earlier bucket built outlives its bucket, as the migrated template's do (src/e2e/warm-postgres.ts). */
const staleMs = 3_600_000;
/** The seed templates an earlier bucket built, an hour old and no longer the one in use. */
async function removeStaleSeedTemplates(template: string, current: string) {
  for (const name of await readdir(dirname(template))) {
    const other = join(dirname(template), name);
    if (!name.startsWith(`${basename(template)}-seed-`) || name.includes('.') || other === current) continue;
    if (Date.now() - (await stat(other).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs > staleMs) await rm(other, { recursive: true, force: true });
  }
}

/** The seeded template cluster beside the migrated one: built on first use with Postgres on `port`, which the caller holds. */
async function seedCluster(port: number, seed: SeedTemplate): Promise<string> {
  const template = await templateCluster(port);
  const directory = `${template}-seed-${seedDigest(seed)}`;
  if (!existsSync(join(directory, 'PG_VERSION'))) {
    const staging = await mkdtemp(`${directory}.`);
    try {
      await cp(template, staging, { recursive: true });
      const cluster = await startCluster({ data: staging } as LocalPaths, port, await postgresBinaries());
      try {
        const admin = new pg.Client({ host: '127.0.0.1', port, user: warmUser, password: warmPassword, database: 'postgres' });
        await admin.connect();
        try { await admin.query(`CREATE DATABASE ${seedDatabase} TEMPLATE ${templateDatabase}`); } finally { await admin.end(); }
        await seed.fill(`postgres://${warmUser}:${warmPassword}@127.0.0.1:${port}/${seedDatabase}`);
      } finally { await cluster.stop(); }
      await rename(staging, directory).catch(error => { if (!existsSync(join(directory, 'PG_VERSION'))) throw error; });
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  await removeStaleSeedTemplates(template, directory);
  return directory;
}

/**
 * A disposable cluster holding the seed: `restore(name)` copies it into a new database `name` and
 * answers its URL; `stop` stops the cluster and removes it. A killed process leaves its directory
 * marked with its owner, so the suite's sweep (tests/helpers/run-tests.ts) removes it once that is gone.
 */
export async function startSeededPostgres(seed: SeedTemplate) {
  const reservation = await reserveTestPorts();
  const port = reservation.base;
  // Named as the suite's own temporary directories are (tests/helpers/temp-dirs.ts), so its sweep knows it.
  const label = 'seed';
  const parent = await mkdtemp(join(tmpdir(), `mainworks-${label}-`));
  await writeTempOwner(parent);
  const data = join(parent, 'data');
  const remove = async () => { await rm(parent, { recursive: true, force: true }); await rm(tempOwnerMarker(parent), { force: true }); reservation.release(); };
  try {
    await cp(await seedCluster(port, seed), data, { recursive: true });
    await chmod(data, 0o700);
    await appendFile(join(data, 'postgresql.auto.conf'), 'max_connections = 500\n');
    const cluster = await startCluster({ data } as LocalPaths, port, await postgresBinaries());
    const url = (database: string) => `postgres://${warmUser}:${warmPassword}@127.0.0.1:${port}/${database}`;
    return {
      /** The cluster's URL for `database`: the seed, or the migrated empty `mainworks_template` beside it. */
      url,
      /** A copy of the seed as a new database `name`, and its URL: a file copy, in well under a second. */
      async restore(name: string) {
        const admin = new pg.Client({ connectionString: url('postgres') });
        await admin.connect();
        try { await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)} TEMPLATE ${seedDatabase} STRATEGY FILE_COPY`); } finally { await admin.end(); }
        return url(name);
      },
      stop: async () => { try { await cluster.stop(); } finally { await remove(); } },
    };
  } catch (error) { await remove(); throw error; }
}

/** The build machines the seeded plane's loop reports, as a real loop's poll does: this one, a second one at work and one away. */
const seedHosts: LoopHost[] = [{ host: hostname(), local: true, away: false, cores: 12, celsius: 46, steal: 0.3, runs: 2 }, { host: 'build-2', away: false, cores: 16, celsius: 58, steal: 1.1, runs: 3 }, { host: 'build-3', away: true, reason: 'ssh: connect to host build-3 port 22: No route to host', since: iso(Date.now() - 3 * hour), cores: 16, celsius: null, steal: null, runs: null }];

/**
 * The real control plane serving the built dashboard in `dist` over the seeded database at `url`, on a
 * loopback port: what a reviewer's screenshots of a dashboard change are taken from. `token` is its
 * loop identity's. `dist` is a directory named dist; the process moves into its parent, where the
 * server serves it from.
 */
export async function serveSeeded(url: string, dist: string) {
  const store = new Store(url);
  await store.init();
  const engine = new Engine(store, 365 * day / 1000, 'shopfloor/storefront-platform');
  engine.gitRunner = null;
  const token = randomUUID(), ownerToken = randomUUID();
  const http = server(engine, [
    { id: 'seed-loop', role: 'coordinator', sessionKind: 'ai', token },
    { id: 'seed-owner', role: 'admin', sessionKind: 'human', token: ownerToken },
  ]);
  // The server serves the dashboard from ./dist, as an install serves it.
  process.chdir(dirname(dist));
  await new Promise<void>(done => http.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  // The loop's own poll reports its build machines and last plan review, so Workers and Lead show them.
  const seedLastReview = { at: iso(Date.now() - 45 * 60_000), cause: `Milestone "Ship checkout" has 2 open item(s) and none could move since ${iso(Date.now() - 90 * 60_000)}: each is held, blocked or waits on an unfinished item. Review the plan: unblock, split, reorder or drop items so the milestone moves.` };
  await fetch(`${origin}/api/work-snapshot`, { headers: { Authorization: `Bearer ${token}`, [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '30', [loopHostsHeader]: encodeLoopHosts(seedHosts), [loopLastReviewHeader]: encodeLoopLastReview(seedLastReview) } }).then(response => response.arrayBuffer());
  return {
    url: origin, token, ownerToken,
    close: async () => {
      await new Promise(done => { http.close(done); http.closeAllConnections(); });
      await store.close();
    },
  };
}

/**
 * The real control plane serving the built dashboard in `dist` on a fresh copy of the seed: what a
 * reviewer's screenshots of a dashboard change are taken from.
 */
export async function serveSeed(dist: string, seed: SeedTemplate) {
  const postgres = await startSeededPostgres(seed);
  try {
    const plane = await serveSeeded(await postgres.restore(`seed_${randomUUID().replaceAll('-', '')}`), dist);
    return { url: plane.url, ownerToken: plane.ownerToken, close: async () => { try { await plane.close(); } finally { await postgres.stop(); } } };
  } catch (error) { await postgres.stop(); throw error; }
}
