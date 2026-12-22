# Reading Product → Quality

For an overview of each validation stage and what it records, see [Validation and evidence](factory.md#validation-and-evidence).

This page reports recorded results and does not show coverage. To plan journeys and tests, see [Planning tests and proof](testing.md).

- **Test cases** lists one row per imported case. Search by name, ID or category. Filter by type and result, then page through 20, 40 or 80 cases at a time. A compact **Group by** control can regroup the same cases by feature or by user flow. The date identifies the historical snapshot.
- **Current checks** lists the observations required by work in this project and its configured browser suites. Expand a check to read shared evidence, see the revision and open the work item. A suite verdict covers the whole job.
- **Validation history** shows attempts, failures and outcomes over a selected period. A change can fail an automated run and later reach Live. This time range only affects history.

The project file selected by `MW_FEATURE_MAP` can include `proofNames` (a map from proof key to readable label) and `browserSuites` (an array of objects with `name` and `description`). These are display fields. Only shared evidence supplies a named result. A grouped test job cannot tell us which individual test failed.

## Feature flows

Product → Features can show how people use each feature. Add `flows` to an entry in the `featureMap` of the file selected by `MW_FEATURE_MAP`. Each flow has a `name`, ordered `steps` a person performs, the observable `expected` result and the exact `proofs` a Validator receipt must name.

```json
{
  "featureMap": [
    {
      "name": "Invoices",
      "url": "/invoices",
      "workIDs": [7],
      "flows": [
        {
          "name": "Download an invoice",
          "steps": ["Sign in as a customer", "Open Invoices", "Select Download on the latest invoice"],
          "expected": "A PDF of that customer's invoice downloads",
          "proofs": ["invoice-download", "invoice-owner"]
        }
      ]
    }
  ]
}
```

Operator setup:

1. List the V3 work that delivers the flow in `workIDs`. Nothing is matched by title, feature number or stage.
2. Require the same proof names on that work so its Validator receipts record them. Names must match exactly.
3. Restart `mw serve`. A missing or duplicate flow name, a blank step, a blank or padded proof name, or a flow proof named `dashboard-http` or `e2e:served-head` stops the dashboard from loading the map.

Each feature card lists its flows in expandable sections with the steps, expected result, required proofs and separate Candidate and Live results labelled with the receipt revision. **Product → Quality** shows a summary of the same results above the views.

A flow passes in an environment only when the latest Validator verdict for one linked work item in that environment is a pass for the item's current revision that names every required proof. Results read:

- **Passed** · every proof is recorded on the current revision.
- **Missing proof** · the receipt omits at least one named proof. The missing names are listed.
- **Stale** · the receipt names an earlier revision than the work's current candidate.
- **Latest check failed** · the most recent validation in that environment failed.
- **Untested** · no validation verdict in that environment since the latest test run or base change.
- **No work linked** or **No proofs named** · the map does not supply what a pass needs. User features without flows show **No user flows defined** with how to add one. Operational checks never show it.

Scope: flows read existing explicit links and shared receipts from `/api/state`. Work stages, browser suite verdicts, imported V2 history and generic readiness checks such as `dashboard-http` and `e2e:served-head` never count. Observations appear only where the receipt shares them. Others read **Observation not shared**. Flows add no database, gate or test run. To exercise the page, start `mw serve` with `MW_FEATURE_MAP=$PWD/tests/product.json` and run `MW_URL=http://127.0.0.1:PORT node tests/flows.cjs`.

### Operational checks

Some entries are service or deployment checks, such as a health endpoint, rather than journeys people follow. Mark them with `"kind": "operational"`:

```json
{"name": "Health endpoint", "kind": "operational", "url": "/api/version", "workIDs": [12]}
```

`kind` is optional. Omit it for user features, so existing maps keep working unchanged. Any other value, including a different case or surrounding spaces, stops the dashboard from loading the map. Product → Features lists operational checks after the user features in a collapsed **Operational checks** section that opens with the keyboard and stays open across refreshes. Their cards keep the same `feature-N` IDs, routes, links, linked work, imported history and testing notes, and never show **No user flows defined**. A route or check name never counts as verification. Only linked work and Validator receipts do, as for any other feature. The Quality summary counts user features without flows and lists operational checks separately.

User features without flows stay in the main grid with **No user flows defined** and a note on how to add a flow.

`go test ./internal/dashboard -run TestProductKinds` covers mixed, existing and invalid maps. `tests/flows.cjs` checks the grouping, keyboard access and links at 320 and 1440 pixels wide.

## Test coverage from flows

`mw coverage` compares the tests each flow declares with the committed tree of the bound repository's `main`. It reads Git objects only. It never checks out, builds or runs repository code and never runs tests or commits. Without flags it prints JSON and changes nothing.

Opt a flow in by adding `tests` next to its `steps` and `expected` fields in the file selected by `MW_FEATURE_MAP`:

```json
{
  "name": "Download an invoice",
  "steps": ["Sign in as a customer", "Open Invoices", "Select Download on the latest invoice"],
  "expected": "A PDF of that customer's invoice downloads",
  "proofs": ["invoice-download"],
  "tests": [
    {"level": "unit", "path": "internal/invoice/pdf_test.go", "scenario": "Rendering an invoice returns a PDF for its owner"},
    {"level": "integration", "path": "internal/invoice/download_test.go", "scenario": "Another customer receives 404 for the invoice"},
    {"level": "e2e", "path": "e2e/invoice-download.spec.ts", "scenario": "Download saves the latest invoice PDF"}
  ]
}
```

`level` is `unit`, `integration` or `e2e`. `path` is a canonical repository-relative file path. `scenario` states the specific expected behavior. Each flow reports one status:

- **unplanned** · the flow declares no `tests`.
- **invalid** · a missing name, step, expected result or scenario, an unknown level or field, an unsafe or non-canonical path, a path inside `.git`, or a target or flow declared twice. Invalid flows never create work.
- **blocked** · a declared path is a directory, symlink or submodule on `main`. No work is created.
- **missing** · at least one declared file is absent and no goal exists yet.
- **planned** · a coverage goal exists. `work` lists its items with their stage and the latest Test Runner, Code Reviewer or Validator verdict.
- **files-present** · every declared file exists. This is not evidence: a file can be empty, skipped or failing.

Each test also reports `file` as `present`, `missing` or `not-regular`. Only ledger verdicts in `work` say whether anything passed. Missing Validator receipts for `proofs` are reported by Product → Features, not here, and never create test-writing work.

`mw coverage -apply` plans one ordinary work item per **missing** flow through the same Plan as `mw plan`. The brief lists the steps, expected result and each missing level, path and scenario, and asks for meaningful executable tests that use the project's existing fakes, with no real services, sends or spend and no weakened checks. The item inherits the project's required proofs and passes the normal Builder, Test Runner, Code Reviewer and Validator gates. There are no extra approvals. The goal key is the feature, flow and a hash of the declared tests. It names no revision or file state, so repeat scans, concurrent scans and unrelated commits on `main` reuse the existing goal. While dispatch is paused, `-apply` reports and creates nothing.

Run `-apply` only from a trusted operator job, never from a Builder or a public dashboard. A sample systemd timer:

```ini
# /etc/systemd/system/mw-coverage.service
[Service]
Type=oneshot
User=mainworks
EnvironmentFile=/etc/mainworks/coverage.env
ExecStart=/usr/local/bin/mw coverage -apply

# /etc/systemd/system/mw-coverage.timer
[Timer]
OnCalendar=hourly
Persistent=true

[Install]
WantedBy=timers.target
```

`coverage.env` sets `MW_PROJECT`, `MW_DATABASE_URL` and `MW_FEATURE_MAP` as for `mw loop`. Enable it with `systemctl enable --now mw-coverage.timer` and read results with `journalctl -u mw-coverage`.

Limitations:

- Renaming a feature or flow, or changing its declared tests, creates a new goal. Earlier work is not cancelled.
- A planned goal is never replanned. If delivered work leaves a file missing, the flow stays **planned** with the recorded verdicts. Change the declaration to request new work.
- Paths are compared byte for byte with the raw names on `main`, including names with quotes or non-ASCII characters. Unknown keys in `tests` make the flow invalid.
- An unreadable feature map, a missing `main` or a Git error stops the command before any work is planned.

Verification: `MW_REQUIRE_DATABASE_TESTS=1 go test ./cmd/mw -run Coverage` and `go test ./internal/gitops -run TreeModes`. The tests use real Git repositories and a temporary PostgreSQL cluster. They prove the dry run changes nothing, apply plans exactly one item with inherited gates, paused dispatch, repeat, concurrent and unrelated-change scans add nothing, present files never read as passing, files with quoted or non-ASCII names read as present, and invalid declarations or unreadable Git create no work.

## Group cases by feature and user flow

**Test cases** stays a flat list by default. When the project map names historical cases or declares flow tests, a **Group by** control appears beside the search: **Flat list**, **By feature** and **By user flow**. It is a labelled select, so keyboards and screen readers announce it like any other control.

Add `caseIDs` to a `featureMap` entry, to its flows, or to both. Each ID joins one imported case from the snapshot by exact case ID. Titles, categories, feature numbers and similar names never create a join. A case named in several journeys appears under each of them, so the grouped row count can exceed the unique total. Groups follow the same pager as the flat list — one page of unique matching cases at a time — and a status line states the unique case total and the grouped row count, so a shared case counted twice never hides the real total. Cases that no entry names stay in an **Unmapped** section at the end of each page.

```json
{
  "featureMap": [
    {
      "name": "Invoices",
      "url": "/invoices",
      "caseIDs": ["invoice-registry"],
      "flows": [
        {
          "name": "Download an invoice",
          "steps": ["Sign in as a customer", "Open Invoices", "Select Download on the latest invoice"],
          "expected": "A PDF of that customer's invoice downloads",
          "proofs": ["invoice-download"],
          "caseIDs": ["invoice-download-pdf", "invoice-owner-404"],
          "tests": [
            {"level": "unit", "path": "internal/invoice/pdf_test.go", "scenario": "Rendering an invoice returns a PDF for its owner"},
            {"level": "e2e", "path": "e2e/invoice-download.spec.ts", "scenario": "Download saves the latest invoice PDF"}
          ]
        }
      ]
    }
  ]
}
```

Each group heading links to the corresponding journey on **Product → Features**. Under a flow group, the declared `tests` from the map appear as **Declared tests (plan)** with their level, path and scenario. A journey whose declared tests are not shown by an on-page group renders as its own plan-only group, on every page and in both grouped modes, so plans stay visible beside imported cases, when the snapshot holds no cases at all and when the archive is unavailable. Plans stay distinct from results: an imported case shows its recorded snapshot verdict, a declared test is only a plan, and only a current validation in **Current checks** confirms anything today. Nothing infers a pass from a file, a title or a historical run.

Blank or padded case IDs, duplicate IDs within one entry or flow, and flow tests without a known `level`, a canonical repository-relative `path` of at most 512 characters or a non-empty `scenario` without a NUL character stop the dashboard from loading the map. Case IDs containing a double quote or a backslash are also rejected. Declared flow tests also appear under their feature group, with the flow name prefixed. Like the coverage planner, an explicit empty `tests` array is invalid.

## Bringing over V2 cases

Use a trusted restored V2 checkout with its original dependencies and a read-only DATABASE_URL for the restored database. Set `MW_PROJECT` to the destination V3 project file so the snapshot is bound to its bare repository path. From that checkout run the following with the actual repository and backup time.

```sh
node --import tsx /path/to/v3/scripts/export-cases.mjs OWNER/REPO 2026-12-13T22:19:36Z > cases.json
```

Review the exported titles and IDs for the dashboard audience. Set `repository` in the project feature map to the same OWNER/REPO. The dashboard withholds mismatched snapshots. Set `MW_CASE_ARCHIVE` to the absolute path of that file and restart the V3 dashboard. Repeat for each new snapshot. Omit the variable for projects without an archive.

When the checkout contains `src/architecture/extract.ts` and `MW_ARCHITECTURE_MAP` names the dashboard's generated map, the same export also refreshes Product → Architecture from the bound repository's main. Its status goes to stderr so cases.json stays unchanged. Without the extractor a one-line notice on stderr says the map was left unchanged. See [Generate the component map from main](operations.md#generate-the-component-map-from-main).

Open **Product → Quality**. Select **Test cases** to search the imported results. The page opens with E2E selected when repository cases are available. All cases includes registry and historical entries without definitions. Search names, IDs or categories. Failing uses the latest result. Flaky uses V2's own classification. Pass rates exclude skipped and withdrawn runs. The snapshot supplies historical summaries only. It never runs a case, approves a change or supplies V3 evidence.

With the server running and MW_CASE_ARCHIVE set to the exported snapshot, run `MW_URL=http://127.0.0.1:18977 node tests/archive.cjs EXPECTED_CASE_ID` using the actual server address and Playwright. This compares every exported result with the HTTP response and exercises the filters.

### What an imported case checked

Expand a repository E2E case to read what it checked. When the snapshot is bound to the project's bare repository, the dashboard reads `e2e/cases/<id>.json` with `git cat-file` at the full revision recorded for that case's latest run. It reads each definition once when the archive loads and serves the cached result. Git only reads history. No product code, hook or test runs. The archive file is never modified.

The expanded row shows the description as paragraphs, then the ordered actions with their kind, HTTP method and expected status where the definition records them. The row names the historical revision the definition came from. It never shows the current code for an old run, so a case may check something different today.

Only these fields are published: the description, and each step's name, kind, HTTP method and numeric HTTP status. Commands and their arguments, URLs and query parameters, payloads, headers, environment, secrets, raw observations and logs stay on the server, whatever their JSON type. Text renders as plain text. Any source block inside the archive file itself is discarded.

**Definition unavailable** appears beside the recorded statistics when the case has no full 40 or 64 character revision, the ID is not a plain file name, the file is missing or not a regular file at that revision, its `id` names a different case, the blob exceeds 128 KiB, or the JSON cannot be read. Registry and historical entries without an E2E target show no definition.

`tests/product.cjs` checks the rendering, escaping, privacy and unavailable state at 320 and 1440 pixels with a mocked response. `node tests/case-source.cjs` serves a fixture dashboard from a real temporary Git repository through `go test` and repeats the checks at 1440 and 390 pixels with keyboard expansion. It needs Go, git and Playwright. Set `CHROMIUM` to choose a browser binary.

### Pilot verification on December 14

A separate Chromium run against the local V3 server used the restored Mainworks export from December 13 at 22:19 UTC. The HTTP response matched 775 exported entries including 666 repository E2E cases. Searching for `account-availability-one-authority` displayed its recorded Passed verdict. The E2E filters returned five latest failures and 49 flaky cases. This checks historical reporting. It does not rerun those cases against V3. The disposable invoice gate uses a separate project without access to this archive.

For `--work`, record the source repository and digest together **at backup time**. In the trusted legacy server environment, use the installed CLI and a new private backup path. This example assumes a Docker server with the CLI in its working directory.

```bash
set -eo pipefail
umask 077
docker exec -i "$SOURCE_SERVER" node --input-type=module - bin/mainworks.mjs "$REMOTE_BACKUP" < scripts/backup-receipt.mjs > receipt.json
docker exec "$SOURCE_SERVER" cat "$REMOTE_BACKUP" > ledger.backup
gzip -dc ledger.backup | node internal/migrate/backup.mjs --history > source.json
export MW_SOURCE_IDENTITY="$PWD/source.json"
export MW_SOURCE_RECEIPT="$PWD/receipt.json"
```

Use cat instead of gzip for plain backups. Protect both files. Restore this exact backup in isolation before running the exporter above with --work. The receipt must be independent of the manifest. For preexisting backups use an original source record linking repository, digest and takenAt. Without that record omit work. The reader verifies the digest before writing the date and work fields. The exporter compares the receipt, manifest and restored fields. Architecture labels are ignored. This optional dashboard export is separate from V1 migration. Mainworks itself can add --include-seeded with --work to retain built-in cases after a rename recognized by that release’s isReleaseRepository function.

## Read a work item's evidence

Open **Factory → Work**, select the item and read **Validation results**. Candidate and live checks have separate verdicts. **View screenshot** opens the image shared for that exact attempt. A passing text check can have no screenshot. Expand **Activity** to see previous attempts, including why a change returned for rework.

For the read-only dashboard, set MW_ACTIVITY_FILE to an operator-reviewed JSON file outside the checkout. Use one file per installation. Key entries by event ID from private `mw state`. Copy the work ID, actor, action and revision exactly. Restart the dashboard after replacing the file. Example entries follow.

```json
{
  "32": {"work_id":7,"actor":"Code Reviewer","action":"failed","revision":"REVISION","summary":"A second customer could still download the invoice."},
  "46": {"work_id":7,"actor":"Validator","action":"passed","revision":"REVISION","screenshot":"/evidence/46.png"}
}
```

The example assumes a reverse proxy serves `/evidence/` from a directory of approved images on the same origin. The built-in dashboard does not host files at that path. When using a separate image server, supply its full HTTPS URL. Open the link from a dashboard browser and confirm it returns the expected image.

Live screenshots require a passed Live check and a matching revision in the served revision receipt, even without named proofs. Failed or interrupted Live checks can still carry explanations. An expected revision alone cannot identify the deployment shown in a screenshot.

Publish only reviewed images on a server accessible to the same audience. Use a unique URL for each run. Never use a feature preview or a later screenshot as proof of an earlier run. A missing summary falls back to the failed step and a pointer to the private log. The private operator can inspect the original command output with `mw state | jq '.events[] | select(.work_id == 7 and .action == "failed")'`. These display notes cannot change a verdict.

### Publish screenshots from the dashboard itself

Start `mw serve` with `MW_PUBLIC_SCREENSHOTS` set to a dedicated directory of reviewed images. Never point it at the QA archive. Name each PNG `EVENT-WORK-REVISION.png` with the event ID, work ID and full revision from private `mw state`. List the names of passed validations, including automated ones without an AI verdict:

```sh
mw state | jq -r '.events[] | select(.actor == "Validator" and .action == "passed" and .revision != "") | "\(.id)-\(.work_id)-\(.revision).png"'
```

Copy the reviewed image itself to that name, for example `cp shot.png "$MW_PUBLIC_SCREENSHOTS/46-7-REVISION.png"`. Do not use a symlink. The next refresh shows a thumbnail and **View screenshot** in Factory and Product → Quality. Select the thumbnail to open the full image. No restart is needed.

The dashboard serves a file at `/screenshots/NAME` only when it names a recorded Validator pass of that exact revision and is a regular PNG file stored directly in that directory. A live pass also needs the same served revision. Symlinks, files that do not start with the PNG signature and any other name return 404, and the directory is never listed. A screenshot from MW_ACTIVITY_FILE takes precedence for the same event.
