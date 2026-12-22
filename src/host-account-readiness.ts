// GY-4725: per-(host, account) launch readiness gating for remote session placement.
// Keeps an account off a compute host whose launch check for that account failed (either reported
// by the host probe or recorded from a silent/failed remote session startup) until it recovers.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ChildRun } from './child-runner.js';
import { hostsFile } from './hosts.js';

export interface HostAccountLaunchCheck {
  ok: boolean;
  reason?: string;
}

export interface HostAccountReadinessRecord extends HostAccountLaunchCheck {
  checkedAt: string;
  until: string;
}

export interface HostAccountReadinessInput {
  account: string;
  kind: string;
  homes?: readonly string[];
  hasLoginHome?: boolean;
}

export type HostAccountLaunchChecker = (
  target: string,
  account: HostAccountReadinessInput,
  context: { run: ChildRun; file?: string; probeLaunchChecks?: Readonly<Record<string, HostAccountLaunchCheck>> },
) => Promise<HostAccountLaunchCheck>;

export interface RemoteSessionHostOptions {
  account?: string;
  homes?: readonly string[];
  hasLoginHome?: boolean;
  launchCheck?: HostAccountLaunchChecker;
  readinessTtlMs?: number;
}

export const defaultReadinessFailTtlMs = 30 * 60_000;
export const defaultReadinessPassTtlMs = 10 * 60_000;
export const defaultRemoteStartupTimeoutMs = 120_000;

/** Bounded startup timer for a remote session: aborts when neither agentStarted nor output arrives in time. */
export function remoteStartupGuard(timeoutMs: number) {
  const abort = new AbortController();
  let timedOut = false;
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; abort.abort(); }, timeoutMs) : null;
  timer?.unref?.();
  return {
    signal: abort.signal,
    timedOut: () => timedOut,
    clear: () => { if (timer) clearTimeout(timer); },
  };
}

const readinessFile = (target: string, account: string, file = hostsFile()) => {
  const key = createHash('sha256').update(`${target}\0${account}`).digest('hex');
  return join(dirname(file), `account-readiness-${key}.json`);
};

/** Parse optional `launch-check <account> <pass|fail> [reason]` lines from a host probe output. */
export function parseProbeLaunchChecks(text: string): Record<string, HostAccountLaunchCheck> | undefined {
  const checks: Record<string, HostAccountLaunchCheck> = {};
  for (const match of text.matchAll(/^launch-check (\S+) (pass|fail)(?: (.+))?$/gm)) {
    const account = match[1]!;
    const ok = match[2] === 'pass';
    const reason = match[3]?.trim();
    checks[account] = reason ? { ok, reason } : { ok };
  }
  return Object.keys(checks).length ? checks : undefined;
}

export async function readHostAccountReadiness(
  target: string,
  account: string,
  file?: string,
  now = Date.now(),
): Promise<HostAccountReadinessRecord | null> {
  const path = readinessFile(target, account, file);
  const raw = await readFile(path, 'utf8').catch(() => null);
  if (!raw) return null;
  let record: HostAccountReadinessRecord | null = null;
  try { record = JSON.parse(raw) as HostAccountReadinessRecord; } catch { return null; }
  if (!record || typeof record.ok !== 'boolean' || typeof record.until !== 'string') return null;
  if (Date.parse(record.until) <= now) {
    await rm(path, { force: true }).catch(() => {});
    return null;
  }
  return record;
}

export async function recordHostAccountReadiness(
  target: string,
  account: string,
  result: HostAccountLaunchCheck,
  file?: string,
  ttlMs?: number,
  now = Date.now(),
): Promise<void> {
  const ttl = ttlMs ?? (result.ok ? defaultReadinessPassTtlMs : defaultReadinessFailTtlMs);
  const path = readinessFile(target, account, file);
  if (ttl <= 0) {
    await rm(path, { force: true }).catch(() => {});
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  const pending = `${path}.${randomUUID()}.tmp`;
  const record: HostAccountReadinessRecord = {
    ok: result.ok,
    ...(result.reason ? { reason: result.reason } : {}),
    checkedAt: new Date(now).toISOString(),
    until: new Date(now + ttl).toISOString(),
  };
  await writeFile(pending, JSON.stringify(record), { mode: 0o600 });
  await rename(pending, path);
}

/** Check whether `account` passes launch readiness on `target`, consulting cache then probe/custom check. */
export async function checkHostAccountReadiness(
  target: string,
  input: HostAccountReadinessInput,
  options: {
    run: ChildRun;
    file?: string;
    probeLaunchChecks?: Readonly<Record<string, HostAccountLaunchCheck>>;
    launchCheck?: HostAccountLaunchChecker;
    loginFiles?: readonly string[];
    readinessTtlMs?: number;
  },
): Promise<HostAccountLaunchCheck> {
  const ttlMs = options.readinessTtlMs;
  if (ttlMs === undefined || ttlMs > 0) {
    const cached = await readHostAccountReadiness(target, input.account, options.file);
    if (cached) return { ok: cached.ok, ...(cached.reason ? { reason: cached.reason } : {}) };
  }
  let result: HostAccountLaunchCheck;
  if (options.launchCheck) {
    result = await options.launchCheck(target, input, {
      run: options.run,
      file: options.file,
      probeLaunchChecks: options.probeLaunchChecks,
    });
  } else {
    const reported = options.probeLaunchChecks?.[input.account] ?? options.probeLaunchChecks?.[input.kind];
    if (reported) {
      result = reported;
    } else if (!input.hasLoginHome && input.homes && options.loginFiles?.length) {
      // A Builder whose launch names no login home (an account with no home of its own) hands no
      // login over, so it would start signed out on the build machine: it stays on the Lead.
      const hasLogin = input.homes.some(home => options.loginFiles!.some(name => existsSync(join(home, name))));
      result = hasLogin ? { ok: true } : { ok: false, reason: `no login file found for ${input.account} handover` };
    } else {
      result = { ok: true };
    }
  }
  await recordHostAccountReadiness(target, input.account, result, options.file, ttlMs).catch(() => {});
  return result;
}
