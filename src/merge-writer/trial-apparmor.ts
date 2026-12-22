// GY-3339: on an AppArmor host Docker confines a container with docker-default, which denies the
// mounts a nested bubblewrap sandbox makes ("Failed to make / slave"), and Ubuntu 24.04 and later
// deny unconfined processes a user namespace ("setting up uid map"). Trial containers alone run
// under a dedicated profile that is unconfined and grants userns; every other container keeps docker-default.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { legacyName } from '../../bin/legacy-names.mjs';
import { shellQuote } from '../install/transport.js';
import { setting } from '../setting.js';

export const trialAppArmorProfile = 'mainworks-trial';
/** Under /etc/apparmor.d the host's apparmor service loads it again on every boot. */
export const trialAppArmorProfilePath = `/etc/apparmor.d/${trialAppArmorProfile}`;
/** The same profile as an install under the former name loaded it: the same rules under its former name (GY-5025). */
export const formerTrialAppArmorProfile = `${legacyName}-trial`;
/** Where MAINWORKS_APPARMOR_PROFILE_FILE stands in for a profile's file, else the host's directory beside it. */
const appArmorDirectory = () => setting('APPARMOR_DIRECTORY') || (setting('APPARMOR_PROFILE_FILE') ? dirname(setting('APPARMOR_PROFILE_FILE')!) : '/etc/apparmor.d');
/** A profile's file on this host: this release's under its stand-in when one is set. */
export const trialAppArmorProfileFile = (profile: string = trialAppArmorProfile) => profile === trialAppArmorProfile && setting('APPARMOR_PROFILE_FILE') ? setting('APPARMOR_PROFILE_FILE')! : join(appArmorDirectory(), profile);
/**
 * The profile trial containers on this host name (GY-5025): this release's where its file is installed, else the one an install under the
 * former name loaded (the same rules under their former name), else this release's, which the install step then loads as for a new host.
 */
export function trialAppArmorProfileOnHost(): string {
  for (const profile of [trialAppArmorProfile, formerTrialAppArmorProfile]) {
    try { if (existsSync(trialAppArmorProfileFile(profile))) return profile; } catch { /* not installed under this name */ }
  }
  return trialAppArmorProfile;
}
export const trialAppArmorProfileText = `abi <abi/4.0>,
include <tunables/global>

# Mainworks merge-trial containers: the container is the boundary (read-only root, no capabilities,
# no new privileges); its tests start nested sandboxes, which need mounts and a user namespace.
profile ${trialAppArmorProfile} flags=(unconfined) {
  userns,
}
`;
/** Whether the host enforces AppArmor; MAINWORKS_APPARMOR_ENABLED_FILE stands in for the kernel's answer. */
export function appArmorEnabled(file = setting('APPARMOR_ENABLED_FILE') || '/sys/module/apparmor/parameters/enabled'): boolean {
  try { return readFileSync(file, 'utf8').trim().startsWith('Y'); } catch { return false; }
}
/** The commands that install and load the trial profile, as one shell line. */
export const trialAppArmorLoadCommand = `printf %s ${shellQuote(trialAppArmorProfileText)} | sudo tee ${trialAppArmorProfilePath} >/dev/null && sudo apparmor_parser -r -W ${trialAppArmorProfilePath}`;
/** The fix doctor and a sandbox trial-host fault name. */
export const trialAppArmorFix = `rerun mainworks up, which writes the ${trialAppArmorProfile} AppArmor profile to ${trialAppArmorProfilePath} and loads it (sudo apparmor_parser -r -W ${trialAppArmorProfilePath})`;
/** What a nested sandbox prints when AppArmor denies it inside a trial container. */
export const nestedSandboxDenied = /bwrap: (?:Failed to make \/ slave|setting up uid map): Permission denied/;
