import { setting } from '../setting.js';
import { unownedFamilySql } from './tables/work.js';

/**
 * GY-5350: browser sign-in settings — whether browsers must present a bearer token and which
 * tailnet logins may open the dashboard without one (empty means anyone on the tailnet may view).
 * Each change is one `browser-access.set` event; the newest one applies.
 */
export interface BrowserAccessSetting {
  requireBrowserToken: boolean;
  invitedTailnetUsers: string[];
}
export interface EffectiveBrowserAccess extends BrowserAccessSetting {
  envLocked: boolean;
}
export const browserAccessSetKind = 'browser-access.set';
type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> };

export const requireBrowserTokenFromEnv = () => /^(?:1|true|on|yes)$/i.test(setting('REQUIRE_BROWSER_TOKEN') ?? '');

export async function readBrowserAccess(db: Queryable): Promise<BrowserAccessSetting> {
  const row = (await db.query(
    `SELECT payload FROM events WHERE ${unownedFamilySql('browser-access.')} AND kind = $1 ORDER BY seq DESC LIMIT 1`,
    [browserAccessSetKind],
  )).rows[0];
  if (!row) return { requireBrowserToken: false, invitedTailnetUsers: [] };
  return {
    requireBrowserToken: Boolean(row.payload?.requireBrowserToken),
    invitedTailnetUsers: Array.isArray(row.payload?.invitedTailnetUsers)
      ? row.payload.invitedTailnetUsers.map(String)
      : [],
  };
}

export async function effectiveBrowserAccess(db: Queryable): Promise<EffectiveBrowserAccess> {
  const envLocked = requireBrowserTokenFromEnv();
  const saved = await readBrowserAccess(db);
  return {
    requireBrowserToken: envLocked || saved.requireBrowserToken,
    envLocked,
    invitedTailnetUsers: saved.invitedTailnetUsers,
  };
}
