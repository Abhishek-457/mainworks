import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadMasterConfig, loadStoredMasterConfig, setupMaster } from '../master/config.js';
import { atomicPrivateWrite } from '../private-file.js';
import { recordedMasterUrl } from '../master/config.js';
import { initialFleetProposal } from './master-registry.js';
import { readSecretFromStdin, type CliContext } from './context.js';
import { setting } from '../setting.js';
import { chooseInstallLayout, stateDirectory } from '../install/layout.js';

/**
 * `master init`: install the operating mode and, in the coordinator checkout, the loop's
 * systemd unit. This is the one command that passes `installSupervisor` to `setupMaster`
 * (GY-114), so the unit under the real user home is written by an operator's explicit
 * action and never as a side effect of another call; `--replace-supervisor` is the only
 * source of `replaceSupervisor`. Setup then proposes the fleet from the agent CLIs already
 * logged in on this host (GY-91); nothing is stored until accepted.
 */
export async function masterInit(context: CliContext, root: string) {
  const { args, base, connection, print } = context;
  const { values } = parseArgs({ args, options: { for: { type: 'string' }, url: { type: 'string' }, 'token-stdin': { type: 'boolean' }, 'cli-path': { type: 'string' }, 'host-id': { type: 'string' }, 'herdr-workspace': { type: 'string' }, interval: { type: 'string' }, 'proof-workflow': { type: 'string' }, 'smoke-workflow': { type: 'string' }, 'reviewer-profile': { type: 'string' }, 'producer-timeout': { type: 'string' }, 'replace-supervisor': { type: 'boolean' } }, allowPositionals: false });
  if (!values['token-stdin']) throw new Error('Use master init --token-stdin so the coordinator credential is not stored in shell history');
  const masterToken = await readSecretFromStdin(10_000); if (!masterToken) throw new Error('Master coordinator credential is required; setup made no changes');
  if (values.for) {
    const config = await loadStoredMasterConfig(root);
    const response = await fetch(`${config.url}/api/principals`, { headers: { Authorization: `Bearer ${masterToken}` } });
    if (!response.ok || !(await response.json()).principals?.some((person: any) => person.id === values.for && person.sessionKind === 'human')) throw new Error('--for must name a person principal (sessionKind: human)');
    // Register another dispatch scope on the existing loop, preserving its identities and supervisor.
    config.people = [...new Set([...(config.people ?? []), values.for])];
    await atomicPrivateWrite(resolve(stateDirectory(root), 'master.json'), config);
    return print({ person: values.for, people: config.people, loop: 'shared' });
  }
  chooseInstallLayout(root); // GY-3711: the one install-time choice of names, before anything is written.
  const run = { ...(values.interval ? { intervalSeconds: Number(values.interval) } : {}), ...(values['proof-workflow'] ? { proofWorkflow: values['proof-workflow'] } : {}), ...(values['smoke-workflow'] ? { smokeWorkflow: values['smoke-workflow'] } : {}),
    ...(values['reviewer-profile'] ? { reviewerProfile: values['reviewer-profile'] } : {}), ...(values['producer-timeout'] ? { producerTimeoutMinutes: Number(values['producer-timeout']) } : {}) };
  // GY-1641: with no --url, MAINWORKS_URL or connection file, the server master.json records (the port the install bound), not the default one.
  const url = values.url ?? (setting('URL') || connection ? base : await recordedMasterUrl(root) ?? base);
  const installed = await setupMaster(root, { url, token: masterToken, cliPath: resolve(values['cli-path'] ?? await context.activeCliPath()), hostId: values['host-id'] ?? context.individualHostId(), herdrWorkspace: values['herdr-workspace'], ...(Object.keys(run).length ? { run } : {}), installSupervisor: true, replaceSupervisor: !!values['replace-supervisor'] });
  const fleet = await initialFleetProposal(await loadMasterConfig(root), masterToken);
  return print({ ...installed, fleet });
}
