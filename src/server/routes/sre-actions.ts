// Concern: GY-5034 — the SRE action log. Each action names the setting changed, its old and new value, why,
// and the flow number it expects to move with that number before; its after value comes later. The
// owner's off switch refuses every action while off. All of it is appended to sre_action_log.
import type pg from 'pg';
import { z } from 'zod';
import { demand, type Principal } from '../../model.js';
import { defineRoutes, parseJson } from '../routes.js';

export interface SreAction {
  id: number; kind: 'action' | 'switch'; by: string; at: string;
  setting: string; from: string; to: string; reason: string;
  metric: string | null; before: number | null; after: number | null;
}
export interface SreActionsView { enabled: boolean; actions: SreAction[] }

type Db = pg.Pool | pg.PoolClient;
const text = (max: number) => z.string().trim().min(1).max(max);
const actionSchema = z.object({ setting: text(200), from: z.string().trim().max(200), to: z.string().trim().max(200), reason: text(500), metric: text(100), before: z.number().finite() }).strict();
const mayRecord = (actor: Principal) => actor.role === 'admin' || actor.role === 'coordinator';
const recorder = (actor: Principal) => demand(mayRecord(actor), 'Only the owner or the control plane records an SRE action', 403);

/** Whether SRE actions are on: the newest switch row says, and with none they are on. */
export async function sreActionsOn(db: Db) {
  const row = (await db.query(`SELECT new_value FROM sre_action_log WHERE kind = 'switch' ORDER BY position DESC LIMIT 1`)).rows[0];
  return row?.new_value !== 'off';
}

/** Actions and switch flips, newest first, each action with its after value once one is recorded. */
export async function readSreActions(db: Db, limit = 50): Promise<SreActionsView> {
  const rows = (await db.query(`SELECT a.position, a.kind, a.by, a.at, a.setting, a.old_value, a.new_value, a.reason, a.metric, a.metric_before,
      (SELECT metric_after FROM sre_action_log later WHERE later.kind = 'after' AND later.action = a.position) AS metric_after
    FROM sre_action_log a WHERE a.kind <> 'after' ORDER BY a.position DESC LIMIT $1`, [limit])).rows;
  return {
    enabled: await sreActionsOn(db),
    actions: rows.map(row => ({ id: Number(row.position), kind: row.kind, by: row.by, at: row.at.toISOString(), setting: row.setting, from: row.old_value, to: row.new_value,
      reason: row.reason, metric: row.metric, before: row.metric_before, after: row.metric_after })),
  };
}

export const sreActionRoutes = defineRoutes('sre-actions', [
  { method: 'GET', path: '/api/sre-actions', async handle({ services }) { return readSreActions(services.engine.store.pool); } },
  { method: 'POST', path: '/api/sre-actions', async handle(context) {
    recorder(context.actor);
    const input = actionSchema.parse(await parseJson(context, 4_000));
    return context.services.engine.store.transaction(async db => {
      await db.query('LOCK TABLE sre_action_log IN EXCLUSIVE MODE');
      demand(await sreActionsOn(db), 'SRE actions are off: the owner turns them on in Settings › More', 409);
      await db.query(`INSERT INTO sre_action_log(kind, setting, old_value, new_value, reason, metric, metric_before, by) VALUES ('action', $1, $2, $3, $4, $5, $6, $7)`,
        [input.setting, input.from, input.to, input.reason, input.metric, input.before, context.actor.id]);
      return readSreActions(db);
    }, { coordinationLock: false });
  } },
  { method: 'POST', path: '/api/sre-actions/after', async handle(context) {
    recorder(context.actor);
    const input = z.object({ action: z.number().int().positive(), after: z.number().finite() }).strict().parse(await parseJson(context, 2_000));
    return context.services.engine.store.transaction(async db => {
      await db.query('LOCK TABLE sre_action_log IN EXCLUSIVE MODE');
      const row = (await db.query(`SELECT a.position, EXISTS (SELECT 1 FROM sre_action_log later WHERE later.kind = 'after' AND later.action = a.position) AS measured
        FROM sre_action_log a WHERE a.position = $1 AND a.kind = 'action'`, [input.action])).rows[0];
      demand(row, 'No SRE action has that id', 404);
      demand(!row.measured, 'That action already has its after value', 409);
      await db.query(`INSERT INTO sre_action_log(kind, action, metric_after, by) VALUES ('after', $1, $2, $3)`, [input.action, input.after, context.actor.id]);
      return readSreActions(db);
    }, { coordinationLock: false });
  } },
  { method: 'POST', path: '/api/sre-actions/switch', async handle(context) {
    demand(context.actor.role === 'admin' && context.actor.sessionKind === 'human', 'Only the owner turns SRE actions on or off, signed in on the dashboard', 403);
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(await parseJson(context, 1_000));
    return context.services.engine.store.transaction(async db => {
      await db.query('LOCK TABLE sre_action_log IN EXCLUSIVE MODE');
      const was = await sreActionsOn(db);
      if (was !== enabled) await db.query(`INSERT INTO sre_action_log(kind, setting, old_value, new_value, reason, by) VALUES ('switch', 'SRE actions', $1, $2, $3, $4)`,
        [was ? 'on' : 'off', enabled ? 'on' : 'off', `Turned ${enabled ? 'on' : 'off'} by the owner`, context.actor.id]);
      return readSreActions(db);
    }, { coordinationLock: false });
  } },
]);
