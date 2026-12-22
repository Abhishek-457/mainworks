import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { defineCommands, workMutation } from './registry.js';
import { setting } from '../setting.js';

const verifyHelp = [
  '  verify GY-N                  Run exactly the unit and integration proofs the item\'s',
  '                                criteria name on committed HEAD in a private trial, name others as',
  '                                outstanding, and record the result complete reports.',
  '                                A passing proof is run again against the base\'s sources',
  '                                with this change\'s tests; one that still passes there is',
  '                                reported unexercised and fails verify. A base run not',
  '                                made is recorded as indeterminate, with its reason',
  '                                --preserves PROOF  the proof guards behaviour that predates',
  '                                the change: it is not run against the base (repeatable)',
];

const checkHelp = [
  '  check NAME [GY-N]             Run the declared pre-merge check NAME on committed HEAD on the',
  '                                host, with its Compose services, as the merge trial runs it;',
  '                                prints its output and exits 1 when it fails. GY-N defaults to',
  '                                the item of the assigned mainworks/<key>-<epoch> branch',
  '  check trial [GY-N]            Run committed HEAD as its merge trial would on a free build',
  '                                machine and list every failing test and e2e step (optional',
  '                                earlier feedback; complete runs it on the final head if needed).',
  '                                E2E cases it cannot start within its time budget are listed as',
  '                                deferred to the merge trial, which runs them; a case that fails',
  '                                then passes on retry is listed as flaky',
];

const completeHelp = [
  '  complete GY-N EPOCH [--head [SHA]]  Submit the commit (the worktree\'s HEAD when no SHA is',
  '                                given) and end the lease; gates decide completion. The shared',
  '                                object store already holds it, so nothing is pushed. When no',
  '                                trial check passed on the submitted head, complete runs check',
  '                                trial on it first and submits only if it passes. A submission',
  '                                the control plane does not answer (its 120 s request bound, a',
  '                                dropped connection) is resent under one idempotency key for up',
  '                                to 10 minutes, so a slow plane strands no finished head. Reports',
  '                                what mainworks verify ran on HEAD and its outcome. Refused while',
  '                                GitHub requests are paused, it waits for the named reset and',
  '                                submits again (bounded). Preflight refuses a missing proof id,',
  '                                a missing feature E2E case, a base conflict, or a failing fast',
  '                                gate before submitting; the merge trial decides the rest.',
];

/**
 * Keeps what a blocked attempt had not committed (GY-1008), run from its own worktree: when the
 * checkout is the worktree registered for `epoch` and on its branch, uncommitted changes become one
 * WIP commit on it. Null when this checkout is not that attempt's — another checkout that happens
 * to have the same branch checked out included — so a blocker recorded from elsewhere touches nothing.
 * The commit is made unsigned and without hooks, as the attempt's own scratch record. When it still
 * cannot be made (the Git directory read-only, say) the changes stay in the worktree and the record
 * names its head, branch and path, so the next attempt's request still points at them.
 */
/** GY-5028: the cause an unclaim given no reason records. */
export const unclaimedWithoutReason = 'the worker unclaimed the lease from the CLI without a reason';

export function keepBlockedWork(work: { key: string; workspaces?: { epoch: number; branch: string; path: string }[] }, epoch: number, cwd = process.cwd()) {
  const git = (...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const workspace = work.workspaces?.find(entry => entry.epoch === epoch);
  const branch = git('symbolic-ref', '--short', 'HEAD').stdout?.trim();
  if (!workspace || !branch || branch !== workspace.branch || !sameDirectory(git('rev-parse', '--show-toplevel').stdout?.trim(), workspace.path)) return null;
  const described = { branch, path: workspace.path };
  const head = () => git('rev-parse', 'HEAD').stdout.trim();
  if (!git('status', '--porcelain').stdout?.trim()) return { state: 'clean' as const, commit: head(), ...described, detail: 'the worktree held no uncommitted change; every commit of the attempt is on its branch' };
  const added = git('add', '-A');
  const committed = added.status === 0 ? git('-c', 'user.name=Mainworks', '-c', 'user.email=mainworks@localhost', '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', `WIP: ${work.key} attempt ${epoch} blocked`) : added;
  if (committed.status === 0) return { state: 'committed' as const, commit: head(), ...described, detail: 'uncommitted changes were committed on the attempt branch, unpushed' };
  const tip = head();
  return { state: 'not-applicable' as const, ...(/^[0-9a-f]{40}$/.test(tip) ? { commit: tip } : {}), ...described,
    detail: `uncommitted changes could not be committed and were left in the worktree on top of its head: ${(committed.stderr || committed.stdout || '').trim()}`.slice(0, 500) };
}

/** Whether two paths name the same directory, links resolved; false when either is missing. */
function sameDirectory(a: string | undefined, b: string) {
  if (!a) return false;
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
}

/** The candidate a run actually tested: the producer request the session was launched for, or else the checkout's own HEAD. */
export type TestedBinding = { source: string; sha: string; baseSha?: string; policyRevision?: number };

/**
 * What the evidence was produced against. A producer session carries its request's exact
 * key@sha@baseSha@policyRevision in MAINWORKS_PRODUCER_BINDING (src/producer.ts); any other caller
 * tested the commit its checkout holds.
 */
function testedBinding(key: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): TestedBinding | null {
  const request = /^([^@]+)@([0-9a-f]{40})@([0-9a-f]{40})@(\d+)$/.exec(setting('PRODUCER_BINDING', env) ?? '');
  if (request && request[1] === key) return { source: `the producer request for ${key}`, sha: request[2], baseSha: request[3], policyRevision: Number(request[4]) };
  const head = spawnSync('git', ['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return head.status === 0 && /^[0-9a-f]{40}$/.test(head.stdout.trim()) ? { source: `the checkout HEAD in ${cwd}`, sha: head.stdout.trim() } : null;
}

/**
 * Evidence names the candidate it was produced for. A file that leaves out `sha`, `baseSha` or
 * `policyRevision` gets them from the item's current candidate and policy revision, but only when
 * that candidate is the one the run tested: the producer request's exact tuple, or the checkout's
 * HEAD. A field is defaulted only when that binding records it: a checkout records its head alone,
 * so there the file must name its baseSha and policyRevision. A candidate that moved after the run
 * is refused rather than stamped onto an untested head.
 * A value the file carries is sent as written, and the control plane still refuses evidence for
 * anything but the current candidate.
 */
function bindEvidence(input: unknown, work: { key: string; candidate?: { sha?: string | null; baseSha?: string | null } | null; policyRevision?: number }, tested: TestedBinding | null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Evidence must be a JSON object');
  const evidence = { ...input as Record<string, unknown> };
  const missing = (name: string) => evidence[name] === undefined || evidence[name] === null || evidence[name] === '';
  const omitted = ['sha', 'baseSha', 'policyRevision'].filter(missing);
  if (!omitted.length) return evidence;
  const name = `so the evidence file must name its ${omitted.join(', ')}`;
  if (!work.candidate?.sha || !work.candidate.baseSha) throw new Error(`${work.key} has no observed candidate yet, ${name}`);
  if (typeof work.policyRevision !== 'number') throw new Error(`${work.key} reports no policy revision, ${name}`);
  if (!tested) throw new Error(`Nothing records which head this evidence tested (no producer request and no git checkout here), ${name}`);
  const unrecorded = omitted.filter(field => tested[field as keyof TestedBinding] === undefined);
  if (unrecorded.length) throw new Error(`${tested.source} records only the head the run tested, not its ${unrecorded.join(' or ')}, so the evidence file must name its ${unrecorded.join(', ')} (a producer request binds all three)`);
  const current = { sha: work.candidate.sha, baseSha: work.candidate.baseSha, policyRevision: work.policyRevision };
  const expected: Record<string, unknown> = { sha: tested.sha, baseSha: tested.baseSha, policyRevision: tested.policyRevision, ...Object.fromEntries(['sha', 'baseSha', 'policyRevision'].filter(field => !missing(field)).map(field => [field, evidence[field]])) };
  for (const field of ['sha', 'baseSha', 'policyRevision'] as const)
    if (expected[field] !== undefined && expected[field] !== current[field])
      throw new Error(`${work.key}'s current ${field} is ${current[field]}, but the evidence was produced for ${expected[field]} (${missing(field) ? tested.source : 'the evidence file'}); the candidate moved after the run, ${name} or run the proof again on the current candidate`);
  for (const field of omitted) evidence[field] = current[field as keyof typeof current];
  return evidence;
}

/** The worker protocol on one claimed item: lease, blockers, submission and evidence. */
export const leaseCommands = defineCommands([
  {
    name: 'claim',
    scope: 'work',
    help: ['  claim GY-N                   Acquire a two-minute lease; returns epoch'],
    run: async (context, work) => context.print(await workMutation(context, work)('claim', {})),
  },
  {
    name: 'heartbeat',
    scope: 'work',
    help: ['  heartbeat GY-N EPOCH          Extend current lease (refused once the epoch is submitted)'],
    run: async (context, work) => context.print(await workMutation(context, work)('heartbeat', { epoch: Number(context.args[0]) })),
  },
  {
    name: 'unclaim',
    scope: 'work',
    help: ['  unclaim GY-N EPOCH [REASON]   Release current lease, recording REASON as why the attempt ended',
           '  unclaim GY-N EPOCH --not-started REASON',
           '                                The same, for an attempt whose session found no machine with room: it counts as no attempt'],
    // GY-5028: an unclaim always records why the attempt ended, a default when no reason is given.
    run: async (context, work) => {
      const notStarted = context.args[1] === '--not-started', rest = notStarted ? context.args.slice(2) : context.args.slice(1);
      context.print(await workMutation(context, work)('release', { epoch: Number(context.args[0]), ...(notStarted ? { notStarted: true as const } : {}), cause: rest.join(' ').trim() || unclaimedWithoutReason }));
    },
  },
  {
    name: 'register',
    scope: 'work',
    help: ['  register GY-N file.json       Register a Herdr/external workspace'],
    run: async (context, work) => context.print(await workMutation(context, work)('workspace', JSON.parse(await readFile(context.args[0], 'utf8')))),
  },
  {
    name: 'blocked',
    scope: 'work',
    help: ["  blocked GY-N EPOCH [--finished] REASON", "                                Set blocker and end this attempt, keeping uncommitted work", "                                as a WIP commit; the loop clears routine causes itself; '-' clears.", "                                --finished, from this worktree, also records its HEAD as finished", "                                work: after the unblock the loop itself re-runs complete's", "                                verification and submits that head, with no worker session"],
    // A blocker ends the attempt (GY-1008): what it had not committed is kept first, as a WIP commit
    // on its own branch, so the next attempt's request can name it.
    // GY-3335: `--finished` records the head that attempt finished at — a complete that failed on
    // the host, not the change — which the loop resubmits itself once the blocker is cleared.
    run: async (context, work) => {
      const rest: string[] = []; let finished = false;
      for (const argument of context.args) {
        if (argument === '--finished') { finished = true; continue; }
        rest.push(argument);
      }
      const epoch = Number(rest[0]), reason = rest[1] === '-' ? null : rest.slice(1).join(' ');
      const partialWork = reason ? keepBlockedWork(work, epoch) : null;
      if (finished && (!reason || !partialWork?.commit))
        throw new Error(`--finished records the head this attempt finished at, so it runs from ${work.key} attempt ${epoch}'s own worktree with a reason; run plain blocked GY-N EPOCH REASON instead`);
      return context.print(await workMutation(context, work)('blocked', { epoch, reason, ...(partialWork ? { partialWork } : {}), ...(finished && partialWork?.commit ? { finishedHead: partialWork.commit } : {}) }));
    },
  },
  {
    name: 'defer',
    scope: 'work',
    help: ['  defer GY-N EPOCH NOT-BEFORE REASON  End this attempt of a post-deploy follow-up whose reading',
      '                                cannot exist yet; dispatch waits for NOT-BEFORE, no blocker'],
    run: async (context, work) => {
      const [epoch, notBefore, ...reason] = context.args;
      return context.print(await workMutation(context, work)('defer', { epoch: Number(epoch), notBefore, reason: reason.join(' ') }));
    },
  },
  {
    name: 'verify',
    scope: 'work',
    help: verifyHelp,
    run: async (context, work) => (await import('./verify.js')).verifyCommand.run(context, work),
  },
  {
    name: 'check',
    help: checkHelp,
    run: async (context, work) => (await import('./check.js')).checkCommand.run(context, work),
  },
  {
    name: 'complete',
    scope: 'work',
    help: completeHelp,
    run: async (context, work) => (await import('./complete.js')).completeCommand.run(context, work),
  },
  {
    name: 'evidence',
    scope: 'work',
    help: ['  evidence GY-N file.json       Submit evidence (trust follows credential); sha, baseSha and',
      '                                policyRevision default to the current candidate and policy',
      '                                when it is the head the run tested (a producer request binds all',
      '                                three; a checkout outside one binds only sha)'],
    run: async (context, work) => context.print(await workMutation(context, work)('evidence', bindEvidence(JSON.parse(await readFile(context.args[0], 'utf8')), work, testedBinding(work.key)))),
  },
  {
    name: 'revoke',
    scope: 'work',
    help: ['  revoke GY-N file.json         Withdraw trusted evidence for a candidate (producer/operator)'],
    run: async (context, work) => context.print(await workMutation(context, work)('revoke', JSON.parse(await readFile(context.args[0], 'utf8')))),
  },
]);
