/**
 * A done item as the dashboard's board reads it (store/dashboard-snapshot.ts).
 *
 * The board shows a done item's decision state and never its histories, and its counts derive
 * figures from two pipeline fields and the observation's merge facts. The work index stores this
 * form beside the document at write time (src/store/tables/work-index.ts), with the sessions the
 * Workers page counts, so the poll every open browser issues every few seconds reads the index row
 * alone. It used to join work_items and detoast each done document two or three times to read one
 * field of it (GY-4918).
 *
 * The one history it keeps beyond those sessions is the item's post-deploy records (GY-5220): a
 * goal's outcome check reads of each of its items whether its declared `manual:post-deploy/*`
 * checks passed, and a merged item is the one that carries them.
 *
 * It keeps when the item's why last changed (GY-5427): a goal review older than its anchor's outcome stands for none.
 */
const fields = ['id', 'key', 'revision', 'type', 'priority', 'dependencies', 'exclusiveResources', 'workspaces', 'title', 'stage', 'goal', 'closure', 'delivery', 'releaseDeliveries', 'candidate', 'submission', 'lastAssignment', 'createdAt', 'updatedAt', 'stageEnteredAt', 'policyRevision', 'humanRequests', 'lastRework', 'policy', 'criteria', 'violations', 'ready', 'nextAction', 'humanRequest', 'goalReview', 'whyAt'];

/**
 * The sessions that ended, or were last seen, within a day of now, in their document's order.
 * A session recent at a later read was recent at the write that stored it, so a read filters the
 * stored list by its own clock and loses nothing.
 */
export const recentSessionsSql = (sessions: string) => `(SELECT COALESCE(jsonb_agg(s.value ORDER BY s.position), '[]'::jsonb) FROM jsonb_array_elements(${sessions}) WITH ORDINALITY AS s(value, position)
  WHERE mainworks_timestamptz(COALESCE(s.value->>'endedAt', s.value->>'updatedAt', s.value->>'startedAt')) >= statement_timestamp() - interval '24 hours')`;

/** The item's `manual:post-deploy/*` records with the fields `dashboardWork` keeps of an open item's evidence, in the document's order. */
const postDeployEvidence = (d: string) => `(SELECT COALESCE(jsonb_agg(jsonb_build_object('id', e.entry->'id', 'proof', e.entry->'proof', 'result', e.entry->'result', 'sha', e.entry->'sha', 'baseSha', e.entry->'baseSha',
    'policyRevision', e.entry->'policyRevision', 'trusted', e.entry->'trusted', 'at', e.entry->'at', 'producer', e.entry->'producer', 'executed', e.entry->'executed', 'skipped', e.entry->'skipped', 'revocation', e.entry->'revocation') ORDER BY e.position), '[]'::jsonb)
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${d}->'evidence') = 'array' THEN ${d}->'evidence' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(entry, position)
  WHERE e.entry->>'proof' LIKE 'manual:post-deploy/%')`;

/** The board's form of a done item, from its document read once as `d`. */
export const closedWorkSql = (d: string) => `jsonb_build_object(${fields.map(k => `'${k}', ${d}->'${k}'`).join(',')}, 'summary', true, 'gates', '[]'::jsonb, 'evidence', ${postDeployEvidence(d)},
  'pipeline', jsonb_build_object('submittedAt', ${d}->'pipeline'->'submittedAt', 'reworkRounds', ${d}->'pipeline'->'reworkRounds'),
  'observation', jsonb_build_object('source', ${d}->'observation'->'source', 'mergedAt', ${d}->'observation'->'mergedAt', 'mergeSha', ${d}->'observation'->'mergeSha'))`;
