// Trusted V3 ScenarioProducer prerequisite. Start from the installed release, never the proposed tree.
import { mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { featureMapCaseId } from '../app-feature-check.js';
import { gateChecks, gateLimitMs } from '../batch-gate.js';
import { defaultChildRun } from '../child-runner.js';
import { runMergeTrial, type MergeTrialInput } from '../merge-writer/executor.js';
import { neverRan, type TrialE2eCase } from '../merge-writer/e2e-trial.js';
import { readShardHosts, type HostReading } from '../merge-writer/remote-shards.js';
import { repositoryTrialImageTag, trialDockerfile } from '../merge-writer/repository-trial-image.js';
import { trialImage } from '../merge-writer/trial-container.js';
import { gateTrialKey } from '../merge-writer/trial-load.js';
import { maskSecrets } from '../redaction.js';
import { releaseCore } from './batch-gate-ports.js';
import { caseFailed, lines } from './catalog-shards.js';

const sha = /^[0-9a-f]{40}$/;
// Approved SSH aliases for Docker shard and case execution. Only the trusted producer environment names them.
const sshAlias = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** The most characters of a failing step, and of each output line, and the most output lines, one diagnostic carries. */
const stepChars = 300, outputChars = 160, outputTail = 5;
/** Untrusted case text made safe for the private log: terminal escapes and control characters removed, secrets masked, one bounded line. */
function bounded(text: string, limit: number): string {
  const flat = maskSecrets(text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit - 1) + '…' : flat;
}

/**
 * One concise line for a case that did not pass: missing or deferred evidence and cases that never ran are named apart from
 * actual failures, and an actual failure names its failing step and the last lines of its output, redacted and bounded.
 */
export function caseDiagnostic(proof: string, entry: TrialE2eCase | undefined): string {
  if (!entry) return proof + ': missing evidence: the trial returned no result for this case';
  if (entry.missing) return proof + ': missing evidence: the candidate holds no case file for it';
  if (entry.deferred) return proof + ': deferred evidence: the case was not run, so it neither passed nor failed';
  const step = entry.failingStep ? bounded(entry.failingStep, stepChars) : '';
  if (entry.hostFailure) return proof + ': not run: the case could not start' + (step ? ': ' + step : '');
  if (neverRan(entry.failingStep) || (entry.executed === 0 && entry.failed === 0)) return proof + ': not run' + (step ? ': ' + step : ': no step executed');
  const output = (entry.output ?? []).slice(-outputTail).map(line => bounded(line, outputChars)).filter(Boolean);
  return proof + ': failed' + (step ? ' at ' + step : '') + (output.length ? ' | output: ' + output.join(' / ') : '');
}

/** MW_CANDIDATE_HOSTS: space-separated simple SSH aliases. Unset or blank means this machine only. */
function candidateHosts(value: string | undefined): string[] {
  const hosts = (value ?? '').split(' ').filter(Boolean);
  hosts.forEach((host, index) => {
    if (!sshAlias.test(host) || host.includes('..') || host === 'local' || host === 'localhost' || hosts.indexOf(host) !== index)
      throw new Error('MW_CANDIDATE_HOSTS entry ' + (index + 1) + ' is not a distinct simple SSH alias');
  });
  return hosts;
}

/** The trial's remote settings. Every host reading goes through `read`, which answers no name the operator did not approve. */
function candidateRemote(hosts: readonly string[]): NonNullable<MergeTrialInput['remote']> {
  if (!hosts.length) return { hosts: [], read: async () => [] };
  const approved = new Set(hosts);
  const refused = (name: string): HostReading => ({ name, cores: 0, busy: 0, steal: 0, celsius: null, limit: Infinity, away: true, reason: 'not an approved candidate host' });
  return {
    hosts: [...hosts],
    read: async (names, transport) => {
      const allowed = [...new Set(names.filter(name => approved.has(name)))];
      const readings = await readShardHosts(allowed, defaultChildRun, availableParallelism(), transport);
      const byName = new Map(allowed.map((name, index) => [name, readings[index + 1]!]));
      return [readings[0]!, ...names.map(name => byName.get(name) ?? refused(name))];
    },
  };
}

// Trial image tags include the checkout path. This checkout is unique to one invocation.
async function installedTrial(input: MergeTrialInput) {
  const file = await defaultChildRun('git', ['show', input.mergeSha + ':' + trialDockerfile], { cwd: input.root }).catch(() => null);
  const tag = file === null ? null : repositoryTrialImageTag(input.root, trialImage(), file);
  try {
    return await runMergeTrial(input);
  } finally {
    if (tag) await defaultChildRun('docker', ['image', 'rm', tag], { timeoutMs: 60_000 }).catch(() => {});
  }
}

export async function candidateGate(baseTip: string, env: NodeJS.ProcessEnv, trial = installedTrial) {
  const { MW_SCENARIO_TREE: tree, MW_REVISION: mergeSha, MW_ENVIRONMENT, MW_PROOFS } = env;
  if (MW_ENVIRONMENT !== 'candidate' || !tree || !isAbsolute(tree) || !mergeSha || !sha.test(mergeSha) || !sha.test(baseTip))
    throw new Error('Expected a V3 candidate checkout and exact candidate and verified commit IDs');
  // Validate before any checkout or dispatch. Never derive hosts from telemetry, candidate files or secrets.
  const hosts = candidateHosts(env.MW_CANDIDATE_HOSTS);
  const proofs: string[] = JSON.parse(MW_PROOFS ?? '');
  const bound = proofs.filter(p => p.startsWith('e2e:')).map(p => p.slice(4).replace(/@sha256:[0-9a-f]{64}$/, ''));
  const scratch = mkdtempSync(join(tmpdir(), 'mw-candidate-gate-'));
  const root = join(scratch, 'repo');
  try {
    // Share only the private scenario Git store. Tracked paths such as node_modules cannot become host mounts.
    await defaultChildRun('git', ['-C', tree, 'worktree', 'add', '--quiet', '--no-checkout', '--detach', root, 'HEAD']);
    const git = async (...args: string[]) => (await defaultChildRun('git', args, { cwd: root })).trim();
    if (await git('rev-parse', 'HEAD') !== mergeSha) throw new Error('Candidate HEAD differs from MW_REVISION');
    await git('merge-base', '--is-ancestor', baseTip, mergeSha);
    const core = (rev: string) => releaseCore(file => git('show', rev + ':' + file));
    const required = await core(baseTip);
    if (!required.length) throw new Error('Verified release has no gate cases');
    const files = (await git('diff', '--no-renames', '--name-only', '-z', baseTip, mergeSha)).split('\0');
    // V3 supplies bound cases in MW_PROOFS. Keep the verified set even if the proposal removes one.
    const checks = await gateChecks({
      core: async rev => [...required, ...await core(rev), ...bound],
      catalog: async rev => (await Promise.all([baseTip, rev].map(id => git('ls-tree', '--name-only', id + ':e2e/cases'))))
        .flatMap(output => lines(output))
        .filter(file => file.endsWith('.json')).map(file => file.slice(0, -5)),
    }, { merges: [] }, mergeSha, [], files);
    const cases = checks.filter(check => check.startsWith('e2e:'));
    for (const proof of cases) {
      const id = proof.slice(4);
      if (id === featureMapCaseId) continue;
      if (!/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error('Invalid case ID');
      const spec = JSON.parse(await git('show', mergeSha + ':e2e/cases/' + id + '.json'));
      if (spec.secrets?.length || (spec.environment && spec.environment !== 'local'))
        throw new Error('Requires separate protected environment for ' + proof);
    }
    const input: MergeTrialInput = {
      key: gateTrialKey, root, base: join(scratch, 'worktrees'), baseTip, mergeSha,
      changedFiles: [], boundOnly: true, proofs: cases, proofFiles: [], e2eProofs: cases,
      // Default: no host and a reader that answers none. Configured: the approved aliases and a reader that probes only them.
      remote: candidateRemote(hosts), timeoutMs: gateLimitMs,
      environment: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: scratch },
    };
    const result = await trial(input);
    const failed = cases.filter(proof => {
      const entry = result.e2e?.find(e => e.proof === proof);
      return !entry || entry.deferred || caseFailed(entry);
    });
    if (result.build !== 'pass' || result.tests.failed.length || failed.length) {
      console.error('Candidate gate failed', ...(result.build === 'pass' ? [] : ['build']), ...result.tests.failed, ...failed);
      // Private operator diagnostic: each case that did not pass, with its failing step where the trial named one.
      for (const proof of failed) console.error('  ' + caseDiagnostic(proof, result.e2e?.find(e => e.proof === proof)));
      return 1;
    }
    console.log('Candidate gate passed', mergeSha, ...cases);
    return 0;
  } finally {
    await defaultChildRun('git', ['-C', tree, 'worktree', 'remove', '--force', root]).catch(() => {});
    rmSync(scratch, { recursive: true, force: true });
  }
}
