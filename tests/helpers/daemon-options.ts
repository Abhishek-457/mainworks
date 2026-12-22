import type { runDaemon } from '../../src/daemon/run.js';

type DaemonOptions = Parameters<typeof runDaemon>[3];
export function daemonOptionsFixture(overrides: Partial<DaemonOptions> = {}): DaemonOptions {
  return { intervalMs: 20_000, identity: { pid: process.pid, host: 'machine-a' }, log: () => {}, ...overrides };
}
