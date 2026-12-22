# Check V2 work against a private Git mirror

Run this check before deciding which work can move to V3. It compares the candidate commits in a [verified archive](migration.md) with one local bare repository. It needs no project configuration or adoption. It reads the archive inventory and Git object graph without changing the database, updating refs, fetching or pushing.

1. Use the archive for the installation being checked. Set `MW_DATABASE_URL` to the private archive database with read access to `mw_archive.snapshots`. Use the full `sha256:…` digest from the archive report.
2. Choose a quiet, complete bare mirror of that same repository with `refs/heads/main`. Capture its refs close to the backup time. The command cannot establish repository identity or freshness.
3. Save the output privately. The report contains internal keys and commit hashes. Titles, descriptions, blocker messages, proof names and command output are excluded.

```sh
umask 077
mw continuity "$DIGEST" /private/project.git > continuity.json
jq '{main, shallow, totals, unfinished_totals}' continuity.json
jq '.unfinished[] | select(.blockers | length > 0)' continuity.json
```

A successful command means the comparison completed. It never authorizes a switch. The check reads the stored projection. Use `mw archive inspect "$DIGEST"` for a fresh verification of the original backup bytes.

## Read the result

`totals` counts all source items. `unfinished_totals` covers only items whose V2 stage differs from `done`. The `unfinished` list includes every such item, even a draft with no reported blocker. `done_exceptions` includes completed items that need review. The `unresolved` count covers distinct items with at least one blocker in the corresponding group. One item can have multiple blockers.

Each item has exactly one candidate classification. The counters count items, so two tasks naming the same commit contribute twice.

| Candidate | Meaning | Follow-up |
|---|---|---|
| `on_main` | The candidate is reachable from the reported main commit. | Check whether unfinished work already landed before attempting to merge it again. |
| `other_ref` | Another ref reaches the commit. | Preserve that ref and check its contents against current main. |
| `unreferenced` | The commit exists locally but the ref walks did not reach it. | Preserve the object before repository cleanup. |
| `missing` | The named hash did not resolve to a local commit. | Check the original checkout, other mirrors and private refs. |
| `no_candidate` | The snapshot supplied no candidate hash. | This can be normal for a draft. Recover any unfinished edits separately. |

A shallow mirror can hide ancestors. Repeat against a complete mirror before treating a missing head as lost. A squash, rebase or intentional closure may explain a completed item without its original candidate on main. An ancestor may have been reverted. `confirm_disposition` highlights these mismatches between stage and ancestry. `expected_candidate` flags later review, test, acceptance or merge stages without a candidate.

## Reconcile unfinished work

- `assigned` counts leases recorded at backup time. Check whether the original worker still has unsaved changes. `held` and `blocked` reflect separate V2 fields. `pending_check` counts affected items, while `pending_checks` counts individual unfinished checks.
- Dependencies resolve by original UUID or work key. `waiting_on` lists keys whose source stage is unfinished. `missing_dependency` counts affected items and `missing_dependencies` counts unresolved references. Verify the outcome of any closed prerequisite before assuming it was delivered.
- `criteria`, `proof_requirements` and `policy_checks` count declarations. A shared proof listed under two criteria counts twice. Review `no_criteria` and `missing_proof_requirement` before reissuing tasks. These numbers establish neither coverage nor a passing result.
- After private adoption, use `mw adopt show "$DIGEST" GY-1` for the original brief, policy and check history of one item. Keep unfinished work held until its source, dependencies and requirements are reconciled. Repeat against the final frozen backup and mirror before any writer transfer.

## Check for merge conflicts

Run `scripts/check-merges /private/project.git continuity.json > merges.json` with the same complete bare mirror and a Git version supporting `merge-tree --write-tree`. Keep the report private. The command tries each unfinished submission and pending check against the saved main separately. It writes temporary objects outside the mirror and leaves branches and worktrees alone.

A nonzero exit means you need to inspect the report or command error. A conflict lists the paths to reconcile. An unavailable comparison needs investigation, for example a missing commit. Items without a saved commit have no comparison. A clean merge only means Git could combine those two revisions. The original requirements, tests, reviews and holds still apply.
