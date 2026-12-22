# Mainworks V3 · local pilot

A Go Coordinator takes goals through implementation, tests, independent review, validation, merge, deployment and a live check. PostgreSQL owns assignments and history. A bare Git repository retains commits. Builders can work in parallel. One proposed merge at a time uses the integration lane. Run manual steps or a bounded loop on one trusted Linux control host. Test jobs can also run in Docker over SSH.

Read [operations](docs/operations.md), [the contract](docs/contract.md), [20 decisions](internal/guide/SPEC.md), [V2 comparison](docs/parity.md), [V1 and V2 migration](docs/migration.md), [the Pi relay](docs/pi-relay.md), [planning tests and proof](docs/testing.md), [plan](PLAN.md) and [handover](HANDOVER.md).

## Try the scripted invoice exercise

Use Linux, Go 1.25+, recent Git with merge-tree, Python 3 and a dedicated empty PostgreSQL database. Point MW_DATABASE_URL at that database through a private environment file. The pilot initializes its own tables. Never use a V2 database. Set MW_TEST_DATABASE_URL separately for the disposable test database.

```sh
go build -o bin/mw ./cmd/mw
mkdir -p .local
export MW_PROJECT="$(python3 demo/setup.py .local/invoices)"
id=$(bin/mw add -title 'Download my invoice' -criteria 'Alice gets invoice 123. Bob gets HTTP 403 and no bytes.' -feature 4)
bin/mw run "$id"  # expected failure on Bob, no merge
bin/mw state
export MW_ACTIVITY_FILE="$PWD/.local/invoices/reviewed.json"
bin/mw state | python3 demo/invoice-note.py "$id" > "$MW_ACTIVITY_FILE"
bin/mw run "$id"  # scripted repair, merge, publish, live check
bin/mw serve
```

Open http://127.0.0.1:18749/factory and select **Inspect work & replay**, then **Replay**. For another exercise choose a fresh directory. Use `mw step ID` to run one assignment. `mw run ID` stops on failure or after twelve steps. For automatic dispatch run `mw loop` plain — parallel work is the default on fresh and upgraded installations, with ten workers and the project's test lanes (two unless `TestLanes` is set) — or `mw drain -workers 3`. Use `mw loop -workers 1` for the old serial behavior. Use `mw version` for the development version and `go version -m bin/mw` for build metadata.

## Use another trusted project

Set MW_PROJECT to an operator-owned JSON file. Use an absolute bare Repo path with refs/heads/main, Seconds from 1 to 3600 and six nonempty shell commands. See demo/setup.py for an example. Keep the file outside the implementation checkout. The resolved bare repository path binds one history. A changed command configuration is rejected while work is outstanding. A path to an external script does not pin its contents. Freeze the scripts and toolchain for a run.

Set `Guidance` to share `AGENTS.md` and approved product or design guides with the planner, Builder, Code Reviewer, Validator and browser QA. They read an approved revision, never the candidate under review. Run `bin/mw guidance` to list what main shares, without contents. Like every command it reads main first, so with `Remote` set it fast-forwards the coordinator mirror. See [project guidance](docs/operations.md#8-share-project-guidance).

Run `bin/mw qa-setup` after installing or upgrading to check browser QA readiness for the project in MW_PROJECT. It is read-only. See [Check readiness](docs/qa.md#check-readiness).

Run `bin/mw lead-setup` to wire and check the two Lead roles for the same project. Both roles are project settings: `Planner` plans `mw goal` descriptions and `LeadFollowUp` reviews stalled work. On a fresh installation, install both trusted executables outside the repository and wire them together in one step:

```sh
bin/mw lead-setup -planner /opt/mainworks/lead/plan -follow-up /opt/mainworks/lead/follow-up
```

Both paths are validated before anything is written. Unknown project fields, private modes, the rollback setting and every unrelated entry are preserved, the file mode is kept, and a configured value is never silently overwritten. The write form requires `MW_DATABASE_URL` so it can verify the ledger binding first: without it the command refuses and writes nothing. Before the project file is replaced, a rollback backup of the previous file is written beside it with the same private mode (`project.json.lead-setup.bak`). An existing backup is never clobbered. Repeating the command with the same paths succeeds without rewriting anything. On a bound project with unfinished work the wiring is applied as one transactional policy extension while the project is paused with nothing assigned (the same mechanism as `mw extend-reviewers`): the work, its histories and every proof and reviewer requirement keep their binding, and if the extension fails the pre-change project file is restored automatically. On an upgraded installation MW_PLANNER keeps working as a fallback, but the project setting wins. Run `mw lead-setup` without flags to see which source is effective. The read-only report exits nonzero with actionable steps while the setup is missing, partial or unusable and never starts a planner, the follow-up or a model. `mw goal`, `mw flow-audit` and the dashboard Factory → Settings view resolve the same effective planner. A manual project without Lead automation keeps working. Both settings are policy: run `mw pause` and wait until `mw state` shows nothing assigned before wiring. This command never bypasses that binding. Verify afterwards with `mw lead-setup` and one small `mw goal`.

For a publication rehearsal, optionally set `Remote` to a second trusted bare repository’s canonical absolute path or a dedicated test repository in the form `git@github.com:owner/repo.git`. Start with matching main branches and keep both paths stable. Use one coordinator mirror (`Repo`) per target. Omitting `Remote` preserves local behavior and the original policy key. Changing the target changes the policy.

After Deploy reports the expected revision, the coordinator creates the lightweight `mw-<work ID>` tag on the configured target and then records it in the mirror. Retries can reuse the exact tag. A rejected or conflicting tag keeps the work pending at the deployment stage. Grant the coordinator tag creation rights and protect release tags against updates and deletion by other writers.

The runner refreshes the mirror by fast-forward only. Approval transfers the candidate history and atomically compares the target main with the tested base before advancing it. A retry accepts a later main only if it contains the candidate. Reconcile any rewind or divergence before continuing. Rollout intent stays in the mirror. Git push uses an explicit lease after confirming fast-forward ancestry. A server refusal with unchanged main stops publication. Tests exercise receive-hook rejection, stale approvals and lost acknowledgments with disposable repositories.

For GitHub, the operator supplies an executable SSH wrapper beside the coordinator mirror at `<Repo>.ssh`. It must pin the host and use the project’s dedicated writer identity with no agent forwarding or interactive prompts. Keep it and its key inaccessible to workers. The pilot has exercised the SSH protocol through an offline test double. Hosted authorization, worker isolation and deployment still need a full rehearsal before production. See [activation and rollback](docs/rollout.md).

| Command | Required behavior |
|---|---|
| Builder | Read MW_TITLE and MW_CRITERIA, check your changes and commit to the detached checkout. Inspect MW_REASON and the prior submission at $HOME/previous during rework. MW_REASON holds up to 8 KiB: short feedback in full, longer feedback as its header and the most recent failure output around an omission marker. |
| TestRunner | The Test Runner executes automated checks against the proposed merge. |
| Review | Inspect the diff against MW_BASE and the requirements. |
| Validate | Exercise real user behavior including expected failures. |
| Deploy | Publish MW_REVISION idempotently. Use a revision-specific target and write its observed running revision to MW_OBSERVED_REVISION. |
| Live | Probe that installed revision. Probe independently of the working copy and write the served revision to MW_OBSERVED_REVISION. |

Commands receive a temporary HOME, a short PATH, MW_ID, MW_REVISION and the fields above. The Coordinator runs trusted commands under its OS user. A disposable checkout does **not** isolate hostile code. Keep agents sandboxed and credentials outside their reach. Never use a production repository, deployment token or shared account in this pilot. Work briefs are visible to dashboard readers. Raw output is limited to 64 KiB per step and visible in the CLI and private operator console. Longer output keeps its first 16 KiB and its most recent end around an omission marker, so a final failing assertion stays visible. Keep secrets out of both. Read-only browsers revalidate their snapshots. Replay and performance load full event metadata on changes.

## Test

Run `go vet ./...` and `go test -race -count=1 ./...` with MW_TEST_DATABASE_URL set. Without it, the combined release tests in internal/ledger and internal/runner and the Lead delivery test in cmd/mw start a private PostgreSQL cluster when initdb and pg_ctl are installed, and other PostgreSQL cases skip. Set MW_REQUIRE_DATABASE_TESTS=1 to fail instead of skipping. Migration tests use Node. The runner test exercises real Git, an HTTP server and PostgreSQL. Its failures include provider unavailability, bad code, moved main, failed deployment and failed live validation.

See the [measured hard-math run](docs/benchmark.md) and [reproduction guide](demo/math/README.md).

Run the [reference factory benchmark](demo/reference/README.md) to take a small task board from a fresh repository and database through planning, parallel Builders, tests, review, Chromium browser QA, merge, deployment and a live check, including a deliberate defect, rework and recovery.

### Lead arithmetic smoke test

`TestLeadMathDelivery` in cmd/mw builds the real `mw` CLI and takes a tiny signed-integer calculator from goal to live on a temporary Git main and the disposable test database. It uses only `mw goal`, `mw run`, `mw drain`, `mw state` and `mw attention`, never `mw add` or `mw plan`. The planner, Builder, Test Runner, Code Reviewer, Validator, Deployer, live check and Lead follow-up are small deterministic shell and Python adapters. No model, network or production data is involved. It runs with the normal database checks above, or alone:

```sh
cd v3
MW_REQUIRE_DATABASE_TESTS=1 go test -count=1 -run '^TestLeadMathDelivery$' -v ./cmd/mw
```

The test requires a missing `MW_PLANNER` to fail on a fresh goal without creating work. It then checks that the planner receives the goal and the main revision, the Builder receives the saved criteria and a repeated goal keeps one item. The first submission loses the sign of a product. The Test Runner rejects it and main does not move. The repair passes the frozen tests, a separate review, candidate validation, merge, deployment and a live check. Both validations compare the program with an independent oracle on mixed signed inputs. The test requires the live revision to equal Git main and every role to have run. A separate fixture that never repairs parks after three failures. `mw drain` with `LeadFollowUp` then grants exactly one more attempt through real supervision, and that attempt still faces every gate.

This differs from the [hard-math benchmark](demo/math/README.md). The benchmark runs a real model Builder against the legacy exact-roots contract within an approved budget and reports what that model achieved. The smoke test says nothing about models. It proves the Coordinator's Lead and delivery path offline on any host with Go, Git, Python 3 and PostgreSQL.

## Reading the dashboard

Open `/` for Overview. Pick 3h, 6h, 12h, 24h or 7d. The browser remembers the selection for Overview, Product and Performance. The default is 12 hours. The time range applies to outcomes. Current assignments and unresolved waits remain visible regardless of age.

- **Overview** counts each delivery once, when its deployed check passes. Open a record for criteria, prerequisites, revisions and event history.
- **Product** opens [Features](#mapping-a-project) at `/product`. Architecture explores project dependencies. Quality groups recorded test and validation attempts by work item. Releases shows the running Mainworks dashboard build separately from the last verified project revision. A historical pass cannot establish which revision is running in an external project. Expand a release for merge, publication and live-check times.
- **Factory** opens a filtered work list when you select a dial. Select an item to share its URL, see candidate and live validation results, or follow its Goal link. Activity scrolls inside the card. See [reading goals and results](docs/operations.md#reading-goals-and-results) for observation sharing. Replay reconstructs past stages using current titles and hides current machine readings. The URL preserves the selected item and replay event. Return to now restores them. Freeze display stops refresh in this browser only.
- **Lead** lists active and completed goals with expandable work lists. It separates assignments from automatic waits and items that need operator review. Private controls are only available on the operator listener. The pilot has no owner decision inbox.
- **Performance** groups failed attempts by item. A later successful check can resolve several failures. The First pass count covers deliveries without interruptions.
- **?** opens the Mainworks guide. Its 20 decisions and operating diagram describe the factory. Project routes and component relationships belong in Product.

Every contextual help button and hover title on these pages uses short, plain language for first-time users: it starts with what you see or can do and explains unfamiliar numbers such as P90 ("9 in 10 took this long or less"). Scheduling internals stay out of the headings; the Lead heading only says what the queue shows. This includes the Guide pages, which explain the Ledger, the architecture diagram and decision scope in the same style. Detailed mechanics live in the ? guide, and the help buttons never replace status text, keyboard, touch, refresh or offline behavior.

## Mapping a project

Set `MW_FEATURE_MAP` to the path of a JSON file when starting the dashboard. A minimal example follows.

```json
{
  "featureMap": [
    {
      "name": "Invoice downloads",
      "url": "/invoices",
      "workIDs": [42],
      "traps": ["A different customer must be denied."],
      "demoURL": "https://preview.example.org/invoices",
      "screenshotURL": "https://preview.example.org/screens/invoices.png"
    }
  ],
  "productArchitecture": [
    {"name": "Checkout", "description": "Requests a receipt.", "dependsOn": ["Billing"]},
    {"name": "Billing", "description": "Produces invoices.", "workIDs": [42]}
  ]
}
```

Use project work item numbers in `workIDs`. Each card shows how many of those changes passed live checks. That count says nothing about unlinked requirements. The feature number on a ticket refers to a Mainworks design decision. The dashboard never infers a product capability from it.

Use unique component names and list direct dependencies by name. The arrows read from the consumer to the dependency. A referenced component without an entry appears as Unmapped. When no map exists, Features still lists recent verified changes. Architecture reports the missing map. Product reads the map at startup and refreshes linked work, checks and release history from the ledger. Refresh the source file and restart the dashboard when relationships or assets change. Only link assets intended for dashboard viewers. Relative links open on the dashboard host.

Quality uses the selected window for test and validation attempts. Interrupted attempts are listed separately from failures. A work item can have multiple attempts. Latest failures remain visible across windows. Expand an item for the required observations and recorded results. Required observations alone do not establish coverage.

To turn a product specification into critical user journeys, tests and recorded proof, see [Planning tests and proof](docs/testing.md). It also explains how `MW_FEATURE_MAP` differs from the V2 map, the ledger and imported archives.

## Project guide

Product → Project guide (`/product/guide`) shows `AGENTS.md` at main as plain text with its revision and optional product spec and style guide links. Repository text stays on the private operator listener unless the operator approves a version for the read-only dashboard. The operator previews an edit and submits it as an ordinary work item that must pass review, tests and merge. See [the project guide](docs/operations.md#project-guide) for setup.

## Factory floor

Open Factory → Machines at `/factory?tab=machines` on the dashboard. When MW_FLEET is unset, `mw serve` and `mw operator` sample the Linux control host (`local`) on first startup. This default also applies after upgrading from a release that queried no machines without MW_FLEET. Dashboard viewers then see the control host's hostname and host-wide CPU, memory, /home disk and I/O pressure readings, including load from other projects and users. See the [Factory guide](docs/factory.md) for delivery stages and replay.

To opt out, set MW_FLEET to an empty value, for example `MW_FLEET= bin/mw serve`. An empty or whitespace-only value queries no machines. To select trusted SSH hosts, set a space-separated list of aliases, for example `MW_FLEET='local build1 build2'`. A configured list is used exactly: include `local` to keep the control host. Mainworks never discovers hosts or accepts targets over HTTP. Each refresh reads aggregate Linux counters over existing noninteractive SSH connections or local shell commands. A shared nine-second cache limits polling per process. An unreachable host or incomplete reading shows as offline, never as zero use. The read-only view cannot schedule jobs and does not change dispatch or SSH policy. See [compute options and trial design](docs/compute.md).
