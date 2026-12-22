import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Route } from '@playwright/test';
import pg from 'pg';
import { startSeededPostgres, type SeedSize } from '../src/e2e/realistic-seed.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { advisoryLocks } from '../src/store/locks.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';

export const SEEDED_TOKEN = 'seeded-plane-owner-token';

/**
 * GY-5439: the real control plane over the realistic seed (src/e2e/realistic-seed.ts: 5,000 closed items, 40 open
 * ones), with a connection that holds the coordination lock on request, as a slow coordination transaction holds it
 * on a loaded install. `serve` answers a Test cases or Tests page read from it; nothing else is proxied. A `size` names a
 * smaller seed of the same shape (GY-5616).
 */
export async function seededPlane(size?: SeedSize) {
  const postgres = await startSeededPostgres(size);
  const url = await postgres.restore(`seed_${randomUUID().replaceAll('-', '')}`);
  const store = new Store(url); await store.init();
  const engine = new Engine(store, 365 * 86_400_000 / 1000, 'shopfloor/storefront-platform');
  engine.gitRunner = gitRunnerFor(process.cwd());
  const http = server(engine, [{ id: 'seed-owner', role: 'admin', sessionKind: 'human', token: SEEDED_TOKEN }]);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  let holder: pg.Client | null = null;
  return {
    url: origin,
    /** The owner's Bearer token the real plane answers, and the plane's engine for writes a test drives itself. */
    token: SEEDED_TOKEN,
    engine,
    /** The browser reads the plane over HTTP itself, as it reads a live one; nothing relays the body. */
    serve: (route: Route, path: string, search: string) => route.continue({ url: `${origin}/api/${path}${search}`, headers: { ...route.request().headers(), authorization: `Bearer ${SEEDED_TOKEN}` } }),
    /** Hold the coordination lock until `release`, in a transaction that writes nothing. */
    hold: async () => {
      holder = new pg.Client({ connectionString: url }); await holder.connect();
      await holder.query('BEGIN'); await holder.query('SELECT pg_advisory_xact_lock($1)', [advisoryLocks.coordination]);
    },
    release: async () => { await holder?.query('ROLLBACK').catch(() => {}); await holder?.end().catch(() => {}); holder = null; },
    close: async () => {
      await new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); });
      await store.close();
      await postgres.stop();
    },
  };
}
