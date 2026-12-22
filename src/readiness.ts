import { reportFormats, type ReportFormat } from './report-adapters.js';
import { currentConfigName } from './model-boundary/repository-policy.js';
import type { SetupProposal } from './onboarding.js';
import type { LoopCodeReading } from './repository-setup.js';

/**
 * The completion profiles the delivery roadmap names. A profile says what "done" means
 * for a repository, and the readiness checklist says what is still missing before that
 * meaning can be enforced — with the command or setting that supplies it.
 */
export const completionProfiles = ['through-merge', 'preview-validation', 'production-verification'] as const;
export type CompletionProfile = (typeof completionProfiles)[number];
export const profileMeaning: Record<CompletionProfile, string> = {
  'through-merge': 'A verified, authorized merge completes the configured workflow: required checks, independent review, trusted proofs and the merge gate.',
  'preview-validation': 'Through merge, plus a preview exercised by repository e2e cases with independently collected behavioural proof.',
  'production-verification': 'Preview validation, plus expected artifacts independently observed running across every required production service.',
};

export type ReadinessStatus = 'ready' | 'missing' | 'unknown';
export interface ReadinessItem {
  id: string; title: string; status: ReadinessStatus;
  /** What was observed. Never a credential value. */
  detail: string;
  /** The direct action that resolves a missing or unknown item; null when nothing is owed. */
  recovery: string | null;
  profiles: CompletionProfile[];
}

/** Everything the checklist judges. Each fact is optional: an absent fact is `unknown`, never `ready`. */
export interface ReadinessFacts {
  repository?: string | null;
  server?: { url: string; reachable: boolean; role?: string; failure?: string } | null;
  setup?: { proposal: string | null; appliedAt: string | null; githubApp: { appId: number; slug: string } | null; drift: string[]; unreadable: string[];
    /** GY-1859: what the host's loop and executor units run against this CLI's code; absent from an older reader. */
    loopCode?: LoopCodeReading | null } | null;
  proposal?: Pick<SetupProposal, 'stack' | 'ci' | 'checks' | 'proofs' | 'deploy' | 'environment' | 'profiles'> | null;

}

/**
 * Which report adapter a detected test framework can publish through. A framework with no
 * entry is unsupported for runner-collected proofs: the checklist says so and names the
 * recovery, instead of letting a scan imply coverage the collector would later refuse.
 */
export const frameworkReportFormats: Record<string, { format: ReportFormat; via: string }> = {
  '@playwright/test': { format: 'junit-xml-v1', via: 'playwright test --reporter=junit' },
  vitest: { format: 'junit-xml-v1', via: 'vitest --reporter=junit' },
  jest: { format: 'junit-xml-v1', via: 'jest-junit' },
  mocha: { format: 'junit-xml-v1', via: 'mocha --reporter xunit or mocha-junit-reporter' },
  'node:test': { format: 'junit-xml-v1', via: 'node --test --test-reporter=junit --test-reporter-destination=FILE' },
  pytest: { format: 'junit-xml-v1', via: 'pytest --junitxml' },
  unittest: { format: 'junit-xml-v1', via: 'pytest --junitxml (pytest runs unittest suites)' },
  tox: { format: 'junit-xml-v1', via: 'pytest --junitxml inside the tox environment' },
};

const all: CompletionProfile[] = [...completionProfiles];
/** What an `unknown` item depends on, so it still names the next action. */
const scanFirst = {
  proposal: 'Run `mainworks init --scan` in the repository clone first; this item is judged from the stored proposal',
  server: 'Resolve the control-plane connection first; this item is judged from the server\'s answer',
};
const beyondMerge: CompletionProfile[] = ['preview-validation', 'production-verification'];

export function readinessChecklist(profile: CompletionProfile, facts: ReadinessFacts) {
  if (!completionProfiles.includes(profile)) throw new Error(`Unknown completion profile ${JSON.stringify(profile)}; choose one of ${completionProfiles.join(', ')}`);
  const items: ReadinessItem[] = [];
  const item = (entry: ReadinessItem) => { if (entry.profiles.includes(profile)) items.push(entry); };

  const repository = facts.repository ?? null;
  item({ id: 'repository', title: 'Repository is a GitHub remote', profiles: all,
    status: repository ? 'ready' : facts.repository === undefined ? 'unknown' : 'missing',
    detail: repository ? `origin resolves to ${repository}` : 'origin does not resolve to a GitHub repository',
    recovery: repository ? null : 'Run inside a clone whose origin remote is the GitHub repository Mainworks manages, for example `git remote add origin git@github.com:OWNER/REPO.git`' });

  const server = facts.server ?? null;
  item({ id: 'server', title: 'Control plane reachable with an individual credential', profiles: all,
    status: server === null ? 'unknown' : server.reachable ? 'ready' : 'missing',
    detail: server === null ? 'no connection was attempted' : server.reachable ? `${server.url} answered as role ${server.role ?? 'unknown'}` : `${server.url}: ${server.failure ?? 'not reachable'}`,
    recovery: server?.reachable ? null : 'Set MAINWORKS_URL and MAINWORKS_TOKEN to your own role-scoped credential (never a shared one); `mainworks init --url SERVER --token-stdin` stores them for this clone' });
  item({ id: 'credential-role', title: 'Credential can perform setup', profiles: all,
    status: !server?.reachable ? 'unknown' : ['admin', 'coordinator'].includes(server.role ?? '') ? 'ready' : 'missing',
    detail: !server?.reachable ? 'depends on the control plane' : `credential role is ${server.role ?? 'unknown'}`,
    recovery: !server?.reachable ? scanFirst.server : ['admin', 'coordinator'].includes(server?.role ?? '') ? null : 'Setup and proof configuration need an operator (admin) credential; workers cannot revise requirements. Use the operator entry from MAINWORKS_PRINCIPALS, and keep it away from implementation agents' });

  const setup = facts.setup ?? null;
  item({ id: 'setup-proposal', title: 'Delivery workflow proposed, reviewed and applied', profiles: all,
    status: setup === null ? 'unknown' : setup.unreadable.length ? 'missing' : setup.appliedAt && !setup.drift.length ? 'ready' : 'missing',
    detail: setup === null ? 'local setup state was not read' : setup.unreadable.length ? `unreadable: ${setup.unreadable.join(', ')}` : setup.appliedAt ? (setup.drift.length ? `applied ${setup.appliedAt}; drift: ${setup.drift.join('; ')}` : `applied ${setup.appliedAt}`) : setup.proposal ? `${setup.proposal} is stored but not applied` : 'no proposal stored',
    recovery: setup === null ? 'Run `mainworks doctor` inside the repository clone' : setup.unreadable.length ? 'Delete or repair the unreadable file under .mainworks/, then rerun `mainworks init --scan`' : setup.appliedAt && !setup.drift.length ? null : setup.proposal ? (setup.drift.length ? 'Rerun `mainworks init --scan`, review the refreshed proposal it prints, then `mainworks init --scan --apply --url SERVER_URL`' : 'Run `mainworks init --scan --apply --url SERVER_URL`') : 'Run `mainworks init --scan`, review the proposal it prints, then apply it with `mainworks init --scan --apply --url SERVER_URL`' });

  // GY-2010: the control plane is the only merge writer and holds no GitHub App, so the App, its
  // permissions and the main guard's revert approver are not required; they pass in the same words the Setup checklist uses.

  // GY-1859: a live coordinator is not proof the install runs the right code. One line
  // names both paths — the unit still on the old code, and this checkout — and the rerun that
  // replaces them, so an install an earlier checkout left behind is never read as set up. Judged
  // only when the reading was attempted (`setup.loopCode` is present, null when it failed): facts
  // from a reader before the field name no unit state, and gain no item.
  const loopCode = setup && 'loopCode' in setup ? setup.loopCode ?? null : null;
  const loopCodeRead = !!setup && 'loopCode' in setup;
  const loopCodeStale = loopCode?.loopStale ?? null;
  const rerunUp = `rerun mainworks up${loopCode?.repository ? ` --repo ${loopCode.repository}` : ''} --agent from this checkout: its master-loop step rewrites the units to it and restarts them`;
  if (loopCodeRead) item({ id: 'loop-code', title: 'The coordinator runs this checkout', profiles: all,
    status: !loopCode ? 'unknown' : loopCode.error ? 'unknown' : loopCodeStale ? 'missing' : 'ready',
    detail: !loopCode ? 'the units this install runs were not read' : loopCode.error ? `the units this install records are unreadable: ${loopCode.error}`
      : loopCodeStale ?? `the loop${loopCode.loop ? ` (${loopCode.loop.unit} at ${loopCode.loop.path})` : ' (no unit installed)'}${loopCode.loopCommit ? ` at ${loopCode.loopCommit.slice(0, 12)}` : ''} runs this checkout (${loopCode.cli.root})`,
    recovery: loopCodeStale ? rerunUp : !loopCode ? rerunUp : null });

  const proposal = facts.proposal ?? null;

  const frameworks = proposal?.stack.frameworks ?? [];
  const e2e = frameworks.filter(f => f === '@playwright/test' || f === 'cypress');
  const unsupported = frameworks.filter(f => !frameworkReportFormats[f]);
  item({ id: 'test-formats', title: 'Detected test frameworks have a supported report format', profiles: all,
    status: proposal === null ? 'unknown' : !frameworks.length ? 'missing' : unsupported.length ? 'missing' : 'ready',
    detail: proposal === null ? 'no proposal to read' : !frameworks.length ? 'no test framework was detected' : frameworks.map(f => frameworkReportFormats[f] ? `${f} → ${frameworkReportFormats[f].format} via ${frameworkReportFormats[f].via}` : `${f} → unsupported`).join('; '),
    recovery: proposal === null ? scanFirst.proposal : !frameworks.length ? 'Add an executable test suite first; a scan proposes proofs only for tests that exist, and the runner never invents coverage' : unsupported.length ? `${unsupported.join(', ')}: no adapter accepts this framework's reports. Emit JUnit XML from it (most runners can) so the junit-xml-v1 adapter applies, or use Playwright for the end-to-end path. Supported formats: ${reportFormats.join(', ')}` : null });
  item({ id: 'e2e-suite', title: 'Playwright end-to-end suite', profiles: beyondMerge,
    status: proposal === null ? 'unknown' : e2e.includes('@playwright/test') ? 'ready' : 'missing',
    detail: proposal === null ? 'no proposal to read' : e2e.includes('@playwright/test') ? '@playwright/test is declared' : e2e.length ? `${e2e.join(', ')} is not a supported end-to-end runner` : 'no end-to-end framework was detected',
    recovery: proposal === null ? scanFirst.proposal : e2e.includes('@playwright/test') ? null : `Add repository e2e cases and configure e2e.serve in ${currentConfigName()}; mainworks e2e run executes those cases against the served application` });

  const workers = proposal?.profiles.workers.length ?? null;
  item({ id: 'worker-profiles', title: 'At least one worker profile with its own credential', profiles: all,
    status: workers === null ? 'unknown' : workers > 0 ? 'ready' : 'missing',
    detail: workers === null ? 'no proposal to read' : `${workers} worker profile(s) proposed`,
    recovery: workers === null ? scanFirst.proposal : workers > 0 ? null : 'Install an agent CLI (claude, codex, gemini, opencode, ...) on the machine that runs workers, then rerun `mainworks init --scan --apply`; a machine without a runtime gets no worker credential' });
  item({ id: 'reviewer', title: 'Independent review provider selected', profiles: all,
    status: proposal === null ? 'unknown' : proposal.profiles.reviewer.provider ? 'ready' : 'missing',
    detail: proposal === null ? 'no proposal to read' : `review provider: ${proposal.profiles.reviewer.provider}`,
    recovery: proposal === null ? scanFirst.proposal : null });

  const deploy = proposal?.deploy ?? null;
  item({ id: 'deploy-target', title: 'Deployment target detected with SHA verification', profiles: beyondMerge,
    status: deploy === null ? 'unknown' : deploy.target === 'none' ? 'missing' : 'ready',
    detail: deploy === null ? 'no proposal to read' : `${deploy.target}: ${deploy.verification}`,
    recovery: deploy === null ? scanFirst.proposal : deploy.target !== 'none' ? null : 'Add a deploy configuration (railway.json, vercel.json, fly.toml, a Dockerfile, or GitHub Pages) so candidates have a target whose commit identity can be verified' });
  item({ id: 'production-observation', title: 'Independent production observation', profiles: ['production-verification'],
    status: 'missing',
    detail: 'release membership and independently measured runtime identity across required services (roadmap increment D3) are not shipped; a green merge or deploy job is not production proof',
    recovery: 'Until D3 ships, record production verification as an explicit manual proof observed by an operator; do not mark the profile complete from deployment logs' });

  const missing = items.filter(i => i.status === 'missing'), unknown = items.filter(i => i.status === 'unknown');
  return { profile, meaning: profileMeaning[profile], ready: !missing.length && !unknown.length, items,
    summary: { ready: items.length - missing.length - unknown.length, missing: missing.length, unknown: unknown.length },
    next: missing[0]?.recovery ?? unknown[0]?.recovery ?? 'Every item is ready: file what you want built.' };
}
