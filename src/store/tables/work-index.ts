import { createHash } from 'node:crypto';
import { defineTable } from '../tables.js';
import { actionSettleMs } from '../../model/action-progress.js';
import { closedWorkSql, recentSessionsSql } from '../closed-sql.js';
import { coordinationDocument, coordinationRelevance, coordinationTrimSql, detoasted, settledSql } from '../coordination-sql.js';

/**
 * The work index (GY-203): one small row per work item, projected from its document by a trigger
 * in the same transaction as every write to work_items, whatever path wrote it — `save`, a raw
 * UPDATE, a restore, or a replica still running the previous release.
 *
 * Every snapshot used to load every whole document (17.7 MB on the live ledger) to decide what
 * a handful of live items needed. The index holds what those decisions select on — key, stage,
 * priority, revision, the pull request and its state,
 * and when an action row is next due — and when the item merged (`merged_at`, the window the
 * loop's own read keeps recent merges for, GY-3341), and, for a settled delivery (`settledSql`),
 * the summary the coordination view serves in place of its document, so the coordination snapshot
 * reads the index plus only the live items' documents, and an idle claim poll reads the index alone.
 * For every done item, settled or not, the board's form of it (`closed`, with its recent `sessions`,
 * store/closed-sql.ts) is stored the same way, so the dashboard's poll never reads its document (GY-4918).
 *
 * GY-5439: `criteria` is what the Tests page reads of an item without its document: for an open or delivered
 * item, its title, its criteria with their proofs, the trusted records of its manual and closed-question proofs
 * and the closed questions' proofs; for any item whose e2e evidence was revoked, the ids of those records with
 * the case each ran. Null for a closed item with none revoked. A work item's document is 20-60 kB, and the Tests
 * page's read opened every one four times on a loaded install.
 *
 * A cache, not ledger state: a backup does not carry it and a restore rebuilds it through the
 * trigger. The migration rebuilds every row whenever the projection itself changes (its digest is
 * the table's comment), holding a SHARE ROW EXCLUSIVE lock on work_items while it does so that no
 * write lands between the rebuild and the trigger that keeps it; a migration whose projection is
 * unchanged takes no lock on work_items or on the index, so it never waits on a coordination write.
 */

/**
 * When a row is next claimable: its request, backoff, settle window and live claim, the latest of
 * them (`claimable` in src/model/action-progress.ts, as a time). On a delivered item only a
 * verify-deployment row left from before GY-1981 counts, so the reconciliation pass reaches and
 * retires it; `openActions` offers none. The item's due time is the earliest.
 */
const dueAt = `(SELECT MIN(COALESCE(GREATEST(
    mainworks_timestamptz(a.entry->>'requestedAt'),
    mainworks_timestamptz(a.entry->>'retryAt'),
    CASE WHEN a.entry->>'state' = 'done' THEN mainworks_timestamptz(a.entry->>'resolvedAt') + interval '${actionSettleMs} milliseconds' END,
    CASE WHEN a.entry->>'state' IS DISTINCT FROM 'pending' AND jsonb_typeof(a.entry->'claim') = 'object' THEN mainworks_timestamptz(a.entry->'claim'->>'expiresAt') END),
  'epoch'::timestamptz))
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.document->'actionQueue'->'actions') = 'array' THEN d.document->'actionQueue'->'actions' ELSE '[]'::jsonb END) AS a(entry)
  WHERE d.document->>'stage' IS DISTINCT FROM 'done' OR a.entry->>'kind' = 'verify-deployment')`;
const number = (path: string) => `mainworks_number(${path})`;
/**
 * GY-3764: the item's attempts, only the fields the flow reads (GY-5019: with the cause the watch
 * supervisor recorded; GY-5287: with the ending the attempt bound wrote on its capacity record), and the latest time any of them was claimed or ended, so the flow reads the
 * index alone and never a whole document.
 */
const attempts = `SELECT jsonb_agg(jsonb_build_object('claimedAt', a->'claimedAt', 'endedAt', a->'endedAt', 'end', a->'end') || jsonb_strip_nulls(jsonb_build_object('cause', a->'cause',
      'ending', (SELECT e->'ending' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.document->'capacity'->'exhaustions') = 'array' THEN d.document->'capacity'->'exhaustions' ELSE '[]'::jsonb END) WITH ORDINALITY x(e, n)
        WHERE e->>'role' = 'worker' AND e->'epoch' = a->'epoch' AND jsonb_typeof(e->'ending') = 'string' ORDER BY n DESC LIMIT 1)))) AS attempts,
    GREATEST(MAX(mainworks_timestamptz(a->>'claimedAt')), MAX(mainworks_timestamptz(a->>'endedAt'))) AS touched_at
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.document->'pipeline'->'attempts') = 'array' THEN d.document->'pipeline'->'attempts' ELSE '[]'::jsonb END) a`;

/**
 * GY-5439: the Tests page's part of the projection (the `criteria` column). `proofs` is what an open or delivered item
 * shows there: its title, its criteria with their proofs, the trusted records of its manual and closed-question
 * proofs in document order, and its closed questions' proofs. `withdrawn` is every revoked e2e record's id with
 * the case it ran, whatever the item's stage. A document field that is not an array reads as none, so a malformed
 * document never fails the write that carried it.
 */
const openItem = `COALESCE(d.document->'closure', 'null'::jsonb) = 'null'::jsonb`;
const array = (path: string) => `CASE WHEN jsonb_typeof(${path}) = 'array' THEN ${path} ELSE '[]'::jsonb END`;
const closedQuestions = array("d.document->'closedQuestions'"), evidence = array("d.document->'evidence'");
const criteria = `SELECT
  CASE WHEN ${openItem} THEN jsonb_build_object('title', d.document->>'title', 'criteria', ${array("d.document->'criteria'")},
    'judged', COALESCE((SELECT jsonb_agg(jsonb_build_object('proof', e.entry->>'proof', 'result', e.entry->'result', 'producer', e.entry->'producer', 'at', e.entry->'at') ORDER BY e.position)
      FROM jsonb_array_elements(${evidence}) WITH ORDINALITY e(entry, position)
      WHERE e.entry->'trusted' = 'true'::jsonb AND NOT (e.entry ? 'revocation') AND (e.entry->>'proof' LIKE 'manual:%' OR e.entry->>'proof' IN (SELECT q.entry->>'proof' FROM jsonb_array_elements(${closedQuestions}) q(entry)))), '[]'::jsonb),
    'closed', COALESCE((SELECT jsonb_agg(DISTINCT q.entry->>'proof') FROM jsonb_array_elements(${closedQuestions}) q(entry)), '[]'::jsonb)) END AS proofs,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('id', e.entry->>'id', 'scenario', substr(e.entry->>'proof', 5))) FROM jsonb_array_elements(${evidence}) e(entry)
    WHERE e.entry ? 'revocation' AND e.entry->>'proof' LIKE 'e2e:%'), '[]'::jsonb) AS withdrawn`;

/** The projection itself: one upsert per document, read as `d.document`. */
// A malformed time reads as none rather than failing the write that carried it. Matched, not
// caught: an exception handler per value would open a subtransaction for every action row.
const projection = `CREATE OR REPLACE FUNCTION mainworks_timestamptz(value text) RETURNS timestamptz LANGUAGE sql STABLE AS $work_index$
  SELECT CASE WHEN value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN value::timestamptz END $work_index$;
CREATE OR REPLACE FUNCTION mainworks_number(value jsonb) RETURNS numeric LANGUAGE sql IMMUTABLE AS $work_index$
  SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN (value #>> '{}')::numeric END $work_index$;
CREATE OR REPLACE FUNCTION mainworks_index_work(p_id uuid, p_number bigint, p_document jsonb) RETURNS void LANGUAGE sql AS $work_index$
INSERT INTO work_index AS i(id, number, key, stage, priority, revision, pr, pr_state, due_at, merged_at, settled, summary, trimmed, peers, attempts, touched_at, closed, sessions, criteria)
SELECT p_id, p_number, d.document->>'key', d.document->>'stage', ${number("d.document->'priority'")},
  ${number("d.document->'revision'")}, ${number("d.document->'candidate'->'pr'")},
  CASE WHEN d.document->'observation'->'merged' = 'true'::jsonb THEN 'merged' ELSE d.document->'observation'->>'prState' END,
  ${dueAt}, mainworks_timestamptz(COALESCE(d.document->'delivery'->>'mergedAt', d.document->'observation'->>'mergedAt')), s.settled, x.summary,
  CASE WHEN s.settled THEN ${coordinationTrimSql('x.summary', 0)} END,
  jsonb_build_object('lease', d.document->'lease', 'resources', COALESCE(d.document->'exclusiveResources', '[]'::jsonb),
    'files', COALESCE(d.document->'observation'->'files', '[]'::jsonb),
    'candidate', d.document->'candidate' IS NOT NULL AND d.document->'candidate' <> 'null'::jsonb,
    'submission', d.document->'submission', 'reworkRequested', d.document->'reworkRequested',
    'submissionPr', d.document->'submission'->'pr',
    'bootstrap', EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(d.document->'criteria', '[]'::jsonb)) ac WHERE jsonb_typeof(ac->'bootstrap') = 'object'),
    'proofs', CASE WHEN d.document->>'stage' = 'done' THEN COALESCE((SELECT jsonb_agg(e->'proof') FROM jsonb_array_elements(COALESCE(d.document->'evidence', '[]'::jsonb)) e), '[]'::jsonb) ELSE '[]'::jsonb END,
    'goalSeam', CASE WHEN jsonb_typeof(d.document->'seam') = 'string' AND jsonb_typeof(d.document->'goal') = 'string' THEN jsonb_build_object('goal', d.document->'goal', 'seam', d.document->'seam') END),
  t.attempts, GREATEST(mainworks_timestamptz(d.document->>'stageEnteredAt'), t.touched_at),
  y.closed, y.sessions,
  CASE WHEN ${openItem} OR z.withdrawn <> '[]'::jsonb THEN COALESCE(z.proofs, '{}'::jsonb) || jsonb_build_object('withdrawn', z.withdrawn) END
FROM (SELECT ${detoasted('p_document')} AS document OFFSET 0) d
CROSS JOIN LATERAL (${attempts}) t
CROSS JOIN LATERAL (SELECT ${settledSql} AS settled) s
CROSS JOIN ${coordinationRelevance(0)}
CROSS JOIN LATERAL (SELECT CASE WHEN s.settled THEN ${coordinationDocument({ keep: 0, settled: true })} END AS summary) x
CROSS JOIN LATERAL (SELECT CASE WHEN d.document->>'stage' = 'done' THEN ${closedWorkSql('d.document')} END AS closed,
  CASE WHEN d.document->>'stage' = 'done' THEN NULLIF(${recentSessionsSql("COALESCE(d.document->'sessions', '[]'::jsonb)")}, '[]'::jsonb) END AS sessions) y
CROSS JOIN LATERAL (${criteria}) z
ON CONFLICT (id) DO UPDATE SET number = EXCLUDED.number, key = EXCLUDED.key, stage = EXCLUDED.stage, priority = EXCLUDED.priority,
  revision = EXCLUDED.revision, pr = EXCLUDED.pr, pr_state = EXCLUDED.pr_state,
  due_at = EXCLUDED.due_at, merged_at = EXCLUDED.merged_at, settled = EXCLUDED.settled, summary = EXCLUDED.summary, trimmed = EXCLUDED.trimmed, peers = EXCLUDED.peers,
  attempts = EXCLUDED.attempts, touched_at = EXCLUDED.touched_at, closed = EXCLUDED.closed, sessions = EXCLUDED.sessions, criteria = EXCLUDED.criteria
$work_index$;
CREATE OR REPLACE FUNCTION mainworks_work_index_sync() RETURNS trigger LANGUAGE plpgsql AS $work_index$
BEGIN PERFORM mainworks_index_work(NEW.id, NEW.number, NEW.document); RETURN NULL; END $work_index$;`;
/** GY-3757: \`status GY-N\` and the item page find the item by display key in one probe. */
const keyIndex = 'CREATE INDEX IF NOT EXISTS work_index_key ON work_index(key);';
/** GY-3945: open-work reads (\`observationWork\`, \`/api/human-requests\`) read only non-done items in number order. */
const openIndex = "CREATE INDEX IF NOT EXISTS work_index_open ON work_index(number) WHERE stage <> 'done';";
/** GY-5060: decisionWork reads bootstrap issuers, active peers and submission PRs without scanning settled deliveries. */
const bootstrapIndex = "CREATE INDEX IF NOT EXISTS work_index_bootstrap ON work_index(number) WHERE peers->'bootstrap' = 'true'::jsonb;";
const activePeersIndex = "CREATE INDEX IF NOT EXISTS work_index_active_peers ON work_index(number) WHERE jsonb_typeof(peers->'lease') = 'object' OR (stage <> 'done' AND jsonb_typeof(peers->'submission') = 'object');";
const submissionPrIndex = "CREATE INDEX IF NOT EXISTS work_index_submission_pr ON work_index((peers->'submissionPr')) WHERE peers->'submissionPr' IS NOT NULL;";
/** GY-5234: the few items carrying a goal's seam spec, read on every snapshot without scanning documents. */
const goalSeamIndex = "CREATE INDEX IF NOT EXISTS work_index_goal_seam ON work_index(number) WHERE jsonb_typeof(peers->'goalSeam') = 'object';";
/** GY-5439: the few items whose e2e evidence was revoked, so the Tests page finds its withdrawn runs without reading the index whole. */
const withdrawnIndex = "CREATE INDEX IF NOT EXISTS work_index_withdrawn ON work_index(number) WHERE criteria->'withdrawn' <> '[]'::jsonb;";
/** Changes whenever the projection or its indexes do, so the migration knows to rebuild every row. */
const workIndexDigest = `work-index sha256:${createHash('sha256').update(projection + keyIndex + openIndex + bootstrapIndex + activePeersIndex + submissionPrIndex + goalSeamIndex + withdrawnIndex).digest('hex')}`;

const workIndex = defineTable({
  name: 'work_index', orderBy: 'id', cache: true,
  ddl: `CREATE TABLE IF NOT EXISTS work_index (
  id uuid PRIMARY KEY REFERENCES work_items(id) ON DELETE CASCADE, number bigint NOT NULL,
  key text, stage text, priority numeric, revision numeric,
  pr numeric, pr_state text, due_at timestamptz, merged_at timestamptz,
  settled boolean NOT NULL DEFAULT false, summary jsonb, trimmed jsonb, attempts jsonb, touched_at timestamptz, closed jsonb, sessions jsonb
);
DO $work_index$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'work_index'::regclass AND attname = 'peers' AND NOT attisdropped) THEN
    LOCK TABLE work_items IN SHARE ROW EXCLUSIVE MODE;
    ALTER TABLE work_index ADD COLUMN peers jsonb NOT NULL DEFAULT '{}'::jsonb;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'work_index'::regclass AND attname = 'attempts' AND NOT attisdropped) THEN
    LOCK TABLE work_items IN SHARE ROW EXCLUSIVE MODE;
    ALTER TABLE work_index ADD COLUMN attempts jsonb, ADD COLUMN touched_at timestamptz;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'work_index'::regclass AND attname = 'merged_at' AND NOT attisdropped) THEN
    LOCK TABLE work_items IN SHARE ROW EXCLUSIVE MODE;
    ALTER TABLE work_index ADD COLUMN merged_at timestamptz;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'work_index'::regclass AND attname = 'closed' AND NOT attisdropped) THEN
    LOCK TABLE work_items IN SHARE ROW EXCLUSIVE MODE;
    ALTER TABLE work_index ADD COLUMN closed jsonb, ADD COLUMN sessions jsonb;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'work_index'::regclass AND attname = 'criteria' AND NOT attisdropped) THEN
    LOCK TABLE work_items IN SHARE ROW EXCLUSIVE MODE;
    ALTER TABLE work_index ADD COLUMN criteria jsonb;
  END IF;
END $work_index$;
${projection}
DO $work_index$ BEGIN
  IF obj_description('work_index'::regclass, 'pg_class') IS DISTINCT FROM '${workIndexDigest}' THEN
    LOCK TABLE work_items IN SHARE ROW EXCLUSIVE MODE;
    ALTER TABLE work_index DROP COLUMN IF EXISTS owner, DROP COLUMN IF EXISTS epoch, DROP COLUMN IF EXISTS next_action;
    CREATE INDEX IF NOT EXISTS work_index_due ON work_index(due_at) WHERE due_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS work_index_number ON work_index(number);
    ${keyIndex}
    ${openIndex}
    ${bootstrapIndex}
    ${activePeersIndex}
    ${submissionPrIndex}
    ${goalSeamIndex}
    ${withdrawnIndex}
    DROP TRIGGER IF EXISTS work_index_sync ON work_items;
    CREATE TRIGGER work_index_sync AFTER INSERT OR UPDATE ON work_items FOR EACH ROW EXECUTE FUNCTION mainworks_work_index_sync();
    PERFORM mainworks_index_work(id, number, document) FROM work_items;
    EXECUTE 'COMMENT ON TABLE work_index IS ''${workIndexDigest}''';
  END IF;
END $work_index$;`,
});

export const workIndexTables = [workIndex];
