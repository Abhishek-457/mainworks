// Concern: GY-5088 — an install for another repository on a host that runs Mainworks's own install
// records that install as its upstream and peers the two Leads with `master peer issue`.
import { resolve } from 'node:path';
import { atomicPrivateWrite, loadStoredMasterConfig } from '../master/config.js';
import { masterConfigSchema } from '../master/profiles.js';
import { preparePeerExchange } from '../master/confinement.js';
import { openMasterSession } from '../cli/master/session.js';
import { peerCommand } from '../cli/master/peers.js';
import type { CliContext } from '../cli/context.js';
import { mainworksRepository } from '../scenarios.js';
import { stateDirectory } from './layout.js';
import { hostInstallCheckouts } from './units.js';

/** `master peer issue --root OTHER`, run as ROOT's Master. */
async function issue(root: string, other: string) {
  const context = { id: 'peer', args: ['issue', '--root', other], print: (value: unknown) => value } as unknown as CliContext;
  await peerCommand(await openMasterSession(context, root));
}

/** Peers ROOT's install with Mainworks's install on this host and records it as ROOT's upstream; returns one line saying what happened. */
export async function peerWithMainworks(root: string): Promise<string> {
  const own = await loadStoredMasterConfig(root);
  if (own.repository.toLowerCase() === mainworksRepository) return 'this is Mainworks\'s own install';
  let mainworks: string | undefined;
  for (const checkout of hostInstallCheckouts()) {
    const stored = await loadStoredMasterConfig(checkout).catch(() => null);
    if (stored?.repository.toLowerCase() === mainworksRepository) { mainworks = checkout; preparePeerExchange(stored); break; }
  }
  if (!mainworks) return 'no Mainworks install on this host, so no upstream was recorded';
  preparePeerExchange(own);
  await issue(mainworks, root);
  await issue(root, mainworks);
  const config = await loadStoredMasterConfig(root), url = (await loadStoredMasterConfig(mainworks)).url;
  const peer = config.peers?.find(entry => entry.url === url)!;
  await atomicPrivateWrite(resolve(stateDirectory(root), 'master.json'), masterConfigSchema.parse({ ...config, upstream: { url, credentialFile: peer.tokenFile } }));
  return `Mainworks faults go to ${url}`;
}
