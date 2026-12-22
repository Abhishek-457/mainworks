import { useEffect, useState, type FormEvent } from 'react';
import type { Dashboard } from '../pages/dashboard';

interface BrowserAccessState {
  requireBrowserToken: boolean;
  envLocked: boolean;
  invitedTailnetUsers: string[];
}

const emptyAccess: BrowserAccessState = { requireBrowserToken: false, envLocked: false, invitedTailnetUsers: [] };

function parseAccess(value: unknown): BrowserAccessState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (typeof body.requireBrowserToken !== 'boolean') return null;
  return {
    requireBrowserToken: body.requireBrowserToken,
    envLocked: Boolean(body.envLocked),
    invitedTailnetUsers: Array.isArray(body.invitedTailnetUsers) ? body.invitedTailnetUsers.map(String) : [],
  };
}

/**
 * GY-5350: Settings › More › Access for people — toggle whether browsers must present a token,
 * and manage invited tailnet logins when tokenless sign-in is on.
 */
export function BrowserAccess({ api, status }: Pick<Dashboard, 'api' | 'status'>) {
  const [access, setAccess] = useState<BrowserAccessState>(emptyAccess);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const canEdit = status?.actor?.role === 'admin';

  useEffect(() => {
    let active = true;
    void api('browser-access').then(
      (body: unknown) => {
        if (!active) return;
        setAccess(parseAccess(body) ?? emptyAccess);
        setLoaded(true);
      },
      (e: Error) => {
        if (!active) return;
        setError(`Browser sign-in settings could not be read (${e.message.replace(/\.$/, '')}). Reload to try again.`);
      },
    );
    return () => { active = false; };
  }, [api]);

  const update = (patch: Partial<Pick<BrowserAccessState, 'requireBrowserToken' | 'invitedTailnetUsers'>>) => {
    const previous = access;
    setAccess(current => ({ ...current, ...patch }));
    setSaving(true);
    void api('browser-access', patch).then(
      (body: unknown) => {
        const next = parseAccess(body);
        if (next) setAccess(next);
        setError('');
      },
      (e: Error) => {
        setAccess(previous);
        setError(e.message);
      },
    ).finally(() => setSaving(false));
  };

  const addUser = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const login = draft.trim().toLowerCase();
    if (!login) return;
    if (access.invitedTailnetUsers.includes(login)) { setDraft(''); return; }
    setDraft('');
    update({ invitedTailnetUsers: [...access.invitedTailnetUsers, login] });
  };

  // GY-5743: the toggle, its note and the invited list show only a setting that was read, so a toggle a browser can see always
  // shows the saved setting. Until the read answers the panel shows no state; a read that fails shows its failure.
  if (!loaded) return <section className="panel" aria-label="Browser sign-in" data-browser-access>
    <h2>Browser sign-in</h2>
    {error && <p role="alert" className="amber">{error}</p>}
  </section>;
  return <section className="panel" aria-label="Browser sign-in" data-browser-access>
    <h2>Browser sign-in</h2>
    <label className="browser-access-toggle">
      <input
        type="checkbox"
        checked={access.requireBrowserToken}
        disabled={!canEdit || saving || access.envLocked}
        onChange={event => update({ requireBrowserToken: event.target.checked })}
      />
      Require browser token
    </label>
    <p className="browser-access-note">
      {access.requireBrowserToken
        ? access.envLocked
          ? 'On in server configuration. Every browser must sign in with a token.'
          : 'Every browser must sign in with a token.'
        : 'Off by default. Browsers on this machine and your tailnet open without a token.'}
    </p>
    {!access.requireBrowserToken && <div className="browser-access-invited" data-invited-tailnet-users>
      <h3>Invited tailnet users</h3>
      {access.invitedTailnetUsers.length > 0
        ? <ul className="invited-list">{access.invitedTailnetUsers.map(login => <li key={login}>
            <span>{login}</span>
            {canEdit && <button type="button" className="text-button" disabled={saving} onClick={() => update({ invitedTailnetUsers: access.invitedTailnetUsers.filter(u => u !== login) })}>Remove</button>}
          </li>)}</ul>
        : <p className="browser-access-note">Anyone on your tailnet can view. Add a login to limit who can open without a token.</p>}
      {canEdit && <form className="grant-form browser-access-add" aria-label="Invite a tailnet user" onSubmit={addUser}>
        <label>Tailnet login<input name="login" required value={draft} onChange={event => setDraft(event.target.value)} placeholder="name@example.com"/></label>
        <button type="submit" disabled={saving}>Add</button>
      </form>}
    </div>}
    {error && <p role="alert" className="amber">{error}</p>}
  </section>;
}
