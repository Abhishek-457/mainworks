# Feature discovery

`mw discover` keeps the project feature map current on new and existing V3 installations. It asks the configured Lead (`MW_PLANNER`) to read a disposable checkout of main, including guidance files such as `AGENTS.md`, `CLAUDE.md`, `README.md`, `CONTRIBUTING.md` and `docs/`, the code and the tests, and to propose missing features, user journeys and links to existing test files and case IDs. It works without a V2 import and without an existing map.

Proposals are suggestions, never run evidence. They stay in a private operator file until a person accepts them. Accepting one only edits `MW_FEATURE_MAP`. Test and case links never add `proofs`, never create work and never change a gate. Results come only from Test Runner, Code Reviewer and Validator events and validator proof receipts.

## Set up

1. Set `MW_FEATURE_MAP` to an absolute path, for example `/srv/mainworks/PROJECT/feature-map.json`. The file may be missing on a new installation. Keep it outside the repository.
2. Optionally set `MW_FEATURE_PROPOSALS` to an absolute private path. The default is the map path followed by `.proposals.json`. Mainworks creates it with mode 0600 beside a `.lock` file. The dashboard never reads it.
3. Set `MW_PLANNER` to the trusted Lead executable used by `mw goal`. In this mode it receives `MW_PLANNER_MODE=feature-discovery` and one JSON request on stdin with `revision`, `previous_revision`, `changed_paths`, `guidance`, `features`, `cases`, `unmatched_cases`, `rejected`, `max_proposals`, `instruction` and `output`. It prints one object: `{"proposals":[{"feature","flow","steps","expected","tests","cases","rationale"}]}`.
4. Run `mw discover` and review the JSON report.

Optional settings in the map:

```json
{"featureDiscovery": {"enabled": true, "maxProposals": 10}}
```

`enabled` lets `mw loop` run discovery once a minute. It asks the Lead only when main has a new approved revision. `maxProposals` (1 to 50, default 10) caps pending proposals. Extra ones are counted as `deferred` and come back on a later revision. Without `enabled`, discovery runs only when an operator runs `mw discover`.

## Review

- `mw discover` (or `mw discover run`) asks the Lead once per main revision. Repeating it on the same revision only reconciles the proposals with the current map. It retries a revision whose Lead call failed. `mw loop` does not.
- `mw discover show` prints the private proposals without changes.
- `mw discover accept ID...` adds the proposals to the map. `mw discover reject ID...` keeps them out of later runs.

Each proposal has a `kind`: `feature` adds a feature with one flow, `flow` adds a flow to an existing feature, and `link` adds test paths to a flow's `paths` and case IDs to its `cases`. Accepting only appends. Manual features, flows, steps, proofs, routes and every other field stay as they are. New entries carry a `discovered` marker with the proposal ID and revision.

Accept and reject refuse, and change nothing, when main moved or the map changed since discovery. Run `mw discover` again. On the same revision it refreshes without asking the Lead.

Cited tests must be files on the revision and cases must be valid `e2e/cases/ID.json` files, the same explicit IDs that case proofs hash. Invalid suggestions are listed under `discarded`. `unmatched_cases` lists every case that no flow links, so unmapped cases stay visible. `mw flow-audit` reads the accepted `paths`.

Discovery respects `mw pause`: a paused project asks no Lead and writes nothing. The Lead runs with the usual five-minute limit on a disposable checkout, and its output is limited to 1 MiB.

## Upgrade

Discovery adds no database table and no stored ledger field, so rollback needs no restore. After upgrading, set `MW_FEATURE_MAP` and `MW_PLANNER` in the Coordinator environment if they are missing, run `mw discover`, review and accept. Existing maps keep working unchanged. To enable automatic runs, add `featureDiscovery.enabled` after review and restart `mw loop`. Deleting the proposals file forgets pending and rejected proposals and asks the Lead again.

## Test

```sh
cd v3
MW_REQUIRE_DATABASE_TESTS=1 go test -count=1 -run 'TestDiscover|TestFeatureDiscovery' -v ./cmd/mw
```

`TestFeatureDiscoveryTwoRepositories` uses two unrelated disposable repositories and a fixture Lead that answers from a file in each checkout. It covers a new installation without a map, an existing manual map, pause, a failed Lead call, a stale map, a stale base, a new flow after a merge and repeated runs.
