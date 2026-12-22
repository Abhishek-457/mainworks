import { admin, demand } from '../../model.js';
import type { Ctx } from './types.js';

/**
 * GY-3298: hold a released item out of dispatch. History, candidate, workspaces and a live lease
 * all stay: a running worker is not stopped, it is just not succeeded. `ready` releases it, as does
 * the loop once a typed hold's `until` holds (GY-4917, daemon/hold-release.ts).
 */
export function operator({ work, data }: Ctx) {
  if (data.expectedRevision !== undefined) demand(data.expectedRevision === work.revision, 'Task revision changed; reload before mutating');
}

export function run({ actor, work, data, now }: Ctx) {
  if (actor.role !== 'operator-agent') admin(actor);
  demand(work.ready, 'Only released work can be held; an unreleased item is already out of dispatch', 409);
  demand(!work.hold, `${work.key} is already held: ${work.holdReason}`, 409);
  work.hold = true; work.holdReason = data.reason; work.heldBy = actor.id; work.heldAt = now.toISOString();
  // GY-4917: a typed hold names the condition the loop releases it on. GY-4933: a plain hold whose
  // reason names another item of this project waits on that item.
  const named = data.reason.match(new RegExp(`\\b${work.key.split('-')[0]}-\\d+\\b`, 'g'))?.find((key: string) => key !== work.key);
  if (data.until) work.holdUntil = data.until;
  else if (named) work.holdUntil = { kind: 'item', key: named };
  // GY-5123: a hold that waits on another item replaces the item's blocker: what it waits for is now named.
  if (work.holdUntil?.kind === 'item') { work.blocker = null; work.blockedAt = null; }
}
