// Concern: the `doctor` command's reading of local discovery, live readiness and the completion-profile checklist, moved out of src/cli/install.ts (GY-1879) to keep that command module under its budget.
import { parseArgs } from 'node:util';
import { discover } from '../onboarding.js';
import { loadProposal, readSetupStatus } from '../repository-setup.js';
import { completionProfiles, readinessChecklist, type CompletionProfile } from '../readiness.js';
import type { CliContext } from './context.js';
import { doctorRepositoryPolicy } from '../model-boundary/repository-policy.js';
import { agentEnvironmentRoot } from '../master/environments.js';
import { masterCredential, planeAnswers, planeRequest, setupFromZeroChecks, setupLine, setupNext } from '../setup-from-zero.js';
import { readLandlockAbi } from '../landlock.js';
import { trialTemporaryRootReport } from '../merge-writer/trial-environment.js';
import { trialTestGateStatus } from '../merge-writer/trial-environment.js';
import { browserToolStatus } from '../browser-tool.js';
import { accountRuntimeChecks, gitRemoteCheck, herdrPluginCheck } from '../host-readiness.js';
import { remoteFetchProbe } from '../master/worktrees.js';
import { loadStoredMasterConfig } from '../master/config.js';

/** `mainworks doctor [--profile PROFILE]`: local discovery, live integration readiness and the readiness checklist for a completion profile. */
export async function runDoctor(context: CliContext) {
  const { base } = context;
  const root = context.repositoryRoot();
  // With no MAINWORKS_TOKEN(_FILE), doctor reads as the master identity install --apply recorded (GY-1412).
  const master = await masterCredential(root, base);
  const api = master ? planeRequest(base, master.token) : context.api;
  const discovered = await discover(root);
  const { values } = parseArgs({ args: context.rest, options: { profile: { type: 'string' } }, allowPositionals: false });
  const profile = (values.profile ?? 'through-merge') as CompletionProfile;
  if (!completionProfiles.includes(profile)) throw new Error(`Unknown completion profile ${values.profile}; choose one of ${completionProfiles.join(', ')}`);
  let live: any = null, failure: string | undefined;
  try { live = await api('status'); } catch (error: any) { failure = error.message; }
  const setup = await readSetupStatus(root).catch((error: any) => ({ error: error.message }));
  const stored = await loadProposal(root).catch(() => null);
  // Capacity drift and production lag, which a deploy can break silently: the server reports both.
  const delegationLimits = live?.delegationLimits ?? null, production = live?.production ?? null;
  const readiness = readinessChecklist(profile, {
    repository: discovered.repository ?? null,
    server: { url: base, reachable: !!live, role: live?.actor?.role, failure },
    setup: 'error' in setup ? { proposal: null, appliedAt: null, githubApp: null, drift: [], unreadable: [String(setup.error)] } : { ...setup, unreadable: setup.unreadable.filter((entry): entry is string => typeof entry === 'string') },
    proposal: stored?.proposal ?? null,
  });
  // The machine-local prerequisites the README's setup steps depend on (GY-1352), each naming its step.
  const checks = await setupFromZeroChecks({ root, status: live, failure, reachable: !!live || await planeAnswers(base), masterCredential: master?.file, environments: agentEnvironmentRoot(), landlockAbi: readLandlockAbi });
  const browserTool = browserToolStatus();
  checks.push({ id: 'agent-browser', status: browserTool.present ? 'pass' : 'fail',
    detail: browserTool.path ? `product reviews use ${browserTool.path}` : 'agent-browser is missing from the product review PATH',
    step: browserTool.install ?? '' });
  // GY-3351: every registry account's runtime on this host, the Herdr plugin, and one read of origin.
  const path = process.env.PATH ?? '';
  const plugin = await herdrPluginCheck(path);
  if (plugin) checks.push(plugin);
  const document = live ? await api('agent-registry/document').catch(() => null) : null;
  const host = (await loadStoredMasterConfig(root).catch(() => null))?.hostId ?? context.individualHostId();
  if (Array.isArray(document?.accounts)) checks.push(...accountRuntimeChecks(document, host, path));
  checks.push(gitRemoteCheck(await remoteFetchProbe(root)));
  const setupFromZero = { ready: checks.every(check => check.status === 'pass'), lines: checks.map(setupLine) };
  // A ready checklist still deploys nothing: once every item is ready, capacity drift and
  // an undeployed merge are the next actions; until then the checklist's own gap comes first.
  const firstFailed = checks.find(check => check.status === 'fail');
  const next = !readiness.ready ? setupNext(readiness, checks)
    : firstFailed ? setupLine(firstFailed)
    : delegationLimits?.drift?.length ? `Set ${delegationLimits.drift.map((entry: any) => `${entry.variable}=${entry.required}`).join(' ')} on the deployment: ${delegationLimits.drift[0].reason}`
    : production?.incidents?.length ? `Production has not deployed ${production.incidents.map((incident: any) => incident.key).join(', ')}: ${production.incidents[0].reason}`
    : readiness.next;
  return context.print({ discovered, server: base, cliPath: await context.activeCliPath(), hostId: context.individualHostId(), connected: !!live, role: live?.actor?.role, release: live?.release ?? null, failure,
    setup,
    mainGuard: live?.mainGuard ?? null,
    build: live?.build ?? null,
    delegationLimits: delegationLimits ? { limits: delegationLimits.limits, deployed: delegationLimits.deployed, drift: delegationLimits.drift, attention: delegationLimits.attention } : null,
    production: production ? { provider: production.provider, serving: production.serving, running: production.running, aheadError: production.aheadError ?? null, incidents: production.incidents, attention: production.attention, error: production.error } : null,
    repositoryPolicy: doctorRepositoryPolicy(root),
    // GY-2958: whether the merge trial has a test check for this checkout (ci-tests, preMerge / npm test, or none).
    trialTests: trialTestGateStatus(root),
    // GY-3370: the browser tool product reviews walk the app with, and the one command that installs it.
    browserTool,
    // GY-3332: where trials make their temporary and HOME directories, and the fix when that volume can never keep the disk floor free.
    trialTemporaryRoot: trialTemporaryRootReport(root),
    setupFromZero,
    readiness,
    next,
    limits: ['CI discovery is a proposal, not executed-test inventory', 'Herdr two-host recovery and GitHub refusal-to-acceptance must be demonstrated', 'A ready checklist is configuration, never evidence: the first real PR must visibly pass every gate'] });
}
