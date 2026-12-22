// Concern: GY-3218 — an account whose agent says it is not logged in. A login file can outlive the
// login it names (Cursor keeps its profile in cli-config.json and its token elsewhere), so the probe
// reads such an account as logged in and every launch on it fails the same way. The agent's own
// message is the evidence: the account is held in the registry under it, and the launch moves to
// the role's next eligible account.
import type { FleetProbe } from '../fleet.js';
import { runtimeLaunchFailurePrefix } from '../model/account-quota.js';
import type { MasterConfig } from './profiles.js';
import { recordLoggedOut, recordRuntimeBroken, selectAccount, type LaunchSelection } from './environments.js';

export { detectLoggedOut } from './runtime-prompt.js';

type HoldConfig = Pick<MasterConfig, 'credentialFile'> & Partial<Pick<MasterConfig, 'url' | 'hostId'>>;
/**
 * How a headless launch leaves a logged-out account: hold it, give its registry session back, and
 * choose the role's next eligible account, which `launchOn` turns into the run's new launch.
 * `selection.current` follows the move, so whoever releases the session at the run's end releases
 * the one it ended on. With no account left the selection's own refusal ends the run.
 */
export function moveOffLoggedOutAccount<L>(config: HoldConfig & Pick<MasterConfig, 'environments' | 'run'>, profile: Parameters<typeof selectAccount>[2], work: string, selection: { current: LaunchSelection }, probe: FleetProbe | undefined, launchOn: (selected: LaunchSelection) => Promise<L>) {
  const tried = new Set(probe?.exclude ?? []);
  return async (reason: string, cause: 'login' | 'limit' | 'configuration' | 'runtime' = 'login'): Promise<L> => {
    const account = selection.current.account?.name;
    if (!account) throw new Error(cause === 'runtime' ? `${reason}, on no registry account to hold` : `the agent reported it is not logged in (${reason}), on no registry account to hold`);
    tried.add(account);
    if (cause === 'login') await recordLoggedOut(config, account, reason, probe?.registry);
    // GY-5260: the runtime binary did not start on this host: its accounts here are held, and the run moves on.
    if (cause === 'runtime') await recordRuntimeBroken(config, account, reason, probe?.registry, Date.now(), runtimeLaunchFailurePrefix);
    await selection.current.release?.(`${account}: ${reason}`.slice(0, 400)).catch(() => false);
    selection.current = { account: null, health: null, skipped: [] };
    try { selection.current = await selectAccount(config, 'reviewer', profile, { ...probe, work, exclude: [...tried] }); }
    catch (error) { throw new Error(`${reason}; ${error instanceof Error ? error.message : String(error)}`); }
    return launchOn(selection.current);
  };
}
