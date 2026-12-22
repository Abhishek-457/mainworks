import { createServer } from 'node:net';
import { legacyPrefix } from '../../bin/legacy-names.mjs';
import type { E2eServe } from '../model/repository-policy.js';
import { freePort } from '../serve-app.js';

/**
 * Resolve a local serve's port once, for both its command and readiness URL. GY-5333: the port
 * is handed under MAINWORKS_E2E_SERVE_PORT beside the former prefix's name, so a head whose serve
 * reads either name (scripts/e2e-serve.mjs before and after GY-5025's rename) binds it.
 */
export async function resolveServePort<T extends E2eServe>(serve: T, env: Record<string, string>): Promise<{ serve: T; env: Record<string, string> }> {
  if (!serve.url.includes('{port}') && !serve.command.includes('{port}')) return { serve, env };
  const port = String(await freePort());
  return { serve: { ...serve, url: serve.url.replaceAll('{port}', port), command: serve.command.replaceAll('{port}', port) },
    env: { ...env, PORT: port, MAINWORKS_SERVE_PORT: port, MAINWORKS_E2E_SERVE_PORT: port, [`${legacyPrefix}_E2E_SERVE_PORT`]: port } };
}

/** Whether a process other than this one holds the loopback port of `url`: a bind refused with EADDRINUSE. */
export function portHeld(url: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createServer();
    probe.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'EADDRINUSE'));
    probe.listen(Number(new URL(url).port) || 80, '127.0.0.1', () => probe.close(() => resolve(false)));
  });
}
