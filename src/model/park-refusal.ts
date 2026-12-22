// Concern: why a park is refused before it reaches the human (GY-1395) — the asks an agent identity on the host can take itself (GY-1416, GY-1692).

/**
 * Why a park is refused before it reaches the human, or null when it may park (GY-1395): a scope
 * widening (GY-1113) needs nobody's permission, and NEEDED names every human step, never deferring one.
 * GY-1416: work an agent identity on the host can do is never the human's (`hostDoableAsk`) — a
 * repository the host's gh login creates or administers (GY-1384), a deployment variable derived
 * from saved credentials (GY-1365) or a credential the host already holds. GY-1692 adds two more
 * such asks, each parked once at the build stage in the week to 2026-10-11: the coordinator
 * checkout's moved HEAD and unit record (GY-1666; `master restart` restarts the loop onto the
 * checkout's HEAD, and `master init` records the install's units), and an operator-agent identity
 * issued to an agent whose token is a repository secret (GY-1691; `master setup --apply` issues it
 * with the install's admin credential and stores it through the host's gh login).
 * GY-3003: the master browser flows are gone, so a Confirm-access view's recording is no longer
 * an agent's to make and parks for the person who signs in to GitHub. Goals and priorities, money
 * or paid accounts, and credentials issued to people still park.
 */
const scopeWideningAsk = /\bplanned ?files\b|\bscope[- ]request\b|\bmaster scope\b|\bwiden(?:s|ed|ing)?\b[^.]{0,60}\bscope\b/i;
const deferredAsk = /\bone at a time\b|\bpark (?:once )?(?:again|more)\b|\bpark (?:it )?later\b/i;
export interface HostDoableAsk { class: 'repository' | 'deployment-variable' | 'host-credential' | 'coordinator-checkout' | 'agent-identity'; what: string; route: string; command: string }
const hostDoable: (HostDoableAsk & { test: RegExp })[] = [
  { class: 'deployment-variable', what: 'a deployment variable derived from credentials saved on this host', test: /\b(?:MAINWORKS_REVERT_APPROVER_[A-Z_]+|GITHUB_(?:APP_ID|INSTALLATION_ID|PRIVATE_KEY(?:_FILE)?|WEBHOOK_SECRET|CI_APP_IDS)|MAINWORKS_(?:PRINCIPALS|REVIEWER_APPS))\b|\bprovision-railway\b|\b[Ss]et\b[^.;]{0,80}\b(?:[Dd]eployment|[Ee]nvironment|[Rr]ailway|[Cc]ontrol[- ]plane) variables?\b/,
    route: 'the master derives it from the saved App registrations and sets it through the provider adapter, secrets piped and never printed', command: 'mainworks master setup --apply' },
  { class: 'repository', what: 'a repository the host\'s gh login can create or administer', test: /\b(?:create|make|configure|administer|set up)\b[^.;]{0,80}\brepositor(?:y|ies)\b|\brepositor(?:y|ies)\b[^.;]{0,60}\b(?:reachable|admin)|\bgh login\b[^.;]{0,60}\badmin/i,
    route: 'the master does it under the host\'s own gh login, outside the worker sandbox', command: 'gh repo create OWNER/NAME (or gh api repos/OWNER/NAME) as the host\'s gh login, then mainworks master unblock GY-N REASON' },
  { class: 'host-credential', what: 'a credential the host already holds for this purpose', test: /\b(?:paste|provide|give|send|share|supply)\b[^.;]{0,80}\b(?:github|gh|admin|app|railway)\b[^.;]{0,40}\b(?:token|private key|pem|credential)s?\b/i,
    route: 'the master supplies it from the host: the gh login (gh auth token), the App registration saved under the install directory, or the provider CLI\'s own login', command: 'gh auth token (or the saved App registration) in the master\'s session, then mainworks master unblock GY-N REASON' },
  // GY-1692 (GY-1666): the coordinator checkout's HEAD moved onto commits the loop does not run, and
  // the install's unit record: the master restarts the loop onto the checkout's HEAD, and master init
  // records the units.
  { class: 'coordinator-checkout', what: 'the coordinator checkout\'s HEAD or its unpushed commits, or this install\'s unit record', test: /\bcoordinator checkout\b|\bunpushed\b[^.;]{0,60}\bcommits?\b|\bdetached (?:HEAD|at)\b|\bmaster init\b[^.;]{0,100}\bunits?\b|\bunits\.json\b/i,
    route: 'the master restarts the loop onto the checkout\'s HEAD, which mainworks-deploy.service keeps at main\'s served tip, and master init records the install\'s units', command: 'mainworks master restart' },
  // GY-1692 (GY-1691): an identity issued to an agent, not a person, whose token is a repository or
  // environment secret the host's gh login sets; the install's admin credential is saved on the host.
  { class: 'agent-identity', what: 'an operator-agent identity issued to an agent, with its token stored as a repository or environment secret', test: new RegExp("\\boperator-agent setup\\b|\\bmainworks-release-follow-up\\b|\\bMAINWORKS_RELEASE_TOKEN\\b|\\bgh secret set\\b|\\b(?:operator[- ]agent|agent) identit(?:y|ies)\\b", "i"),
    route: 'the master issues or rotates it with the install\'s admin credential saved on this host and stores the token through the host\'s gh login, the loop running it itself; a host without that credential names the administrator\'s step in master status', command: 'mainworks master setup --apply' },
];
/** Who a credential is issued to, when it is a person: that stays the human's (`credentials-for-people`). */
const personRecipient = /\b(?:teammate|contractor|colleague|employee|engineer|person|people|developer|new hire)s?\b/i;
/** An identity, token or sign-in a person is to receive (GY-1692): `agent-identity` never claims it, whatever agent or view it also names. */
const personIssued = /\b(?:to|for|give|gives|issue[sd]?|provide[sd]?|hand)\b[^.;]{0,40}\b(?:teammate|contractor|colleague|employee|engineer|person|people|developer|new hire)s?\b|\b(?:teammate|contractor|colleague|employee|engineer|person|people|developer|new hire)s?\b[^.;]{0,30}\b(?:identity|identities|token|sign-in|credential)s?\b/i;
/** A credential asked under `credentials-for-people` is the host's only when an agent's work is its stated purpose. */
const agentPurpose = /\b(?:pilot|worker|agent|master|loop|host|install(?:er|ation)?|deployment|control plane|CI|webhooks?)\b/i;
/** A step only the human takes, which a host-doable step beside it never hides: money, opening any third-party account (free or paid), a goal. */
const humanStep = /\b(?:paid|pay|purchase|buy|billing|subscription|budget|spend|invoice|goals?|priorit(?:y|ies|ize))\b|\b(?:open|create|register|sign(?:ing)? up for)\b[^.;]{0,40}\baccounts?\b|\bsign(?:ing)?[- ]?up\b|[€$]\s?\d|\b\d+(?:\.\d+)?\s?(?:EUR|USD)\b|\/month\b|\ba month\b/i;
export function hostDoableAsk(needed: string, kind?: string): HostDoableAsk | null {
  if (humanStep.test(needed)) return null;
  const found = hostDoable.find(entry => entry.test.test(needed)
    && !(entry.class === 'host-credential' && (personRecipient.test(needed) || (kind === 'credentials-for-people' && !agentPurpose.test(needed))))
    && !(entry.class === 'agent-identity' && personIssued.test(needed)));
  return found ? { class: found.class, what: found.what, route: found.route, command: found.command } : null;
}
export const hostDoableRefusal = (ask: HostDoableAsk) => `Not a human-only decision: NEEDED asks for ${ask.what}, which an agent identity on the host can do; it is the master's owed action, not the human's. Agent route: ${ask.route} — ${ask.command}`;
export function parkRefusal(data: { needed: string; kind?: string }): string | null {
  if (scopeWideningAsk.test(data.needed)) return 'A scope widening is not a human-only decision: no file needs permission — edit the file you need and submit; nothing needs requesting';
  if (deferredAsk.test(data.needed)) return 'Ask for every human step the item still needs in this one request: NEEDED may not leave steps to later parks';
  const doable = hostDoableAsk(data.needed, data.kind);
  return doable ? hostDoableRefusal(doable) : null;
}
