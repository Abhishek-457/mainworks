import { z } from 'zod';
import { demand } from '../../model.js';
import { defineRoutes, parseJson } from '../routes.js';
import { checkInOwner, ownerHistory, ownerSetKind as kind } from '../../store/check-in-owner.js';
import { browserAccessSetKind, effectiveBrowserAccess, readBrowserAccess } from '../../store/browser-access.js';

// GY-3850: the install's owner; each change is one `owner.set` event and the newest one applies.
const ownerSchema = z.object({ name: z.string().trim().min(1).max(100).regex(/^[^<>\n\r]+$/, 'A name holds no <, > or line break'), email: z.string().trim().email().max(200) }).strict();
const tailnetLogin = z.string().trim().min(1).max(200).regex(/^[^\s<>]+$/, 'A tailnet login holds no spaces or angle brackets');
const browserAccessSchema = z.object({
  requireBrowserToken: z.boolean().optional(),
  invitedTailnetUsers: z.array(tailnetLogin).max(100).optional(),
}).strict();

export const ownerRoutes = defineRoutes('owner', [
  { method: 'GET', path: '/api/owner', handle: async context => ({ owner: await checkInOwner(context.services.engine.store.pool), history: await ownerHistory(context.services.engine.store.pool) }) },
  { method: 'POST', path: '/api/owner', handle: async context => {
    demand(context.actor.role === 'admin', 'Only the owner sets who commits are authored by: run mainworks config owner "NAME" EMAIL', 403);
    const owner = ownerSchema.parse(await parseJson(context));
    await context.services.engine.store.pool.query('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)', [context.actor.id, kind, JSON.stringify(owner)]);
    return { owner: await checkInOwner(context.services.engine.store.pool), history: await ownerHistory(context.services.engine.store.pool) };
  } },
  // GY-5350: persisted browser sign-in settings (requireBrowserToken and invited tailnet logins).
  { method: 'GET', path: '/api/browser-access', handle: async context => effectiveBrowserAccess(context.services.engine.store.pool) },
  { method: 'POST', path: '/api/browser-access', handle: async context => {
    demand(context.actor.role === 'admin', 'Only the owner changes browser sign-in settings', 403);
    const input = browserAccessSchema.parse(await parseJson(context, 16_000));
    return context.services.engine.store.transaction(async db => {
      const saved = await readBrowserAccess(db);
      const next = {
        requireBrowserToken: input.requireBrowserToken ?? saved.requireBrowserToken,
        invitedTailnetUsers: input.invitedTailnetUsers
          ? [...new Set(input.invitedTailnetUsers.map(login => login.toLowerCase()))]
          : saved.invitedTailnetUsers,
      };
      await db.query('INSERT INTO events(work_id,actor,kind,payload) VALUES(NULL,$1,$2,$3)', [context.actor.id, browserAccessSetKind, JSON.stringify(next)]);
      return effectiveBrowserAccess(db);
    }, { coordinationLock: false });
  } },
]);
