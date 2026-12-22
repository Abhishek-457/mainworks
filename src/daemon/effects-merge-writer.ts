// Concern: the merge writer's ports, split from effects-production.ts (GY-5291) — the control-plane merge executor's reads over the coordinator checkout, its records, notes and case runs through the plane, the batch gate's runners, and the re-land and attestation the operator agent identity files.
import type { DaemonEffects } from './effects.js';
import { mergeRecordKey, mergeWriterReads, type GithubCallsOptions } from './cycle-merge-writer.js';
import type { ChildRun } from '../child-runner.js';
import type { MasterConfig } from '../master/profiles.js';
import type { Work } from '../model.js';
import { mergeCandidateHoldCause } from '../merge-writer/executor.js';
import type { RelandInput } from '../merge-writer/serve-revert.js';
import { runServedPreviewCases } from '../merge-writer/served-previews.js';
import { catalogHosts, warmCommitOnHosts } from '../merge-writer/remote-shards.js';
import { worktreeRoot } from '../install/worktree-root.js';
import { ensureTrialImage } from '../install/trial-image.js';
import { installDirectory } from '../install/secrets.js';
import { installIdFor } from '../install/types.js';
import { deployBranch, deployProject } from '../deploy-commands.js';
import { intentInput } from '../master/autonomy.js';
import { runOnboardingTime } from '../onboarding-time.js';
import { readServeRecord, serveRecordPath } from '../serve-app.js';

/**
 * The merge writer's ports of one coordinator process, over its checkout `root`, its live configuration `current`, its
 * command runner, the coordinator's mutation, the cycle's snapshot and the master's own operator-agent call.
 *
 * `mergeWriter` is an accessor: each access reads the configuration as it stands then, so the ports follow a
 * configuration the loop reloads. daemonEffects therefore defines these members in by their own descriptors — a
 * spread would read the accessor once, at construction, and hold those ports for the process's life.
 */
export function mergeWriterPorts(deps: {
  root: string;
  current: () => MasterConfig;
  run: ChildRun;
  mutate: (path: string, data: unknown, requestId?: string) => Promise<any>;
  snapshot: () => Promise<{ work: Work[]; now: string }>;
  /** GY-4070: the loop's cursor, on which the merge writer's reads count the GitHub API calls they make. */
  github?: GithubCallsOptions;
  /** One call as the master's own operator-agent identity — the identity that applies its decisions. */
  asOperatorAgent: (path: string, body: unknown, idempotencyKey?: string) => Promise<any>;
}): Pick<DaemonEffects, 'mergeWriter'> {
  const { root, current, run, mutate, asOperatorAgent } = deps;
  return {
    // The executor merges in this checkout's object store, pushes with the install's deploy key alone and records each step as the coordinator under one key per (step, commits).
    // GY-2990: it also reads the served commit's required-cases verdict beside the checkout, and
    // files a reverted item's re-land as the master's operator-agent identity — only while the
    // live configuration names that identity, like the rework beside it.
    get mergeWriter() { const config = current();
      const reads = mergeWriterReads(config, root, run, { base: worktreeRoot(root, config), hold: async work => { const snapshot = await deps.snapshot(); return mergeCandidateHoldCause(snapshot.work.find(item => item.id === work.id), work, snapshot.work); }, record: (work, event) => mutate(`work/${work.id}/merge-record`, event, mergeRecordKey(work, event)), github: deps.github });
      const createWork = current().operatorAgent ? (input: RelandInput, idempotencyKey: string) => asOperatorAgent('work', input, idempotencyKey) : undefined;
      const note = (item: Pick<Work, 'id' | 'key'>, text: string, key: string) => mutate(`work/${item.id}/request`, { type: 'note', reason: text }, key);
      return { ...reads,
        ensureTrialImage: () => ensureTrialImage(),
        note,
        // GY-4732: record completed batch-gate E2E case runs with step evidence and screenshots.
        recordCaseRun: (id: string, body: unknown, key: string) => mutate(`scenarios/${encodeURIComponent(id)}/runs`, body, key),
        serveRecord: async () => { const record = readServeRecord(serveRecordPath(root)); if (!record?.commit) return null; const served = { commit: record.commit, check: record.check ?? null, url: record.url ?? null }; return served; },
        ...(createWork ? { createWork,
          attest: (work: Work, proof: string, reason: string, idempotencyKey: string) => asOperatorAgent(`work/${work.id}/evidence`, intentInput('attest', work, { proof, reason }), idempotencyKey) } : {}),
        gate: { root, repository: config.repository, previews: (commit: string) => runServedPreviewCases({ root, commit }), onboarding: (commit: string) => runOnboardingTime({ root, commit, builderRoot: root }), warmImage: (commit: string) => warmCommitOnHosts({ root, commit, run }), deploy: (commit: string) => deployProject(root, installDirectory(installIdFor(config.repository)), commit, (path, body) => mutate(path, body)), deployBranch: (branch: string, commit: string) => deployBranch(root, installDirectory(installIdFor(config.repository)), branch, commit), catalogHosts: (commit: string, deadline: number, signal?: AbortSignal) => catalogHosts({ root, commit, run, deadline, ...(signal ? { signal } : {}) }) },
      };
    },
  };
}
