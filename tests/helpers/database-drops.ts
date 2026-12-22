import type { Store } from '../../src/store.js';
import { databaseAvailable } from './postgres.js';
import { until } from './until.js';

/**
 * GY-5840: the selected statement matching `pattern` runs while its database accepts no connection, as a dropped
 * connection does, and fails; the database answers again once it has. Every pooled connection is dropped first.
 */
export async function databaseDropsOn(store: Pick<Store, 'pool'>, pattern: RegExp, occurrence = 1) {
  const { pool } = store, { connectionString } = pool.options;
  const query = pool.query.bind(pool) as (text: string, values?: unknown[]) => Promise<unknown>;
  pool.query = (async (text: unknown, values?: unknown[]) => {
    if (!pattern.test(String(text)) || --occurrence > 0) return query(String(text), values);
    pool.query = query as typeof pool.query;
    await databaseAvailable(connectionString!, false);
    await until(() => pool.totalCount === 0, 'the pool to lose its connections', 10_000, 10);
    try { return await query(String(text), values); } finally { await databaseAvailable(connectionString!, true); }
  }) as typeof pool.query;
}
