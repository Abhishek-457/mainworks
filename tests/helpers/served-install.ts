import { Engine } from '../../src/engine.js';
import { server } from '../../src/server.js';
import { withDatabase } from './postgres.js';
import { listen } from './http-server.js';
import { api } from './api.js';
import { checkedSubmissions } from './builder-check.js';

/** One control plane with the owner's human admin credential and the loop's coordinator credential. `cluster` is a Postgres URL the caller started and stops itself (GY-4733). */
export async function servedInstall(label: string, options: { clock?: () => number; principals?: Parameters<typeof server>[1]; cluster?: string } = {}) {
  const store = options.cluster ? await withDatabase(label, { migrated: true, cluster: options.cluster }) : await withDatabase(label, { migrated: true });
  await store.init();
  const engine = new Engine(store, 120, `owner/${label}`);
  checkedSubmissions(engine);
  engine.gitRunner = null;
  const operator = `test-operator-${label}`, loop = `test-loop-coordinator-${label}-credential-0123456789`;
  const { server: http, port, url: base, close } = await listen(server(engine, [{ id: 'operator', role: 'admin', sessionKind: 'human', token: operator }, { id: 'loop', role: 'coordinator', token: loop }, ...options.principals ?? []], options.clock ? { clock: options.clock } : {}));
  const call = (path: string, body?: unknown) => api(base, operator, path.replace(/^\/api\//, ''), { body });
  return {
    port, base, operator, call, engine, store, http, loop,
    close: async () => { await close(); await store.close(); },
  };
}
