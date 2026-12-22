import { admin, demand } from '../../model.js';
import type { Ctx } from './types.js';

/**
 * Move an item between the now, next and later horizons. Only a 'now' item is released or
 * dispatched; moving one out of 'now' unreleases it (and drops any hold), and an item a worker
 * holds or has submitted stays 'now'. Moving back to 'now' leaves it in backlog for the loop to release.
 */
export function operator({ work, data }: Ctx) {
  if (data.expectedRevision !== undefined) demand(data.expectedRevision === work.revision, 'Task revision changed; reload before mutating');
}

export function run(c: Ctx) {
  const { actor, work, data } = c;
  if (actor.role !== 'operator-agent') admin(actor);
  const from = work.horizon ?? 'now';
  demand(from !== data.horizon, `${work.key} is already on the ${data.horizon} horizon`, 409);
  if (data.horizon !== 'now') {
    demand(!work.lease && !work.submission, `${work.key} is in flight, so it stays on the now horizon; hold it instead`, 409);
    work.ready = false; work.hold = undefined; work.holdReason = undefined; work.heldBy = undefined; work.heldAt = undefined; work.holdUntil = undefined;
  }
  work.horizon = data.horizon;
  c.data = { ...data, from };
}
