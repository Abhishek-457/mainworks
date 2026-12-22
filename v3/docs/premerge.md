# Local pre-merge checks for a Mainworks trial

`mw-gate` is an opt-in Test Runner command for a trusted, isolated copy of Mainworks. It runs the two kinds of local checks declared in the V2 `mainworks.json` at `dbfcab80840`. It has no authority to merge or deploy.

To see where these checks fit among unit, integration and end-to-end responsibilities, see [Planning tests and proof](testing.md#who-covers-what).

1. Build with `go build -o bin/mw-gate ./cmd/mw-gate`. Run `go test ./cmd/mw-gate` for local temporary Git fixture tests.
2. Use a **new** disposable pilot project. Set `TestRunner` to the absolute path of the binary. The working directory must be the root of the exact candidate checkout. Prepare Node, npm, project dependencies, browser binaries and test services in the trusted trial environment. A local wrapper may prepare the checkout before invoking the binary. Changing the configured command changes the project’s ledger identity.
3. The Coordinator supplies `MW_BASE` and `MW_REVISION`. The adapter checks ancestry, HEAD and tracked contents. It reads the command list from the base commit. A proposal cannot remove checks from its own trial by editing the list.
4. Review the named RUN, PASS and SKIP lines in the assignment report. The Code Reviewer receives this report through `MW_TEST_REPORT`. Reported file counts indicate selected inputs. The first twelve paths are shown. The report does not count individual test assertions.

## How selection works

- `browser-tests/` runs `npm run test:browser` when a changed path matches a declared exact file or directory prefix. A move counts both its old and new path. A `check:browser-tests/` entry in `MW_PROOFS` forces this check even outside those paths. Unknown named checks stop the trial.
- `test` runs the declared selector with changed paths as arguments and `MAINWORKS_SELECTION_BASE` set to the base commit. Its first line must start with `affected: ` or `full: `. Every listed test must match the configured pattern and exist in the committed candidate. Repeated or invalid paths stop the run. A full or empty selection runs every matching committed file. This is deliberately more expensive for documentation-only changes where V2 may select zero files.
- The adapter runs applicable commands in order. A check exiting 1 returns a defect. Unsupported configuration, absence of applicable checks, selector errors and other command failures return 75 for retry. The enclosing Coordinator limits runtime. The local commands share one disposable checkout.

For large selections, set `MAINWORKS_GATE_FAIL_FAST=1` in the isolated test environment. When a file fails or times out, the bounded Node runner lets active files finish and reports how many files never started. The run fails. The next attempt must pass the entire selection. By default the runner continues through all files.

## Required suites for a journey

A test planner can select only the suite a patch edits. It can then leave out sibling suites that the same user journey needs. The operator closes that gap with `TestFlows` in the project file. Each flow names the suite IDs its journey requires. `Paths` lists optional repository file or directory prefixes. A flow without `Paths` applies to every candidate.

```json
{
  "TestFlows": {
    "checkout": {"Suites": ["unit", "checkout", "journey"], "Paths": ["web/checkout/", "src/server/routes.ts"]}
  }
}
```

`TestFlows` is part of the project policy, so change it only after current work finishes. Some runs receive none of the variables below and keep their existing behavior: projects without `TestFlows`, and candidates that touch no flow path.

### Adapter contract

When a flow applies, the Coordinator starts the Test Runner command with three extra variables:

- `MW_REQUIRED_SUITES` is a sorted JSON array of the distinct suite IDs of every applicable flow.
- `MW_REQUIRED_FLOWS` is a JSON object from each applicable flow name to its sorted suite IDs.
- `MW_SUITE_RESULTS` is the path of a file that does not exist yet, outside the checkout.

These values are data. Parse them as JSON and never pass them to a shell or `eval`. Suite IDs contain only letters, digits and `_./:@+-`, up to 128 characters. After the run, write one regular JSON file of at most 64 KiB to `MW_SUITE_RESULTS`:

```json
{"revision": "<MW_REVISION>", "suites": [{"id": "unit", "status": "passed", "cases": 12}, {"id": "journey", "status": "skipped", "cases": 0}]}
```

`status` is `passed` or `skipped`. `cases` is the number of test cases the suite executed, or the unit your adapter documents. A passed suite needs at least 1. Mainworks never reads test output prose to decide coverage.

### Verdicts

- Exit 1 is still the only Builder defect. The item returns to rework as before.
- If the command exits 0 and every required suite of a flow passed with at least one case, the private log records `Flow checkout tested · candidate <revision> · expected [...] · executed [...]`.
- Some results after exit 0 are a Test Runner configuration fault, not a Builder defect: a missing or malformed results file, results for another revision, a repeated or invalid ID, a status other than `passed` or `skipped`, or a required suite that was omitted, skipped or ran zero cases. The item is retried and never reaches review. The private log reports each such flow as `Flow checkout NOT tested`. It gives the candidate revision and the expected, executed, omitted, skipped and zero-case suite IDs. Fix the planner or wrapper, not the candidate.
- Other exits retry as before.

Flows cover only the Test Runner stage. These checks are unchanged: the Code Reviewer, `Validate`, required proofs, the scenario producer, visual and interactive QA, and the live check. A tested flow never stands in for a candidate or live proof. Rehearsal and migration source checks run without these variables.

`mw-gate` implements the contract. Each required suite ID must name a `preMerge` check declared on the base. The adapter runs those checks whatever paths changed, and returns 75 for an undeclared ID. Its results list every check it ran. For a check with `selection`, `cases` is the number of selected test files. For a plain command it is 1. Neither is a count of assertions. `scripts/mw-gate-isolated` and `mw-test` forward only their fixed variables. A flow configured behind either one stops as a configuration fault until the wrapper forwards the variables and the results file.

To run the regressions:

```sh
go test ./internal/runner -run 'TestRequiredSuites|TestTestFlowPolicy'
go test ./cmd/mw-gate -run TestRequiredSuites
```

The runner test commits three suites of one journey and edits one. A planner that runs only the edited suite is reported as a configuration fault that names the omitted and skipped siblings. A planner that runs every required suite passes.

## Reusing Test Runner suites in validation

### Why

Over the prior 24 hours, 22 exact work and candidate pairs had both the Test Runner and the Validator timed. The QA wrapper suite ran in both stages in 22 of 22 pairs and the Performance suite in 21 of 22. The Validator median was 108.5 s overall against 20 s for its core checks. Most validation time repeated deterministic suites that had already passed on the same candidate and base.

### What Mainworks measures

With `TestFlows`, an applicable Test Runner run records each required suite it executed: the suite ID, the case count, the seconds the adapter reported in the optional `seconds` field of `MW_SUITE_RESULTS`, a suite digest and the runner identity. It also records the wall time of the whole command. The record is the `suites` field of the Test Runner result, and the private log shows `Suite <id> executed by the Test Runner` and `Test Runner command <seconds>s`.

The suite digest is a SHA-256 of the suite ID, the configured `TestRunner` command and the Git tree of the candidate, so any change to the candidate changes it.

Compare the `Validator command` time with the reused and executed suite lines of the same candidate to separate deterministic suite execution from the Validator's unique pre-merge checks.

### Opt in per project

Reuse is off unless the project file lists suite IDs in `ReuseSuites`. Each ID must be declared by a `TestFlows` entry, so the Test Runner always executes it first.

```json
{
  "TestFlows": {"release": {"Suites": ["unit", "qa-wrapper", "performance"]}},
  "ReuseSuites": ["qa-wrapper", "performance"]
}
```

`ReuseSuites` is part of the project policy, so change it only after current work finishes. Projects without the field keep their policy key and their behavior.

### When a suite is reused

When a validation is claimed, the ledger loads the latest Test Runner result of the same work item whose candidate and base equal the assignment's, and keeps it only when that latest run passed. The Coordinator writes that record itself, only after the Test Runner exited 0 and every required flow was tested. Builder results, Validator results and files from other stages are never read as proof. A listed suite is reused only when all of these hold:

- the record names its Test Runner event and describes the same candidate and base,
- it lists the suite exactly once with at least one case,
- the suite digest recomputed from the configured `TestRunner` command and the candidate tree matches,
- `MW_RUNNER_IDENTITY` is set and non-blank on this host, and the runner identity recorded by the Test Runner matches it.

Anything else runs the suite afresh: no Test Runner result, a failed run, a changed revision or base, another runner or environment, an unpinned or blank identity on either side, a missing, repeated or empty entry, or a changed digest. The hostname is never used as identity. A gate the trusted base policy routes to the nested-worker host (exit 79) executes its suites in another runner and environment; its record carries no runner identity, so it is never reused. The private log names the reason as `Suite <id> runs afresh in validation · candidate <revision> · <reason>`. A reuse appears as `Suite <id> reused from Test Runner event <event>` and in the `reused` list of the Validator result, apart from the suites the Validator executed.

### Validator contract

When `ReuseSuites` is set, the `Validate` command receives two more variables:

- `MW_REUSED_SUITES` is a JSON array of the suite IDs proven for this candidate, `[]` when none qualified. Parse it as data. Skip only those suites and run every other check as before.
- `MW_SUITE_RESULTS` is a path outside the checkout. Optionally write the Test Runner receipt format there for the suites the Validator executed. It is used only for attribution and never decides the verdict.

A Validator that ignores both variables runs every suite, which is always safe. `scripts/mw-gate-isolated`, `scripts/mw-gate-nested` and `mw-test` forward `MW_REUSED_SUITES` as data into their sandboxes, so a stage behind a standard V3 trusted wrapper receives it. A custom wrapper must forward the variable itself; until then its Validator runs every suite.

### What reuse never replaces

Reuse covers only the listed deterministic suites. The Code Reviewer still reviews every candidate. Distinct validation checks, required proofs and the scenario producer, visual and interactive browser QA, the deploy and live checks, and release checks run as before. Leave a suite out of `ReuseSuites` when the project runs it twice on purpose, for example a flake check or a check against a fresh preview.

### Install guidance for every project

1. Make the Test Runner adapter write `MW_SUITE_RESULTS` for every `TestFlows` suite as described above. Add `seconds` per suite to measure it.
2. Set `MW_RUNNER_IDENTITY` in the Coordinator environment of each host to a stable label for the runner image and toolchain, for example the pinned image digest. Hosts that share a label can reuse each other's results. Change the label whenever that environment changes. Without it no suite is ever reused, even on the same host.
3. Teach the Validator to skip the IDs in `MW_REUSED_SUITES` and to write `MW_SUITE_RESULTS` for what it ran. With the standard V3 trusted wrappers (`mw-test`, `scripts/mw-gate-isolated`, `scripts/mw-gate-nested`) nothing else is needed; they forward the variable as data. A custom wrapper must forward `MW_REUSED_SUITES` itself, exactly like `MW_BASE` and `MW_REVISION`, or its Validator keeps running every suite.
4. When no work is unfinished, add `ReuseSuites` to the project file and restart the Coordinator.
5. Compare the `Validator command` times in the private log before and after.

Rollback: remove `ReuseSuites` once current work finishes. The Validator then runs every suite again.

### Running independent suites concurrently

Inside one Test Runner or Validator run, an adapter may start suites that share no files, ports, databases or browser profiles at the same time. Keep the checkout read-only, give each suite its own scratch directory and port, and stay within the per-host slots of `MW_TEST_SLOTS`. Suites that share state run in order. Mainworks reads only the receipt, so order and concurrency inside the adapter never change a verdict. Go adapters can reuse `runner.RunIndependentSuites`, which groups suites by their shared-state key, gives every suite without a key its own group, runs distinct groups concurrently up to a slot limit and stops a group at its first failure. The `TestSuiteReuse` fixture adapter runs its suites concurrently the same way in shell.

### Regression tests

```sh
MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/runner -run 'TestSuiteReuse|TestReuseSuitesPolicy|TestReuseRunnerIdentity|TestBrowserSuiteReuse|TestSuiteConcurrency|TestReuseNestedRoutingIdentity|TestSuiteProofLedgerReuse'
MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/ledger -run TestSuiteProof
go test ./cmd/mw-test -run TestReusedSuites
```

The runner test uses a real Git fixture. It records a passing Test Runner run, validates the same candidate without and with proof and logs both times, and fails unless reuse is faster. It also covers a deliberate suite regression, a changed revision, another runner identity, an unpinned identity during validation, during verification, and on both sides of the same host with an external runtime that broke after verification, and tampered, repeated, empty or Builder-attributed proof, all of which run afresh. With Chromium installed, `TestBrowserSuiteReuse` runs the journey suite in a real headless browser, offline, and fails unless reuse shortens the measured validation wall time. `TestSuiteConcurrency` checks that independent suites overlap, that suites without a state key each get their own group, that suites that share state stay serialized and that a failure stops its group. `TestReuseNestedRoutingIdentity` checks that suites a gate routed to the nested-worker host record no runner identity and are never reused. The ledger test uses a disposable PostgreSQL database, from `MW_TEST_DATABASE_URL` or a local installation, and checks that only the work item's own latest Test Runner result counts, that a later failed run invalidates an earlier pass, and that Builder output is never proof. `TestSuiteProofLedgerReuse` drives the same ledger claim query from the runner package against real PostgreSQL and a real Git candidate: a forged Builder record is ignored, the validation claim loads the exact Test Runner event, the Validator reuses it and logs the time before and after, and after a deliberate failed Test Runner run on the same candidate the earlier proof is never reused. `MW_REQUIRE_DATABASE_TESTS=1` makes a missing database fail instead of skipping.

Both stage command times are measured and logged before any opt-in: `Test Runner command <seconds>s` appears whenever `TestFlows` applies and `Validator command <seconds>s` for every successful validation, even when `ReuseSuites` is not configured, so the pre-reuse baseline exists.

## Evidence and limits

An isolated trial copied the real V2 policy and `scripts/ci-tests.mjs` from the pinned commit. Changing a fixture under `web/` invoked the browser command and selected the importing test out of two files. A second change caused the fixture browser command to fail and the adapter returned 1. The fixture used small replacement test commands. The full Mainworks browser suite and release process remain unproven.

Use this with trusted code only. The selector, npm scripts, tests and dependencies run from the candidate with the Test Runner’s privileges. The adapter checks process results. It cannot prove that a modified script exercised the intended behavior. Production still needs independently protected runners, checks for policy changes, evidence for each required scenario, and the separate 15 core E2E cases. This adapter does not implement remote execution, service provisioning, duration-based sharding, workflow-only checks or release gates. Keep the existing production writer and checks in place.

## Optional Linux isolation

Use this profile on an unprivileged Linux test host with Bubblewrap at `/usr/bin/bwrap`, user namespaces enabled, and the tools installed under `/usr`. It was exercised with Bubblewrap 0.13.1. Keep the wrapper and gate binary in an operator-controlled directory outside the candidate checkout.

1. Run `MW_TEST_BWRAP=1 go test -count=1 ./cmd/mw-gate`. The opt-in test requires Python 3 and Git. Without the environment flag, the namespace test is skipped.
2. Build the binary as above. Set the new pilot project's `TestRunner` command to `/absolute/path/scripts/mw-gate-isolated /absolute/path/bin/mw-gate`. Use absolute paths to trusted files. The listener and Coordinator need no filesystem grants inside the sandbox.
3. Prepare a clean, standalone disposable checkout with dependencies already present. Check every file under it, including Git metadata and ignored files, for private data, shared mounts and sockets. Use a trusted dependency preparation process. A dependency installer started before this wrapper runs outside its protection.
4. Run the pilot. The wrapper has no fallback to running on the host. It preserves a check failure as exit 1 and reports a setup failure as exit 75 for retry. Examine the assignment log before retrying.

The wrapper takes the same `MW_TEST_SLOTS` as `mw-test`: empty or unset means two slots shared with `mw-test`, an explicit 1 keeps the single shared `mw-test.lock`, and an integer from 2 to 16 admits the wrapper on the first free numbered slot. A value outside 1 to 16 returns 75 for retry, and every slot busy returns the host-busy wire code 76, both before Bubblewrap starts.

The wrapper exposes the checkout at `/work` and the gate binary read-only. It mounts system executables, libraries and shared data read-only, creates a private process tree, minimal devices, and a fresh home under a 512 MiB temporary filesystem. It passes only the two revision IDs and proof names from the Coordinator, along with a fixed runtime environment. The network namespace has its own loopback interface. Tests can start and contact a service inside the same sandbox.

The test opened a listener on the host and confirmed that only a separate listener inside the namespace was reachable from the check. It checked that a synthetic private file was absent both directly and through a checkout symlink, host variables were absent, and writes to the checkout were denied. The isolated V2 selector trial also passed and the fixture defect still returned 1.

This profile covers the local Test Runner only. It does not isolate Builders or Validators, establish the trustworthiness of project scripts, protect data placed in the checkout, or cap total memory, CPU or process count. It uses the host kernel and system packages. Tools that require writable sources, host services, external networking or nested user namespaces need a different reviewed environment. The full Mainworks browser and release suites have not been qualified inside this profile.

## Dedicated nested-worker host profile

Some worker fixtures start their own Bubblewrap sandbox (the shard and trial hosts). The default profile above uses `--disable-userns`, so a nested worker inside it fails and the trial returns a fixture timeout to the Builder. That detection is unchanged. When a project genuinely needs nested workers, use this second profile on a separate, operator-owned offline test host that is reserved for it. Nothing in the candidate or a proposal can choose it: only an operator sets the wrapper as the project's `TestRunner` command.

Deployment for any project:

1. Reserve a dedicated isolated test host: an unprivileged Linux account, Bubblewrap at `/usr/bin/bwrap` with nested user namespaces enabled, Git, Node at `/usr/bin/node`, and `flock` under `/usr`, and a writable `/run/user/<uid>` (create it with `mkdir -p /run/user/<uid>` if the host has no login session). Keep the wrapper and the gate binary in an operator-controlled directory outside any candidate checkout.
2. Build the gate as above. Set the project's `TestRunner` to `/absolute/path/v3/scripts/mw-gate-nested /absolute/path/bin/mw-gate`, run from the root of the standalone candidate checkout. The wrapper reads no candidate-controlled variable (only `MW_BASE`, `MW_REVISION` and `MW_PROOFS` reach the sandbox).
3. The wrapper keeps every protection of the default profile: the shared heavy-test slot pool at the same hard-coded `/run/user/<uid>/mw-test.lock` (slot one) used by `mw-gate-isolated` and `mw-test` — it takes the same `MW_TEST_SLOTS`, so a busy first slot moves it to the next free numbered lock, every configured slot busy is the host-busy code 76, and an invalid count is a 75 configuration fault — plus the I/O admission check, read-only system mounts and checkout, private process, mount, home, network and loopback namespaces, minimal devices, and no credentials, host sockets, external networking or host fallback. Only `--disable-userns` is dropped, and the scratch tmpfs is larger for nested fixtures. The outer root pre-creates the empty `/mnt` and `/run` directories before `--remount-ro /` (never a host `/run` mount) and gives `/var/tmp` its own tmpfs with `TMPDIR=/var/tmp` inside, so fixtures needing a temporary directory outside `/tmp` survive a worker's inner bind onto `/tmp`. `/etc/passwd` and `/etc/group` are bound read-only so tools such as `ssh-keygen` resolve the unprivileged account.
4. Everything the project's declared test command needs to write is bound from one operator-owned scratch directory under `/run/user/<uid>`, created fresh per run and deleted afterwards; the checkout is never written. The project's own test runner (`node --import tsx tests/helpers/run-tests.ts`) creates `.mainworks/test-data` and builds the dashboard into `dist/`, so the wrapper binds writable scratch over `/work/.mainworks` and `/work/dist`. The checkout itself is composed onto a fresh tmpfs at `/work`: each top-level checkout entry is bound read-only — and a top-level symlink is never followed as a bind source (that would expose the host target); the link itself is recreated inside the boundary with `--symlink`, so its target resolves only inside the boundary where host private files do not exist. A git-fresh checkout therefore needs no host-side preparation and no mountpoint is ever created inside it. When the dependency tree ships the embedded Postgres manifests (`node_modules/@embedded-postgres/*/native/pg-symlinks.json`), the wrapper binds a scratch overlay over that package path and hydrates the relative library symlinks inside the boundary with the boundary's own Node, copying from a read-only bind of the tree — never host Python, never a checkout write. These are prerequisites of this profile for any project whose declared test command needs them; a project whose runner needs other writable locations needs them bound the same way, in the same scratch, before this profile is used.
5. Before any check runs, the wrapper probes inside the exact boundary it will run the gate in: the boundary must provide the `/mnt` and `/run` mount points, a writable `/var/tmp` tmpfs, the account database entry for the uid, writable `.mainworks` and `dist`, node, the offline interface set (loopback only, no external interface or default route), and — when the dependency tree ships the manifests — hydration of the embedded Postgres overlay in the scratch; then a real nested Bubblewrap layer performs actual mount operations onto `/mnt` and `/run` (`--tmpfs` on each), writes a private tmpfs, and reports its user-namespace id, which the boundary compares against its own — not two outer ids. The inner layer binds `/usr/lib`, `/lib` and `/lib64` exactly like the outer boundary, so `/bin/sh` finds its dynamic loader and a genuine refusal is distinguishable from a loader failure. The probe's exit code is captured directly from the command substitution (`if/then` would lose the status), and exit codes pass through unmapped: 2 or 3 from the real inner layer means its namespace creation was refused, 4 unwritable private tmpfs, 5 failed mount point or account database requirement, 6 hydration or tool failure, 7 offline network requirement not met, anything else a Bubblewrap setup failure. A missing requirement — no Bubblewrap, `flock` or node, a refused inner user namespace (a real inner layer that exits 2 or 3, or one that reports the boundary's own namespace), an unwritable private tmpfs, a failed mount point, account database or offline network requirement, a failed hydration, a busy slot, high I/O pressure or a missing host prerequisite — exits 75 with a named reason for retry. A genuine Bubblewrap setup failure (the real layer exiting 1 or any other code) surfaces as `Bubblewrap setup failed`; the named `inner user namespace refused` reason is reachable from a real inner bwrap that exits 2 or 3, not only from a stub. A real check defect still exits 1. Nothing falls back to running on the host.

Run the boundary regression on that host:

```sh
mkdir -p /run/user/<uid>
MW_TEST_BWRAP_NESTED=1 go test -mod=readonly -count=1 ./cmd/mw-gate -run TestNestedWorkerGate
```

The trial uses disposable sources and dependencies and covers: the end-to-end nested probe inside the real boundary (second user namespace compared against the boundary's own, real mount operations on `/mnt` and `/run`, writable private tmpfs and account databases, the suite's writable `.mainworks` and `dist`, hydration into the scratch overlay, the offline interface set, and a top-level checkout symlink that leaks nothing), preflight refusals proving the gate never launches (each refusal runs a patched wrapper and asserts exit 75 with the named reason and the gate's pass output absent; the outer-stub case covers a real exit-1 setup failure, and the rc2–rc7 cases patch only the inner probe's bwrap inside the real boundary), both failure mappings (a real defect to 1, a retryable fault such as a HEAD mismatch or a busy slot to 75), the protected environment including the shared slot, cleanup of the disposable checkout (`git status --porcelain` clean in the trial's own Git repository), and cancellation verified by scanning `/proc` for a marker unique to the running child (a marker embedded in the worker's own `sh -c` command line, absent from every wrapper, bwrap and sleeper argv — matched directly against `/proc/*/cmdline`; the test waits for that marker before cancelling, so it cannot pass before the worker is actually running, and asserts it is gone afterwards).

Real project fixtures that need nested workers are qualified on the dedicated host with the same profile by an explicit second opt-in:

```sh
MW_TEST_BWRAP_NESTED_REAL=1 MW_BASE=<base> MW_REVISION=<revision> \
  go test -mod=readonly -count=1 ./cmd/mw-gate -run TestNestedWorkerRealFixtures
```

The outcome handling of that qualification has focused coverage that needs no Bubblewrap, fixtures or special host permissions. Plain `/bin/sh` commands stand in for the wrapper: a successful run returns a nil error with no exit code to read, so only a non-nil error fails it; a nonzero exit fails with the wrapper output; and every report check (`preMerge passed=1`, the `RUN` line, each present fixture, the checkout runner) still applies:

```sh
go test -count=1 ./cmd/mw-gate -run TestRealFixtureRunOutcome
```

The test runs from `v3/cmd/mw-gate`, resolves the checkout root three levels up, and invokes `<root>/v3/scripts/mw-gate-nested` with the checkout root as its working directory, as the wrapper requires. It checks the prerequisites by name — git metadata in the checkout, `tests/helpers/run-tests.ts`, the fixture files, nested Bubblewrap — and skips honestly, listing what is missing and what is present, instead of stubbing anything. Selection is not left to changed-path matching: the disposable base commit must declare exactly one plain preMerge check whose command is the checkout's own runner invoked with exactly the fixture files present in the checkout (for example `tests/borrowed-session-yield-keeps-attempt.test.ts`, `tests/breakage-catch-rate.test.ts`, `tests/merge-trials-run-whole-on-build-machines.test.ts`, `tests/remote-session-login.test.ts`, `tests/warm-image-ancestry.test.ts`), and the test forces that check through `MW_PROOFS` (`check:<name>`). A policy that names a different set is reported as a host preparation gap. After the trial the report must show `RUN` for that check listing every present fixture and `preMerge passed=1`, so full selected-suite execution of exactly those files is proven. Suites on shared infrastructure they require (database, browser) run under the same profile on that host and need their own documented prerequisites there. This diagnostic is not release proof. `tests/login-home-temporary-copies.test.ts` belongs to a different change and is qualified with the other files when present in the checkout. Suites that need infrastructure the dedicated host does not provide (a pinned Python with sympy for the hard-math benchmarks, Docker, an offline package mirror, database history fixtures) are reported as unavailable for that host, never stubbed.

Rollback: set the project's `TestRunner` back to `scripts/mw-gate-isolated` (or the plain gate command) and move the work back. No ledger identity changes unless the configured command changes, and no other project, wrapper, default profile or production policy is touched. This profile covers the local Test Runner only and gives no authority to Builders, Validators or release.

### Automatic dispatch to the nested-worker host

Provisioning the wrapper by hand for every change does not scale across projects, and a suite that starts nested workers in the default profile fails only after the sandbox refused the namespace (a fixture timeout the Builder cannot act on). The Coordinator therefore routes automatically, and every project — fresh or upgraded — gets the same behavior with no policy-key change:

1. Provisioning: set `TestRunnerNested` in the project file to the operator's wrapper command, for example `/absolute/path/v3/scripts/mw-gate-nested /absolute/path/bin/mw-gate`. It must be a canonical absolute path outside the candidate repository; anything else is refused at load. Like `LeadQA`, it is not part of the policy key: fresh and upgraded projects can provision it while items are in flight. The mw loop loads the project once, so restart the mw processes for the setting to take effect — until then a requesting gate keeps waiting, it never falls back to the incapable host. Rollback is clearing the setting (plus a restart).
2. The trusted request: the base policy on `MW_BASE` declares, in `mainworks.json`, which checks and suites need the capable host, beside `preMerge`:

   ```json
   {"delivery":{"mergeGate":{
     "preMerge":[…],
     "nestedWorker":{"suites":["^tests/remote-session-login\\.test\\.ts$"],"checks":[]}
   }}}
   ```

   At the start of a run, after reading that policy and resolving the selector's whole answer — including the full-suite fallback — `mw-gate` compares the actual resolved plan against it. If any named check runs, or any actually selected suite matches a named pattern, the gate exits 79 with a message naming the suite, before any check ran. Exit 79 is never a defect and never a retry. Candidate content can never trigger the request (a comment naming Bubblewrap, a string literal importing a helper, a new suite, or an oversized file changes nothing: only the base policy decides) and can never suppress it; naming a check that the base does not declare is a setup fault, not a routing request. Nothing a proposal or a marker writes can grant any other capability.
3. The route: on 79, the Coordinator reruns the whole selected gate — same candidate revision, same environment, never split, including mixed adaptive batches, which route as one combined candidate — through `TestRunnerNested` on the explicitly provisioned capable host, once. The wrapper answers the request itself with `MW_GATE_NESTED`, which only it sets; a routed host asking again is an infrastructure fault, not a wait. Both wrappers pass 79 through unmapped, so a defect stays exit 1 and a retry stays 75.
4. The wait: with no capable host provisioned, the check holds on the slot path — requeued every minute, `Retries` unchanged, no candidate loss and no Builder retry consumed — with a detail that names the suite and the setup (`Set TestRunnerNested to the operator's scripts/mw-gate-nested command and restart the mw loop`). The same routing applies to the migration/rehearsal source-check loop's Test Runner entry, and there the loop maps the capable host's own exits itself: a real assertion failure (exit 1) still fails the check exactly as it would anywhere else, and a slot request (exit 76) still holds. Candidate content selects the suites; only operator configuration answers them.
5. Ordinary checks — and every other stage — keep the default `TestRunner` and its default `--disable-userns` isolation unchanged, and a real assertion failure on the capable host still fails the check exactly as it would anywhere else.
6. Placement: the nested run happens on the machine whose loop claimed the assignment. That machine must be nested-capable (Bubblewrap without `--disable-userns` and the wrapper's preflight capabilities), or the test stage must be pinned to a host that is — for example with the project's `Machines` setting. A loop on an incapable machine leaves the wrapper probe at exit 75 and the item retries; routing never widens any other stage's profile.
