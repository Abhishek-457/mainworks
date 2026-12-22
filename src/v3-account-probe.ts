// Operator-controlled, local Claude subscriptions only. Never select a session or make a model request.
import { realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { hostAccountCheck, hostAccountUsage, localAccountSlots } from './host-accounts.js';
import { claudeAccount } from './master/environment-quota.js';
import { defaultQuotaCeilingPercent } from './master/environments.js';

const count = z.number().int().nonnegative();
const role = z.object({ role: z.string() });
const policy = z.object({
  roles: z.array(role.extend({ accounts: z.array(z.string()), concurrency: count })),
  accounts: z.array(z.object({
    name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/), runtime: z.literal('claude'),
    host: z.string(), home: z.string().refine(isAbsolute), enabled: z.boolean(), eligible: z.boolean(),
    roles: z.array(role), held: z.array(role), maxSessions: count.nullable(),
    daily_cents: count.optional(), max_cents: count.optional(), remaining_credits: count.optional(),
  })),
});

type Account = z.infer<typeof policy>['accounts'][number];

async function health(account: Account, now: number, fetch: typeof globalThis.fetch) {
  const { name, home } = account;
  const last = hostAccountCheck(home);
  if (last && last.quota.state !== 'available' && Date.parse(last.nextCheck) > now) return 'unavailable';
  const saved = hostAccountUsage(home);
  const age = saved ? now - Date.parse(saved.at) : Infinity;
  // Reuse an actual provider observation for at most five minutes. Never renew its timestamp.
  const reading = saved && !saved.key && age >= 0 && age < 180_000
    ? saved.quota
    : await claudeAccount({ name, kind: 'claude', home }, { fetch }, now);
  if (!reading.loggedIn || ('state' in reading && reading.state !== 'available') ||
    !reading.usage.length || !reading.usage.every(w => Number.isFinite(w.percent) && w.percent >= 0)) return 'unavailable';
  return reading.usage.some(w => w.percent >= defaultQuotaCeilingPercent) ? 'exhausted' : 'available';
}

export async function localRegistry(raw: unknown, fetch = globalThis.fetch) {
  const { accounts, roles } = policy.parse(raw);
  const now = Date.now(), names = new Set<string>(), homes = new Set<string>();
  for (const account of accounts) {
    if (names.has(account.name)) throw new Error('Duplicate account');
    names.add(account.name);
    if (!account.enabled || !account.eligible || account.host !== hostname()) continue;
    const home = realpathSync(account.home);
    if (homes.has(home)) throw new Error('Duplicate account home');
    homes.add(home);
  }
  const worker = roles.find(r => r.role === 'worker');
  const reviewer = roles.find(r => r.role === 'reviewer');
  const rows = await Promise.all(accounts.map(async a => {
    const capacity = (pool: typeof worker) => {
      if (!pool?.concurrency || !a.enabled || !a.eligible || a.host !== hostname() ||
        !pool.accounts.includes(a.name) || !a.roles.some(r => r.role === pool.role) ||
        a.held.some(r => r.role === pool.role)) return 0;
      return a.maxSessions ?? (pool.role === 'worker' ? pool.concurrency : 1);
    };
    const build = capacity(worker), review = capacity(reviewer);
    const limit = Math.max(build, review);
    const free = limit ? await localAccountSlots(a.home, limit, now) : 0;
    const daily = a.daily_cents ?? 0, max = a.max_cents ?? 0;
    const budget = (!daily && !max) || (max > 0 && daily >= max);
    const state = free && budget && a.remaining_credits !== 0 ? await health(a, now, fetch) : 'unavailable';
    return { a, build, review, free, state };
  }));

  // Spend shared reviewer capacity in policy order only after checking local availability.
  const assigned = new Map<string, number>();
  let left = reviewer?.concurrency ?? 0;
  for (const name of reviewer?.accounts ?? []) {
    if (!left) break;
    const row = rows.find(entry => entry.a.name === name);
    if (!row?.review || row.state !== 'available' || assigned.has(name)) continue;
    const slots = Math.min(row.free, row.review, row.build || row.free, left);
    assigned.set(name, slots);
    left -= slots;
  }
  return Object.fromEntries(rows.map(({ a, build, free, state }) => {
    const { host, daily_cents, max_cents, remaining_credits } = a;
    const review = assigned.get(a.name);
    const roles: string[] = [];
    if (review) roles.push('reviewer');
    if (build) roles.push('worker');
    // Both roles share one alias lock. A dual-role alias uses the smaller cap.
    const slots = review ?? Math.min(build, free);
    return [a.name, { host, roles, slots, state: !slots && state === 'available' ? 'unavailable' : state,
      daily_cents, max_cents, remaining_credits, valid_until: new Date(now + 120_000).toISOString() }] as const;
  }));
}
