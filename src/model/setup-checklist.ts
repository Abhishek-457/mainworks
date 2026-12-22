import { PRODUCT_NAME } from './product.js';
/**
 * The first-run checklist (GY-1419): what a new installation needs before it can build anything,
 * read live from the control plane's `/api/status`. `mainworks up` waits on it and the dashboard's
 * Setup page shows it, so both judge one checklist. Every line is plain language: no sha, file path
 * or command.
 */

/** The roles a first installation needs an agent account for: one writes the code, one reviews it. */
const requiredSetupRoles = ['worker', 'reviewer'] as const;
type RequiredSetupRole = typeof requiredSetupRoles[number];

/** What the one button on a checklist item does. */
type SetupAction =
  | { kind: 'link'; label: string; href: string }
  | { kind: 'connect'; label: string; role: RequiredSetupRole }
  | { kind: 'wait'; label: string };

export type SetupItemId = `account:${RequiredSetupRole}` | 'checkout-trust' | 'step-failure' | 'fetch-refusal' | 'master-loop' | 'real-app';
export interface SetupItem {
  id: SetupItemId;
  title: string;
  /** Green when the control plane reports the step done. */
  done: boolean;
  /** One plain-language sentence: what this is, or what is still missing. */
  line: string;
  /** The single action that moves it forward; null once it is done. */
  action: SetupAction | null;
  /** Steps only a person can do (a click on GitHub, an account sign-in); the rest Mainworks does itself. */
  human: boolean;
}

/**
 * The address `mainworks up` prints (GY-1419): the dashboard's Setup page, signed in. A one-time
 * sign-in link (`#sign-in=CODE`, or a host install's `#claim=CODE`) carries `&setup`, so the person
 * who opens it lands on the Setup page once the link signs them in; without a link it is `#setup`.
 */
export function setupAddress(server: string, signIn?: string | null) {
  return signIn ? `${signIn}&setup` : `${server.replace(/\/+$/, '')}/#setup`;
}

/**
 * The page an address opens and the fragment the sign-in page reads (GY-1419): `#setup` alone, or a
 * sign-in or claim fragment followed by `&setup`, opens the Setup page; the `&setup` marker is taken
 * off so the sign-in page sees the exact fragment it redeems. Every dashboard page opens the same
 * way by its id (`#master`, `#costs`, GY-3322); a fragment that names no page opens none.
 */
export function requestedView(hash: string, pages: readonly string[]): { view: string | null; hash: string } {
  const signIn = /^(#(?:sign-in|claim)=[A-Za-z0-9_-]{16,200})&([a-z-]+)(?:\/[a-z-]+)?$/.exec(hash);
  if (signIn && pages.includes(signIn[2])) return { view: signIn[2], hash: signIn[1] };
  const page = hash.slice(1).split(/[/?]/)[0] ?? '';
  return { view: pages.includes(page) ? page : null, hash };
}

// GY-3989: one account can do both, so the review row says so instead of reading as a second account to buy.
const roleTitle: Record<RequiredSetupRole, string> = { worker: 'Connect an AI coding account', reviewer: 'Let an account review the code' };

/**
 * Whether ROLE has an account that is connected, signed in and allowed to take that role now: the
 * fleet's own `eligible` judgement (runtime and model configured, quota left) counts, so an account
 * every session would be refused never turns the item green.
 */
function roleReady(fleet: any, role: RequiredSetupRole) {
  const entry = Array.isArray(fleet?.roles) ? fleet.roles.find((candidate: any) => candidate?.role === role) : null;
  if (!entry || !Array.isArray(entry.accounts) || !entry.accounts.length) return false;
  const accounts: any[] = Array.isArray(fleet?.accounts) ? fleet.accounts : [];
  return accounts.some(account => entry.accounts.includes(account?.name) && account.enabled !== false && account.loggedIn !== false && account.eligible !== false && account.smoke?.result !== 'fail');
}

/**
 * The checklist for STATUS (the control plane's `/api/status` answer, or null while it does not
 * answer). Items stay in the order a new installation completes them.
 */
/** SUPERVISED (GY-1501, `up --local`): as the live loop names it in the status (`setup.supervision`); the checklist is the same either way (GY-1978). */
export const statusSupervised = (status: any | null) => status?.setup?.supervision === 'supervised';
/**
 * The checklist for STATUS (the control plane's `/api/status` answer, or null while it does not
 * answer). Items stay in the order a new installation completes them. The control plane is the only
 * merge writer (GY-1553): no GitHub App opens pull requests and no reviewer App signs reviews, so
 * the checklist judges accounts and the loop alone.
 */
export function setupChecklist(status: any | null): SetupItem[] {
  return accountItems(status);
}
function accountItems(status: any | null): SetupItem[] {
  const items: SetupItem[] = [];
  for (const role of requiredSetupRoles) {
    const done = roleReady(status?.fleet, role);
    items.push({ id: `account:${role}`, title: roleTitle[role], done, human: true,
      line: done ? 'Connected and signed in.' : role === 'worker' ? 'Connect an AI coding account (an API key or a subscription sign-in) to write the code.' : 'The account that writes can also review: connect it for review too, or add another.',
      action: done ? null : { kind: 'connect', label: 'Connect an account', role } });
  }
  // GY-3225: the standing checkout-trust refusal the live loop raised (`setup.checkoutTrust`, the
  // loop's own attention line): the repository carries its own Claude configuration and no
  // registered Claude account trusts its folder, so no launch goes ahead. One item while it
  // stands — naming each account home and both remedies — gone once the recorded trust or the
  // role's arguments change, which the loop re-checks each cycle and this page re-reads.
  const trust = typeof status?.setup?.checkoutTrust === 'string' ? status.setup.checkoutTrust.trim() : '';
  if (trust) items.push({ id: 'checkout-trust', title: 'Trust the repository folder for its agent accounts', done: false, human: true, line: trust, action: { kind: 'wait', label: 'Check again' } });
  // GY-3293: a cycle step failing the same way ten consecutive cycles (`setup.stepFailure`, the
  // loop's own standing line): the loop keeps running and its journal holds each failure, but
  // nothing is repairing itself, so the operator is the one to read the error and act. One item
  // while it stands — naming the step and the error — gone once the step succeeds again.
  const stepFailure = typeof status?.setup?.stepFailure === 'string' ? status.setup.stepFailure.trim() : '';
  if (stepFailure) items.push({ id: 'step-failure', title: 'A loop step keeps failing', done: false, human: true, line: stepFailure, action: { kind: 'wait', label: 'Check again' } });
  // GY-3336: the standing fetch refusal the live loop raised (`setup.fetchRefusal`, its own
  // attention line): the remote refuses the base branch's fetch — a SAML organization that has not
  // authorised the merge writer's key — and the owner is the one who can. One item while it
  // stands, quoting the remote's refusal and the fix, gone once a fetch succeeds again.
  const fetchRefusal = typeof status?.setup?.fetchRefusal === 'string' ? status.setup.fetchRefusal.trim() : '';
  if (fetchRefusal) items.push({ id: 'fetch-refusal', title: 'Authorise the repository for the merge writer', done: false, human: true, line: fetchRefusal, action: { kind: 'wait', label: 'Check again' } });
  const app = status?.serving?.onboarding;
  items.push({ id: 'real-app', title: app?.onboarded ? 'Project onboarded' : `${status?.repository ?? 'This project'} is not onboarded yet`, done: app?.onboarded === true, human: false,
    line: app?.onboarded ? 'The real application and its feature map are declared.' : `${app?.fault?.startsWith('Placeholder serve:') ? 'Placeholder serve: it runs none of the application.' : 'The real serve or feature map is missing.'} The Lead adds it; nothing is needed from you.`, action: null });
  const loop = status?.setup?.loop === true;
  items.push({ id: 'master-loop', title: loop ? `${PRODUCT_NAME} is handing out work` : `${PRODUCT_NAME} is starting`, done: loop, human: false,
    line: loop ? 'Work starts as soon as you ask for it.' : 'The setup command starts it on your machine; this turns green once it runs.',
    action: loop ? null : { kind: 'wait', label: 'Check again' } });
  return items;
}

/**
 * The pane server that holds this install's agent sessions, as the master loop reports it (GY-1511):
 * its own instance (a config home and a session name) when the host's default one serves another
 * install, else the default (both null); the host the loop runs on, when recorded; and whether the
 * loop last reached that server (null while unknown). A sibling module outside the model turns it into commands.
 */
/** `master` is the pane the master session holds (GY-3211), which the Master page attaches to. */
export interface PaneServer { configHome: string | null; session: string | null; host: string | null; running: boolean | null; master?: string | null }
/** The value `status.setup.panes` carries, or the default instance on an unknown host when it carries none. */
export function paneServer(status: any | null): PaneServer {
  const reported = status?.setup?.panes;
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;
  const configHome = text(reported?.configHome), session = text(reported?.session);
  return { configHome: configHome && session ? configHome : null, session: configHome && session ? session : null, host: text(reported?.host), running: typeof reported?.running === 'boolean' ? reported.running : null };
}

export const checklistGreen = (items: readonly SetupItem[]) => items.every(item => item.done);
