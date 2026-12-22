# Rehearse a handoff of unfinished work

`mw cutover` is a **read-only planning command**. It can identify work suitable for an isolated rehearsal. It cannot release a hold, cancel an assignment, run a check, transfer work, publish a branch or change either ledger.

First [archive, adopt and reconcile](migration.md) a single installation. Use a private bare mirror of that project with complete refs. Keep the same `MW_DATABASE_URL` and digest selected. The command reads the pinned archive inventory and the adopted work rows. It checks that each original projection matches one inert record with no active assignment. It then repeats the [Git continuity checks](continuity.md).

## 1. Generate the private plan

```sh
umask 077
mw cutover "$DIGEST" /private/project.git > plan.json
jq '.items | group_by(.action) | map({action: .[0].action, count: length})' plan.json
```

The plan includes proof and policy check names. Keep it outside Git. Each unfinished item starts with `"action": "hold"`. A hold in this plan means leave the item untouched. The blocker `held` means the source itself recorded a hold. Completed items stay archived, even if V2 closed them without delivery.

## 2. Pick one isolated rehearsal

Generate a fresh plan for the exact mirror that will receive the rehearsal. The `target` field is a digest of the resolved local directory. It prevents accidental reuse with another mirror that has the same Git history. A moved mirror or an older plan without this field needs a new draft. Confirm the installation and repository independently before generating it.

Edit only these fields in the generated file.

| Field | What to record |
|---|---|
| `available_proofs` | Exact proof names that the destination Validator can exercise and record. |
| `available_checks` | Exact policy check names implemented by the destination Test Runner. |
| `items[].scenario_mappings` | For each pinned scenario on the item, copy the corresponding `scenario_pins` entry into `v2` and set `v3_proof` to its exact destination name from `available_proofs`. |
| `items[].action` | Use `rehearse` for an item to evaluate. Leave the others on `hold`. |
| `items[].workspace` | After checking for unsaved or ignored work on every source host, enter the exact candidate hash if all changes are preserved there. With no candidate, use `clean` only if no edits need recovery. If uncertain, keep the item held. |

The command checks these declarations against the snapshot. It cannot observe a worker’s filesystem or establish that an adapter implements a test correctly. Unpinned non-E2E proof names and policy check names must appear in the appropriate list. For pinned proofs, the audit requires a single mapping per source tuple with an exact proof name, revision, hash and environment. The mapped V3 name must appear in `available_proofs`. Shared proof names appear once per item. Criterion-level proof mappings remain in the private archive. Use `mw adopt show "$DIGEST" GY-1` to inspect the original brief and mappings.

## 3. Check the proposal

```sh
mw cutover "$DIGEST" /private/project.git plan.json
```

The report separates `held`, `rehearsable` and `rejected`. A rejected proposal returns a nonzero exit code. A successful all-held plan authorizes zero work. The command also refuses stale main or digest values, omitted or duplicated items, altered source requirements and changed blockers.

Save the proposal as valid UTF-8 JSON with paired UTF-16 surrogate escapes. Each JSON object must use unique field names, including case variants. Put all mappings for an item in a single `scenario_mappings` array. Each entry must contain a `v2` object and a `v3_proof` string. The `v2` object must contain `proof`, `revision`, `hash` and `environment`. A missing or null mapping field makes the proposal invalid for either item action.

- For each rehearsable item with proof requirements, `rehearsal_proofs` lists the exact V3 names to supply to the isolated Validator. It includes declared destinations for pinned scenarios and the original names of covered unpinned proofs. Use the list after a successful audit of the entire proposal.
- A recorded lease, pending check, source hold, explicit blocker or unreleased draft stays blocked. Resolve it in V2, take a fresh snapshot and regenerate the plan. Never remove a blocker in the file.
- Missing or unreferenced commits, discrepancies with main, shallow history and unfinished or uncertain prerequisites require reconciliation. Even two proposed items in the same file cannot satisfy each other’s prerequisites.
- A missing check policy, bootstrap contract, required review provider or special deployment smoke policy needs separate treatment before rehearsal. The planner preserves those restrictions.
- `unmapped_proof`, `unmapped_check` and `workspace_unreconciled` flag gaps in the destination or the handoff record. Fix the underlying gap before updating the proposal.
- For each proposed rehearsal with an `unmapped_check` blocker, `missing_checks` lists the distinct V2 policy check names absent from `available_checks`, in source order. Add exact names after verifying that the destination Test Runner implements those checks.
- `unexpected_scenario_mapping` flags a mapping whose V2 tuple is absent from that item's snapshot pins. The report lists the submitted tuples and V3 destinations under `unexpected_scenario_mappings` by work key. Reconcile those entries against the verified snapshot, even when every required proof already has a destination. The audit checks these mappings on proposed rehearsals and resumptions.
- `scenario_mapping_gaps` lists unresolved verified V2 pins by work key, with one entry per distinct source tuple on each item. Each entry includes the full V2 tuple and a reason. `missing_mapping` means the proposal has no exact mapping for the pin. `ambiguous_mapping` means it has multiple entries for that pin. `unavailable_destination` means its destination is empty, has surrounding whitespace, contains a NUL character, or is absent from `available_proofs`. For ambiguous and unavailable mappings, `submitted_destinations` lists the exact V3 destination names in proposal order, including duplicates and empty names.
- An `unavailable_destination` entry includes `invalid_destination_name: true` when the mapped name is empty, has surrounding whitespace, or contains a NUL character. Replace it with the exact proof name used by the destination Validator. For a valid undeclared name, verify that the Validator implements it before adding it to `available_proofs`.
- When a proposed rehearsal has an `unmapped_proof` blocker, `missing_proofs` lists the exact unresolved V2 proof names by work key. `unpinned_scenario_proofs` identifies the E2E requirements in that list that lack a verified V2 source pin. Older archives can still be inspected and held. For an E2E rehearsal from an older projection, import the verified backup into a separate disposable archive with the updated projector and adopt it there. Held items are outside this check. A declared name still needs a destination adapter and verified evidence.
- `undeclared_proofs` lists valid unpinned, non-E2E proof names missing from `available_proofs` for each proposed rehearsal. Supply an exact name only once the destination Validator can exercise and record it. `invalid_proof_names` lists unpinned, non-E2E names that V3 work creation would reject because they are empty, have surrounding whitespace, or contain a NUL character. Reconcile those names in V2 and regenerate the plan from a fresh snapshot.
- A `pin_without_requirement` entry in `scenario_mapping_gaps` identifies a V2 tuple whose proof is absent from that item's criteria. The `scenario_pin_without_requirement` blocker applies even with an exact mapping to an available destination. Reconcile the mismatch in V2 and regenerate the plan from a fresh snapshot.

After a clean report, test the selected outcome in isolation. Retain its criteria and validate scenario revisions, test environments and the actual served revision. A production switch still requires a final frozen snapshot, fencing of the old writer, a demonstrated rollback and a deliberate handoff. This command performs none of those actions.

## Run one eligible item on a private mirror

Create the target with `mw rehearsal-mirror /absolute/source.git /absolute/new.git` and set Repo to that new path. Existing repositories are refused. Use a private database with the verified adoption, and sandbox commands that deploy only to a disposable target. Leave Remote unset. Configure Registry, both account pools and ScenarioProducer as described in [operations](operations.md). Set RehearsalChecks to a map from source check names to trusted shell commands. For example, `{"test":"go test ./..."}` is appropriate only if that is the actual source requirement. Each configured command runs before TestRunner with a read-only checkout, private temporary home and isolated network in Bubblewrap. Tools must be installed under /usr and write outputs under /tmp. Missing sandbox support leaves the check incomplete. The Test Runner runs in its own fresh sandbox with the same restrictions. A Live repair starts from that item’s published revision and stops if another change has advanced main. Rehearsal tags use rehearsal/<candidate>/mw-<id> to avoid conflicts with source releases. A project with unresolved checks must remain held.

Mark one eligible key for rehearsal in the reviewed plan. Run `mw rehearse-item DIGEST PLAN.json GY-1` with the mirror's project file. The command repeats the archive, Git and policy audit, checks the configured commands and returns the new work ID. Repeating the identical plan file and check configuration returns the recorded work ID even after publication. New builds and candidate tests stop if the mirror has moved beyond the audited main. Use a fresh isolated mirror and plan for a changed base. A different snapshot or project is a separate rehearsal. Never run two rehearsals against the same deployment target.

Use `mw run ID` to exercise the normal pipeline. The Builder starts from current main with the old submission available under `$HOME/previous` when present. Compare its edits with that submission. Confirm the original criteria, mapped proofs and release observations. No prior approval is reused. Unresolved dependencies block intake. The historical record remains on hold. This procedure neither disables the old writer nor authorizes production dispatch.

## Check outstanding work

Run `mw handoff check` on the host with MW_SOURCE_URL set to the old installation. This read-only command prints counts for other database sessions, prepared transactions, unfinished assignments, locked jobs, delivery leases and pending checks. It also works on older installations without a worker_checks table. A connection or query error means the check is unavailable.

The running app normally has open sessions. Check again after stopping the services. Any nonzero count blocks the database transfer. An expired assignment may still need reconciliation. Zero counts only indicate an idle database at the time of the check. They do not establish release readiness. The switch repeats these checks before and after closing the source.

## Check a complete PostgreSQL restore before downtime

Run `mw handoff compare` with `MW_SOURCE_URL` and `MW_RESTORE_URL` set to distinct databases. It compares the public table names first, then hashes every row including duplicates. It prints missing or extra table names or the first changed table. It does not close connections or activate V3. A live writer can change data during comparison, so the final switch performs the same comparison again after fencing writes.

Some V2 installations have tables outside the legacy export, such as webhook receipts and team membership. A matching work count alone misses these. Keep the verified legacy backup for V3 intake. Use a native PostgreSQL copy for the handoff comparison if the legacy restore omits tables. Preserve the original database, credentials, grants and external artifacts separately for recovery.

For a trusted source and a **new empty** private restore database, configure two local PostgreSQL service entries pointing to the same databases as the two URLs. Keep passwords in a private password file. Use matching PostgreSQL tools.

```bash
set -o pipefail
PGSERVICE=mw_source pg_dump --format=custom --no-acl --no-owner |
  PGSERVICE=mw_restore pg_restore --dbname=service=mw_restore --exit-on-error --no-acl --no-owner
mw handoff compare
mw reconcile "$DIGEST"
```

For the final switch take both backups during the same writer freeze. Use the native restore as `MW_RESTORE_URL` with the existing `scripts/migrate-legacy BACKUP RECEIPT NEW_DIRECTORY` path. An extra source table remains in the preserved database copy. A native restore does not automatically implement the corresponding feature in V3.

## Transfer database ownership

The separate `mw handoff` command changes database access. Use dedicated PostgreSQL databases. It closes **every** connection path to the old database for new clients. It does not stop services, transfer Git access, publish a deployment, change the dashboard URL or start Builders. Imported work remains held. Test with disposable copies first.

1. Verify the replacement project's accounts, test and evidence producers, release commands and running product independently. Stop both installations' writers and schedulers, including remote jobs and external publication processes. Preserve uncommitted edits. Drain pending checks, leases and database clients. Leave both databases running.
2. Make a final backup and use the [migration procedure](migration.md) to create a fresh isolated restore and destination. Keep the destination dedicated to this snapshot. Check the bare mirror against the authoritative main branch and inspect the dry run. Never use a rehearsal project to publish production work.
3. In a private operator environment set MW_SOURCE_URL to the old database, MW_RESTORE_URL to the restored copy and MW_DATABASE_URL to the adopted V3 destination. Use direct PostgreSQL connections. The source database owner must be able to connect to the postgres maintenance database. Both clusters must allow the operator to read pg_control_system(). Keep this environment away from workers.
4. For a database-only switch run `mw handoff switch "$DIGEST" "$BARE_REPO"`. To allow individual continuations, [prepare the destination project](#resume-one-imported-item) first and include its configuration as the final argument to switch. Check the process exit code. The reconciliation counts printed first only describe the restore. Inspect `SELECT id, phase, actor, at FROM mw_archive.handoff ORDER BY id` on the destination. Confirm the last phase is active and that the original database rejects connections before starting V3.
5. Verify the dashboard, preserved holds and release target before accepting work. For an immediate reversal stop V3 processes and run `mw handoff rollback "$DIGEST" "$BARE_REPO"` with the same settings. Verify the original database accepts connections and the destination shows rollback before restoring the original services.

The switch blocks inserts and updates to the destination work table, disables new source connections and checks again for active sessions and leases. It compares hashes of all public table rows against the isolated restore. Allow time and disk bandwidth for the full scan. Schema migrations, omitted rows and recent writes can prevent a match. A mismatch reopens the source and leaves the destination on standby. Make a fresh restore after resolving differences. The comparison excludes sequences, external files and other schemas.

If interrupted with the source closed, use rollback with the matching destination and digest. A marker on the source binds the switch to that pair. An ambiguous failure can leave both sides closed. Never manually resume both. Rollback refuses to discard new V3 work. After intake, preserve both databases and reconcile work and external changes before any reversal.

## Resume one imported item

Only the operator should run `mw resume-item`. A database-only switch leaves this command disabled. Prepare and test the production project before transferring ownership.

1. Set `MW_PROJECT` to the destination project file. Its Repo must resolve to the handoff mirror. Use a dedicated repository without a rehearsal marker. Configure the account registry, Builder and reviewer pools, and protected ScenarioProducer. Use `MigrationChecks` in place of `RehearsalChecks`, with one trusted command per source policy check. The Test Runner runs each required command and its own suite in separate Bubblewrap sandboxes. Unrelated checks stay out of the run.
2. Check the deployment target and pin any external scripts. The handoff records the resolved repository, database identity, snapshot and project policy hash. That hash covers configured commands and paths. It cannot detect changes inside a script or at a remote endpoint.
3. Generate a fresh plan against the final snapshot and production mirror. Set the selected action to `resume`. Supply the workspace record, proof mappings and check names as above. Leave other items held. In a resume plan each distinct scenario pin needs its own destination proof. Reusing a name across different requirements produces `shared_proof_destination`. Check `resumable` and `resume_proofs` in the dry run. Confirm each listed command and producer is implemented.
4. Follow the database transfer steps above, using this form for the switch. Verify the source is closed and V3 is active. Keep dispatch stopped during intake.

```sh
mw handoff switch "$DIGEST" "$BARE_REPO" "$MW_PROJECT"
```

5. After verifying ownership, accept the selected item. This ends the immediate rollback window.

```sh
mw resume-item "$DIGEST" plan.json GY-1
mw state
```

The command returns one ID in an array. Repeating the same plan returns that ID, including after a successful release. A changed plan for an accepted item fails. The transaction keeps the original archive row held, links its ID to one runnable continuation in `mw_archive.resumptions`, and records the plan, operator, handoff and time. The continuation carries the original key in `resumed_from`, plus the goal, title, criteria, mapped proofs and source checks. Priority and guide decision use the V3 defaults.

The Builder starts from current main with the preserved submission at `$HOME/previous` if one exists. Run the new ID through the normal V3 pipeline for fresh tests, independent review, candidate validation and live evidence. No source approval, assignment or test result advances it. Keep all unresolved items held.

### Resume a reviewed batch

Run `mw resume-item "$DIGEST" plan.json --all` after the project handoff to import every item marked `resume` in one transaction. Any rejected selection cancels the batch. Held work stays held. Replaying the same plan returns the existing IDs. Run the dry run first and review `resumable`.

When a current inventory explicitly records no pin for a required E2E case, the draft looks for `e2e/cases/NAME.json` at the submitted commit. It lists matching definitions under `submitted_cases`. Older inventories that omit pin information need a fresh projection. A file alone cannot pass a check.

For each submitted case the independent producer must support both the original proof name and the exact `e2e:NAME@sha256:…` proof in the draft. List both in `available_proofs` only after implementing them. The Coordinator compares the candidate file with the digest before accepting candidate and live evidence. Changing the definition requires a fresh review. See [offline dependencies and scratch storage](migration-checks.md) for source checks.

## Revalidate the handoff after a project change

A continuation runs under the project policy hash recorded by the switch. A legitimate configuration change, such as moving delivery from individual runs to adaptive batching, changes that hash. `mw resume-item` then refuses intake with `no active handoff`. Do not repeat the switch. Revalidate the same active handoff explicitly.

1. Let every continuation finish live, or reconcile it, before changing the project. Leased, running or unfinished V3 work and any archive row that is no longer held block revalidation.
2. Record the policy hash of the active handoff: `psql "$MW_DATABASE_URL" -Atc "SELECT policy FROM mw_archive.handoff ORDER BY id DESC LIMIT 1"`. An empty value means a database-only switch. It cannot be revalidated.
3. Update the project file. With `MW_PROJECT` set to it, run `mw pause`. This binds the new policy to the original project key and stops dispatch.
4. Revalidate with the same digest and mirror used for the switch.

```sh
mw handoff revalidate "$DIGEST" "$BARE_REPO" "$OLD_POLICY"
```

The command loads `MW_PROJECT`, resolves its Repo and the mirror, and connects to `MW_DATABASE_URL`. Under the dispatch and handoff locks it requires that the bound policy matches the current project file, dispatch is paused and the latest handoff is active for this digest, repository, destination database and previous hash. It appends a new active handoff row with the new policy and the previous row ID in `revalidates`. Earlier rows, archive records, continuations and their resumption links stay unchanged. A rollback, a mismatch, outstanding work or a stale hash leaves the history untouched. Repeating a successful call fails because the active hash has already changed. Revalidation never resumes dispatch.

5. Inspect `SELECT id, phase, policy, revalidates, actor, at FROM mw_archive.handoff ORDER BY id`. Generate a fresh plan, review the dry run and resume selected items as above. Every intake gate still applies. Run `mw resume` only after the new configuration is verified.
