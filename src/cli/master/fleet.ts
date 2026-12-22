import { headlessInventory, sessionAgents } from '../../session-inventory.js';

import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { listHerdrAgents } from '../../master/herdr.js';
import { masterHarness, startMaster } from '../../master/harness.js';
import { masterSettingsFromArgs, producerCommand, saveMasterSettings, saveWorkerProfile } from '../../master/config.js';
import { registeredReview } from '../../master/autonomy.js';
import { workerProfileSchema } from '../../master/profiles.js';
import { reviewCommand as launchReview } from '../../reviewer.js';
import { writeHarnessPermissions } from '../../harness.js';
import { settledDeliveries } from '../../server/work-view.js';
import { reviewerCommand } from '../master-reviewer.js';
import { registryCommand, workersCommand } from '../master-registry.js';
import { unhandled, type MasterSession } from './session.js';
import { heavyJobsDirectory, liftHeavyJobLimit, setStrictCap } from '../../master/verification-slots.js';
import { agentToken } from '../../master/autonomy.js';
import { insideMasterConfinement } from '../../master/confinement.js';

/** Launch profiles, the master session, reviewer launches and the master's harness rules. */
export async function fleetCommand(session: MasterSession): Promise<unknown> {
  const { id, args, print, root, master, masterApi, masterMutation } = session;
  const reviewCommand = (...a: Parameters<typeof launchReview>) => registeredReview(master, a[1], a[2], masterMutation, () => launchReview(...a));
  if (id === 'start') {
    const kind = workerProfileSchema.shape.kind.safeParse(args[0]); if (!kind.success) throw new Error('Use master start with a supported agent kind such as codex or claude');
    const separator = args.indexOf('--'); const agentArgs = separator < 0 ? [] : args.slice(separator + 1);
    if (separator > 1 || separator < 0 && args.length > 1) throw new Error('Put agent-specific arguments after --');
    return print(await startMaster(root, kind.data, agentArgs, await listHerdrAgents()));
  }
  if (id === 'worker' && args[0] === 'add' && args[1]) return print(await saveWorkerProfile(root, JSON.parse(await readFile(args[1], 'utf8')), credential => masterApi('status', credential)));
  if (id === 'producer') return print(await producerCommand(root, args, credential => masterApi('status', credential)));
  if (id === 'config') {
    // GY-3446: hostHeavyJobs is the host-wide strict cap every Mainworks install here shares, kept beside the heavy-job slots, not in master.json.
    const { hostHeavyJobs, ...settings } = masterSettingsFromArgs(args);
    if (settings.planner !== undefined) {
      // GY-3890: only the master's operator-agent identity turns the planner off or back on; the setting records who set it.
      await agentToken(root, master, 'operatorAgent');
      if (settings.planner === 'off') settings.planner = { enabled: false, by: master.operatorAgent!.id, at: new Date().toISOString() };
    }
    if (settings.schedules) {
      // GY-5165: the operator-agent identity pauses the install's schedules; the setting records who and when.
      await agentToken(root, master, 'operatorAgent');
      settings.schedules = { ...settings.schedules, by: master.operatorAgent!.id, at: new Date().toISOString() };
    }
    if (settings.gateSmoke !== undefined) {
      // GY-4960: only the master's operator-agent identity turns the gate's smoke off or back on; the setting records who set it and when.
      await agentToken(root, master, 'operatorAgent');
      settings.gateSmoke = { enabled: settings.gateSmoke === 'on', by: master.operatorAgent!.id, at: new Date().toISOString() };
    }
    // GY-4899: the sandboxed Lead never lifts its own sandbox; the owner sets it from the host shell.
    if (settings.leadSandbox !== undefined && insideMasterConfinement()) throw new Error('Change leadSandbox from the host shell, not from inside the sandboxed Lead');
    const saved = Object.keys(settings).length || hostHeavyJobs === undefined ? await saveMasterSettings(root, settings) : {};
    if (hostHeavyJobs === 'auto') {
      // GY-3701: only the master's operator-agent identity lifts the fixed limit; the record names it.
      await agentToken(root, master, 'operatorAgent');
      return print({ ...saved, hostHeavyJobs: liftHeavyJobLimit(heavyJobsDirectory(), master.operatorAgent!.id) });
    }
    return print({ ...saved, ...(hostHeavyJobs === undefined ? {} : { hostHeavyJobs: setStrictCap(heavyJobsDirectory(), hostHeavyJobs, String(session.coordinator?.actor?.id ?? master.masterAgentName)) }) });
  }
  if (id === 'registry') return print(await registryCommand(master, args, { read: path => masterApi(path), write: (path, data) => masterMutation(path, data) }));
  if (id === 'workers') return print(await workersCommand(args, { read: path => masterApi(path), write: (path, data) => masterMutation(path, data) }));
  if (id === 'reviewer') return reviewerCommand(root, master, args, print);
  // The fleet on this host against the CLI checkout's commit: the release a restart would load.
  if (id === 'review') {
    const snapshot = await masterApi('work-snapshot', undefined, undefined, settledDeliveries);
    return print(await reviewCommand(root, args, snapshot, sessionAgents(headlessInventory())));
  }
  if (id === 'harness') {
    const { values, positionals } = parseArgs({ args, options: { apply: { type: 'boolean' } }, allowPositionals: true });
    const kind = workerProfileSchema.shape.kind.safeParse(positionals[0] ?? 'claude');
    if (!kind.success) throw new Error('Use master harness with a supported agent kind such as claude or codex');
    return print(await writeHarnessPermissions(root, masterHarness(root, master, kind.data!), !!values.apply));
  }
  return unhandled;
}
