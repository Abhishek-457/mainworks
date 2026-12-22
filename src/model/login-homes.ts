// Concern: GY-5004 — each runtime account has exactly one login home, the directory on its host its
// runtime's sign-in lives in. Local and remote sessions both read that one home, accounts sharing it
// share its sign-in state, and a signed-out home shows one line naming the one command to run.
import type { AgentRegistry, FleetAccount } from './registry.js';
import { proposedRuntimes } from './registry-proposal.js';

/** The runtime default login home relative to the user home; mirrors each runtime adapter's home default (master/runtimes.ts). */
const defaultHomes: Record<string, string> = { claude: '.claude', codex: '.codex', cursor: '.cursor', opencode: '.local/share' };

/** `~/<dir>` for a runtime with a known default login home, else null. */
export const runtimeDefaultHome = (kind: string) => defaultHomes[kind] ? `~/${defaultHomes[kind]}` : null;

export interface AccountLoginHome { host: string; kind: string; home: string }

/** An account's one login home: its registered home, or `~/<runtime default>` on its host. */
export function accountLoginHome(registry: Pick<AgentRegistry, 'runtimes'>, account: Pick<FleetAccount, 'runtime' | 'credential'>): AccountLoginHome {
  const kind = registry.runtimes.find(runtime => runtime.name === account.runtime)?.launch.kind ?? account.runtime;
  return { host: account.credential.host, kind, home: account.credential.home ?? runtimeDefaultHome(kind) ?? '~' };
}

/** Expand a `~/` login home against the home directory of the machine that reads it. */
export const expandLoginHome = (home: string, userHome: string) => home === '~' ? userHome : home.startsWith('~/') ? `${userHome}/${home.slice(2)}` : home;

/** The absolute login home a session on this machine reads: the registered home, else the runtime's default under `userHome`. */
export function localLoginHome(kind: string, home: string | null | undefined, userHome: string) {
  const fallback = runtimeDefaultHome(kind);
  return home ?? (fallback ? expandLoginHome(fallback, userHome) : null);
}

const sameHome = (a: AccountLoginHome, b: AccountLoginHome) => a.host === b.host && a.kind === b.kind && a.home === b.home;

/** Another enabled account on the same login home that a check found signed out, or null. */
export function signedOutSibling(registry: Pick<AgentRegistry, 'runtimes' | 'accounts'>, account: FleetAccount): FleetAccount | null {
  const home = accountLoginHome(registry, account);
  return registry.accounts.find(other => other.name !== account.name && other.enabled && other.quota.loggedIn === false && sameHome(accountLoginHome(registry, other), home)) ?? null;
}

/** The one command that signs a runtime into its login home: its registered login (else its kind's proposed one) with `{home}` filled in. */
export function loginHomeCommand(login: AccountLoginHome, registered?: string | null) {
  const template = registered ?? proposedRuntimes.find(runtime => runtime.launch.kind === login.kind)?.launch.login;
  return template ? template.replaceAll('{home}', login.home) : `${login.kind} login`;
}
