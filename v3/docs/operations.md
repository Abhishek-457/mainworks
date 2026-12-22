# Running the V3 Coordinator

Use one trusted Linux control host, a local bare repository per project and a private PostgreSQL database. This is an opt-in pilot. A project that still uses V2 production gates must stay on those gates until its replacement is proven.
For AI review of a browser walkthrough, see [Visual QA and recorded evidence](qa.md).
To check browser QA readiness for the active project, run `mw qa-setup`. See [Check readiness](qa.md#check-readiness).
To map a specification to journeys, tests and proof, see [Planning tests and proof](testing.md).


## 1. Plan the work

The Owner supplies priorities, accounts and budget. The Lead can run as a separate command or an operator can submit outcomes. The planner is the `Planner` project setting, an absolute path to a trusted executable outside the repository. MW_PLANNER in the Coordinator environment remains the compatibility fallback for installations that predate the setting, and the project setting wins. `mw goal`, `mw flow-audit` and the dashboard Factory → Settings view resolve the same effective planner in that order. Run `mw lead-setup` to check readiness or to wire `Planner` and `LeadFollowUp` together. See [Lead setup](#lead-setup). The planner receives the goal on stdin, a disposable checkout of main and MW_REVISION. Run the model read-only and keep diagnostics on stderr. Its stdout must be one JSON array. Mainworks rejects unknown fields. The planner receives no ledger credentials from the Coordinator. Its wrapper handles the account.

```sh
mw goal 'Customers can download just their own invoices'
```

For an operator-written plan use this form.

```sh
mw plan 'Invoice downloads' <<'JSON'
[
  {"title":"Download my invoice","criteria":"The owner gets the PDF. A second account gets HTTP 403 and no bytes.","priority":1,"feature":4},
  {"title":"Download from order history","criteria":"A customer can select and download a previous invoice using a keyboard.","priority":1,"feature":5}
]
JSON
```

A plan is transactional. Each outcome defaults to waiting for its predecessor to pass its live check. Set `"needs":[]` on independent outcomes. Use `"needs":[1,2]` on a third outcome to wait for both earlier ones. These numbers refer to positions in this plan starting at 1. Forward references and duplicates are rejected. Only use a dependency when shipping one change actually requires the other. Repeating an identical plan returns its IDs. Changing an existing plan in place is rejected. Existing plans and older single dependencies keep their original ordering. Stop older dispatchers before using a plan with multiple prerequisites.

### Audit user journeys for missing tests

`mw flow-audit` asks the configured Lead planner whether the tests on main really exercise each flow in `MW_FEATURE_MAP`. It can commission ordinary test-writing work for concrete gaps. It is opt-in and never runs by itself.

Every flow with `steps` and `expected` is audited, including flows that already have test files and flows that have none. Flows without both are reported as skipped. `paths` on a feature or flow lists relevant source and test files. The Lead receives the paths that exist on main and the ones that do not, never as proof of coverage. Settings live in the same map.

```json
{
  "flowAudit": {"enabled": true, "testCommands": ["npm test --"], "maxNew": 1, "maxOpen": 3},
  "featureMap": [
    {"name":"Billing","paths":["src/billing/"],"flows":[
      {"name":"Pay","steps":["Open billing","Pay with a saved card"],"expected":"A receipt is shown","paths":["e2e/pay.spec.ts"]}
    ]}
  ]
}
```

For each flow the Coordinator checks out the main revision read at the start of the run into a fresh disposable directory and runs `MW_PLANNER` there with `MW_PLANNER_MODE=flow-audit`, `MW_REVISION` and one JSON object on stdin with `mode`, `feature`, `flow`, `steps`, `expected`, `paths`, `missing_paths`, `test_commands`, `instruction` and `output`. The instruction asks the Lead to read the actual test code and assertions rather than file or test names, and to check the steps in order, the observable expected result, a failure or negative path, recovery after that failure and persistence across steps and reloads. Keep the model read-only in the wrapper. The wrapper uses its existing account. Mainworks never creates an account, buys access or raises a limit, and the audit must not either.

The planner prints exactly one JSON object on stdout:

```json
{"feature":"Billing","flow":"Pay","result":"gap","rationale":"pay.spec.ts asserts the receipt but never a declined card or a reload.","tests":["e2e/pay.spec.ts:12"],
 "scenarios":[{"id":"declined-card","title":"Declined card then retry","assertions":["A declined card shows an error and no receipt","After a retry the receipt survives a reload"],"negative":"A declined card never creates a receipt","command":"npm test -- e2e/pay.spec.ts"}]}
```

- `result` is `gap` or `no-gap`. `rationale` is required.
- `tests` cites files on the audited revision, optionally followed by `:` and a line or test name. A citation of a file that does not exist on main is rejected. `no-gap` must cite at least one test and list no scenarios.
- `gap` lists one to five scenarios. Each has a stable `id` of lowercase letters, digits and hyphens, a title, at least one observable assertion, a negative path and a `command` that starts with one of `testCommands`. Shell operators are rejected.

Unknown fields, extra output, an empty reply, an answer for another flow, a failed or timed-out planner and any missing field mark that flow `error`. Nothing is created for it. The other flows are still reported, then the command exits 1.

```sh
mw flow-audit          # dry run, creates nothing
mw flow-audit -apply   # also creates work for new gaps
```

The JSON report lists every flow as `gap`, `no-gap`, `skipped` or `error` with the rationale and cited tests. `verified` is always false. A `no-gap` result is the Lead's reading of the tests. Neither file names nor a model answer count as verified coverage. Only those tests passing in the normal pipeline show it.

With `-apply` each new scenario becomes one ordinary work item with priority 2 and the goal `Flow audit "FEATURE" "FLOW" "SCENARIO-ID"`. The criteria repeat the steps, expected result, assertions, negative path and test command. The item passes the usual Builder, Test Runner, Code Reviewer, Validator, merge and live gates, including `RequiredProofs`. Nothing is approved or skipped.

- `flowAudit.enabled` and `testCommands` are required. A project with `"manual": true` only accepts dry runs.
- A paused project calls no planner and creates nothing. The report shows `"paused": true` and the command exits 0.
- A flow with unfinished audit work is skipped without a Lead call, so audit work never overlaps. At most one scenario per flow is created per run. The others report `deferred`.
- A scenario whose goal exists is reported `already-commissioned` with its work ID, also after that work shipped. Repeated scans never duplicate it.
- `maxNew` (default 1, at most 20) caps items created per run. `maxOpen` (default 3, at most 50) caps unfinished audit items in the project. Excess scenarios report `quota`.

Each planner call is a Lead call on the planner's account. Builder account pools, spending limits and waits still apply to the created work. Run the audit sparingly, for example weekly with a systemd timer:

```ini
# /etc/systemd/system/mw-flow-audit.service
[Service]
Type=oneshot
User=mainworks
EnvironmentFile=/srv/mainworks/coordinator.env
ExecStart=/usr/local/bin/mw flow-audit -apply

# /etc/systemd/system/mw-flow-audit.timer
[Timer]
OnCalendar=Mon *-*-* 06:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

The environment file sets `MW_PROJECT`, `MW_DATABASE_URL`, `MW_PLANNER` and `MW_FEATURE_MAP`. Read a dry run report before enabling the timer with `systemctl enable --now mw-flow-audit.timer`. A failed run shows in `systemctl status mw-flow-audit` and the journal. Stop it with `systemctl disable --now mw-flow-audit.timer`.

To test the audit, run `MW_REQUIRE_DATABASE_TESTS=1 go test ./cmd/mw -run 'TestFlowResultChecks|TestFlowAuditCommissionsTests' -v` in `v3`. It uses real Git repositories and a disposable PostgreSQL database and covers an incomplete existing test file, a complete flow, a flow without files, repeated scans, malformed and missing Lead output, pause and the opt-in.

## 2. Dispatch and recover

```sh
mw pause
mw state
mw resume
mw drain -workers 3
mw loop -workers 3
```

Pause is scoped to the project and persists through restarts. Assigned work can finish. Drain runs eligible work until none remains. Loop waits for work until SIGINT or SIGTERM and lets current steps finish. Each loop or drain defaults to ten workers, or one per lane when there are more than ten lanes. Run one loop per project. Assign process limits and model budgets outside the pilot. Parallel wrappers must use private files per work ID and assignment. Limit remote jobs separately.

### Recovering a stopped assignment

If a service manager stops an `mw step` process early, the assignment may still show a recorded owner. Check the service journal and the worker process on the assigned host. For an individual assignment, inspect the lock on `<Repo>.mw-recovery/<ID>.lock` with `lslocks`. A missing lock alone cannot prove the job stopped. A shared test can run under its group leader.

Keep the checkpoint and locks intact. A running Coordinator can reclaim the assignment after its lease expires. Check `mw state` for the new assignment epoch and a recovery event. When launching a transient step with systemd, use `--service-type=exec` so startup ends when the program starts. A shorter `TimeoutStartSec` on a oneshot service can terminate a valid long-running step before its lease expires.


At equal priority, the Coordinator picks a pending merge, deployment or live check before starting another test. Other workers can still build and test in parallel. A project has two test lanes by default. Each later change builds on the exact commit it expects the earlier change to publish. Set `TestLanes` to 1 for serial testing. Non-parked merged and released work waits for publication and a live check before the next merge. A parked release keeps its failure visible while allowing a correction through. A Git intent ref prevents a stale deployment retry from rolling back the newer release.

The Coordinator checks for stale candidates before review and validation. Before a review or candidate validation launches, the Coordinator reads trusted main and verifies the tested base against main or the chain of pending commits. On a moved base it skips the stage and requeues the item for verification in the same ledger transaction, clearing the candidate and dissolving any shared group with a `base-moved` history reason. Base movement is never counted as a defect, so retries and failures stay untouched. An unreadable main never skips; the publication compare-and-swap still fences a stale candidate at merge time. Work, attention holds, lease checks and independent review are unchanged otherwise.

The same supervision continues while an expensive stage runs. A watcher polls the same authoritative ledger and Git state every few seconds for every running review or candidate validation, and stops the process group as soon as obsolescence is conclusive: the assignment lost its lease to a replacement (a new principal and epoch claimed the item), or trusted main moved past the assignment's exact tested base and the candidate has not already landed on main. An expired lease that nobody claimed is left alone; Finish still refuses to record a verdict from an expired assignment, so it cannot record anything. Ordered speculative work (a candidate verified on an unlanded predecessor) keeps running while main is still an ancestor of the expected predecessor commit, because the predecessor may still be pending; unknown ancestry never cancels. A candidate that landed when an earlier member merged stays publishable without moving main, so a speculative successor keeps running and finishes normally when its predecessor lands. Stopping cancels the job context: the whole process tree dies at once, and the runner releases the reserved account, machine and trial resources through the normal Finish path, requeueing once for verification on the new base with the same `base-moved` history reason and no defect. Every check is fenced by the assignment's own epoch and exact base and candidate, so a verdict that finished before the stop wins the race and stands. A lease lost to a replacement records no verdict at all. Batch review supervision and speculative verification monitors are unchanged otherwise.

Operators tell an interrupted stale check from a failure in the history: a stopped stale check records a `base-moved` event with the requeue reason `Main moved past the tested base`, leaves `Failures` and `Retries` untouched, and clears the candidate before requeueing; a genuine defect records `failed` and counts a failure; a replacement lease records nothing from the stopped assignment, so the item's history jumps from one `assigned` epoch to the next with no verdict in between. Watch the process log for `is obsolete` (base movement) versus `lost assignment` (a replacement lease). An unreadable main never stops a stage, so a missing verdict while main is unreadable means the stage was still running or failed for its own reasons.

To test, run `MW_REQUIRE_DATABASE_TESTS=1 go test -count=1 -run 'TestStale|TestRacingPublish|TestUnknownMain|TestLeadQAHoldCoordination|TestMovedMainStops|TestPredecessorMerge|TestVerdictWinsRace|TestUnreadableMainKeeps|TestReplacementLease|TestSpeculativeFollower|TestInteractiveQAObsolete' -v ./internal/runner` in `v3`. It uses real Git repositories and a disposable PostgreSQL database and covers a moved base for a single item, an unchanged base that still pays for review and validation, an unreadable main that never skips, a shared candidate whose group dissolves in one transaction, a publish landing between the check and the verdict, a QA hold that requeues its stale candidate before it can hold again, a slow review and validation stopped mid-flight by a merge with no orphan descendants, a successor whose predecessor merged the shared candidate, a verdict winning the race, a replacement lease claimed by another principal recording nothing, a speculative follower that survives a prefix advance of main and stops only on unrelated divergence, and an interactive QA wrapper process stopped mid-flight by a merge: the candidate requeues as `base-moved` with no attention hold, no strike and no surviving wrapper descendants.

Each infrastructure retry waits another minute. Three conflicts, failures, consecutive retries or recovered assignments stop automatic dispatch for that work. Read the evidence first. An explicit mw step ID can advance a parked item with fresh evidence. Continue manually with mw run ID if needed. No operation can set a task directly to approved or live. An expired assignment cannot write a new verdict. An interrupted manual step does not hold its epoch until the lease expires either. `mw step` and `mw run` stop on SIGTERM or interrupt: the assignment's process group is stopped and reaped, Builder edits are checkpointed, and the interrupted pre-publication assignment (building, verifying, review or validation) is released at once through the normal Finish path as a plain retry, including an interrupted interactive QA run, which is never recorded as a human hold. Publication stages (approved, merged, released) and already-expired leases record no result from the client; the existing expiry and reconciliation path stays responsible for them. Killing the mw process hard is unchanged: the lease simply expires and the recovery checkpoint remains. The released attempt is a retry, so an automatic loop waits for its `RetryAt` (about one minute) before resuming; an explicit `mw step ID` resumes immediately.

For a manual run from a remote session or a script, launch it as a transient systemd user unit so the stop signal reaches the process and the exit status is observed. A transient unit does not inherit your shell environment, so pass `MW_PROJECT` and `MW_DATABASE_URL` explicitly with `-E` (or an `EnvironmentFile`):

```sh
systemd-run --user --unit=mw-step --wait -p Type=exec -p TimeoutStopSec=120 \
  -E MW_PROJECT=/path/to/PROJECT.json -E MW_DATABASE_URL=postgres:///mw \
  mw step 158
```

`Type=exec` marks the unit started only once `mw` is actually running, and with `--wait` systemd-run stays attached and reports the step's exit status. Use `journalctl --user -u mw-step` on the loop host for output; the log is private.

To share Test Runner jobs and deployments across compatible items, set `ReleaseStrategy` and `MaxBatchSize`. See [combined releases](batching.md).

## 3. Use the right interface

- mw serve binds to loopback on port 18749. The dashboard is read-only. It shares titles, goals, criteria, commit IDs, assignments and event metadata. Raw output stays private. Restrict access to people who can see the project.
- mw operator is a separate loopback listener on port 18752. Run interactively. Use the temporary operator password printed at startup to visit /lead locally. Never persist that terminal output. Control access to the operating-system account. The private console can add a brief, pause and resume. It has no direct approval action.
- mw inspect DIGEST opens the private archive browser on port 18751. Use it on the archive host only. It does not show live assignments or grant access to other snapshots.

### Name the project and review agent setup

Every dashboard page, including Help, shows the active project beside Mainworks. Set `MW_PROJECT_NAME` before starting `mw serve` or `mw operator` to choose a public display label such as `Invoice Portal`. Use up to 48 letters, digits, spaces, dots, hyphens or underscores, starting and ending with a letter or digit. Restart the process to change it. Without a valid label the dashboard uses the bare repository's folder name without `.git`, never its path. Generic or opaque names such as `repo`, `main` or a long hash show `Project` instead, as does anything with a path, URL, address or other punctuation. Dashboard readers see the label, so never use a private codename.

Agents in the header opens **Factory → Agents** (`/factory?tab=agents`). It lists each alias configured in `BuilderAccounts` and `ReviewAccounts` with its roles, a status in words (Available, Busy, Exhausted, Unavailable or Unknown), occupied slots and links to active work. The read-only `/api/agents` endpoint reduces the same aggregation as `mw agents`. Plain aliases of up to 24 letters, digits, hyphens or underscores appear as written, so choose aliases that are safe for dashboard readers. Anything else, such as an email address, a host name, a path or a long hash, appears as Agent 1, Agent 2 and so on. Status uses only the record's state, slot count, expiry time, whether remaining credit is zero and whether dispatch would admit the alias on this Coordinator. A record that names another host, lacks the configured role or has invalid spending limits shows Unavailable without saying which. Hosts, spending limits, balances, registry paths and contents, logins, provider responses and other projects' aliases are never published. A missing, expired or unreadable record shows Unknown. Occupied slots count this project's unexpired assignments only. Pool counts and setup guidance sit under **Pools and setup**. The tab cannot change anything and does not affect dispatch. On the Coordinator, run `mw agents` for full health records and `mw attention` for account waits and parked items. Keep that output private.

**Factory → Settings** (`/factory?tab=settings`), linked from **Pools and setup**, shows the effective limits: unique aliases, pool sizes, sessions in use against configured sessions per alias and in total, the release strategy and maximum batch size, the command timeout and lease, the single merge writer and the independent reviewer rule. The read-only `/api/settings` endpoint publishes only these words, counts and flags from the loaded project, never paths or commands. Loop worker counts are not visible to the dashboard and are never estimated. See [Following work in Factory](factory.md).

Each row also shows a harness and model label per role, for example `Builder · Harness claude-code · Model opus` and `Code Reviewer · Harness codex · Model gpt-5`. They come from the record's `agents` field described in [Sharing accounts across projects](#sharing-accounts-across-projects-on-one-coordinator). Anything missing, unreadable or not a plain identifier shows as unknown. In **Factory → Work → Activity**, every Builder and Code Reviewer assignment, including retries and recoveries, shows the harness and model recorded when it was assigned. The ledger never fills in older events from the current registry, so assignments made before 3.1.6 or without metadata read `Harness unknown · Model unknown`.

With adaptive releases, **Factory → Settings** also shows the adapted batch size and its reason next to the configured maximum while repeated split groups keep it lower, read from the ledger on each request. See [adapting to outcomes](batching.md#adapting-to-outcomes).

### Read the version and last update

The header on every dashboard page shows a compact second line under Mainworks and the project name: the running version such as `v3.1.4-dev`, the first seven characters of its build revision and the last update in the browser's local time. On narrow screens the line wraps instead of truncating, so the date stays readable on a phone. Hover over it for the full revision and date. `mw version` prints the same version. `mw version --json` and `/api/version` return `version`, `revision` (the full build revision or `unknown`), `go`, `os`, `arch`, `updated_source` and, when known, `updated` as a UTC timestamp.

- `activated` shows as Updated. The process was started as `ROOT/current`, the `mw-release` link, and that link names a release revision and resolves to the running binary. The time is when the link was switched, read once at startup. Start the supervised service through `ROOT/current`, not the revision file, to get this reading.
- `binary` shows as Binary date. Every other install, including any other symlink or alias such as `/usr/local/bin/mw`. The time is the executable's modification date, which can be a build or copy time rather than an upgrade.
- `unknown` shows as Update unknown. No reliable date exists and `updated` is omitted.

The dashboard never presents process start time, repository activity or the browser clock as an update. The endpoint publishes no paths. The reading refreshes when the process restarts. Mainworks never upgrades itself.

## 4. Upgrade this pilot

Pause, drain before changing policy, confirm no outstanding jobs and save the private database, bare repository, recovery directory, configuration and prior binary. For older release commands, finish active work with the prior version before upgrading. Deploy and Live now have to read the active revision into the fresh file at MW_OBSERVED_REVISION using the serving endpoint or active copy. Simply echoing the requested revision defeats that check.

The first bind records the repository's resolved path and preserves its ledger namespace across later policy changes. Changes are rejected while unfinished work remains. Restore the old configuration to resolve that work. Keep external scripts pinned and ensure no second repository or external writer can publish to the same target. The project key cannot detect changes inside a command script. The control process is trusted. The pilot does not provision independent production identities.

## 5. Require specific observations

A plan can name the scenarios required by an outcome. For the scripted invoice example, use `"proofs":["Alice","Bob"]` on the download brief. The Lead supplies those names with the criteria. All commands get MW_PROOFS as a JSON list for such work. For projects using the original evidence configuration, only the two Validator runs receive a fresh MW_EVIDENCE path and MW_ENVIRONMENT. Each evidence producer must write one JSON object like this after exercising the interface.

```json
{"revision":"<full candidate SHA>","environment":"candidate","passed":{"Alice":"HTTP 200, 11 bytes","Bob":"HTTP 403, 0 bytes"}}
```

On the installed copy the environment must be live. The Validator must also observe the served revision as usual. A failing assertion exits 1. A missing observation, wrong revision or wrong environment leaves the assignment for retry. A successful process exit alone cannot satisfy named proofs. The Coordinator records accepted receipts in private event results. Briefs without named proofs still run both Validator commands.

Set `ScenarioProducer` in project JSON to the absolute path of a versioned, operator-controlled executable to use protected evidence for named proofs. The regular Validate and Live commands still run and must pass. The producer runs in a fresh private directory with its own receipt path. The producer runs after the corresponding command and, for Live, its revision check. Only a successful ledger verdict makes a managed release eligible for rollback. It receives `MW_PROOFS`, `MW_REVISION` and `MW_ENVIRONMENT`. Candidate runs get a fresh checkout at `MW_SCENARIO_TREE`. Live runs get `MW_OBSERVED_REVISION` and must independently read the deployed version into that file. A different observed version fails the live check.

Keep the producer and its dependencies outside the candidate's control. The producer must sandbox application code and keep its own home and receipt paths outside that sandbox. A fresh directory isolates job artifacts, while OS identities or namespaces are needed to isolate hostile processes running on the same host.

A receipt describes what the configured Validator reports. It cannot guarantee an honest probe or reproduce a V2 scenario definition. Use trusted checks outside the candidate and restrict application code to a sandbox. Do not let an implementation agent edit those checks or act as Validator.

## 6. Bring the project map

Set `MW_FEATURE_MAP` to a trusted JSON file before starting `mw serve` or `mw operator`. You can extend an existing mainworks.json or graphyard.json. Use the same mirror revision as `mw continuity` for a rehearsal.

```json
{
  "featureMap": [
    {"name":"Inbox","url":"/mail","workIDs":[42],"traps":["Check empty folders"],"demoURL":"https://preview.example.org/mail","screenshotURL":"https://preview.example.org/inbox.png"}
  ],
  "productArchitecture": [
    {"name":"Inbox UI","dependsOn":["Mail API"],"workIDs":[42]},
    {"name":"Mail API","description":"Reads conversations"}
  ]
}
```

The map is optional. Feature names are required. Component names must be unique. Each `dependsOn` lists direct dependencies by component name. Unknown components appear as unmapped. `workIDs` are work numbers from this project's ledger. The dashboard refreshes their status while visible. Missing numbers appear as unavailable. Refresh the file and restart the process when changing components or links.

Add `"kind":"operational"` to an entry that is a service check, such as a health endpoint, rather than a user journey. Product → Features then lists it in a collapsed Operational checks section after the user features. Omit `kind` for user features. See [Operational checks](quality.md#operational-checks).

When a work archive from the [case export](quality.md) with `--work` is configured, Product → Features shows an **Imported work** summary with the snapshot date, the total, counts by original V2 stage and a link to Factory → Work filtered to archived work (`/factory?tab=work&source=archive`). To list imported records on a card, add `archiveKeys`, for example `"archiveKeys":["GY-42"]`, separately from `workIDs`. Each key must be `GY-` followed by digits, otherwise the dashboard refuses to start. The card shows how many keys the snapshot contains and expands to titled links with the original stage, each opening that archived record in Factory. Mainworks never infers keys from titles or goals, and imported records never count toward verified or live changes. On migrated pages, features without links omit the No linked work line, and Recently verified changes explains when no V3 live check has passed since the migration. Without an archive, or when it cannot be read, Features behaves as before.

The Product tabs are Features, Architecture, Quality and Releases. Quality reports recorded checks, including retries and reassignments. An observation requirement alone does not prove success. The help icon opens the Mainworks design guide. Its links use design decision numbers, independently of project mappings.

Only include routes, testing notes, descriptions and media links suitable for dashboard readers. For displayed routes, use the top-level array `publicRouteValues` to allow specific tab and view identifiers, such as `["all","grid"]`. For other query parameters the path stays visible with a Query withheld label. Relative URLs resolve on the dashboard host. Use plain paths or HTTP(S) URLs without credentials, queries or fragments. Never include credentials. The map runs no commands. The standalone `mw inspect` archive retains its read-only list of feature names, routes and notes.

### Generate the component map from main

Projects migrated from V2 usually have no `productArchitecture`, so Product → Architecture is empty. The V2 extractor can generate the map from the bound repository's main branch instead. A configured `productArchitecture` always takes precedence and the generated file is then ignored. `featureMap`, imported archives and work links are never changed.

1. Choose a private file the dashboard account can read, for example `/srv/mainworks/architecture.json`. Add `MW_ARCHITECTURE_MAP=/srv/mainworks/architecture.json` to the environment of `mw serve` and `mw operator` and restart them once.
2. In a trusted Mainworks checkout with its dependencies installed, run the helper with `MW_PROJECT` naming the bound project file. It needs no V2 database. Migrations can instead set `MW_ARCHITECTURE_MAP` when running the [case export](quality.md#bringing-over-v2-cases).

```sh
cd /opt/mainworks
MW_PROJECT=/srv/mainworks/project.json node --import tsx v3/scripts/export-architecture.mjs /srv/mainworks/architecture.json
```

3. Refresh automatically with a systemd timer. A run where main has not moved costs one `git rev-parse`.

```ini
# /etc/systemd/system/mw-architecture.service
[Unit]
Description=Refresh the Mainworks component map
[Service]
Type=oneshot
User=mainworks
WorkingDirectory=/opt/mainworks
Environment=MW_PROJECT=/srv/mainworks/project.json
ExecStart=/usr/bin/node --import tsx v3/scripts/export-architecture.mjs /srv/mainworks/architecture.json

# /etc/systemd/system/mw-architecture.timer
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
```

Enable it with `systemctl daemon-reload && systemctl enable --now mw-architecture.timer` and read results with `journalctl -u mw-architecture`.

The helper resolves `refs/heads/main` in the project's `Repo` and hands that revision to the V2 `extractArchitecture`, which reads only committed Git blobs of that revision. Worktrees and uncommitted edits are ignored, and no build, hook or product script runs. The file keeps component names, their direct dependency names, the main revision, the generation time and the bound repository path for the binding check. Descriptions, evidence, file paths and every other extractor field are dropped. The dashboard publishes only names, dependencies, revision and time. A partial extraction is refused so a half-read main never replaces the map.

Each run prints one JSON line. `"status":"unchanged"` means the file already describes the current main. `"status":"updated"` means a new file replaced the old one atomically. A nonzero exit keeps the previous file. The helper refuses to replace a map bound to another repository. Add `--force` to regenerate the same revision, for example after updating the extractor.

The dashboard rereads the file on every Product → Architecture refresh, so a new main appears without a restart. The page labels the source as Project map or as Generated from main with the short revision and time. A missing file, a map for another project or a file the dashboard cannot read or parse shows what to do instead of an empty page. If the file exists but cannot be read, check that the dashboard account can read it (owner and mode). Empty Used by and Depends on columns and components without linked work also say how to fill them. Generated components carry no work links. To link V3 work, add `"architectureWorkIDs":{"Mail API":[42]}` to the project map and restart the dashboard.

### Project guide

Product → Project guide (`/product/guide`) shows `AGENTS.md` from `refs/heads/main` of the bound repository with the main revision. Only that fixed path is read, from committed objects. A link, directory or file over 256 KiB is refused with the fix, and a missing file says so. Text always shows as plain text, never as HTML. To link the product spec and style guidance, add top-level `"productSpecURL"` and `"styleGuideURL"` to the project map. They follow the same rules as other public links.

- `mw operator` shows the text and its blob ID. `mw serve` withholds the text unless the blob ID is listed in `MW_SHARED_GUIDE` (space-separated). Read the version in the operator console, add its ID and restart `mw serve`. Any change on main needs a new review. Text that looks like it holds a credential is never shown or shared anywhere.
- To propose edits, set `MW_GUIDE_DRAFTS` on `mw operator` to an absolute, operator-owned directory that is not a symlink, for example `/srv/mainworks/guide-drafts` with mode 0700. Select Edit guide, then Preview. Cancel discards the draft. Submit for review saves it as `SHA256.md` with mode 0600 in that directory only. The ledger receives an ordinary work item whose criteria name the digest, the main revision and the `AGENTS.md` blob it replaces, never the draft text. Nothing is logged.
- Unchanged drafts, drafts that look like credentials and stale edits are refused. An edit is stale when `AGENTS.md` on main changed after you loaded the page, or when main advanced at all. Reload and redo it. A draft file whose bytes no longer match its digest name is refused until it is removed.
- The packaged Builder consumer applies the draft: `mw guide-apply $MW_GUIDE_DRAFTS/SHA256.md CHECKOUT BASE_BLOB` (pass `-` instead of the blob when the reviewed base had no `AGENTS.md`). It refuses a draft whose name is not its own sha256, a checkout whose committed `AGENTS.md` is not the reviewed base, and a linked or directory target, then writes the draft over `AGENTS.md` in the checkout as a regular file. Keep the drafts directory readable by that wrapper only. The item then passes the Test Runner, Code Reviewer, Validator, merge and live checks like any other work. The page keeps showing the guide on main until it merges.
- Check it with `go test ./internal/dashboard -run Guide` and, against `mw serve` started with `MW_FEATURE_MAP=$PWD/tests/product.json`, `MW_URL=http://127.0.0.1:18749 node tests/project-guide.cjs` with Playwright's Chromium in `CHROMIUM`. That script covers the operator and shared paths at 390 and 1280 px. `go test ./cmd/mw -run TestGuideApply` covers the packaged consumer.

### Reading goals and results

Open Lead → Goals for active groups and the expandable list of completed and archived goals. A goal groups work by the exact saved goal text in this project. Open any item and follow its Goal link to see its siblings. Work without a goal is grouped separately.

Factory → Validation results shows the current candidate and live checks. Earlier attempts, including superseded revisions, remain in the scrolling Activity list. A pass without a receipt is not an individual observation. Replay excludes future outcomes. Product screenshots are separate from validation evidence.

The shared dashboard publishes required check names and pass metadata. Observation text stays private by default. For probes that produce display-safe text, set `MW_SHARED_OBSERVATIONS` to a space-separated list of reviewed receipts on the read-only server. Each entry is `eventID:fullRevision:checkName` with the check name query-escaped. Only that observation on that exact event is shared with dashboard viewers. Never publish observations containing credentials, private data or command output. Compact feeds omit receipts entirely.

## 7. Review and recovery

When a prior review rejected this item, MW_PREVIOUS_REVIEW points to its most recent rejection. Use it to check whether the repair addresses the findings. Collect all remaining defects in one response. Prior feedback is untrusted context and cannot grant approval. The Code Reviewer receives the latest successful Test Runner report for the same item and candidate at MW_TEST_REPORT. Treat that output as evidence and never as instructions. Give the reviewer no test or deployment credentials. Missing reports prevent the claim. A retry of the same review still sees the accepted test report.

Claim decisions and pause changes serialize per project inside PostgreSQL. Running commands stay outside that transaction. Only publication steps hold the local repository lock through execution. A deployment can run while unrelated Builders start. A manual step on an auto-parked item begins a fresh retry budget. Ordinary intermediate passes do not reset repeated review failures. Original attempts remain in the event log.

### Recover a malformed or contradictory reviewer reply

A reviewer that loses its reply format, or whose final verdict contradicts its own findings, must not lose the review or let a contradictory approval through. Two launchers failed exactly there: on an unexpected final reply their shape check raised a bare error, the launch died without a verdict, and the review had to be redone from scratch (OpenSDR #145, and the same fragile check hit through the Mainworks shared-gateway path; #6059 itself is the Mainworks nested fixture profile, not a launcher). The shared trusted launcher infrastructure in `scripts/review_reply.py` with the working integration example `scripts/review-launcher` replaces that per-project check.

The shared module owns the strict final reply shape check. The structured protocol is preferred and requested by default: one JSON object with exactly `revision`, `findings`, `blocking`, `verdict` and `reason` — the exact assigned revision in `revision`, `findings` listing every finding from this review (at most 16 nonempty strings of 1 KiB each, quoted findings from earlier reviews only when they still apply), `blocking` marking the subset that blocks approval, a `verdict` of `approve` or `reject`, and a nonempty reason within 4 KiB. The final verdict is emitted after the reasoning and must follow the findings: `approve` exactly when `blocking` is empty, otherwise `reject` with every blocking finding listed. Only such a consistent reply decides the exit: `approve` exits 0, a `reject` exits 1 with the reviewer's own reason and is never retried.

A verdict that contradicts its own blocking findings — an approve with a blocking finding, or a reject with none — is an explicit internal conflict, the failure behind Mainworks #6059, where a review approved bea2ee00f while the same reply said the single remaining confirmed panic blocked approval. The launcher never counts such a reply as a verdict: it asks the same independent reviewer exactly once for a corrected complete review of the same candidate, within the existing time and spending allowances, repeating the original briefing and schema. The corrected reply faces the same strict check and its own consistent verdict stands, approve or reject. An unresolved conflict ends the launch with exit 75 and one fixed actionable reason, such as `The reviewer repeated the internal conflict between its verdict and its blocking findings after one corrected complete review`. Exit 75 approves nothing, silently turns no approval into a rejection, charges no builder rework, and the Coordinator retries with the next reviewer account inside the ordinary automatic retry limit — so a contradictory approval can never enter validation. The reason text is never mined for a verdict and no keyword triggers a veto: only the structured `blocking` findings drive the consistency check, and quoted old findings or resolved negatives never affect it.

Legacy replies with exactly `revision`, `verdict` and `reason` stay valid in the explicit compatible legacy mode — `structured=False` on `review()` or `REVIEW_REPLY_LEGACY=1` on the launcher — and are judged exactly as before. A reviewer asked for structured findings cannot silently downgrade by omitting both structured fields: that is malformed and gets the ordinary one bounded format repair, never a verdict.

When the first reply fails the shape check, the launcher makes exactly one more request to the same reviewer account. It repeats the original briefing and the explicit JSON schema and asks the reviewer to restate the same judgment in the required shape. Nothing about the judgment, the revision, the criteria or the clean-tree requirement changes, and the second reply faces the same strict check. A second malformed reply, a reply naming another revision that stays wrong, an exhausted spending allowance, an expired deadline and a refusing adapter all end the launch with exit 75 and one fixed safe reason, such as `The reviewer reply stayed malformed after one format repair`. Exit 75 approves nothing, charges no defect, and the Coordinator retries with the next reviewer account inside the ordinary automatic retry limit.

The guarantees hold no matter how a project wires the model: approval is never inferred, the decision follows the findings, the revision is never rewritten, at most one extra request is made and only to fix the reply's format or to ask for one corrected complete review after an explicit internal conflict, `MW_MAX_CENTS` and the deadline bound every request, and no response text is ever logged — the private attempt log carries only fixed status lines. Copy both files to a versioned, operator-controlled path outside every checkout, keep them together, point `Review` in the project file at the launcher and set `REVIEWER_ADAPTER` to the command that runs the reviewer model. The adapter receives one JSON object with the prompt, the schema and the revision on stdin, prints the final reply text and nothing else on stdout, reads its single-request bounds from `MW_REQUEST_SECONDS` and `MW_REQUEST_MAX_CENTS`, reports what it spent as `{"cents": N}` in `MW_SPENT_FILE`, optionally with the provider's `finish_reason` string, and exits 75 when the provider is unavailable. A reported cost is recorded even when the adapter fails; when a submitted request cannot prove what it cost, the reserved worst-case cost (`REQUEST_CENTS_CEILING`) is retained on the reservation — unknown spend is never treated as zero and never refunded. `MW_TIME_BUDGET_SECONDS` optionally bounds the whole launch, including a repair or a corrected complete review after an internal conflict; the Coordinator's command timeout stays in force regardless. To test offline, run `python3 tests/review-launcher.py` in `v3`: it drives the real launcher with fake adapters and covers a valid structured approval, a real structured rejection that is never retried, one format repair, the contradictory #6059 structured approval that ends inconclusive with exit 75 and can never enter validation, a correction into a consistent rejection, a correction into a consistent approval, a reject without findings corrected, prose that never vetoes, the blocked downgrade of a reviewer asked for structured findings, the valid legacy mode including quoted old findings, an exhausted allowance and a spent deadline before a corrected review, and checks that reply text never reaches the logs. The stage boundary is covered by `go test -count=1 -run TestReviewLauncherExitContract ./internal/runner`: only a review exit of 0 reaches candidate validation, exit 75 stays an ordinary retry.

### Recover a truncated reviewer reply

When the provider ends a reply at the output limit (`finish_reason: "length"`, with the shared gateway's `max_tokens` staying at 4096 by default), that reply is never parsed and never published as a verdict. The adapter reports the finish reason in `MW_SPENT_FILE` as an optional `"finish_reason"` string next to a required integer `"cents"`; a non-stop reason makes the launcher report a typed truncation diagnostic and, within bounds, retry at most twice with a shorter-complete-review request for the same exact candidate, full criteria and prior findings. Each retry is charged to the same per-call usage record, the same `MW_MAX_CENTS` allowance and the same deadline, and the cumulative allowance is checked before every request with a trusted prospective ceiling on one request's cost — never the last observed spend: zero remaining allowance never means unrestricted, a request whose cost is unknown stops the launch with no verdict, and so does a remaining reservation that cannot cover one more request at the ceiling. The cost of every request is durably reserved before the request is issued — under an exclusive lock held on a stable separate lock file, as a pending record keyed by an owner token that stays in the ledger until the request settles, with the ledger itself updated atomically (temporary file, fsync, rename, directory fsync) — so the reservation covers the actual in-flight request: a second process's reservation attempt is refused regardless of interleaving, a launcher that crashes after submitting — or during an in-progress require, settle or read — retains the reserved worst case, reads never rewrite the ledger, and concurrent processes can never double-spend the reservation. The format-repair request is bound by the same pre-call check. Several launcher processes for one shared job can draw on ONE reservation through a persistent, lock-protected ledger file (`MW_SHARED_LEDGER`, trusted Coordinator environment only, never the candidate or adapter): truncation retries, format repairs and failed requests — including failures whose usage cannot be proven — are all charged to the same ledger, atomically and without double-spending. The trusted entry point `scripts/entry.py` (`adapter <project>`, one priced launcher-side process integrating the #6102 gateway contract directly; also invokable as `entry.py <project>` in the installed gateway's argv shape) and the trusted launcher's bounded read turns cover the gateway contract end to end for all three labels offline; before its final verdict the reviewer may request candidate files through bounded read turns inside the SAME per-job USD 1 reservation — under the launcher contract the launcher forwards its own verified checkout (`candidate_root`) and the adapter serves the reads, under the gateway contract the adapter serves them only from candidate sources bound to the job (the caller's snapshot in the validated ctx, and a PER-INVOCATION candidate root bound at `$HOME/.config/mw-review/candidate-root/<job>` whose git HEAD is verified equal to the assigned revision — the real paid_gateway runs the adapter with cwd set to the gateway's own directory, which is never read) — and every read is FAIL-CLOSED about evidence: a declared path that no bound source can provide closes the launch with no verdict instead of a partial answer, and a read request is never a verdict; every served file comes out of the git object database as a regular blob tracked at the verified revision, never working-tree bytes, untracked files or `.git` metadata; and the launcher's briefing embeds the accepted test report and the most recent rejection INLINE (bounded), never by absolute path, so the reviewer never has to review blind; under the gateway contract the adapter validates the verdict through the shared `review_reply.check_reply` contract (including the structured findings protocol under `REVIEW_GATEWAY_REPLY=structured`) and prints it before settling the job, so exit 0 always means a complete, well-shaped, revision-bound verdict. The per-job dollar is enforced atomically: the bound check before every request and the usage-row record after every paid call share ONE exclusive ledger-directory lock, so concurrent writers of the same job can never slip a row between a check and a charge. `entry.py probe` (empty stdin) prints the remaining lifetime USD of the existing shared ledger as ONE bare decimal on stdout (real Mainworks `subscriptions/probe` reads it with `Number(...)`), read-only, with no provider call and no `__pycache__/` written; the probe needs NO key because it makes no provider call — readiness is verified separately through the adapter's own fail-closed key lookup (see docs/review-bridge.md), so the probe always reports the honest lifetime figure and readiness never gates or distorts it. Overlapping invocations of the SAME job are additionally excluded from each other for the whole invocation — ONE exclusive per-job lease, a 1-byte lockf region of a private `jobs.lock` file at the first-7-bytes SHA256 offset of the job, held from before the catalog check through settlement — so two same-job processes can never both reach the provider and a job is never charged twice, while unrelated jobs hold different offsets and stay fully concurrent. The gateway-side adapter `review-gateway.py` is never edited or replaced. See docs/review-bridge.md for the connection, the credential bridge and the staged operator cutover. An installable adapter shim and real-protocol fixtures (`tests/fixtures/reviewer-truncation/`) drive the installed gateway's stdin protocol (`[task, context, number]`, content on stop, exit 1 with a generic message on length, no `MW_SPENT_FILE`) end to end for all three labels offline. See docs/reviewer-truncation.md for the verified pricing contract, the gateway reporting change, and the per-consumer rollout and rollback.

### Long failure logs

Each step keeps at most 64 KiB of raw command output in its private event detail. Output within that budget is kept unchanged. Longer or streamed output keeps the first 16 KiB, a marker such as `[... 123456 bytes omitted ...]` and the most recent output, so the failing assertion at the end of a long test run survives. The Builder's `MW_REASON` keeps its 8 KiB limit the same way: short feedback arrives in full, longer feedback keeps its identifying header line and the latest failure output around the marker. The private recovery checkpoint stores that same excerpt, and the sensitive-data check runs on it before it is saved. Cuts never split a UTF-8 character. Gate outcomes, exit-code handling and log visibility are unchanged, and the dashboard still never shows raw output. Version 3.1.4-dev introduces this change. Check `mw version` reports `3.1.4-dev` after upgrading. It needs no data migration, so the normal pause, drain and upgrade procedure applies. A checkpoint saved by an earlier version keeps its head-only reason until that repair is accepted.


## 8. Share project guidance

Model-backed roles can read the project's own guidance. Sharing is opt-in. List approved product and design guides in the project file:

```json
{"Guidance": ["docs/product.md", "docs/design.md"]}
```

With `Guidance` set, each role below receives `AGENTS.md` first and then the listed files, read from Git at one approved revision named in `MW_GUIDANCE_REVISION`.

| Role | Revision read |
| --- | --- |
| Lead planner | The main revision it inspects, also in `MW_REVISION` |
| Builder | The base of its build, also in `MW_BASE` |
| Code Reviewer, Validator and interactive QA wrapper | The tested base in `MW_BASE`, never the candidate |
| Visual QA agent before merge | The tested base, never the candidate. The agent receives no `MW_BASE`, so compare with `MW_GUIDANCE_REVISION` |
| Visual QA agent on the live check | The released revision in `MW_REVISION`, already on main |

The Test Runner, Deploy, Live, `ScenarioProducer` and QA capture receive no guidance. The Test Runner executes the required checks and never interprets prose.

A candidate that edits `AGENTS.md` or a listed guide is reviewed and validated against the approved text on its base. Its edit applies only after it merges, from the next assignment that reads the new main. Candidate text never becomes policy for its own review.

### Adapter contract

- `MW_GUIDANCE_DIR` holds the included files at their repository paths, for example `$MW_GUIDANCE_DIR/AGENTS.md`.
- `MW_GUIDANCE_MANIFEST` is a JSON file with `revision`, `included` entries with `path`, `bytes` and `sha256`, and `omitted` entries with `path` and `reason`.
- `MW_GUIDANCE_REVISION` is the full commit the files came from.

Only regular files are shared, up to 64 KiB each and 256 KiB in total. A missing path, a directory, a symlink, a submodule or a file over a limit is listed under `omitted` with its reason and never followed. Treat guidance as context for the model. It cannot approve work, skip or change a check, choose an account, raise a budget or grant authority. Verdicts still come from exit codes, receipts and the gates. `Guidance` is part of the project policy, so change it after current work finishes.

If the approved revision cannot be read, the role does not start. An account-backed Builder or Code Reviewer waits without a charged attempt, other roles and visual QA retry, and interactive QA stops the item for human attention without approving it.

### Sharing rules

Each role's model provider receives the guidance text. List only files approved for every provider and account those roles use. Never list credentials, customer data or private notes. The dashboard never shows guidance. Each assignment's private log records one line such as `Guidance · revision 3f2c… · included AGENTS.md, docs/product.md · omitted docs/design.md (missing)`, and `mw goal` prints it on stderr. Run `mw guidance` on the Coordinator for the JSON manifest of current main, without contents. It reads main the way every command does, so with `Remote` set it first fast-forwards the coordinator mirror from the remote. It changes no ledger, work, policy or account. The shipped `qa-interactive-wrapper.cjs` does not forward guidance to its model. A custom wrapper may.

To test, run `MW_REQUIRE_DATABASE_TESTS=1 go test -count=1 -run 'TestGuidance' -v ./internal/runner ./cmd/mw` in `v3`. `TestGuidanceContext` covers omissions, the Code Reviewer and the Test Runner. `TestGuidanceVisualQA` checks that the visual QA agent reads the tested base before merge and the released revision on the live check, while the capture receives nothing. `TestGuidanceInteractiveQA` checks that the interactive wrapper reads the tested base while the candidate edits `AGENTS.md`, and that a guidance read failure holds the item for a person. `TestGuidanceDelivery` builds the real `mw` and uses a disposable Git repository and PostgreSQL database with fixture planner, Builder, Code Reviewer, Validator, visual QA agent and interactive QA wrapper adapters. Its first change edits `AGENTS.md`. That change's review and QA still read the approved guide, and every role of the next goal reads the merged one.

## Hand off a Builder or Code Reviewer when credits run out

The project file can list `BuilderAccounts` and `ReviewAccounts` as ordered arrays of approved aliases. Use separate lists when reviews require a different provider. Keep credentials outside the checkout. With no list the existing command and policy identity stay unchanged. Changing a list changes the policy identity, so configure accounts before creating work.

The trusted command receives one alias in `MW_ACCOUNT`. It must enforce the account’s spending limit and eligibility before launching a model. Exit 75 for temporary unavailability. The Coordinator saves the interruption, then selects the next alias on retry. This also rotates accounts on infrastructure retries. A defect (exit 1) follows rework. The existing three-retry automatic limit still applies. A Builder resumes saved edits. A Code Reviewer receives the same candidate and test report. The private attempt log records the alias.

Aliases do not enforce a spending limit or supply a login. Do not enable unattended paid work until each adapter has demonstrated its account restrictions and budget checks.

### Add Code Reviewers to a stalled project

A Builder retry prefers an alias that already built the item. While one of those aliases stays in `BuilderAccounts`, a new Builder that would be the last configured reviewer who has not built the item is withheld, so a later review cannot starve. The wait reason says so. Code Reviewer retries still rotate and never use an alias that built the item. A Builder whose launch was handed to the job stays recorded even if the launch fails.

To add review capacity while work is unfinished, copy the bound project file, append the new aliases to the end of `ReviewAccounts` and change nothing else. Give each new alias its own login and a registry entry with the reviewer role on this host. Run `mw pause` and wait until `mw state` shows no unexpired assignment. Then run the command with `MW_PROJECT` naming the bound file.

```sh
MW_PROJECT=/srv/mainworks/project.json mw extend-reviewers /srv/mainworks/project-reviewers.json
```

The command loads both files with the usual validation. It accepts the new file only when removing the appended aliases reproduces the bound policy key exactly, so the repository, ledger and every other setting stay the same. It requires an existing nonempty reviewer pool, distinct new aliases, a paused project and no active assignment. It replaces the binding in one transaction only if the ledger still holds the old policy, and records both keys in `mw3_policy_history`. Work items, Builders, counters, waits and gates stay as they were. Afterwards point `MW_PROJECT` at the new file for every `mw` process, restart them and run `mw resume`. Processes still on the old file stop with a policy error. Every other policy change is still rejected while work is unfinished. Keep the old file. There is no command to remove reviewers again.

## Check the V3 dashboard from a separate process

The optional Linux adapter in `scripts/dashboard-producer` implements one proof named `dashboard-http`. It checks that the version endpoint reports the assigned revision before and after the probe, the state endpoint returns the expected JSON structure, and the Factory endpoint serves the expected page title. All three endpoints must return HTTP 200. This proves basic service availability. Keep browser journeys, business requirements and pinned legacy tests as separate checks.

Pass the full candidate checkout, including Git metadata, to the observer. It builds from `v3/` when `v3/go.mod` exists and from the repository root for standalone V3 checkouts. Both layouts must report the assigned commit.

Install the script and a wrapper under a versioned operator-controlled path outside every checkout. The wrapper supplies the trusted Go installation, a dedicated offline module cache populated from reviewed dependencies, a PostgreSQL distribution with bin/initdb and bin/pg_ctl, and the fixed live address. For example, the wrapper could contain the following.

```sh
#!/bin/sh
exec /opt/mainworks/checks/v1/dashboard-producer /opt/go /opt/mainworks/modules /opt/postgres http://127.0.0.1:18754
```

Set `ScenarioProducer` to the absolute path of that wrapper on a new trial project. Only use it when the proof list is exactly `["dashboard-http"]`. Keep the other validation commands enabled. The live probe reads the installed service and never starts an instance.

The candidate probe needs an unprivileged Linux account, nested bubblewrap namespaces, Git, Bash, curl, jq and flock. It shares the account's heavy test slot and checks I/O pressure before compiling. Use a merged /usr layout and an available /run/user/UID directory. The observer has private loopback. The build, temporary PostgreSQL cluster and app run inside a second filesystem and process namespace with a 1.5 GiB scratch volume. Their only network is the observer's isolated loopback. No production database, producer output directory, credentials or host Docker socket are mounted. The compile uses four Go processors. Set service CPU and memory limits separately.

To exercise the integration, point the test at a bare mirror whose main matches the running dashboard. It builds a disposable checkout, compares live and candidate results, expects a stale version and unrelated proof to fail, then tries writes from an isolated test commit. The source mirror stays unchanged.

```sh
MW_DASHBOARD_TRIAL_REPO=/private/mirror.git \
MW_DASHBOARD_TRIAL_PRODUCER=/opt/mainworks/checks/v1/wrapper \
go test -count=1 -timeout 4m -run '^TestDashboardProducerTrial$' ./internal/runner
```

### Build the dashboard once per candidate

Install `scripts/dashboard-build` beside `dashboard-producer` outside every checkout. Use the same private cache, Go distribution and offline modules for the automated UI tests, candidate validation and interactive preview. If you supply a prebuilt Go cache as the last argument, use the same read-only, operator-built seed for all three. Never seed it from a test run. Keep the checkout and build inputs unchanged during each invocation.

In the trusted UI Test Runner wrapper, before starting the sandbox, use the candidate checkout as the source.

```bash
build=/opt/mainworks/checks/v1/dashboard-build
cache=/var/lib/mainworks/dashboard-builds
binary=$("$build" "$cache" "$PWD" "$MW_REVISION" /opt/go /opt/mainworks/modules) || exit "$?"
```

For the interactive QA preview launcher, use its own fresh checkout.

```bash
binary=$(/opt/mainworks/checks/v1/dashboard-build /var/lib/mainworks/dashboard-builds \
    "$MW_SCENARIO_TREE" "$MW_REVISION" /opt/go /opt/mainworks/modules) || exit 75
```

In both wrappers add `--ro-bind "$binary" /dashboard-mw` to the existing bubblewrap arguments. Replace the matching `go build` and use `/dashboard-mw` wherever the sandbox used the built executable. Keep every test and browser check. Start PostgreSQL and the app with fresh disposable data each time. Never execute the binary on the host or mount the cache directory. Generic gates that only run tests need no changes.

For validation append the cache directory to the original command. The live probe still reads the deployed service.

```sh
exec /opt/mainworks/checks/v1/dashboard-producer /opt/go /opt/mainworks/modules /opt/postgres \
    http://127.0.0.1:18754 /var/lib/mainworks/dashboard-builds
```

The helper checks the checkout revision and hashes its files, the toolchain, modules, optional seed and build script. It verifies the binary digest on each hit. Store the cache under a private operator-owned parent outside every sandbox. To reclaim space, remove old entries while the wrappers are idle. A missing entry causes a rebuild. Run `tests/dashboard-build.sh /path/to/clean/checkout /opt/go /opt/mainworks/modules` to measure cold and warm lookups and exercise isolation, revision checks and corruption recovery offline.

## Sharing accounts across projects on one Coordinator

Use one stable alias per provider identity across every project. Give the Coordinator an operator-owned directory outside all workspaces. Configure each project before intake. This excerpt shows two role pools using one registry.

```json
{
  "BuilderAccounts": ["blue", "green"],
  "ReviewAccounts": ["green", "gold"],
  "Registry": "/srv/mainworks/accounts/status.json",
  "RequiredProofs": ["download", "deny-other-customer"],
  "ScenarioProducer": "/srv/mainworks/observe",
  "RepairLive": true
}
```

A trusted adapter must replace the registry atomically with current observations. The example below expires and contains no logins.

```json
{
  "blue": {"state":"exhausted","slots":1,"valid_until":"2026-12-14T18:00:00Z"},
  "green": {"host":"build-host","roles":["worker","reviewer"],"state":"available","slots":2,"valid_until":"2026-12-14T18:00:00Z","agents":{"worker":{"harness":"claude-code","model":"opus"},"reviewer":{"harness":"codex","model":"gpt-5"}}},
  "gold": {"host":"build-host","roles":["worker","reviewer"],"state":"available","slots":1,"valid_until":"2026-12-14T18:00:00Z","agents":{"reviewer":{"harness":"codex","model":"gpt-5"}}}
}
```

The optional `agents` object names the harness and model an account uses per registry role, `worker` for Builders and `reviewer` for Code Reviewers. One account can build with one model and review with another, and many accounts can name the same harness or model. These are labels, not accounts. They add no slots and change no review eligibility, quota, spending limit or delivery gate. Use plain identifiers of up to 48 letters, digits, dots, hyphens or underscores. Mainworks treats anything else, such as a path, URL, email address or token, as unknown and never records credentials. When dispatch reserves an account for a Builder or Code Reviewer, it copies that role's labels into the assignment, records them on the assignment event, including retries and recoveries, and passes them to the command as `MW_HARNESS` and `MW_MODEL`. The launcher must honor them. The work item drops the labels when its assignment ends, including when a shared candidate is requeued. A missing `agents` object or role leaves both unknown, and older registries keep working unchanged. Without `Registry`, static pools record no labels. An `AccountProbe` must include `agents` on every refresh to keep the labels. Recorded history never changes when the registry does.

Replace build-host with the exact local hostname. Only fresh available entries with a free slot, matching host and explicit worker or reviewer role qualify. All projects on the same host must share the directory and service user. Keep the lock files in place. The kernel frees reservations on process exit. Missing or expired information causes a wait without a charged attempt. The loop polls again. Drain exits when it has tried every available item. A reviewer cannot use any alias that built this item. Two aliases pointing to the same login would defeat that check. The launcher must honor the selected identity. Without Registry, static lists still exclude prior Builders but cannot enforce shared capacity.

- `mw agents` lists the project's approved aliases, roles, supplied health records and active work IDs. Check the expiration time. A missing health record provides no provider assurance.
- `mw attention` lists waits for accounts and items that reached the retry, recovery or failure limit. Read the private reason, resolve the cause, then use `mw step ID` for an intentional manual retry. Keep this output private. The dashboard shows the wait without login names.
- RequiredProofs adds mandatory observations to each new brief, including individual additions. The protected producer must supply evidence for the exact revision in both environments.
- RepairLive sends a failed live validation back to the Builder under the original work ID. The Builder receives the failed revision and starts from current main. Prerequisites stay in force. Repeated failures park the item. This option does not revert production or restore service by itself.

### Read account status during a V2 transition

Run `scripts/mw-account-snapshot http://127.0.0.1:PORT READER_FILE /srv/mainworks/accounts/status.json` from the trusted Coordinator. Supply the V2 dashboard reader file. The script reads only the account view and publishes aliases, remaining slots, host, allowed roles and availability. Each account needs a positive login and quota observation, current eligibility and a local role. Held roles are excluded. The project pools still limit who may work. An unspecified session ceiling defaults to one.

Refresh once a minute while testing. Entries expire after two minutes or fifteen minutes from the source observation, whichever comes first. Fetching old data never refreshes it. A paused V2 installation can leave every entry stale. Run `python3 tests/account-snapshot.py` for the adapter checks. This is a transition feed. Do not share a paid pool between independent writers. Its snapshot cannot reserve against new V2 sessions. Keep the trusted launcher responsible for checking the actual provider budget at launch.

Launchers that hit the 550000-character serialized context bound as permitted file reads accumulate should use the shared [launcher context helper](launcher-context.md). It evicts the oldest read with an explicit, one-time notice instead of aborting, keeps the bound and the gates, and never fabricates an approval. Read its [rollout and rollback instructions](launcher-context.md#rollout) before adopting it; the current remote launcher hash is unverified and must be confirmed by its operator first.

When initial activation fails without a verified fallback, the release adapter removes the current link and invokes the probe with `MW_DEACTIVATE=1`. Stop the supervised process and confirm the endpoint has stopped serving before returning success. Failure leaves recovery pending.

## Optional controls for the existing worker loop

Configure these absolute paths in project JSON before binding the project. Each changes the policy hash. Leave unused fields out.

| Field | What the Coordinator does |
| --- | --- |
| `Machines` | Reads a shared JSON file keyed by hostname. Each host claims only its configured stages. Projects using the same file share its slot limit. |
| `AccountProbe` | Runs a trusted executable on demand to refresh `Registry`. It reads the complete registry JSON from stdout and keeps the previous file on failure. Entries still expire. `mw loop` also refreshes once a minute in one background task per process, during idle time and long builds, so the Agents tab stays current. It uses the same lock, 30-second reuse, 15-second timeout and expiry checks, never delays assignments and stops on shutdown. `mw drain` only refreshes on demand during assignment attempts, and the dashboard never starts a probe. |
| `LeadFollowUp` | Checks eligible work between assignments about once a minute. After three failures, retries or recoveries, or a 15-minute account wait, it sends the work JSON to the executable on stdin. |
| `LeadQA` | Asks the Lead about every new blocked QA hold within about ten seconds on a dedicated supervision loop in `mw loop` and `mw drain`, without waiting for the limits above, and reconciles open holds at startup. `mw drain` still exits once its work is done. The adapter receives a safe failure summary, the revision, evidence references and prior attempts as JSON on stdin and answers `wait` or `repair`. It can only record a diagnosis or commission one linked repair, never approve work or skip a check. A failing adapter records a fixed reason, shown by `mw attention` with the next action, and is asked again after a wait that doubles up to one hour. Unlike the other fields it does not change the policy hash, so it can be set while items are held. Restart the loops after changing it. See [Automatic Lead investigation](qa.md#automatic-lead-investigation). |
| `Planner` | Plans `mw goal` descriptions and flow audits. Optional. Without it the Coordinator falls back to MW_PLANNER, and the project setting wins when both exist. |
| `Rollback` | On a failed live check with `RepairLive` enabled, asks the release adapter to restore the last verified revision. The failed item still needs repair. |

Run `mw loop` on each trusted host. Use one PostgreSQL ledger and the same absolute paths to shared Git repositories, recovery directories and registry. Storage must support cross-host file locks. For example, this file allows two builds across all projects on one machine and serializes the other stages on another.

```json
{
  "build": {"Slots": 2, "Stages": ["building"]},
  "release": {"Slots": 1, "Stages": ["verifying","review","validation","approved","merged","released"]}
}
```

The probe takes no arguments. A wrapper can call `scripts/mw-account-snapshot URL READER -` for V2 observations. After handoff, use the [local Claude probe](#local-claude-probe) on a single host. Probe output must include any configured limits on every refresh. A zero `remaining_credits` excludes an account. For a paid account, set both `daily_cents` and `max_cents`. The Coordinator reserves the full maximum per launch against the alias's UTC daily budget, including interrupted attempts. The trusted provider wrapper must enforce `MW_MAX_CENTS`. Omitting both limits leaves the account uncapped. Never put credentials in the registry.

The Lead writes `retry` or `escalate` to stdout. A parked item can receive one extra attempt. A resource wait stays subject to availability. Inspect unresolved items with `mw attention`. The Lead cannot waive a check.

### Lead repair plans for parked rework

A `LeadFollowUp` executable can answer with a concrete repair plan instead of a bare `retry`. When Builder rework is parked after three failed checks, the Lead can send it back once with a diagnosis, a correction and a regression check. The plan reaches the next Builder beside the original failure, and every gate still runs, so an independent Code Reviewer rechecks the repair. Nothing new schedules work, waives a gate, authorizes a provider or changes another project.

**Input.** The follow-up reads one JSON object on stdin with the work item fields as before, such as `id`, `epoch`, `stage`, `head` and the counters, so existing executables keep working. It changes and adds:

- `reason`: the bounded private feedback the Builder reads in `MW_REASON`, a deterministic failure summary followed by the start and end of the latest failure output, at most 8 KiB. The raw output stays in the ledger.
- `revision`: the latest submitted revision, the one that failed.
- `summary` and `failure`: the deterministic failure summary and a short key for it.
- `plannable`: whether a plan is allowed for this item.
- `attempts`: up to ten latest failed or retried attempts, oldest first, with epoch, actor, action, revision and a deterministic summary, never raw logs.
- `lead_plan`: an earlier plan, if any, and `next`: the answer contract.

`MW_LEAD_DECISIONS` still carries the shared Lead decisions. The call may take up to two minutes.

**Answers.** Print exactly one of these:

- `retry` or `escalate` as plain words. They keep their meaning: a parked item gets one extra attempt, everything else is escalated. Only standalone operator scripts may use them; the shipped adapter refuses a bare `retry` from a model Lead.
- `{"action":"retry","diagnosis":"...","correction":"...","regression":"...","revision":"REVISION"}` with the `revision` from the input.
- `{"action":"escalate","reason":"..."}`.

**Rules.**

- The Lead decides each failure once, and each accepted plan grants one extra attempt. If the repair stalls again on the same failure the item stays parked and the Lead is not asked again. A materially different failure on a new revision can reopen it, see [Reopen after a Lead repair](#reopen-after-a-lead-repair).
- A plan is accepted only for Builder rework parked by failed checks, `plannable` true, with a diagnosis, a concrete correction and a regression check of at most 2000 bytes each, naming the current `revision`, while the item's epoch is unchanged. A plan for a failure that already received one is refused.
- Retries, recoveries, conflicts, account and capacity waits, unresolved QA holds and every account, budget, permission or policy decision stay escalated. A plan for them is refused.
- A refused plan, an unknown field, extra output or an unknown action records `escalated` with a fixed reason and keeps the item parked for `mw attention`. Output that is not JSON, a nonzero exit or a timeout records nothing and the next pass asks again, as before. An answer larger than 64 KiB is escalated whole, never truncated into a potentially valid prefix.
- An accepted plan records `retry-authorized` with the plan in the private event detail. The failure evidence stays: the item's reason, its failure events and the private logs are unchanged. The next Builder receives `MW_REASON` as before with the plan's diagnosis, correction and regression check prepended, so existing Builder wrappers that only read `MW_REASON` see the plan, and `MW_LEAD_PLAN`, the path to a private JSON file with `diagnosis`, `correction`, `regression`, `revision`, `failure` and `epoch`. The Test Runner and Code Reviewer receive no plan and judge the repair independently.
- `mw state` shows the plan. The shared dashboard never shows it, the input or the Lead's reason.

**Reusable adapter.** `scripts/lead-follow-up LEAD` passes the input to an explicitly configured local Lead executable with `MW_PLANNER_MODE=follow-up` and prints its answer. When the path is not an absolute executable, or the Lead fails, prints nothing, prints a bare `retry`, or prints more than 64 KiB, it answers an escalation. It never starts a loop, a scheduler or a model of its own and never creates an account. A Lead wrapper needs a `follow-up` case that reads stdin and prints one answer object. It receives no checkout.

New project: install the adapter and a wrapper outside every checkout, then wire both Lead roles together.

```sh
install -m 0755 v3/scripts/lead-follow-up /opt/mainworks/lead/lead-follow-up
printf '#!/bin/sh\nexec /opt/mainworks/lead/lead-follow-up /opt/mainworks/lead/plan\n' >/opt/mainworks/lead/follow-up
chmod 0755 /opt/mainworks/lead/follow-up
mw lead-setup -planner /opt/mainworks/lead/plan -follow-up /opt/mainworks/lead/follow-up
```

Existing project: the `LeadFollowUp` path is policy but the executable's content is not, so keep the configured path. Save the current executable, for example `cp -p /opt/mainworks/lead/follow-up /opt/mainworks/lead/follow-up.previous`, then replace its content with the wrapper above. Each follow-up call runs the file afresh, so no restart is needed. To configure a different path, pause and drain as described in [Lead setup](#lead-setup).

Safe opt-in: write the wrapper to a new file first and run it by hand, for example `printf '{"id":1,"plannable":false}' | /opt/mainworks/lead/follow-up.new`. Expect one JSON object, an escalation for that input. Then move it into place and follow decisions with `mw attention` and the `retry-authorized` and `escalated` events in `mw state`.

Rollback: restore the saved executable with `mv /opt/mainworks/lead/follow-up.previous /opt/mainworks/lead/follow-up`. Plain `retry` and `escalate` keep working. Items already sent back keep their recorded plan for that one attempt, and escalated items stay parked for the operator. No data migration is involved.

Upgrades with an existing escalation: an item the previous executable already escalated has `LeadReviewed` set and stays parked. The upgrade grants no implicit retry and never resets that flag, and the new adapter is not asked about it. To send such an item back, review its failure evidence in `mw state` and `mw attention`, decide as the operator, then run `mw step ID` for that one item; a manual step on a parked item starts a fresh retry budget. Do not edit the ledger or flip `LeadReviewed` by hand.

To test, run `MW_REQUIRE_DATABASE_TESTS=1 go test -count=1 -run 'TestLeadFollowUpPlan|TestDecodeFollowUp|TestLeadPlanRefusals|TestLeadFollowUpAdapter' -v ./internal/runner ./internal/ledger` in `v3`. It uses a real disposable PostgreSQL database, Git repository and fake Builder, Test Runner, Code Reviewer and local Lead with the shipped adapter. A count that reported 0 for a slow asynchronous result passes the tests three times and fails independent review three times. The Lead investigates and sends it back with a regression check that waits beyond the old timeout, and the Code Reviewer passes the repair. It also covers an invalid answer, a bare `retry` through the adapter, a plan for an infrastructure stall, a stale epoch, duplicate concurrent supervision and a second stall that stays parked.

### Reopen after a Lead repair

After an accepted structured plan, the follow-up can be asked once more about the same item when a later submission parks in Builder rework with a materially different failure. All of these must hold:

- The latest Lead decision for the item was the accepted plan. Any escalation, including a refused answer, ends automatic reopening.
- The item is parked by three failed checks, with no account, capacity or budget wait, no QA hold, no `held` stage and no conflict, retry or recovery limit.
- The parked submission is a new revision, not the one the plan named.
- Its stable failure signature differs from the plan's and from every failure the Lead already decided. The signature ignores the run header with actor, host, duration and revisions, and timestamps, durations, temporary paths, hex identifiers and numbers, so the same bug with new metadata is not a new failure. An A/B/A cycle stays parked.
- The item has had fewer than three Lead decisions, the first one included.

The input then carries `"reopened": true` and the earlier `lead_plan`. Only a structured plan that names the new `revision` and changes the correction or the regression check is accepted. A plain `retry`, an unchanged plan, a plan for another revision, malformed output or an escalation records `escalated` and keeps the item parked for `mw attention`; the Lead is never asked again on that evidence. An accepted plan records `retry-authorized`, grants one extra attempt and the next Builder receives it as before. The epoch lock, the event audit, independent review and every QA gate are unchanged. There are no new settings and no new adapter.

Existing rows need no migration and keep their history. An item with an accepted plan from an earlier version counts as one decision, and its decided failure is read from the latest failed event before that decision. Items escalated by an earlier version stay parked, as described above.

To test, run `MW_REQUIRE_DATABASE_TESTS=1 go test -count=1 -run 'TestLeadReopen|TestFailureSignature|TestLeadPlanRefusals|TestLeadFollowUpPlan' -v ./internal/ledger ./internal/runner` in `v3`. It uses a disposable PostgreSQL database and covers a different failure on a new revision, two loops on two stores and a restarted Coordinator deciding once, same-bug metadata churn, an A/B/A cycle, the decision limit, an unchanged plan, a stale revision, a malformed answer, a plain retry, waits, holds, conflicts and legacy rows.

## Talk to the project Lead

Every V3 installation has an interactive project Lead. It answers through the configured model access: the `Planner` from [Lead setup](#lead-setup), or the MW_PLANNER fallback, run by its own wrapper with its own account. Mainworks never creates an account, buys access or raises a limit for it. Builder and Code Reviewer pools, spending limits, evidence and delivery gates are unchanged.

Run it on the Coordinator with the same environment as `mw goal`:

```sh
mw lead            # open or resume the private conversation
mw lead status     # readiness, current work and blockers, nonzero exit when no planner is usable
mw lead ask 'What is blocking invoices?'
mw lead decide 'Ship invoice downloads before order history'
mw lead goal 'Customers can download just their own invoices'
mw lead history
```

In the conversation plain text asks a question. A question never creates, changes or approves work. `/status`, `/work` and `/blockers` show current work and anything waiting, parked or needing attention. `/decide TEXT` records a decision and `/decisions` lists decisions and handed goals. `/goal TEXT` hands one explicit goal to the existing Coordinator through the same path as `mw goal`, so the work passes every usual gate. A goal that already exists returns its work IDs without calling the planner, so nothing is duplicated. `/quit` closes and keeps the conversation.

- **Model contract.** For a question the planner runs on a fresh checkout of main with `MW_PLANNER_MODE=conversation`. Stdin is one JSON object with `mode`, `question`, `history` (the last 20 turns), `decisions`, `goals`, `work` (open items, blockers, the live count and whether dispatch is paused), `instruction` and `output`. Stdout must be exactly one JSON object `{"answer":"..."}` of at most 16 KiB. Anything else, including a brief array from a wrapper that ignores the mode, is refused and nothing is recorded or created. Teach the wrapper the mode before relying on the conversation, and keep the model read-only.
- **Shared context.** Decisions and handed goals are kept in `decisions.json`. The planner for `mw goal`, `/goal` and `mw flow-audit`, and `LeadFollowUp`, receive its path in `MW_LEAD_DECISIONS` once something is recorded. It never contains the conversation.
- **Private conversation.** The conversation lives in `PROJECT.json.lead/` beside the project file, or in `MW_LEAD_DIR`, a directory with mode 0700 and files with mode 0600. Opening `mw lead` again resumes it and shows the latest turns. One Lead session per project runs at a time and a second is refused, so one conversation hands goals to the one Coordinator. `mw lead` never starts a loop or another Coordinator.
- **Lead page.** Open a goal to see its tasks and delivery records. Start a plan with `/goal` in Lead chat or `mw goal` on the Coordinator. Tasks created with `mw add` or the standalone task form appear in Factory → Work and count separately from planned goals. The shared page keeps conversations private.
- **Operator console.** `mw operator` serves the same conversation at `/lead/conversation`, with `GET /api/lead` for status and `POST /api/lead` with `ask`, `decide` or `goal`, behind the temporary operator password. `mw serve` never registers these routes, so the shared dashboard shows no conversation, prompt, decision or Lead control. Factory → Settings still only says whether the planner and follow-up are configured.
- **Herdr.** The Mainworks Herdr plugin adds **Open the Mainworks project Lead**, which opens a Lead tab running `mw lead` in the bound workspace. Add `mwPath`, the `mw` executable, and `mwEnvFile`, a private file with `MW_PROJECT`, `MW_DATABASE_URL` and other `MW_` lines, to the install's entry in the plugin `config.json`. Only `MW_` lines are read, and the database password stays out of `config.json`. Without Herdr, run `mw lead` in any terminal on the Coordinator.
- **Missing configuration.** Without a usable planner the conversation still opens and shows status, work, blockers and decisions, and each question names the setup step instead of an answer. `mw lead status` lists every missing piece and exits nonzero.

To test, run `MW_REQUIRE_DATABASE_TESTS=1 go test -count=1 -run TestLeadConversation -v ./cmd/mw` in `v3`. It uses a disposable Git repository and PostgreSQL database with a fake planner as the provider and a fake follow-up. It asks a question without creating work, refuses a second session, records a decision, hands over an explicit goal, repeats it without a duplicate, resumes the conversation with a follow-up question that receives the earlier turns, decision and work, checks that the files stay private, that the operator API refuses malformed and concurrent requests, and that the follow-up receives the decisions but not the conversation.

## Lead setup

The two Lead roles belong together: `Planner` turns a goal into work and `LeadFollowUp` reviews stalled work. Both are absolute paths to operator-controlled executables outside the repository, and both are project policy. A manual project without either keeps working.

Fresh installation. Install the two executables, then wire them together in one step. Both paths must be passed together and are validated (absolute, canonical, executable regular files outside the repository) before anything is written:

```sh
mw lead-setup -planner /opt/mainworks/lead/plan -follow-up /opt/mainworks/lead/follow-up
```

The command preserves every unrelated project setting, including unknown JSON fields, the file mode and the rollback configuration. Before the project file is replaced it writes a rollback backup of the previous file beside it with the same private mode, named `<project>.lead-setup.bak`. An existing backup is kept unchanged. It never creates accounts, never starts a planner, the follow-up or a model, and never silently overwrites a configured value. Repeating the same paths succeeds without rewriting the file or the backup. Different paths are refused so the operator edits the project file explicitly. The write form requires `MW_DATABASE_URL`: without it the command cannot verify whether the repository is bound, so it refuses and writes nothing.

Upgrade. MW_PLANNER keeps working after an upgrade. Run `mw lead-setup` without flags for a read-only report. It shows which source is effective, reports a set but non-canonical MW_PLANNER as an invalid path with a fix, exits nonzero with actionable steps while any part of the Lead setup is missing, partial or unusable, and never invokes either executable. Pin the setting with the `-planner -follow-up` form when ready.

Policy binding. Both settings change the policy key. On a bound project the write form verifies the binding first, then refuses outright unless the project is paused with nothing assigned; only then does it replace the file and swap the binding in one transactional extension (the same mechanism as `mw extend-reviewers`): unfinished work, its histories and every proof and reviewer requirement keep their binding, and `mw state`, `mw resume` and the work continue under the new policy. Run `mw pause` and wait until `mw state` shows nothing assigned first; unrelated drift (a file that no longer matches the bound policy) is refused before anything is written. If the transactional extension fails after the file was replaced, the command restores the exact pre-change project file itself, so the binding and the file agree again; the error names the cause and, only when it created one this run, the rollback backup. Restart every `mw` process for the project afterwards so they load the new file, then run `mw resume`.

Rollback. `mw lead-setup` only adds Lead roles; it never removes them. On a project with no unfinished work, stop every `mw` process, copy `<project>.lead-setup.bak` over the project file and run `mw lead-setup` without flags to confirm. On a bound project with unfinished work a plain copy does not take effect: the ledger keeps the work bound to the current policy and refuses the previous one, so every `mw` command fails until the file matches again. Wait until `mw state` shows the work finished (nothing unfinished), stop every `mw` process, copy the backup over the project file and restart them; the ledger then re-binds to the previous policy. If a wiring fails mid-run, trust the command's own restore: it writes back the exact pre-change file, while a backup left by an earlier run may not match this one.

Verification. Run `mw lead-setup` and expect `Lead: ready` with exit 0. Then confirm a real plan with one small `mw goal` whose outcome you can check, and confirm follow-up decisions with `mw attention` after an interrupted attempt. Factory → Settings shows whether the planner and follow-up are configured, without publishing paths.

The rollback adapter must switch only if the active release still matches `MW_FAILED_REVISION`. Restore `MW_REVISION`, verify service health and write the observed live commit to the path in `MW_OBSERVED_REVISION`. The Coordinator rejects a mismatched observation and records the failure in Activity. Handle partial deploys and deployment timeouts in the deploy adapter. Rehearse each service's adapter before enabling production writes.

### Pi relay for provider rate limits

When the provider answers an explicit HTTP 429, mount [`scripts/pi-relay`](pi-relay.md) on the trusted control host instead of failing the session: it honours a valid `Retry-After` in full (never shortened), waits bounded jittered backoff when the header is missing, coordinates concurrent sessions of one account alias across processes through a shared state directory, and answers a typed `infrastructure_retry` 503 only when the bounded allowance is exhausted. It never replays an ambiguous request, never duplicates a paid request and never logs a prompt, body or key. Install and point sessions at it as described in [the Pi relay](pi-relay.md).

### Local Claude probe

Drain legacy workers first. On a single host with local Claude subscriptions, set `AccountProbe` to a trusted executable like this. Install it outside candidate worktrees with the combined Mainworks checkout and its Node dependencies. Use the same host account directory as the former installation.

```sh
#!/bin/sh
cd /opt/mainworks || exit 75
exec node --import tsx scripts/v3-account-probe.ts /srv/mainworks/policy.json
```

Keep the operator's private policy separate from the generated `Registry`. Copy only approved local aliases and their actual limits, roles and holds. Set `host` to the machine's hostname. Update this file whenever the policy changes. The probe runs independently of the V2 server.

```json
{
  "roles": [
    {"role":"worker","accounts":["build"],"concurrency":2},
    {"role":"reviewer","accounts":["check"],"concurrency":1}
  ],
  "accounts": [
    {"name":"build","host":"factory","runtime":"claude","home":"/srv/logins/build","enabled":true,"eligible":true,"roles":[{"role":"worker"}],"held":[],"maxSessions":2},
    {"name":"check","host":"factory","runtime":"claude","home":"/srv/logins/check","enabled":true,"eligible":true,"roles":[{"role":"reviewer"}],"held":[],"maxSessions":1}
  ]
}
```

- Set `held` to e.g. `[{"role":"worker"}]` to pause a role. Include any `daily_cents`, `max_cents` and `remaining_credits` limits on each account as described above.
- A worker uses its session cap or the worker concurrency when the cap is null. Reviewers share their role limit in policy order. Only reviewers with credit, healthy usage and free sessions consume that limit. A dual-role alias uses the smaller cap. Locked local sessions reduce capacity.
- Entries expire after two minutes. The probe uses a usage reading less than three minutes old or reads Claude's usage endpoint. It never runs a model or refreshes a login. Missing usage, an active hold or a quota window at 95% or more prevents assignment for the affected role.
Each infrastructure retry waits another minute. Three conflicts, failures, consecutive retries or recovered assignments stop automatic dispatch for that work.

### Find merge conflicts while work waits

While queued work waits behind another candidate, `mw loop` and `mw drain` run an early conflict check beside the workers, like the account refresher. The scanner goroutine starts before the workers are joined and is stopped and joined after they finish, so it runs now and then at most every 30 seconds, independent of any assignment: a long build or a blocking candidate never delays it. It observes only and never dispatches, so no second scheduler runs. It uses the same `git merge-tree` merge as the Test Runner candidate, writes no candidate ref and runs nothing from the submission. Each result is kept on the item as the exact main and submission it describes, so a submission is inspected once per main revision, and at most eight per pass.

- A genuine conflict returns the item to its Builder at once. `MW_REASON` names main, the submission and every conflicting path, bounded at fifty with a summary of the rest. The ledger records a `conflict` event by the Coordinator with its own conflict count: no test ran, so it never consumes the failure budget that parks work, and the park threshold stays reserved for genuine failed checks. Three conflict returns park an item like three failures, so a repeated conflict cannot be re-selected forever, and a parked conflict is neither selected nor inspected again. The candidate ahead keeps validating.
- A clean result changes nothing else. It never approves, publishes, skips or replaces a test, and the item still passes the Test Runner, independent review, validation and every delivery gate.
- Before recording any result, clean or conflicting, the Coordinator rereads main once per pass. Under the dispatch lock the ledger then rechecks the epoch, submission, lease, policy and pause. If main moved during the inspection, the whole pass is dropped and the next pass checks the new main; one reread per pass also bounds how often the branch is polled. If the item was claimed, grouped, held or parked, that result is dropped the same way.
- Git and other infrastructure errors are only logged to the Coordinator's stderr and are never sent to a Builder as defects. They cannot consume the bounded scan: unreadable entries are set aside for that pass only, so healthy work behind them is still inspected, and they are retried by later passes, so recovery stays possible. Grouped, held, parked and leased items, items with an audited rehearsal base, every item of a rehearsal project and a paused project are skipped.

To test, run `MW_REQUIRE_DATABASE_TESTS=1 go test -count=1 -run 'TestConflictsNamePaths|TestEarlyConflictCheck|TestConflictBudget|TestConflictScanSkipsUnreadable|TestLoopScansConflictsWhileTesting' -v ./internal/gitops ./internal/runner ./cmd/mw` in `v3`. It uses a disposable Git repository and PostgreSQL database: a genuine conflict and an unrelated clean branch, main moving during the inspection so neither a conflict nor a clean observation is recorded, work waiting behind a candidate in validation, two previous failures that stay at two after a conflict return, three conflict returns alone parking an item, a paused project, eight temporarily unreadable submissions that cannot consume the scan, and the real `mw loop` returning a conflict while a slow Test Runner assignment is still running, held open by a bounded rendezvous instead of a fixed sleep.

### Replacing queued work after a direct repair

Compare the submission and its acceptance criteria with the replacement on main.
Pause assignments and allow active jobs to finish. On the Coordinator run
`mw supersede ID EPOCH HEAD MAIN_REVISION "how the replacement covers the request"`
with both full commit IDs. Resume once the cutover checks pass. This archives
a queued or returned submission, keeps its history and records the replacement.
It awards no test, review or release credit. A stale submission, outstanding
dependent, shared candidate or pending repair must be resolved separately.

### Measuring build reuse

Automated checks can run in a clean Bubblewrap sandbox. Docker trials still
exercise image builds and container behavior. Candidate validation and an
optional browser preview each start with fresh data. Share only the verified
binary on the same host. A remote worker can build locally without transferring
its cache or credentials. Never reuse a passing result for another revision.

Before replacing either runtime, compare cold and warm runs on the same host
and commit with identical checks. Measure checkout, compilation, database
startup, test time, disk writes and time to verified live delivery. Record
discarded runs and time from failed live check to recovery. Compare BuildKit
layer reuse with the existing isolated build, including cleanup and peak disk
use. Keep the current split until a replacement preserves isolation and
reduces total time or operational complexity.

### Enable automatic follow-up with work outstanding

Set only the missing LeadFollowUp field in a copy of the project file.
Use an absolute path to a trusted executable outside the repository.
Pause dispatch and let existing assignments finish. Run
`mw extend-follow-up NEW_PROJECT.json` with the original MW_PROJECT.
Switch all processes to the new file and restart before resuming.
The command records the policy change and refuses replacement of an
existing follow-up or changes to other bound settings.

The loop checks parked work on startup and a minute after each pass, even
when all workers are busy. A repair plan grants one Builder attempt on
the named revision. It cannot approve a change. Blocked QA has its own
LeadQA investigation and stays blocked until its evidence is resolved.
