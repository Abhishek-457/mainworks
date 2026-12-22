import { admin, demand } from '../../model.js';
import { parkedOnHuman, retainedHumanRequests, type HumanDecisionKind, type HumanRequest } from '../../model/human-request.js';
import type { Ctx } from './types.js';
import { adoptFollowUpWindow } from './shared.js';

const ownerOnlyDecisions = new Set<HumanDecisionKind>(['money-or-accounts', 'credentials-for-people']);
const closableHumanRequest = (work: Ctx['work']) => parkedOnHuman(work) && !ownerOnlyDecisions.has(work.humanRequest!.kind);

export function operator({ work, data }: Ctx) {
  demand(data.expectedRevision === work.revision, 'Task revision changed; reload before mutating');
  demand(work.blocker || closableHumanRequest(work), 'Task has no blocker to clear');
}

export async function run({ db, actor, work, data, now }: Ctx) {
  if (actor.role !== 'operator-agent' && actor.role !== 'caretaker') admin(actor);
  work.blocker = null;
  work.blockedAt = null;
  if (closableHumanRequest(work)) {
    const request = work.humanRequest!;
    const closed: HumanRequest = {
      ...request,
      answer: {
        by: actor.id,
        at: now.toISOString(),
        outcome: 'withdrawn',
        text: data.reason,
        waitedMs: Math.max(0, now.getTime() - Date.parse(request.at)),
      },
    };
    work.humanRequests = [...(work.humanRequests ?? []), closed].slice(-retainedHumanRequests);
    work.humanRequest = null;
  }
  await adoptFollowUpWindow(db, work);
}
