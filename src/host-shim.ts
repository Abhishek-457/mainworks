// Concern: GY-3412 — mainworks-host-shim, the only command this machine's SSH key may run on a host
// (authorized_keys restrict,command=…, written by `mainworks host prepare`). Runs as unprivileged
// gy-compute with rootless Docker and answers fixed verbs with validated arguments:
//   probe | receive-pack REPO SHA | receive-image (IMAGE | BASE [ID [check]] | RUN FILE IMAGE ID [check])
//   prepare-run REPO SHA IMAGE | run-shard RUN INDEX | run-e2e RUN INDEX | fetch-records RUN INDEX
//   run-check RUN | clean RUN | run-session RUN | update-shim DIGEST | share | unshare | share-key | share-sessions TOTAL
// GY-3879: a shared key (--home) is refused update-shim, share, unshare, share-key and share-sessions, and never re-tags another install's image.
// Containers get no Docker socket, seccomp/system paths unconfined (mainworks-trial AppArmor where enabled; GY-3549);
// shards have --network=none, e2e cases use bridge (GY-4140), and Compose checks stay within their run directory.
import { hostShimDigest, hostShimVerbs } from './host-shim-script.js';
export { cpuSysfs, hostProbeScript, hostShimDigest, hostShimScript, hostShimScriptWithSigner, hostShimVerbs, noSessionSlotExit, shippedShares, yieldedShareLine } from './host-shim-script.js';

/** The verbs a merge trial uses: a host whose shim lacks any of them (and every older form the coordinator still speaks) takes no shards until prepare runs again there. */
export const trialVerbs = hostShimVerbs.filter(verb => !/^(?:run-session|update-shim|shares?|run-e2e):/.test(verb));
/** GY-3804: older verb revisions the coordinator still speaks beside the current one in `hostShimVerbs`. */
const olderTrialVerbs: Readonly<Record<string, readonly string[]>> = {
  'probe:3': ['probe:2', 'probe:1'], 'probe:2': ['probe:1'], 'prepare-run:2': ['prepare-run:1'], 'receive-image:3': ['receive-image:2', 'receive-image:1'], 'receive-image:4': ['receive-image:3', 'receive-image:2', 'receive-image:1'],
  'run-shard:3': ['run-shard:2'], 'run-shard:4': ['run-shard:3', 'run-shard:2'], 'run-shard:5': ['run-shard:4', 'run-shard:3', 'run-shard:2'], 'run-shard:6': ['run-shard:5', 'run-shard:4', 'run-shard:3', 'run-shard:2'],
};
type ShimProbe = { shim: string | null; verbs: string[] | null };
/** Shims released before the probe listed its verbs, by digest: the verbs each speaks (GY-3549's shim). */
export const legacyShimVerbs: Record<string, readonly string[]> = {
  '90b5bdaa66f84f53f7dbc87ef089f17051c1e230900a4248ffb76ecb8d2315d6': ['probe:1', 'receive-pack:1', 'receive-image:1', 'prepare-run:1', 'run-shard:2', 'fetch-records:1', 'clean:1'],
};
/** The verbs a probed shim speaks: its probe's verbs line, else what its digest is known to speak. */
export const probeShimVerbs = (probe: ShimProbe): readonly string[] =>
  probe.verbs ?? (probe.shim === hostShimDigest ? hostShimVerbs : probe.shim ? legacyShimVerbs[probe.shim] : undefined) ?? [];
const supportsVerb = (verb: string) => (verbs?: readonly string[] | null) => !verbs || verbs.includes(verb);
const probeSpeaks = (verb: string) => (probe: ShimProbe) => probeShimVerbs(probe).includes(verb);
/** GY-3804: whether a host's probed verbs accept the commit-keyed v2 warm image tag (absent verbs default to v2). */
export const supportsWarmImageV2 = (verbs?: readonly string[] | null) =>
  !verbs || ((verbs.includes('receive-image:2') || verbs.includes('receive-image:3')) && verbs.includes('prepare-run:2'));
/** GY-3825: whether a host's probed verbs accept check service images over receive-image:3 (absent verbs default to current). */
export const supportsCheckImages = supportsVerb('receive-image:3');
/** GY-3928: whether a host's probed verbs accept the GY-3914 per-run nonce on run-shard and return its nonce-authenticated verdict (absent verbs default to current). */
export const supportsRunShardNonce = supportsVerb('run-shard:3');
/** GY-4150: whether a probed helper counts trial slots in gy-compute's shared pool rather than per install. */
export const hasSharedTrialSlots = probeSpeaks('run-shard:4');
/** GY-4348: whether a probed helper runs trial containers without a fixed --memory cap. */
export const hasUncappedTrialMemory = probeSpeaks('run-shard:5');
/** GY-4140: whether a host's probed verbs run e2e cases on the bridge network (absent verbs default to current); a host without it runs none, and readiness never depends on it. */
export const supportsNetworkedE2e = supportsVerb('run-e2e:1');
/** GY-4255: whether a host's probed verbs report per-CPU heat limits and accept per-host hotCelsius overrides (absent verbs default to current). */
export const supportsHeatLimit = supportsVerb('probe:2');
/** GY-3952: the verbs this release speaks that a probed helper lacks; a coordinator updates a helper only for one of these, never for its digest alone. */
export const missingHelperVerbs = (probe: ShimProbe) => hostShimVerbs.filter(verb => !probeSpeaks(verb)(probe));
/** The trial verbs a shim lacks, by what its probe printed: its verbs line, else what its digest is known to speak. */
export const missingTrialVerbs = (probe: ShimProbe, required: readonly string[] = trialVerbs) =>
  required.filter(verb => ![verb, ...olderTrialVerbs[verb] ?? []].some(speaks => probeSpeaks(speaks)(probe)));
