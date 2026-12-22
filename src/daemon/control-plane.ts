// Concern: GY-3199, GY-3233, GY-3249, GY-3693 — the control plane's own faults, as the loop sees them. The deploy
// watch keeps .mainworks/control-plane.json; this step reads it each cycle, and the cycle hands it
// the steps that ran past their timeout; the merge writer hands it trial-host faults; the batch gate hands it
// the host causes its runs hit (GY-5085). A fault belongs to Mainworks, not to the managed
// repository: it is filed once to the configured upstream install (`upstream` in master.json),
// into this install only when it manages Mainworks itself (adding an observation note to any open
// or recently done item with the same faultKey instead of filing a duplicate), and otherwise raised
// as one attention line — never filed again per cycle. Once a day it reports the staleness the record shows.
import { readConfig } from '../model/repository-policy.js';
import { createHash, randomUUID } from 'node:crypto';
import { controlPlaneRecordPath, controlPlaneStaleLines, readControlPlaneRecord, type ControlPlaneRecord } from '../deploy-watch.js';
import type { Work } from '../model.js';
import { readCredentialFile } from '../private-file.js';
import { serverOrigin } from '../repository-setup.js';
import { mainworksRepository } from '../scenarios.js';
import type { MasterConfig } from '../master/profiles.js';
import { actionLine, message, storeAction } from './state.js';
import type { Cycle } from './cycle.js';
import { repairedProof } from '../model/unproduced-attestation.js';

/** How long a failed upstream filing waits before the loop asks again. */
const upstreamRetryMs = 3_600_000;
/** GY-3693: how long after a repair item is delivered or closed before the same fault files a new item. */
const faultCooldownMs = 24 * 60 * 60_000;

/**
 * The bug item every fault the loop files is built from (GY-3160, GY-3365, GY-3693): the batch gate's flakes,
 * known reds and diagnostics, and the control plane's own faults. AC-1 binds a new pinning test,
 * which fails on the base, so the bug trial reproduces the defect there; AC-2 binds an E2E case,
 * so the item meets the filing rule that every bug owes an e2e proof. Mainworks's own filings bind
 * work-item-intake, an existing case that passes on any base; a gate filing in any other repository
 * binds that repository's own case instead (GY-3568). Every item carries a `faultKey` so repeats
 * add an observation note to the existing item instead of filing duplicates.
 */
const defaultPinText = 'The fault is fixed at its cause, not skipped or weakened; a new test pins it and fails without the fix';
/** GY-3821: flaky-check items tell their Builder how to pin a race deterministically through a test seam. */
const flakyPinText = 'The fault is fixed at its cause, not skipped or weakened; a new test pins it and reproduces the race by injecting the one condition the test waits on through a test seam, never by loading the host or lengthening a wait, timeout or poll bound, and fails on the base tip on every run';

const faultItem = (input: { faultKey: string; title: string; description: string; proof: string; reason: string; type?: 'bug' | 'chore'; priority?: number; ac1Text?: string; plannedFiles?: string[]; repaired?: { text: string; proof: string }; e2e?: { proof: string; clause: string } }) => {
  const e2e = input.e2e ?? { proof: 'e2e:work-item-intake', clause: 'creating a work item still works' };
  return {
  faultKey: input.faultKey,
  title: input.title.slice(0, 200), type: input.type ?? ('bug' as const), priority: input.priority ?? 1, description: input.description, dependencies: [],
  ...(input.plannedFiles?.length ? { plannedFiles: input.plannedFiles } : {}),
  why: 'A fault in Mainworks slows or stops delivery for everyone using this install until it is fixed.',
  simplest: 'Fix the one cause the description names and pin it with a test; nothing else changes.',
  criteria: [
    // AC-1 never repeats the title: a title like "… on the install for X" reads as a live-install observation the filing refuses.
    { id: 'AC-1', text: input.ac1Text ?? defaultPinText, proofs: [input.proof] },
    input.repaired
      ? { id: 'AC-2', text: `${input.repaired.text} and ${e2e.clause}`, proofs: [input.repaired.proof, e2e.proof] }
      : { id: 'AC-2', text: `${e2e.clause[0]!.toUpperCase()}${e2e.clause.slice(1)}`, proofs: [e2e.proof] },
  ],
  reason: input.reason };
};

/** The bug item a failed control-plane upgrade files: one item per failed step (GY-3693). */
export function controlPlaneUpgradeItem(record: ControlPlaneRecord) {
  const step = record.failedStep ?? 'an unknown step', verified = record.verified ?? 'an unknown commit';
  // GY-5336: the stderr naming the cause comes after the long install command line, so keep the tail.
  const reason = record.failedReason ?? 'no reason recorded';
  const shownReason = reason.length > 1500 ? `…${reason.slice(-1500)}` : reason;
  return faultItem({
    faultKey: `control-plane-upgrade:${step}`,
    title: `Control-plane upgrade stuck at ${step}`,
    description: `The daily control-plane upgrade to the verified Mainworks commit ${verified.slice(0, 12)} fails at ${step}: ${shownReason}. The install keeps running ${record.commit?.slice(0, 12) ?? 'its previous version'} and retries about hourly; .mainworks/control-plane.json carries the record and master status shows it. Fix the upgrade's cause — the failed step and reason above — so the install runs the latest verified commit again.`,
    proof: 'unit:control-plane-upgrade-pinned',
    repaired: { text: 'The install again runs the latest verified Mainworks commit within a day of its publishing', proof: 'manual:control-plane-current' },
    reason: 'Filed by the master loop from the control-plane update record (GY-3199)',
  });
}

/** The bug item a loop step that ran past its timeout files upstream. */
export const stepStallItem = (step: string, repository: string) => faultItem({
  faultKey: `loop-step-stall:${step}`,
  title: `Loop ${step} step stalls past its timeout`,
  description: `The master loop's ${step} step on the install for ${repository} ran past its cycle timeout. The loop logs the stall each cycle in its journal; find what the step waits on and bound it.`,
  proof: 'unit:loop-step-bounded',
  reason: 'Filed by the master loop from a stalled cycle step (GY-3233)',
});

/** GY-5230: the bug item `mainworks sre report-fault` files upstream after redaction. */
export function sreFaultItem(input: { title: string; description: string; reason: string; faultKey?: string }): FaultItem {
  const hash = createHash('sha256').update(`${input.title}\0${input.description}`).digest('hex').slice(0, 16);
  return faultItem({
    faultKey: input.faultKey ?? `sre-fault:${hash}`,
    title: input.title,
    description: input.description,
    proof: 'unit:sre-fault-pinned',
    reason: input.reason,
  });
}

/** Every fault item the loop files is one faultItem. */
export type FaultItem = ReturnType<typeof faultItem>;

/** When a terminal item reached done (delivered or closed), in ms. */
const doneAt = (item: Pick<Work, 'stageEnteredAt' | 'updatedAt' | 'delivery' | 'observation' | 'closure'>) =>
  Date.parse(item.closure?.at ?? item.delivery?.mergedAt ?? item.observation?.mergedAt ?? item.stageEnteredAt ?? item.updatedAt);

/**
 * GY-3693: the standing repair item for `faultKey` — any open item with that fault key, else the
 * most recently delivered or closed item with that fault key within the last 24 hours.
 * GY-3973: `openOnly` leaves the done ones out.
 */
function existingFaultItem(work: readonly Work[], faultKey: string, now: number, openOnly = false): Work | null {
  const matching = work.filter(item => item.faultKey === faultKey);
  const open = matching.find(item => item.stage !== 'done');
  if (open || openOnly) return open ?? null;
  const recent = matching
    .filter(item => { const at = doneAt(item); return Number.isFinite(at) && now - at < faultCooldownMs; })
    .sort((a, b) => doneAt(b) - doneAt(a));
  return recent[0] ?? null;
}

/**
 * GY-3693: the one shared filing helper for loop- and release-check-filed repair items.
 * Before filing, looks for an item with the same `faultKey` that is open, or reached done
 * (delivered or closed) within the last 24 hours, and records an observation note on it instead.
 * GY-3973: `openOnly` — a recurrence after its recorded item is done — notes an open item only.
 */
export async function fileLoopFault<Item extends { faultKey: string } = FaultItem>(
  ports: {
    work: readonly Work[];
    now: number;
    createWork?: (input: Item, idempotencyKey: string) => Promise<{ key?: string } | null>;
    note?: (item: Pick<Work, 'id' | 'key'>, text: string, idempotencyKey: string) => Promise<unknown>;
  },
  item: Item,
  observation: string,
  idempotencyKey = item.faultKey,
  openOnly = false,
): Promise<{ action: 'noted'; item: string } | { action: 'filed'; item: string | null } | { action: 'unwired' }> {
  const existing = existingFaultItem(ports.work, item.faultKey, ports.now, openOnly);
  if (existing) {
    if (ports.note) await ports.note(existing, observation.slice(0, 1000), `fault-note:${item.faultKey}:${randomUUID()}`);
    return { action: 'noted', item: existing.key };
  }
  if (!ports.createWork) return { action: 'unwired' };
  const prior = ports.work.filter(entry => entry.faultKey === item.faultKey).length;
  const created = await ports.createWork(item, prior ? `${idempotencyKey}:${prior}` : idempotencyKey);
  return { action: 'filed', item: created?.key ?? null };
}

/** A refused upstream filing: `status`, the install's parsed answer `body` (when it gave JSON) and its whole text, beside the message, for whoever says why in one line (GY-5436). */
export class UpstreamRefusal extends Error {
  constructor(readonly status: number, readonly body: unknown, readonly text: string) {
    super(`the upstream install refused it (${status}): ${text.slice(0, 200)}`);
  }
}

/** Production upstream filer: POSTs the item to the upstream install as its credential's principal, idempotent on the fault's key. */
export function upstreamFiler(upstream: NonNullable<MasterConfig['upstream']>, fetcher: typeof fetch = fetch) {
  return async (input: FaultItem, key: string): Promise<{ key?: string }> => {
    const token = await readCredentialFile(upstream.credentialFile);
    const response = await fetcher(`${serverOrigin(upstream.url)}/api/work`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(input), signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    if (!response.ok) {
      let body: unknown = null;
      try { body = JSON.parse(text); } catch { /* a page, not the control plane */ }
      throw new UpstreamRefusal(response.status, body, text);
    }
    return JSON.parse(text) as { key?: string };
  };
}

type FaultCycle = Pick<Cycle, 'state' | 'effects' | 'clock' | 'log' | 'config'> & Partial<Pick<Cycle, 'snapshot'>>;

/** Remove install identities from text before it crosses into the upstream install. */
export function redactUpstreamFault(text: string, config: MasterConfig, work: readonly Pick<Work, 'key' | 'title'>[] = [], hosts: readonly { host: string; login?: string }[] = []): string {
  if (config.repository.toLowerCase() === mainworksRepository) return text;
  const profiles = [...config.workers, ...config.reviewers, ...config.producers];
  const replacements: [string | undefined, string][] = [
    [config.repository, '[repository]'], ...config.repository.split('/').map(value => [value, '[repository]'] as [string, string]),
    ...work.flatMap(item => [[item.title, '[item title]'], [item.key, '[item]']] as [string, string][]),
    [config.hostId, '[host]'], ...hosts.flatMap(host => [[host.host, '[host]'], [host.login, '[account]']] as [string | undefined, string][]),
    [config.operatorLogin, '[account]'], [config.masterAgentName, '[account]'], [config.operatorAgent?.id, '[account]'],
    ...(config.environments ?? []).map(environment => [environment.name, '[account]'] as [string, string]),
    ...profiles.flatMap(profile => [...('principal' in profile ? [profile.principal] : []), profile.agentName, ...(profile.accounts ?? [])].map(value => [value, '[account]'] as [string, string])),
  ];
  // Consume the whole private path, including worktrees outside a user's home.
  let redacted = text.replace(/(?:\/(?:home|Users)\/|~\/)[^\s:;,'"<>]+|\/[^\s:;,'"<>]*worktrees\/[^\s:;,'"<>]+/g, '[path]');
  const values = new Map(replacements.filter((entry): entry is [string, string] => Boolean(entry[0])));
  const names = [...values.keys()].sort((a, b) => b.length - a.length);
  if (names.length) {
    const pattern = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    redacted = redacted.replace(new RegExp(`(?<![\\w-])(?:${pattern})(?![\\w-])`, 'g'), value => values.get(value)!);
  }
  return redacted.replace(/\bGY-\d+\b/g, '[item]');
}

/**
 * Reports one fault: filed upstream when one is configured, into this install (through
 * `fileLoopFault`, adding an observation note to any open or recently done item with the same
 * `faultKey`) only when it manages Mainworks's own repository, otherwise one attention line. A
 * failed upstream filing stands as its attention line and is asked again an hour later. The batch
 * gate's host causes come here too (GY-5085); a caller that reports on every run that hits a fault
 * leaves the once-ness to the standing row.
 */
export async function reportFault(cycle: FaultCycle, item: FaultItem, fault: string) {
  const key = item.faultKey, row = cycle.state.actions[key], upstream = cycle.effects.fileUpstream;
  const note = (state: 'done' | 'failed', detail: string) => {
    const entry = storeAction(cycle.state, key, { kind: 'attention', work: null, principal: null, state, detail: detail.slice(0, 1900), attempts: (row?.attempts ?? 0) + 1, epoch: null, cycle: cycle.state.cycle, at: new Date(cycle.clock).toISOString() });
    cycle.log(actionLine(cycle.state.cycle, entry));
  };
  if (!upstream && cycle.config.repository?.toLowerCase() === mainworksRepository) {
    const work = cycle.snapshot?.work ?? [];
    const existing = existingFaultItem(work, key, cycle.clock);
    if (!existing && row && row.state === 'done' && cycle.clock - Date.parse(row.at) < faultCooldownMs) return;
    try {
      const result = await fileLoopFault({ work, now: cycle.clock, createWork: cycle.effects.mergeWriter?.createWork, note: cycle.effects.mergeWriter?.note }, item, fault, key);
      if (result.action === 'unwired') return note('failed', `Mainworks fault: ${fault}. No work filer is wired, so it is not filed.`);
      note('done', `${result.action === 'noted' ? 'Noted' : 'Filed'} ${result.item ?? 'an item'}: ${fault}`);
    } catch (error) { note('failed', `Mainworks fault: ${fault}. Could not file it: ${message(error)}`); }
    return;
  }
  if (row && (row.state === 'done' || !upstream || cycle.clock - Date.parse(row.at) < upstreamRetryMs)) return;
  if (!upstream) return note('failed', `Mainworks fault: ${fault}. No upstream install is configured (upstream in master.json), so it is not filed; report it to Mainworks, never as work in ${cycle.config.repository}`);
  try {
    const redact = (text: string) => redactUpstreamFault(text, cycle.config, cycle.snapshot?.work, cycle.state.hosts);
    const filed = await upstream({ ...item, title: redact(item.title), description: redact(item.description), reason: redact(item.reason) }, key);
    note('done', `Filed ${filed?.key ?? 'an item'} to the upstream install: ${fault}`);
  } catch (error) { note('failed', `Mainworks fault: ${fault}. Could not file it to the upstream install: ${message(error)}`); }
}

/**
 * The control plane's own faults, read beside the cycle: a stuck upgrade from the record, the
 * steps this cycle saw stall, and the daily staleness line. Nothing here writes the record — the
 * deploy watch owns it.
 */
export async function controlPlaneStep(cycle: FaultCycle, stalledSteps: readonly string[] = []) {
  for (const step of stalledSteps) await reportFault(cycle, stepStallItem(step, cycle.config.repository), `the loop's ${step} step ran past its timeout`);
  const root = cycle.effects.mergeWriter?.gate?.root;
  if (!root) return;
  const record = readControlPlaneRecord(controlPlaneRecordPath(root));
  // GY-3693: one fault per failed step, never a duplicate per verified commit.
  if (record?.failedStep && record.verified)
    await reportFault(cycle, controlPlaneUpgradeItem(record), `the control-plane upgrade to ${record.verified.slice(0, 12)} keeps failing at ${record.failedStep}, so the install still runs ${record.commit?.slice(0, 12) ?? 'its previous version'}`);
  // The daily diagnostics: each staleness line once per UTC day, in the journal the leftovers
  // report writes to. Nothing stale logs nothing.
  const day = new Date(cycle.clock).toISOString().slice(0, 10);
  if (cycle.state.controlPlaneDay !== day) {
    cycle.state.controlPlaneDay = day;
    const stale = controlPlaneStaleLines(readControlPlaneRecord(controlPlaneRecordPath(root)), cycle.clock);
    if (stale.length) cycle.log(`[mainworks-master] control-plane diagnostics: ${stale.join('; ')}`);
  }
}

/**
 * The pinning-test proof a gate filing binds, named from its check: `known-red:test:tests/a-b.test.ts` → `unit:a-b-pinned`.
 * GY-5595: a failing pin is its own proof: `known-red:test:tests/a-pinned.test.ts` → `unit:a-pinned`, never `unit:a-pinned-pinned`.
 */
export const pinningProof = (key: string) => {
  const name = key.slice(key.indexOf(':') + 1).toLowerCase().replace(/^test:tests\//, '').replace(/\.test\.ts$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return /:test:tests\/.*-pinned\.test\.ts$/i.test(key) ? `unit:${name}` : `unit:${name}-pinned`;
};

/** GY-3837: what proofs a managed repository can actually execute in its merge trial. */
export interface ProjectProofCapabilities {
  /** True when the repository declares a runner that produces `unit:` / `integration:` proof counts (Node test runner, vitest or pytest). */
  unitRunner: boolean;
  /** Declared `delivery.mergeGate.preMerge` check names from `mainworks.json`. */
  preMergeChecks?: readonly string[];
  /** An existing core E2E case id declared in `mainworks.json` (`gate.core` or `featureMap`). */
  coreCase?: string;
}

const unitRunnerCommand = /\b(?:node\b.*--test|npm\s+(?:run\s+)?test\b|pnpm\s+(?:run\s+)?test\b|vitest\b|pytest\b)/;

/** GY-3837: derive a repository's executable proof capabilities from its `mainworks.json`, `package.json` and pytest presence. */
export function projectProofCapabilities(input: {
  projectConfigJson?: string | null;
  packageJson?: string | null;
  hasPytest?: boolean;
}): ProjectProofCapabilities {
  let preMerge: { check?: unknown; command?: unknown; selection?: unknown }[] = [];
  let coreCase: string | undefined;
  if (input.projectConfigJson) {
    try {
      const parsed = JSON.parse(input.projectConfigJson) as {
        delivery?: { mergeGate?: { preMerge?: unknown } };
        gate?: { core?: unknown };
        featureMap?: unknown;
      };
      if (Array.isArray(parsed.delivery?.mergeGate?.preMerge)) {
        preMerge = parsed.delivery.mergeGate.preMerge as { check?: unknown; command?: unknown; selection?: unknown }[];
      }
      if (Array.isArray(parsed.gate?.core)) {
        const first = parsed.gate.core.find((entry): entry is string => typeof entry === 'string' && entry.length > 0);
        if (first) coreCase = first;
      }
      if (!coreCase && Array.isArray(parsed.featureMap) && parsed.featureMap.length > 0) {
        coreCase = 'mainworks-feature-map';
      }
    } catch { /* ignore malformed config */ }
  }
  const preMergeChecks = preMerge
    .map(entry => (typeof entry.check === 'string' ? entry.check.trim() : ''))
    .filter(Boolean);
  let hasPackageTest = false;
  let hasVitest = false;
  if (input.packageJson) {
    try {
      const pkg = JSON.parse(input.packageJson) as { scripts?: Record<string, unknown>; devDependencies?: Record<string, unknown>; dependencies?: Record<string, unknown> };
      hasPackageTest = typeof pkg.scripts?.test === 'string' && pkg.scripts.test.trim().length > 0;
      hasVitest = Boolean(pkg.devDependencies?.vitest || pkg.dependencies?.vitest);
    } catch { /* ignore malformed package.json */ }
  }
  const preMergeRunsUnit = preMerge.some(entry =>
    Boolean(entry.selection) || (typeof entry.command === 'string' && unitRunnerCommand.test(entry.command)));
  // Matches trial.ts `repositoryTrialChecks` + proof-runner.ts `countByRunner`:
  // when preMerge is declared, package.json scripts.test is not used as a fallback; only vitest/pytest or a Node/vitest/pytest preMerge check runs unit proofs.
  const unitRunner = Boolean(input.hasPytest || hasVitest || (preMerge.length > 0 ? preMergeRunsUnit : hasPackageTest));
  return { unitRunner, ...(preMergeChecks.length ? { preMergeChecks } : {}), ...(coreCase ? { coreCase } : {}) };
}

/** GY-3837: read a repository's executable proof capabilities from a git ref (falling back to HEAD). */
export async function readProjectCapabilities(git: (args: string[]) => Promise<string>, ref: string): Promise<ProjectProofCapabilities> {
  const resolved = (await git(['rev-parse', '--verify', ref]).catch(() => git(['rev-parse', '--verify', 'HEAD']).catch(() => ''))).trim();
  const target = resolved || ref;
  const [projectConfigJson, packageJson, pytestOut] = await Promise.all([
    readConfig(file => git(['show', `${target}:${file}`])).catch(() => null),
    git(['show', `${target}:package.json`]).catch(() => null),
    git(['grep', '-l', '-F', '-e', 'def test_', target, '--', '*.py']).catch(() => ''),
  ]);
  return projectProofCapabilities({ projectConfigJson, packageJson, hasPytest: Boolean(pytestOut.trim()) });
}

const sanitizeCheckProof = (name: string) => `check:${name.replace(/[^a-zA-Z0-9._/-]+/g, '-').replace(/^-+|-+$/g, '') || 'premerge'}`;

/**
 * The E2E proof a gate filing binds (GY-3568, GY-3837): Mainworks's own filings keep work-item-intake, the
 * case its install has always run; every other repository binds its own — the failing case itself
 * when the check is one, else its declared core case when known, else a new case named like the pinning proof.
 */
const gateFiledE2e = (key: string, repository: string, capabilities?: ProjectProofCapabilities): { proof: string; clause: string } => {
  if (repository.toLowerCase() === mainworksRepository) return { proof: 'e2e:work-item-intake', clause: 'creating a work item still works' };
  const check = key.slice(key.indexOf(':') + 1);
  if (check.startsWith('e2e:')) return { proof: check, clause: `the E2E case ${check.slice(4)} passes again` };
  if (capabilities?.coreCase) return { proof: `e2e:${capabilities.coreCase}`, clause: `the E2E case ${capabilities.coreCase} passes` };
  return { proof: `e2e:${pinningProof(key).slice('unit:'.length)}`, clause: `a new E2E case ${pinningProof(key).slice('unit:'.length)} passes` };
};

/**
 * A batch gate filing's item (GY-3160, GY-3568, GY-3837): binds a proof the repository can actually execute.
 * - E2E check in a project without a unit runner: binds `e2e:NAME` directly (never `unit:`).
 * - Declared `preMerge` check: binds `check:NAME` directly (never `unit:`).
 * - Test file in a project with a unit runner (or legacy callers omitting capabilities): keeps `unit:...` pinning proof.
 * - Any other check in a project without a unit runner: binds the repository's E2E proof (never `unit:`).
 */
export const gateFiledItem = (
  input: { title: string; description: string; key: string },
  baseBranch: string,
  repository: string,
  capabilities?: ProjectProofCapabilities,
) => {
  const check = input.key.slice(input.key.indexOf(':') + 1);
  const isHostCause = input.key.startsWith('host-cause:');
  const isFlake = input.key.startsWith('flake:');
  const hasUnitRunner = capabilities ? capabilities.unitRunner : true;
  const preMergeName = !isHostCause ? (capabilities?.preMergeChecks?.find(name => check === name || check === `test:${name}`) ?? null) : null;
  const plannedFile = !preMergeName ? /^(?:flake|known-red):test:(.+)$/.exec(input.key)?.[1] : undefined;
  const e2e = gateFiledE2e(input.key, repository, capabilities);

  let proof: string;
  let ac1Text: string | undefined;
  let type: 'bug' | 'chore' = 'bug';

  if (isHostCause) {
    proof = 'manual:host-cause-resolved';
    ac1Text = 'The operator fixes the host cause named in the description and verifies or clears it';
    type = 'chore';
  } else if (preMergeName) {
    proof = sanitizeCheckProof(preMergeName);
    ac1Text = isFlake
      ? `The declared check ${preMergeName} is fixed at its cause, not skipped or weakened, and passes deterministically`
      : `The declared check ${preMergeName} is fixed at its cause, not skipped or weakened, and passes in the merge trial`;
    if (isFlake && !hasUnitRunner) type = 'chore';
  } else if (check.startsWith('e2e:') && !hasUnitRunner) {
    proof = check;
    ac1Text = isFlake
      ? `The E2E case ${check.slice(4)} is fixed at its cause, not skipped or weakened, and passes deterministically`
      : `The E2E case ${check.slice(4)} is fixed at its cause, not skipped or weakened, and passes in the merge trial`;
    if (isFlake) type = 'chore';
  } else if (hasUnitRunner) {
    proof = pinningProof(input.key);
    ac1Text = isFlake ? flakyPinText : undefined;
  } else {
    proof = e2e.proof;
    ac1Text = isFlake
      ? `The check ${check} is fixed at its cause, not skipped or weakened, and passes deterministically`
      : `The check ${check} is fixed at its cause, not skipped or weakened, and passes in the merge trial`;
    if (isFlake) type = 'chore';
  }

  return faultItem({
    faultKey: input.key,
    title: input.title,
    description: input.description,
    proof,
    type,
    ...(ac1Text ? { ac1Text } : {}),
    repaired: { text: 'The batch gate passes again', proof: repairedProof },
    e2e,
    reason: `Filed by the batch gate on ${baseBranch}`,
    ...(plannedFile ? { plannedFiles: [plannedFile] } : {}),
  });
};

/**
 * GY-5626: the priority-0 hotfix the batch gate files before it holds on a culprit's revert that does not
 * apply on main's tip. It is the gate filing for `check` — its fix binds the proof `gateFiledItem` picks —
 * under a key per culprit and check, so a later hold notes the open item instead of filing another. Its
 * second criterion is the loop's own word that the check passes on main again. Titled `Hotfix: …`, it lands
 * while main is red (model/merge-queue.ts `isHotfix`).
 */
export function heldRevertItem(input: { title: string; description: string; key: string }, check: string, baseBranch: string, repository: string, capabilities?: ProjectProofCapabilities): FaultItem {
  const filed = gateFiledItem({ title: input.title, description: input.description, key: `held-revert:${check}` }, baseBranch, repository, capabilities);
  const e2e = gateFiledE2e(`held-revert:${check}`, repository, capabilities);
  return { ...filed, faultKey: input.key, priority: 0,
    criteria: [filed.criteria[0]!, { id: 'AC-2', text: `The batch gate passes ${check} on main again and ${e2e.clause}`, proofs: [repairedProof, e2e.proof] }] };
}
