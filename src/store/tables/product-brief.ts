import { defineTable } from '../tables.js';

/** The install's one product brief, mirrored from project memory for the dashboard's Product page (GY-3274). */
export const productBrief = defineTable({
  name: 'product_brief', orderBy: 'id',
  ddl: `CREATE TABLE IF NOT EXISTS product_brief (
    id integer PRIMARY KEY CHECK (id = 1), data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
  );
-- GY-4828: a stored goal that named a brief entry as Bet N or Bet N: Title becomes that entry's plain title — the
-- Nth entry of Current bets, titled before its first colon; a number the brief lacks keeps the title after the
-- prefix, else loses its goal — once, so Work shows one group per goal and never the heading's own word. New drafts
-- take the same title from plainGoal (src/model/project-memory.ts). Each renamed document's revision advances, as
-- every save advances it: a write that read the document before this and saves after is refused as stale
-- (store/item-lock.ts) instead of writing the old goal back.
WITH lines AS (
  SELECT line, ord FROM unnest(string_to_array(COALESCE((SELECT data->>'markdown' FROM product_brief WHERE id = 1), ''), E'\\n')) WITH ORDINALITY AS l(line, ord)
), span AS (
  SELECT (SELECT min(ord) FROM lines WHERE line ~* '^##+\\s+Current bets\\s*$') AS first
), bets AS (
  SELECT row_number() OVER (ORDER BY l.ord) AS n,
    NULLIF(btrim(split_part(regexp_replace(l.line, '^\\s*(?:[-*+]|\\d+[.)])\\s*(?:bet\\s+\\S+\\s*[:.–—-]\\s*)?', '', 'i'), ':', 1), E' \\t\\r'), '') AS title
  FROM lines l CROSS JOIN span s
  WHERE l.ord > s.first AND l.ord < COALESCE((SELECT min(ord) FROM lines h WHERE h.ord > s.first AND h.line ~ '^##+\\s'), 2147483647)
    AND l.line ~* '^\\s*(?:[-*+]|\\d+[.)])\\s*\\S'
)
UPDATE work_items w
SET document = (CASE WHEN plain.title IS NULL THEN document - 'goal' ELSE jsonb_set(document, '{goal}', to_jsonb(plain.title)) END)
  || jsonb_build_object('revision', COALESCE(mainworks_number(document->'revision'), 0) + 1)
FROM (
  SELECT named.id, left(COALESCE((SELECT title FROM bets WHERE n = named.ref[1]::numeric), NULLIF(btrim(named.ref[2], E' \\t\\r'), '')), 120) AS title
  FROM (SELECT id, regexp_match(document->>'goal', '^bet\\s+(\\d+)[\\s:.–—-]*(.*)$', 'i') AS ref FROM work_items) named WHERE named.ref IS NOT NULL
) plain
WHERE plain.id = w.id AND w.document->>'goal' ~* '^bet\\s+\\d+' AND plain.title IS DISTINCT FROM w.document->>'goal';`,
});
