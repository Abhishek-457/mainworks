# Migrate Graphyard V1 or Mainworks V2 history to V3

Imported records are history, not V3 test evidence. See [Planning tests and proof](testing.md#archives-and-imported-history).

## Finding work after import

Use **Factory → Work** and search by the original key or select a goal. Current results appear first. Two installations can use the same key, so check the title and ID before relying on a match. The dated dashboard snapshot is read-only.

New adoptions recover original goal labels from the verified backup even when an older inventory omitted them. This can require a full read of the backup on first adoption. Original inventory checksums remain valid. Existing adopted rows are left intact. Imported work stays held or archived.

## Bring the component map

Import keeps the project map, archive and work links unchanged. Product → Architecture stays empty until the project map lists `productArchitecture` or a generated map is configured. To generate one during the case export, set `MW_ARCHITECTURE_MAP` to the dashboard's map file before running `scripts/export-cases.mjs` from a checkout containing `src/architecture/extract.ts`. The export reads committed files from main of the repository bound by `MW_PROJECT`, writes the map and reports the result on stderr. Without the extractor it leaves the map unchanged and says so on stderr. Installations without a V2 database run `scripts/export-architecture.mjs` directly. See [Generate the component map from main](operations.md#generate-the-component-map-from-main) for the exact setup and the refresh timer.

## Rehearse with your own installation

Use the CLI that wrote your database. The earliest Graphyard releases use `graphyard`. Later installs use `mainworks`. Keep the old service in charge. The script imports a private archive and creates held or archived copies. It never enables a worker, publishes a release or switches the merge writer.

You need the matching legacy release, two new PostgreSQL databases, the V3 binary built from this checkout, Node.js, Bash, jq and cmp. Keep all files in a private directory with space for an extra copy of the backup. Store database URLs in the environment via your usual secret manager. Use separate, restricted accounts for the two databases.

### One-command rehearsal

When the matching legacy CLI can reach all three databases from the same trusted host, set DATABASE_URL to the source, MW_RESTORE_URL to an empty restore database and MW_DATABASE_URL to a second empty archive database. Use separate private databases and the original installation’s credentials. Run from the V3 checkout.

```sh
go build -o ./bin/mw ./cmd/mw
MW_BIN="$PWD/bin/mw" scripts/migrate-legacy --from graphyard rehearsal-01
```

To include the Git handoff plan in the same run, set `MW_MIGRATION_REPO` to an absolute path to a complete private bare mirror from the same installation. The mirror must have a main branch. The script writes `cutover.json` beside `result.json` and compares the number of proposed holds with the import. The summary reports distinct blocked items and counts by reason. One item can have multiple reasons. A zero count still leaves the work on hold pending workspace and evidence checks. Without a mirror the existing database-only command stays unchanged.

If the Git check fails after import, keep the verified copy. Fix the mirror and run the [cutover command](cutover.md) with the original digest and archive database. Do not repeat the import into that database.

Use `--from mainworks` for a renamed CLI or give the absolute path to the original CLI entry point ending in .mjs. The command checks both destinations, saves and verifies a new backup, restores a private copy and runs the comparisons below. Look for `rehearsal-01/rehearsal/result.json`. Keep the entire directory private. This command leaves the original service in charge. Rehearsal does not start workers, transfer credentials or deploy anything.

### Separate hosts or existing backup

1. On the original server, use the existing DATABASE_URL. Save the JSON output of **backup** because the verify report alone can omit the digest. Use a new path for every run. Check that each command succeeds before continuing.

```sh
umask 077
legacy=graphyard  # use mainworks on installations with the renamed CLI
"$legacy" db backup ledger.backup > backup.json
"$legacy" db verify ledger.backup > verify.json
jq -e '.valid == true' verify.json
```

2. On an isolated host with the same legacy version, set MW_RESTORE_URL to the first empty database. Check that it points to the restore host before running the legacy command. Both older and newer CLIs initialize the schema on restore.

```sh
DATABASE_URL="${MW_RESTORE_URL:?set the isolated restore URL}" "$legacy" db restore ledger.backup > restore.json
```

3. From the V3 checkout, point MW_DATABASE_URL at the **second empty database**. Keep MW_RESTORE_URL set to the restored copy. The script uses `mw archive import-new` to refuse an occupied destination. Use absolute paths to the private files if the working directory changed.

```sh
mkdir -p bin
go build -o ./bin/mw ./cmd/mw
MW_BIN="$PWD/bin/mw" scripts/migrate-legacy ledger.backup backup.json rehearsal-01
```

The script compares the original digest, schema and every table count, exports and compares the backup byte for byte, then compares adopted work against the restored database and checks unfinished scenario references. Only a zero exit and a completed result.json indicate a successful rehearsal. An empty installation passes only when the verified inventory, restored table and adopted project all contain zero work items. An error may leave a private archive or inert items. Keep the original backup, check the failed step and retry with fresh destinations. The rollback commands below apply only to the rehearsal.

**Compatibility.** Graphyard 0.1.0 at 145df7bd76d was tested through its original backup, verify and restore commands with two synthetic items across 15 tables. The October 18 release (schema 4) was tested through its backup and restore APIs. Both lack the newer V2 dashboard requirements. Neither needs a V2 upgrade or a feature map for this script. The automated schema 1 fixture covers plain JSON, gzip and tampering. The same script reconciled restored schema 65 and 67 snapshots. A shared file format does not prove every historical build is compatible. If your version lacks logical backup support, retain a native database backup and upgrade an isolated copy to a backup-capable version first.

**Before activation**, follow [the cutover guide](cutover.md). Worktrees, uncommitted edits, Git refs, external artifacts, deployment settings and provider accounts require separate checks. Do not reuse historical credentials or approvals.

## Individual commands and recovery

**The original installation stays in charge.** The archive holds every record from a verified logical backup, including events, assignments, credentials and validation history. It exposes selected fields for reconciliation. The optional adoption command creates an isolated, inert work list. No work, lease, check result, credential or approval from this archive can launch or authorize work in V3.

## 1. Take a trusted backup

On the V2 control-plane host, use that installation’s CLI and existing database configuration. Choose a fresh file in protected storage.

```sh
mainworks db backup /private/ledger.gz
mainworks db verify /private/ledger.gz
```

Keep the original file and the digest and counts reported by V2. A digest detects corruption. It cannot establish who created the file. The backup and archive are as sensitive as the original database.

## 2. Rehearse offline

On a machine with the V3 binary and Node.js on `PATH`, run the following with a new directory name under an existing private parent.

```sh
mw migrate /private/ledger.gz /private/rehearsal-01
```

This reads the file without connecting to a database. Compare the printed digest, schema, work and check counts, and `omitted_tables` with the V2 report. The private file `inventory.json` contains only the projected work and check fields. Omitted tables are counted during rehearsal and included in full during archive import.

The embedded reader uses Node’s built-in modules to reproduce V2’s JSON key sorting and number formatting. It accepts the Graphyard V1 logical backup format, plain or gzip, streamed or compact, through schema generation 68. Older records still need compatible work and check fields. The streamed reader holds the inventory and one input row at a time.

## 3. Import and verify

Use a private PostgreSQL database and a dedicated owner account. Set `MW_DATABASE_URL` to that destination through your normal credential manager. Keep access separate from workers and dashboard accounts. The command creates the `mw_archive` schema and revokes public access. Allow space for the backup, projection and PostgreSQL transaction log.

```sh
mw archive import /private/ledger.gz
# Use the full sha256 value recorded independently in step 1.
mw archive inspect "$DIGEST"
```

Import writes the original bytes in chunks, reads the stored file back, verifies the digest and reconciles the work and check views in one transaction. A failed import rolls back. A duplicate digest is rejected. Inspect repeats verification and compares the regenerated inventory against the stored one. Both commands print counts without item text.

Compare every entry in `archived_rows` with the source counts. Keep each installation’s digest with its name and backup date. Always filter queries by digest because different installations can use the same task keys.

```sql
-- In psql, set the digest variable to the complete value from the original CLI.
SELECT stage, count(*) AS total, count(hold) AS held,
       count(*) FILTER (WHERE assigned) AS assigned
FROM mw_archive.work WHERE digest = :'digest' GROUP BY stage;

SELECT key, title, stage, revision, head, ready, blocker, hold,
       dependencies, criteria, policy
FROM mw_archive.work WHERE digest = :'digest' AND key = 'GY-1';

SELECT outcome, count(*) AS total, count(*) FILTER (WHERE head IS NULL) AS unbound
FROM mw_archive.checks WHERE digest = :'digest' GROUP BY outcome;
```

- `held_assignments` counts recorded leases. A hold is a separate dispatch restriction. Check both before handing off unfinished work.
- Criteria include proof names. Policies, dependencies, blockers and hold conditions describe the source task. Other details, including full policy history and evidence, remain in the original backup bytes.
- `worker_checks_present` distinguishes an absent table from an empty one. `pending_checks` and `checks_without_head` can overlap. A historical pass grants no V3 approval.
- `mw_archive.snapshots` contains the digest, import time and inventory. `mw_archive.chunks` stores the original file in ascending `part` order for its snapshot ID. The SQL views exclude credential tables, lease tokens, job inputs and screenshots. Free text may still be sensitive.

## 4. Undo an import

To delete one archived copy and its projections, verify the digest against the retained original and run the following.

```sh
mw archive rollback "$DIGEST"
```

This removes only the selected snapshot and its chunks in one transaction. Other snapshots, the source backup and both execution ledgers remain unchanged. Reimport from the original if needed.

## Before any live switch

Archive rollback only reverses an archive import. A live handoff still needs an isolated trial. Reconcile branch heads and unpublished work, recreate validation requirements and rerun checks. Before switching a project, drain the original service, fence its writers and repeat the backup and comparison. Never enable two merge writers for the same repository. If comparison fails before V3 writes, keep V3 disabled and resume the original service. After any V3 writes, reconcile those changes before resuming the original service.

## Private review and recovery

After a verified archive import, set DIGEST to the reported digest. Keep the same private database selected. For large archives only, MW_ARCHIVE_INVENTORY_SHA256 may be set to the inventory_sha256 in the original trusted import receipt. Without it, adoption replays verification of the stored bytes.

```sh
mw adopt import "$DIGEST"
mw adopt status "$DIGEST"
mw adopt show "$DIGEST" GY-1
mw continuity "$DIGEST" /private/mirror.git
mw inspect "$DIGEST"
```

Adoption projects completed items as archived and all other items as held in a separate ledger namespace. The source identity, stage, checks and proof requirements stay linked. These records cannot run, even with a manual claim. A prior approval is history only. The browser needs the temporary password from its terminal. Inspect private data locally.

In the continuity report, compare each `pending_check_heads` entry with the saved worktree and Git mirror. The work item's `head` may describe an earlier submission. An empty check head means the backup did not supply one. Preserve both revisions. A matching commit still needs its own test result before the hold can be resolved.

To exercise recovery, write to a new path. The exporter streams exact bytes and verifies the digest. Use the original build corresponding to the backup generation and an empty isolated database. Supply the compression format expected by that build. Some older builds write plain JSON even for a .gz suffix. Check the file signature before restoring.

```sh
mw archive export "$DIGEST" /private/recovered.gz
cmp /private/recovered.gz /private/ledger.gz
mainworks db verify /private/recovered.gz
mainworks db restore /private/recovered.gz
mainworks db status
```

Compare table counts and check retired tables, revision references, missing dependencies and policy differences. Never start a dispatcher from the restored copy. To undo only the projected records, use mw adopt rollback "$DIGEST". The verified snapshot stays pinned until that projection is removed. Archive rollback is separate. Neither operation rolls back a production release.

## Compare the restored legacy records with V3

With MW_DATABASE_URL pointed at the private archive and MW_RESTORE_URL pointed at the isolated legacy restoration, run `mw reconcile "$DIGEST"`. Both transactions are read-only. The command compares normalized, ordered work records including IDs, titles, stages, revisions, candidate hashes, dependencies, criteria, policy, blocker and indicators for holds and assignments. It rejects missing rows, missing adoption receipts, mismatches and runnable imports. It compares each restored item’s required scenario names, revisions, hashes and environments with the original backup inventory. It also checks that scenario versions pinned by unfinished work resolve to matching hashes and environments inside the restored catalog. A case the task must create may have no pin.

This complements table counts, Git continuity and file comparison. It does not execute scenarios or check live policies. The archive browser shows selected fields. The original backup remains necessary for full detail, including scenario definitions, approvals and previous activity.

## Plan the handoff of unfinished work

After the restore comparison, [generate a private cutover plan](cutover.md). It defaults every open task to hold. The read-only audit identifies unresolved assignments, unsafe source changes and missing proof coverage before an isolated rehearsal. After a project-bound handoff, [resume one imported item](cutover.md#resume-one-imported-item) with the same protected checks. Import alone leaves work held.

### Check for changes since backup

Before a handoff, compare the original installation with its isolated legacy restore. Use read-only PostgreSQL service profiles for the same project. Both databases must expose the same work_items document format. Run from the repository root.

```sh
set -eu
umask 077
check_dir=$(mktemp -d)
for source in restored live; do
  PGSERVICE="$source" psql -XqAt -v ON_ERROR_STOP=1 -f scripts/migration-state.sql > "$check_dir/$source.jsonl"
done
scripts/compare-migration-state "$check_dir/restored.jsonl" "$check_dir/live.jsonl"
```

Replace the profile names with your own. Keep the exports private. The report lists added and missing keys, changed fields and unfinished items with recorded leases. A lease can be expired. Confirm ownership at the source. A completed item can retain historical lease data.

Exit code 0 means the work documents matched and no unfinished item had a lease at the time of the reads. Any other exit requires investigation. The document fingerprint catches changes outside the named groups, including routine monitoring updates. The report lists named groups when available. Fingerprints only detect drift. They cannot authenticate a backup or compare other tables, Git refs or uncommitted files.

If the source changed, preserve active work, drain the source writer and repeat the backup, restore and reconciliation before switching. Keep the destination read-only until the project’s checks, ownership transfer and rollback have been demonstrated.
