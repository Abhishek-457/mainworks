/**
 * GY-5269: the dashboard reports its own faults to the control plane — a script error that escapes it, an API read that
 * fails, and a loading line that stays for over 10 s — each once per page, kind and session, so a hang or crash the
 * owner sees is known the moment it happens, with no agent or owner needed to notice. The control plane keeps each
 * report as a caretaker fault keyed by page and kind (src/server/routes/caretaker.ts) and lists it in the Caretaker pill.
 */
import { storedToken } from './pages/login';

const endpoint = '/api/caretaker/faults';
type Kind = 'error' | 'failed_request' | 'stuck_loading';
let page = 'work', version: string | null = null;
const sent = new Set<string>();

/** The page the dashboard shows now: its view id, or `item` for an open change. */
export const faultPage = (view: string) => { page = view; };
/** The commit the control plane first reported to this page: the one the bundle it runs was served with. */
export const faultVersion = (commit: string | null | undefined) => { if (commit) version ??= commit; };

function report(kind: Kind, detail: string) {
  // Any session reports, a tokenless browser with it (GY-5349): the control plane names who did.
  const token = storedToken(), key = `${token}\n${page}\n${kind}`;
  if (sent.has(key)) return;
  sent.add(key);
  void fetch(endpoint, { method: 'POST', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' }, body: JSON.stringify({ route: page, kind, detail, version }) })
    .then(response => { if (!response.ok) throw response.status; }, () => { throw 0; })
    // A report the control plane did not take may be sent again by a later repeat, a minute on.
    .catch(() => setTimeout(() => { sent.delete(key); }, 60_000));
}

/** An error's first line, kept short: no stack, no page content. */
const firstLine = (value: unknown) => (value instanceof Error ? value.message : String(value)).split('\n')[0]!.trim().slice(0, 200) || 'Script error';
addEventListener('error', event => report('error', firstLine(event.error ?? event.message)));
addEventListener('unhandledrejection', event => report('error', firstLine(event.reason)));

const request = window.fetch;
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  // The dashboard's own reads of the control plane; a report about the beacon itself is no fault.
  const watched = url.origin === location.origin && url.pathname.startsWith('/api/') && url.pathname !== endpoint;
  try {
    const response = await request(input, init);
    if (watched && response.status >= 500) report('failed_request', `${method} ${url.pathname} answered ${response.status}`);
    return response;
  } catch (error) {
    // A read the page called off itself is no failure; one that ran past its timeout or never reached the control plane is.
    if (watched && !(error instanceof DOMException && error.name === 'AbortError')) report('failed_request', `${method} ${url.pathname} did not answer`);
    throw error;
  }
};

// A loading line still on screen after 10 s: each status element remembers the second it was first seen.
const firstSeen = new WeakMap<Element, number>();
setInterval(() => {
  for (const element of document.querySelectorAll('[role="status"]')) {
    const line = element.textContent?.trim() ?? '';
    // A line that is gone or hidden starts again when it returns; one that stays is reported once.
    if (!line.includes('Loading') || !element.getClientRects().length) { firstSeen.delete(element); continue; }
    if (!firstSeen.has(element)) firstSeen.set(element, Date.now());
    if (Date.now() - firstSeen.get(element)! > 10_000) report('stuck_loading', line.slice(0, 80));
  }
}, 1000);
