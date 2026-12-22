/**
 * Provider-usage adapters and plan-level quota tracking (GY-1121).
 *
 * Each supported provider plan (Claude, Codex, Z.AI, Cursor, Muse, Antigravity) has a usage adapter
 * reading its own usage source or explicitly stating "usage not reported by <provider>".
 * Usage belongs to the provider plan, not the CLI: accounts that draw on one plan share one budget,
 * grouped on the Accounts page with a bar per usage window.
 */

export const supportedProviderPlans = ['claude', 'codex', 'zai', 'cursor', 'muse', 'antigravity'] as const;
export type ProviderPlanKind = typeof supportedProviderPlans[number];

const providerPlanLabels: Record<ProviderPlanKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  zai: 'Z.AI',
  cursor: 'Cursor',
  muse: 'Muse',
  antigravity: 'Antigravity',
};

export interface UsageWindow {
  window: string;
  percent: number;
  resetsAt: string | null;
  /** GY-3497: the window came from the provider's own limit list (Claude's `limits[]`), which the provider itself enforces: a reading at its ceiling holds the account. */
  limitList?: true;
}

export interface ProviderUsageResult {
  reported: boolean;
  status: 'reported' | 'not-reported';
  windows: UsageWindow[];
  resetsAt: string | null;
  reason: string | null;
}

export interface ProviderUsageAdapter {
  kind: ProviderPlanKind;
  name: string;
  parse(response: unknown): ProviderUsageResult;
  getUsage(response?: unknown): ProviderUsageResult;
}

const windowName = (minutes: number): string =>
  minutes >= 1440 && minutes % 1440 === 0
    ? `${minutes / 1440}d`
    : minutes >= 60 && minutes % 60 === 0
    ? `${minutes / 60}h`
    : `${minutes}m`;

function notReportedUsage(provider: string): ProviderUsageResult {
  return {
    reported: false,
    status: 'not-reported',
    windows: [],
    resetsAt: null,
    reason: `usage not reported by ${provider}`,
  };
}

function latestReset(windows: UsageWindow[]): string | null {
  return windows.map(w => w.resetsAt).filter((r): r is string => !!r).sort().at(-1) ?? null;
}

function reportedUsage(
  windows: UsageWindow[],
  resetsAt: string | null = latestReset(windows),
  reason: string | null = null,
): ProviderUsageResult {
  return { reported: true, status: 'reported', windows, resetsAt, reason };
}

function parseResetTimestamp(raw: unknown): string | null {
  if (typeof raw === 'number') return new Date(raw < 1e11 ? raw * 1000 : raw).toISOString();
  if (typeof raw === 'string' && !Number.isNaN(Date.parse(raw))) return new Date(raw).toISOString();
  return null;
}

function parseUsageResponse(
  provider: string,
  response: unknown,
  parseObject: (body: Record<string, any>) => ProviderUsageResult,
  parseText?: (text: string) => ProviderUsageResult,
): ProviderUsageResult {
  if (!response) return notReportedUsage(provider);
  if (typeof response === 'string') {
    try {
      return parseUsageResponse(provider, JSON.parse(response), parseObject, parseText);
    } catch {
      return parseText ? parseText(response) : notReportedUsage(provider);
    }
  }
  const body = response as Record<string, any>;
  if (Array.isArray(body.windows) && body.windows.length > 0) {
    const windows = body.windows as UsageWindow[];
    return reportedUsage(windows, (body.resetsAt as string | null) ?? latestReset(windows));
  }
  return parseObject(body);
}

/**
 * Claude Code usage adapter: parses Anthropic OAuth usage windows (5h, 7d).
 */
const claudeWindowNames: Record<string, string | null> = { session: 'session', weekly_all: 'weekly' };
/**
 * GY-3497: one window per entry of Claude's own limit list (`limits[]` in the OAuth usage answer) —
 * the session allowance, the weekly one, and each model-scoped weekly named by its model. The
 * provider enforces this list itself, so each window carries `limitList`: a reading at its ceiling
 * is the wall, not a metering hint.
 */
export function claudeLimitWindows(body: any): UsageWindow[] {
  return (Array.isArray(body?.limits) ? body.limits : []).flatMap((entry: any) => {
    if (typeof entry?.percent !== 'number') return [];
    const resetsAt = typeof entry?.resets_at === 'string' ? parseResetTimestamp(entry.resets_at) : null;
    const window = entry?.kind === 'weekly_scoped' ? `${typeof entry?.scope?.model === 'string' && entry.scope.model ? entry.scope.model : 'model'} weekly`
      : claudeWindowNames[entry?.kind] ?? null;
    return window ? [{ window, percent: entry.percent, resetsAt, limitList: true as const }] : [];
  });
}
/** The extra-usage line a spend-enabled answer shows (GY-3497): `extra usage on: $3.21 of $10.00 used`, from the answer's minor units. Read-only: Mainworks never changes spending. */
export function claudeSpendLine(spend: any): string | null {
  return spend?.enabled === true && typeof spend.used === 'number' && typeof spend.limit === 'number'
    ? `extra usage on: $${(spend.used / 100).toFixed(2)} of $${(spend.limit / 100).toFixed(2)} used` : null;
}
function parseClaudeText(response: string): ProviderUsageResult {
  const windows: UsageWindow[] = [];
  const fiveHourMatch = /(?:5-?hour|5h)[^0-9]*?(\d+(?:\.\d+)?)%/i.exec(response);
  const sevenDayMatch = /(?:weekly|7-?day|7d)[^0-9]*?(\d+(?:\.\d+)?)%/i.exec(response);
  const reset5hMatch = /(?:5-?hour|5h)[^]*?resets?\s+(?:at\s+)?([^\s,)]+)/i.exec(response);
  const reset7dMatch = /(?:weekly|7-?day|7d)[^]*?resets?\s+(?:at\s+)?([^\s,)]+)/i.exec(response);

  if (fiveHourMatch) {
    windows.push({ window: '5h', percent: Number(fiveHourMatch[1]), resetsAt: parseResetTimestamp(reset5hMatch?.[1]) });
  }
  if (sevenDayMatch) {
    windows.push({ window: '7d', percent: Number(sevenDayMatch[1]), resetsAt: parseResetTimestamp(reset7dMatch?.[1]) });
  }
  return windows.length ? reportedUsage(windows) : notReportedUsage('Claude');
}

export function parseClaudeUsage(response: unknown): ProviderUsageResult {
  return parseUsageResponse('Claude', response, (body) => {
    const container = (body.usage && typeof body.usage === 'object') ? body.usage : body;
    const usage: UsageWindow[] = claudeLimitWindows(container);
    // The list stands on its own when the answer carries one, empty or not (GY-3497); five_hour/seven_day are the answer with no list.
    const entries: [string, any][] = Array.isArray(container?.limits) ? [] : [
      ['5h', container.five_hour ?? container.fiveHour ?? container.fiveHourWindow ?? container['5h']],
      ['7d', container.seven_day ?? container.sevenDay ?? container.sevenDayWindow ?? container['7d'] ?? container.weekly],
    ];
    for (const [window, entry] of entries) {
      if (!entry) continue;
      const percent = typeof entry === 'number' ? entry
        : typeof entry.utilization === 'number' ? entry.utilization
        : typeof entry.percent === 'number' ? entry.percent
        : typeof entry.percentage === 'number' ? entry.percentage
        : typeof entry.used_percent === 'number' ? entry.used_percent : null;
      if (percent !== null) {
        const resetsAt = parseResetTimestamp(entry.resets_at ?? entry.resetsAt ?? entry.reset_time);
        usage.push({ window, percent, resetsAt });
      }
    }
    return usage.length ? reportedUsage(usage) : notReportedUsage('Claude');
  }, parseClaudeText);
}

/**
 * Codex / ChatGPT usage adapter: parses session rate-limit windows.
 */
export function parseCodexUsage(response: unknown): ProviderUsageResult {
  return parseUsageResponse('Codex', response, (obj) => {
    const limits = obj.rate_limits ?? obj.payload?.rate_limits ?? obj.payload?.info?.rate_limits ?? obj;
    if (!limits || typeof limits !== 'object') {
      return notReportedUsage('Codex');
    }
    const windows: UsageWindow[] = [];
    if (Array.isArray(limits)) {
      for (const entry of limits) {
        if (!entry || typeof entry !== 'object') continue;
        const percent = typeof entry.percent === 'number' ? entry.percent
          : typeof entry.used_percent === 'number' ? entry.used_percent : null;
        if (percent === null) continue;
        const window = entry.window ?? (typeof entry.window_minutes === 'number' ? windowName(entry.window_minutes) : 'window');
        windows.push({ window, percent, resetsAt: parseResetTimestamp(entry.resets_at ?? entry.resetsAt) });
      }
    } else {
      for (const key of ['primary', 'secondary']) {
        const entry = limits[key];
        if (!entry || typeof entry.used_percent !== 'number') continue;
        const window = typeof entry.window_minutes === 'number' ? windowName(entry.window_minutes) : key === 'primary' ? '5h' : '7d';
        windows.push({ window, percent: entry.used_percent, resetsAt: parseResetTimestamp(entry.resets_at ?? entry.resetsAt) });
      }
    }
    return windows.length ? reportedUsage(windows) : notReportedUsage('Codex');
  });
}

function parseZaiMessage(message: string): ProviderUsageResult {
  if (!/limit exhausted|quota.*exceeded|rate limit|reset(?:s)? at|1310/i.test(message)) {
    return notReportedUsage('Z.AI');
  }
  const resetMatch = /reset(?:s)? at\s+([0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T\s][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)?)/i.exec(message);
  let resetsAt: string | null = null;
  if (resetMatch) {
    // A refusal names Beijing's wall clock with no zone (GY-3495).
    const raw = resetMatch[1].replace(' ', 'T');
    const parsed = Date.parse(raw.includes('Z') || /[+-]\d{2}:?\d{2}$/.test(raw) || !raw.includes('T') ? raw : raw + '+08:00');
    if (!Number.isNaN(parsed)) resetsAt = new Date(parsed).toISOString();
  }
  const window = /5-?hour|hourly|prompt|tokens?/i.test(message) ? '5h' : '7d';
  return reportedUsage([{ window, percent: 100, resetsAt }], resetsAt, message);
}

/**
 * Z.AI GLM Coding Plan usage adapter: parses quota API limit endpoint or 429/prompt limit notices.
 */
export function parseZaiUsage(response: unknown): ProviderUsageResult {
  return parseUsageResponse('Z.AI', response, (obj) => {
    if (obj.code === 1310 || (obj.message && /limit exhausted|resets? at/i.test(String(obj.message)))) {
      return parseZaiMessage(String(obj.message ?? JSON.stringify(obj)));
    }
    const limits = obj.data?.limits ?? obj.limits ?? (Array.isArray(obj) ? obj : null);
    if (Array.isArray(limits) && limits.length > 0) {
      const windows: UsageWindow[] = [];
      for (const limit of limits) {
        if (!limit || typeof limit !== 'object') continue;
        const percent = typeof limit.percentage === 'number' ? limit.percentage
          : typeof limit.percent === 'number' ? limit.percent
          : typeof limit.used_percent === 'number' ? limit.used_percent : null;
        if (percent === null) continue;
        // The provider's own type and unit name the window (GY-3495): unit 3 is five-hour, 6 weekly. The monthly
        // TIME_LIMIT counts tool calls, not model use, so it never holds a launch.
        if (limit.type === 'TIME_LIMIT') continue;
        const window = limit.window ?? (limit.unit === 3 ? '5h' : limit.unit === 6 ? '7d' : String(limit.type || 'window').toLowerCase());
        const resetsAt = parseResetTimestamp(limit.nextResetTime ?? limit.resetsAt ?? limit.resets_at);
        windows.push({ window, percent, resetsAt });
      }
      if (windows.length) return reportedUsage(windows);
    }
    return notReportedUsage('Z.AI');
  }, parseZaiMessage);
}

function usageAdapter(kind: ProviderPlanKind, parse?: (response: unknown) => ProviderUsageResult): ProviderUsageAdapter {
  const name = providerPlanLabels[kind];
  if (parse) {
    return { kind, name, parse, getUsage: (res) => (res !== undefined ? parse(res) : notReportedUsage(name)) };
  }
  return {
    kind,
    name,
    parse: (res) => (res && typeof res === 'object' && Array.isArray((res as any).windows) && (res as any).windows.length
      ? reportedUsage((res as any).windows, (res as any).resetsAt ?? null)
      : notReportedUsage(name)),
    getUsage: () => notReportedUsage(name),
  };
}

export const providerUsageAdapters: Record<ProviderPlanKind, ProviderUsageAdapter> = {
  claude: usageAdapter('claude', parseClaudeUsage),
  codex: usageAdapter('codex', parseCodexUsage),
  zai: usageAdapter('zai', parseZaiUsage),
  cursor: usageAdapter('cursor'),
  muse: usageAdapter('muse'),
  antigravity: usageAdapter('antigravity'),
};

/**
 * In-memory plan usage cache. Bounded cadence, never exposes secret keys.
 */
const planUsageCache = new Map<string, { at: number; usage: ProviderUsageResult }>();
const DEFAULT_USAGE_CACHE_MS = 60_000;

export function getCachedPlanUsage(planId: string, now: number, maxAgeMs = DEFAULT_USAGE_CACHE_MS): ProviderUsageResult | null {
  const cached = planUsageCache.get(planId);
  if (cached && now - cached.at >= 0 && now - cached.at < maxAgeMs) {
    return cached.usage;
  }
  return null;
}

export function setCachedPlanUsage(planId: string, usage: ProviderUsageResult, now: number): void {
  planUsageCache.set(planId, { at: now, usage });
}

function detectPlanKind(text: string, runtime = '', model = ''): ProviderPlanKind {
  const lower = `${text} ${runtime} ${model}`.toLowerCase();
  if (lower.includes('claude') || lower.includes('anthropic')) return 'claude';
  if (lower.includes('codex') || lower.includes('openai') || lower.includes('chatgpt')) return 'codex';
  if (lower.includes('cursor')) return 'cursor';
  if (lower.includes('muse')) return 'muse';
  if (lower.includes('antigravity') || lower.includes('agy')) return 'antigravity';
  if (lower.includes('z.ai') || lower.includes('zai') || lower.includes('glm') || /\bpi\b/.test(lower) || lower.includes('opencode')) return 'zai';
  return 'claude';
}

/**
 * Derive an account's plan kind and identifier, grouped where possible (e.g. pi-X and opencode-X sharing a Z.AI key).
 */
export function deriveAccountPlan(
  account: { name: string; runtime: string; model?: string; credential?: { host?: string; home?: string | null; key?: { file: string; variable: string } }; plan?: string | null },
  allAccounts: readonly { name: string; runtime: string; model?: string; credential?: { host?: string; home?: string | null; key?: { file: string; variable: string } }; plan?: string | null }[] = []
): { planId: string; planName: string; planKind: ProviderPlanKind } {
  // 1. Explicit plan declaration
  if (account.plan) {
    const raw = account.plan.trim();
    const kind = detectPlanKind(raw, account.runtime, account.model);
    return { planId: raw.toLowerCase().replace(/\s+/g, '-'), planName: raw, planKind: kind };
  }

  // 2. Shared login home on the same host
  const host = account.credential?.host ?? '';
  const home = account.credential?.home ?? '';

  if (home && host) {
    const sharesHome = allAccounts.find(o => o.name !== account.name && (o.credential?.host ?? '') === host && (o.credential?.home ?? '') === home);
    if (sharesHome) {
      const kind = detectPlanKind('', account.runtime, account.model);
      return { planId: `home:${host}:${home}`, planName: `${providerPlanLabels[kind]} (${home.split('/').filter(Boolean).at(-1) || home})`, planKind: kind };
    }
  }

  // 3. pi-X and opencode-X sharing verified Z.AI credential identity
  const hasZaiCredential = (acc: typeof account) =>
    acc.credential?.key?.variable === 'ZAI_API_KEY' || (!!acc.credential?.key?.file && /zai/i.test(acc.credential.key.file));
  const match = /^(?:pi|opencode)[-_]([a-zA-Z0-9]+)$/i.exec(account.name);
  // A Z.AI-credentialed pi-X/opencode-X always names plan zai-X, alone or beside others, so its plan id never depends on
  // the registry's size; only a sibling with its own Z.AI credential joins it (GY-1158). The credential read is the
  // registry's key alone, never the login a host's auth.json holds: the control plane derives plans without the
  // account's host, so an auth.json-only login would give that host and the control plane two plan ids for one
  // account. Such an account shares a budget by declaring it, `--plan zai-X` (GY-1210).
  if (match && hasZaiCredential(account)) {
    const suffix = match[1];
    return { planId: `zai-${suffix.toLowerCase()}`, planName: `Z.AI (${suffix})`, planKind: 'zai' };
  }

  // 4. Default by runtime/provider
  const kind = detectPlanKind('', account.runtime, account.model);
  const providerLabel = providerPlanLabels[kind];
  const othersOfKind = allAccounts.filter(o => o.name !== account.name && !o.plan && detectPlanKind('', o.runtime, o.model) === kind);
  const planName = othersOfKind.length > 0 ? `${providerLabel} (${account.name})` : providerLabel;
  return { planId: `${kind}:${account.name}`, planName, planKind: kind };
}

export interface FleetPlanView {
  id: string;
  name: string;
  kind: ProviderPlanKind;
  usage: ProviderUsageResult;
  accounts: string[];
}

export interface AccountForPlanGrouping {
  name: string;
  runtime: string;
  model?: string;
  credential?: any;
  plan?: string | null;
  usage?: UsageWindow[];
  quota?: any;
  resetsAt?: string | null;
}

/**
 * Group accounts by their provider plan and assemble the FleetPlanView list.
 */
export function groupAccountsByPlan(
  fleet: { accounts: readonly AccountForPlanGrouping[] },
  now: number
): FleetPlanView[] {
  // Accounts are grouped by their derived planId (preserving distinct default plans)
  const map = new Map<string, { id: string; name: string; kind: ProviderPlanKind; accounts: string[]; usageWindows: UsageWindow[]; resetsAt: string | null }>();

  for (const account of fleet.accounts) {
    const { planId, planName, planKind } = deriveAccountPlan(account, fleet.accounts);
    const groupKey = planId;
    const groupName = planName;

    let group = map.get(groupKey);
    if (!group) {
      group = { id: groupKey, name: groupName, kind: planKind, accounts: [], usageWindows: [], resetsAt: null };
      map.set(groupKey, group);
    }
    group.accounts.push(account.name);
    const usage = Array.isArray(account.usage) && account.usage.length > 0 ? account.usage
      : Array.isArray(account.quota?.usage) && account.quota.usage.length > 0 ? account.quota.usage : null;
    const resetsAt = account.resetsAt ?? (typeof account.quota?.resetsAt === 'string' ? account.quota.resetsAt : null);
    if (usage && !group.usageWindows.length) {
      group.usageWindows = usage;
      group.resetsAt = resetsAt;
    }
  }

  return Array.from(map.values()).map(group => {
    // 1. Cached plan usage
    const cached = getCachedPlanUsage(group.id, now);
    if (cached) {
      return { id: group.id, name: group.name, kind: group.kind, usage: cached, accounts: group.accounts };
    }
    // 2. From account's own observed usage windows
    if (group.usageWindows.length > 0) {
      const usage = reportedUsage(group.usageWindows, group.resetsAt);
      setCachedPlanUsage(group.id, usage, now);
      return { id: group.id, name: group.name, kind: group.kind, usage, accounts: group.accounts };
    }
    // 3. Fallback to adapter's default getUsage
    const adapter = providerUsageAdapters[group.kind] ?? providerUsageAdapters.claude;
    const usage = adapter.getUsage();
    return { id: group.id, name: group.name, kind: group.kind, usage, accounts: group.accounts };
  });
}
