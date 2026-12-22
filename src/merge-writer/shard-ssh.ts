// Concern: GY-3412 — the multiplexed SSH session pool a shard run opens to its hosts.
// GY-4839 — every control master it opens closes when the run ends: `close` ends each one, ends a
// session still waiting for a slot, and after it no session opens another, so none outlives its trial.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ChildRun } from '../child-runner.js';
import { hostKnownHostsFile, sshTarget } from '../hosts.js';

const errorDetail = (error: unknown) => `${String((error as { stderr?: unknown } | null)?.stderr ?? '')}\n${(error as { message?: string } | null)?.message ?? String(error)}`;
const sleepMs = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

/** Multiplexed SSH session pool per host (up to 3 ControlMaster connections, 10 sessions each); `close` is final, and a later call returns the same promise. */
export function shardSshSession(run: ChildRun, knownHosts = hostKnownHostsFile()) {
  let directory: Promise<string> | undefined, opened = 0, closed: Promise<void> | undefined;
  const sessionsPerConnection = 10, connectionsPerHost = 3;
  type Connection = { path: string; open: Promise<unknown>; sessions: number };
  const hosts = new Map<string, { config: Promise<string>; connections: Connection[]; waiting: (() => void)[] }>();
  const ended = (target: string) => new Error(`${target}'s ssh control masters are closed: this shard run has ended`);
  const host = (target: string) => {
    let entry = hosts.get(target);
    if (!entry) hosts.set(target, entry = { connections: [], waiting: [], config: (async () => { // one ssh config per host: the user's settings plus BatchMode and ControlPersist
      if (!existsSync(dirname(knownHosts))) await mkdir(dirname(knownHosts), { recursive: true }).catch(() => {});
      const userConfig = join(homedir(), '.ssh', 'config'), resolved = String(await run('ssh', ['-G', '-F', existsSync(userConfig) ? userConfig : '/dev/null', ...sshTarget(target)], { timeoutMs: 5_000 }));
      const settings = resolved.split('\n').filter(line => /^(hostname|user|port|identityfile|certificatefile|globalknownhostsfile|hostkeyalias) /i.test(line));
      const path = join(await (directory ??= mkdtemp(join(tmpdir(), 'mainworks-shard-ssh-'))), `${randomUUID()}.conf`);
      return writeFile(path, ['Host *', 'BatchMode yes', 'ConnectTimeout 10', 'IdentitiesOnly yes', 'ControlPersist 15m',
        `UserKnownHostsFile ${knownHosts.includes(' ') ? `"${knownHosts}"` : knownHosts}`, 'StrictHostKeyChecking accept-new', ...settings, ''].join('\n'), { mode: 0o600 }).then(() => path);
    })() });
    return entry;
  };
  return {
    async session<T>(target: string, use: (words: string[]) => T | Promise<T>): Promise<T> {
      if (closed) throw ended(target);
      const entry = host(target), config = await entry.config, sockets = await directory!;
      for (let attempt = 1; ; attempt++) {
        let connection: Connection | undefined;
        while (!(connection = closed ? undefined : entry.connections.find(open => open.sessions < sessionsPerConnection))) {
          if (closed) throw ended(target);
          if (entry.connections.length < connectionsPerHost) {
            const path = join(sockets, `${opened++}.sock`);
            entry.connections.push({ path, sessions: 0, open: Promise.resolve().then(() => run('ssh', ['-F', config, '-S', path, '-fNM', ...sshTarget(target)], { timeoutMs: 30_000 })) });
          } else await new Promise<void>(resolve => entry.waiting.push(resolve));
        }
        connection.sessions++;
        try { await connection.open; return await use(['-F', config, '-S', connection.path, '-o', 'ProxyCommand=false', ...sshTarget(target)]); }
        catch (error) {
          // GY-4507: an expired ControlMaster (ControlPersist) leaves a dead socket: drop it so the next attempt opens a fresh one.
          const detail = errorDetail(error), expired = attempt < 3 && /Control socket connect\([^)]*\): (?:No such file or directory|Connection refused)/.test(detail);
          if (expired) { entry.connections = entry.connections.filter(open => open !== connection); continue; }
          if (attempt >= 50 || !/Session open refused by peer/.test(detail)) throw error;
        }
        finally { connection.sessions--; entry.waiting.shift()?.(); }
        await sleepMs(100);
      }
    },
    close() {
      return closed ??= (async () => {
        for (const entry of hosts.values()) entry.waiting.splice(0).forEach(resolve => resolve());
        await Promise.all([...hosts.entries()].map(async ([target, entry]) => {
          const config = await entry.config.catch(() => null);
          if (config) await Promise.all(entry.connections.map(async connection => {
            if (await connection.open.then(() => true, () => false)) await Promise.resolve().then(() => run('ssh', ['-F', config, '-S', connection.path, '-O', 'exit', ...sshTarget(target)], { timeoutMs: 5_000 })).catch(() => {});
          }));
        }));
        if (directory) await rm(await directory, { recursive: true, force: true });
      })();
    },
  };
}
export type ShardSshSession = ReturnType<typeof shardSshSession>;
