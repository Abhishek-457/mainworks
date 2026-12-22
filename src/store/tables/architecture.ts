import { defineTable } from '../tables.js';

/**
 * GY-4975: architecture graphs keyed by repository and immutable revision. A row holds the extracted
 * document, or names (same_as) the revision whose document it shares when nothing it maps changed.
 */
export const architectureGraphs = defineTable({
  name: 'architecture_graphs', orderBy: 'repository, revision',
  ddl: `CREATE TABLE IF NOT EXISTS architecture_graphs (
    repository text NOT NULL, revision text NOT NULL, document jsonb, same_as text,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (repository, revision), CHECK ((document IS NULL) <> (same_as IS NULL))
  );`,
});

/** Each component id a repository's graphs have used, with its path roots and the layout anchor it keeps across revisions. */
export const architectureComponents = defineTable({
  name: 'architecture_components', orderBy: 'repository, id',
  ddl: `CREATE TABLE IF NOT EXISTS architecture_components (
    repository text NOT NULL, id text NOT NULL, name text NOT NULL, roots jsonb NOT NULL, anchor jsonb,
    first_revision text NOT NULL, last_revision text NOT NULL,
    PRIMARY KEY (repository, id)
  );`,
});

/** GY-4980: a ruling on an inferred link, keyed by (repository, from, to, kind, evidence fingerprint) so it stands while the fingerprint holds. */
export const architectureRulings = defineTable({
  name: 'architecture_rulings', orderBy: 'repository, from_id, to_id, kind, at',
  ddl: `CREATE TABLE IF NOT EXISTS architecture_rulings (
    repository text NOT NULL, from_id text NOT NULL, to_id text NOT NULL, kind text NOT NULL, fingerprint text NOT NULL,
    ruling text NOT NULL CHECK (ruling IN ('confirmed', 'denied')), reason text NOT NULL,
    ask_id uuid, by_principal text NOT NULL, at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (repository, from_id, to_id, kind, fingerprint)
  );
ALTER TABLE architecture_rulings ADD COLUMN IF NOT EXISTS fingerprint text NOT NULL DEFAULT '';
ALTER TABLE architecture_rulings ADD COLUMN IF NOT EXISTS ask_id uuid;
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'architecture_rulings'::regclass AND contype = 'p'
      AND array_length(conkey, 1) < 5
  ) THEN
    ALTER TABLE architecture_rulings DROP CONSTRAINT architecture_rulings_pkey;
    ALTER TABLE architecture_rulings ADD PRIMARY KEY (repository, from_id, to_id, kind, fingerprint);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS architecture_rulings_ask ON architecture_rulings(ask_id);`,
});

/** GY-4980, GY-5111: read-only investigator asks filed for inferred architecture links (`subject = 'edge'`) or component briefs (`subject = 'component'`). */
export const architectureAsks = defineTable({
  name: 'architecture_asks', orderBy: 'repository, created_at, id',
  ddl: `CREATE TABLE IF NOT EXISTS architecture_asks (
    id uuid PRIMARY KEY, repository text NOT NULL, revision text NOT NULL,
    subject text NOT NULL DEFAULT 'edge' CHECK (subject IN ('edge', 'component')),
    component_id text, component_name text,
    from_id text, to_id text, from_name text, to_name text,
    kind text, table_name text, fingerprint text NOT NULL, evidence jsonb, question text NOT NULL,
    host text, state text NOT NULL CHECK (state IN ('pending', 'running', 'answered', 'failed')), executor text,
    by_principal text NOT NULL, note jsonb, ruling text CHECK (ruling IN ('confirmed', 'denied')),
    created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
  );
ALTER TABLE architecture_asks ADD COLUMN IF NOT EXISTS subject text NOT NULL DEFAULT 'edge';
ALTER TABLE architecture_asks ADD COLUMN IF NOT EXISTS component_id text;
ALTER TABLE architecture_asks ADD COLUMN IF NOT EXISTS component_name text;
ALTER TABLE architecture_asks ALTER COLUMN from_id DROP NOT NULL;
ALTER TABLE architecture_asks ALTER COLUMN to_id DROP NOT NULL;
ALTER TABLE architecture_asks ALTER COLUMN from_name DROP NOT NULL;
ALTER TABLE architecture_asks ALTER COLUMN to_name DROP NOT NULL;
ALTER TABLE architecture_asks ALTER COLUMN kind DROP NOT NULL;
ALTER TABLE architecture_asks ALTER COLUMN evidence DROP NOT NULL;
CREATE INDEX IF NOT EXISTS architecture_asks_open ON architecture_asks(repository, from_id, to_id, kind, fingerprint) WHERE state IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS architecture_asks_component_open ON architecture_asks(repository, component_id, fingerprint) WHERE subject = 'component' AND state IN ('pending', 'running');`,
});

/** GY-5111: investigator-written component briefs keyed by (repository, component_id, public-shape fingerprint). */
export const architectureBriefs = defineTable({
  name: 'architecture_briefs', orderBy: 'repository, component_id, at',
  ddl: `CREATE TABLE IF NOT EXISTS architecture_briefs (
    repository text NOT NULL, component_id text NOT NULL, fingerprint text NOT NULL, revision text NOT NULL,
    name text NOT NULL, purpose text NOT NULL, responsibilities jsonb NOT NULL, gotchas jsonb NOT NULL, evidence jsonb NOT NULL,
    ask_id uuid, by_principal text NOT NULL, at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (repository, component_id, fingerprint)
  );
CREATE INDEX IF NOT EXISTS architecture_briefs_component_at ON architecture_briefs(repository, component_id, at DESC);`,
});

export const architectureTables = [architectureGraphs, architectureComponents, architectureRulings, architectureAsks, architectureBriefs];
