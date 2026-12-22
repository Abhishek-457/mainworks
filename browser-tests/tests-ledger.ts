import { fork } from 'node:child_process';
import { once } from 'node:events';
import type { Route } from '@playwright/test';
import { signInDatabase } from '../tests/helpers/sign-in-database';

/** GY-5366: a real control plane over a live-sized test ledger (tests-ledger-main.ts); `serve` answers the Tests page's reads from it. */
export async function testsLedger() {
  const database = await signInDatabase();
  const child = fork(new URL('./tests-ledger-main.ts', import.meta.url), [database.url], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  // The browser reads the plane over HTTP itself, as it reads a live one; nothing relays the body.
  const serve = (route: Route, path: string, search: string) =>
    route.continue({ url: `${url}/api/${path}${search}`, headers: { ...route.request().headers(), authorization: 'Bearer tests-ledger-operator' } });
  return { serve, close: async () => { const ended = once(child, 'exit'); child.send('stop'); await ended; await database.close(); } };
}
