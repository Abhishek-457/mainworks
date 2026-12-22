import type { FleetClient, FleetSelection } from '../../src/fleet.js';
import { applyRegistryMutation } from '../../src/model-boundary/registry.js';
import { chooseSession, emptyRegistry, endRegistrySession, foldObservations, proposedRuntimes, supersededByRequest, type AgentRegistry, type FleetRoleName, type FleetSession, type RegistryMutation } from '../../src/model/registry.js';

export interface MemoryRegistryOptions {
  now?: () => number;
  actor?: string;
  supersede?: boolean;
  fold?: boolean;
  sessionId?: (account: string, seq: number) => string;
  onEvent?: (kind: string, change: unknown, registry: AgentRegistry) => void;
}

/**
 * In-memory FleetClient matching the control-plane registry contract: folds observations on
 * observe and select, chooses sessions with chooseSession, tracks live sessions, and ends them
 * via endRegistrySession.
 */
export function memoryRegistry(initial?: AgentRegistry, options: MemoryRegistryOptions = {}) {
  let registry: AgentRegistry = initial ?? emptyRegistry();
  const now = options.now ?? (() => Date.now());
  const actor = options.actor ?? 'coordinator';
  const fold = options.fold ?? true;
  const iso = () => new Date(now()).toISOString();
  let seq = 0;

  const mutate = (kind: RegistryMutation, input: unknown, by = 'operator') => {
    registry = applyRegistryMutation(registry, kind, input, { actor: by, at: iso() }).registry;
    options.onEvent?.(kind, input, registry);
    return registry.revision;
  };

  const client: FleetClient = {
    document: async () => structuredClone(registry),
    observe: async request => {
      if (!fold) return { changed: false, revision: registry.revision };
      const at = iso();
      const changed = foldObservations(registry, request, { actor, at });
      if (changed) { registry.revision++; registry.updatedAt = at; }
      return { changed, revision: registry.revision };
    },
    select: async request => {
      const at = iso();
      if (options.supersede) {
        for (const superseded of supersededByRequest(registry, request)) Object.assign(superseded, { endedAt: at, endReason: 'superseded' });
      }
      if (fold) foldObservations(registry, request, { actor, at });
      const choice = chooseSession(registry, request, now());
      if (!choice.account) {
        options.onEvent?.('refused', { reason: choice.reason }, registry);
        return { selected: false, reason: choice.reason, skipped: choice.skipped, session: null, account: null, runtime: null, model: null, revision: registry.revision } satisfies FleetSelection;
      }
      const id = options.sessionId ? options.sessionId(choice.account.name, ++seq) : `session-${++seq}`;
      const session: FleetSession = {
        id, role: request.role, account: choice.account.name, runtime: choice.runtime.name, model: choice.model.name,
        host: request.host, work: request.work, principal: request.principal, group: request.group,
        selectedAt: at, selectedBy: actor, reason: choice.reason, skipped: choice.skipped, endedAt: null, endReason: null,
      };
      registry.sessions.push(session);
      registry.revision++;
      registry.updatedAt = at;
      options.onEvent?.('selected', { session }, registry);
      return { selected: true, reason: choice.reason, skipped: choice.skipped, session, account: choice.account, runtime: choice.runtime, model: choice.model, policy: choice.policy, revision: registry.revision };
    },
    end: async (id, reason, outcome) => {
      const at = iso();
      const session = registry.sessions.find(entry => entry.id === id);
      if (session && endRegistrySession(registry, session, reason.slice(0, 500), outcome, at)) {
        registry.revision++;
        registry.updatedAt = at;
        options.onEvent?.('session-ended', { session: id, reason, outcome }, registry);
      }
    },
  };

  return { client, mutate, current: () => registry, live: () => registry.sessions.filter(session => !session.endedAt) };
}

/**
 * An in-memory control-plane registry for tests that launch a session: the registry is the only
 * authority for slots and accounts, so every launch needs one. One account per runtime named, on
 * `host` (login `home`, default none), in every role named.
 */
export function registryFixture(host: string, runtimes: string[], roles: FleetRoleName[] = ['worker'], concurrency = 4, home: string | null = null, now?: () => number) {
  const mem = memoryRegistry(undefined, { fold: false, ...(now ? { now } : {}) });
  mem.mutate('apply', {
    runtimes: proposedRuntimes.filter(runtime => runtimes.includes(runtime.name)), models: [{ name: 'default', id: null }],
    accounts: runtimes.map(runtime => ({ name: `${runtime}-fixture`, runtime, model: 'default', credential: { host, home } })),
    roles: roles.map(name => ({ name, accounts: runtimes.map(runtime => `${runtime}-fixture`), concurrency })), reason: 'fixture',
  });
  return { client: mem.client, probe: { registry: mem.client, quota: false, cacheMs: 0, ...(now ? { now } : {}) } as const, sessions: () => mem.current().sessions };
}

export interface RegistryDocFixtureInput {
  runtimes?: readonly unknown[]; models?: readonly unknown[]; accounts?: readonly unknown[]; roles?: readonly unknown[];
  reason?: string; actor?: string; at?: string; revision?: number; updatedAt?: string | null;
  sessions?: FleetSession[]; refusals?: AgentRegistry['refusals']; loginHome?: AgentRegistry['loginHome']; lastMutation?: AgentRegistry['lastMutation'];
}

/** Valid AgentRegistry document for tests; resolves runtime names from proposedRuntimes. */
export function registryDocFixture(input: RegistryDocFixtureInput = {}): AgentRegistry {
  const { runtimes: raw = [], models, accounts = [], roles = [], reason = 'fixture', actor = 'operator', at = new Date().toISOString(), ...extra } = input;
  const runtimes = raw.map(entry => typeof entry === 'string' ? structuredClone(proposedRuntimes.find(runtime => runtime.name === entry)!) : entry);
  const direct = accounts.some(account => typeof account === 'object' && account !== null && ('quota' in account || !('credential' in account))) || (runtimes.length + (models?.length ?? 0) + accounts.length + roles.length === 0);
  const doc = direct
    ? { ...emptyRegistry(), runtimes, models: models ?? [], accounts, roles } as unknown as AgentRegistry
    : applyRegistryMutation(emptyRegistry(), 'apply', { runtimes, models: models ?? [{ name: 'default', id: null }], accounts, roles, reason }, { actor, at }).registry;
  return Object.assign(doc, extra);
}

export interface RegistryApplyAccount { name: string; runtime?: string; model?: string; host?: string; home?: string | null; [extra: string]: unknown }
export interface RegistryApplyInput {
  runtimes?: readonly unknown[]; models?: readonly unknown[]; host?: string; reason?: string;
  accounts: readonly (string | RegistryApplyAccount)[];
  roles?: Record<string, number | readonly string[] | { accounts: readonly string[]; concurrency: number }>;
}

/**
 * An agent-registry/apply payload. A runtime name resolves from proposedRuntimes; an account's
 * runtime defaults to its name's prefix (`claude-a` runs claude), its model to the first model
 * (default `{ name: 'default', id: null }`), its credential to `{ host, home: null }`. A role is
 * `name: concurrency` over every account, `name: accounts` at concurrency 1, or the full entry.
 */
export function registryApplyFixture({ runtimes, models = [{ name: 'default', id: null }], host = 'fixture-host', reason = 'fixture', accounts: specs, roles = { worker: 1 } }: RegistryApplyInput) {
  const firstModel = (models[0] as { name: string }).name;
  const accounts = specs.map(spec => {
    const { name, runtime = name.split('-')[0]!, model = firstModel, host: on = host, home = null, ...extra } = typeof spec === 'string' ? { name: spec } : spec;
    return { name, runtime, model, ...extra, credential: { host: on, home } };
  });
  const named = runtimes ?? [...new Set(accounts.map(account => account.runtime))];
  return {
    runtimes: named.map(entry => typeof entry === 'string' ? proposedRuntimes.find(runtime => runtime.name === entry)! : entry),
    models, accounts, reason,
    roles: Object.entries(roles).map(([name, role]) => typeof role === 'number' ? { name, accounts: accounts.map(account => account.name), concurrency: role }
      : Array.isArray(role) ? { name, accounts: role, concurrency: 1 } : { name, ...role as object }),
  };
}
