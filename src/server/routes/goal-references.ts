import { defineRoutes, parseJson } from '../routes.js';
import { decideGoalReference, goalReferences } from '../goal-references.js';

/**
 * GY-5107: a goal's reference design. `GET /api/goal-references[?goal=NAME]` answers the files
 * the repository carries with each one's state and history; `POST /api/goal-references` records
 * the owner's or the Lead's decision (`{ goal, decision, note }`), appended to that history. The
 * Goals page frames the file itself at `/reference/<goal>.html` (static.ts).
 */
export const goalReferenceRoutes = defineRoutes('goal-references', [
  { method: 'GET', path: '/api/goal-references', async handle({ services, url }) {
    const goal = url.searchParams.get('goal');
    return { references: await goalReferences(services.engine, goal === null ? undefined : goal) };
  } },
  { method: 'POST', path: '/api/goal-references', async handle(context) {
    return decideGoalReference(context.services.engine, context.actor, await parseJson(context));
  } },
]);
