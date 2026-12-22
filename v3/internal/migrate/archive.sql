-- Nothing in this schema references the execution ledger.
CREATE SCHEMA IF NOT EXISTS mw_archive;
REVOKE ALL ON SCHEMA mw_archive FROM PUBLIC;
CREATE TABLE IF NOT EXISTS mw_archive.snapshots (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  imported_at timestamptz NOT NULL DEFAULT now(),
  digest text UNIQUE,
  inventory json
);
CREATE TABLE IF NOT EXISTS mw_archive.chunks (
  snapshot bigint REFERENCES mw_archive.snapshots ON DELETE CASCADE,
  part integer NOT NULL,
  data bytea NOT NULL,
  PRIMARY KEY (snapshot, part)
);
CREATE OR REPLACE VIEW mw_archive.work AS
SELECT s.digest, w.*
FROM mw_archive.snapshots s, json_to_recordset(s.inventory->'work') AS w(
  id text, key text, title text, stage text, revision bigint, head text, assigned boolean,
  criteria json, hold json, dependencies json, ready boolean, blocker text, policy json, goal text
);
CREATE OR REPLACE VIEW mw_archive.checks AS
SELECT s.digest, c.*
FROM mw_archive.snapshots s, json_to_recordset(s.inventory->'checks') AS c(
  id text, work_id text, head text, outcome text
);
REVOKE ALL ON ALL TABLES IN SCHEMA mw_archive FROM PUBLIC;
