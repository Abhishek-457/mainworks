# Rehearse an engine release and rollback

The optional `mw-release` command installs a Mainworks V3 **executable** on one trusted Linux host. It atomically switches a symlink and checks the activated revision. A running service keeps its existing executable until restarted. This adapter alone does not transfer an active writer, restart a service, reverse a database migration or prove that an older binary can safely read new data.

## Parallel work is the default on fresh and upgraded installations

Every installation qualifies for the same release behavior. A fresh install and an upgrade both start `mw loop` with ten workers (or one per test lane above ten) and the project's test lanes — two unless the project file names `TestLanes` — without any flag or new setting. Five previously queued jobs reach verified Live with tests overlapping. The `TestLanes` default resolves after policy hashing, so a project file that omits it keeps its exact existing binding on upgrade and never skips queued work. Explicit serial overrides (`mw loop -workers 1`, `TestLanes: 1`), host pressure skips, `MW_TEST_SLOTS` and `Machines` limits and independent Code Reviewer checks still apply unchanged. The shipped `mw-test` and `mw-gate-isolated` wrappers hold two shared host slots per host. [benchmarks/parallel_upgrade.py](../benchmarks/parallel_upgrade.py) proves this end to end with a disposable PostgreSQL cluster, real Git and two real `mw` binaries: the upgrade and fresh-install scenarios must show five live with test peak two, the serial-override scenario runs `mw loop -workers 1` and must show peak one, and the constrained-host scenario limits the host to one `Machines` slot and must show peak one. See [dispatch and recovery](operations.md) for the dispatch rule every process follows.

## Run the isolated trial

Run from the directory containing the engine’s `go.mod` (`v3/` in the combined repository or the root of a standalone checkout). Use Go 1.25+, Git, tar, Python 3 and a populated Go module cache. The trial builds offline. It exports the committed module at `HEAD` into a temporary repository, creates three disposable commits and tests a temporary installation. It never connects to a database or updates the original checkout.

```sh
MW_RELEASE_TRIAL=1 go test -count=1 -v -run '^TestEngineTrial$' ./cmd/mw-release
```

Expect `PASS` after these checks. Some commands inside the trial deliberately return errors.

1. Build the real `cmd/mw`, install the first revision, reject a missing named proof and verify the active binary with `version --json`.
2. Kill the disposable release process immediately after switching to the next version. Recover the recorded intent, repeat the interrupted handoff and verify the new version.
3. Reject a stale rollback and an invalid restore binary. Restore the first version, then reject a late retry of the withdrawn version.
4. Fail a third version's post-switch probe. Observe the first version restored automatically. Change the symlink outside the adapter and confirm an incorrect Live probe cannot pass.

The default `go test ./cmd/mw-release` uses a small local module with the same version command. The full trial exercises the engine from the current Git commit.

## Prove the service restart and data continuity

Run this separate Linux trial with `MW_TEST_DATABASE_URL` set to a **disposable** PostgreSQL URL on loopback. Its role needs permission to create and drop an isolated schema. Use a checkout with the running-version endpoint and a populated module cache. The test does not use the production project, ports, services or credentials.

```sh
MW_RELEASE_TRIAL=service go test -race -count=1 -v -run '^TestServiceTrial$' ./cmd/mw-release
```

The trial starts a temporary supervisor for one read-only `mw serve` on an ephemeral loopback port. After each symlink switch it stops its own previous child, waits for exit and launches the selected version. The independent [HTTP probe](../demo/rollout-service.py) requests uncached `/api/version`, reads the expected work through `/api/state` and rechecks the served revision. It writes the **HTTP response revision** into the receipt. Both HTTP checks must return 200. A running copy of the prior version cannot satisfy the next probe.

| Trial step | Serving process | Required observation |
|---|---|---|
| Install A | A | The CLI created one item in the disposable project. |
| Interrupt activation, recover and verify B | B | The second CLI adds another item. Both are readable. |
| Explicit rollback | A | The original version reads both items, including the write by B. |
| Reject C after it starts serving | C, then A | C serves both items before the simulated health failure. Automatic restoration restarts A, which must still serve both items. |

Expect five process starts with distinct PIDs followed by `PASS`. The test shuts down the final service and drops its temporary schema. The three builds are from distinct commits with identical application source and schema. This proves the trial supervisor and rollback path for schema-compatible versions. It does not exercise a production process manager, writer handoff or reversal of schema changes.

## Wire a disposable project

On a failed first activation the adapter removes the current link and runs the probe with `MW_DEACTIVATE=1`. The binary-only sample checks that the link disappeared. For a service, stop the supervised process and confirm the endpoint is offline. Any failure here keeps recovery pending. An automatic recovery allows another attempt at the same deployment. A deliberate rollback still fences the withdrawn revision.

Keep the adapter, probe and installation outside the candidate checkout. Build the adapter from a trusted release. The following paths are examples under a new private directory.

```sh
trial=$(mktemp -d)
mkdir -m 700 "$trial/engine"
go build -o "$trial/mw-release" ./cmd/mw-release
install -m 700 demo/rollout.sh "$trial/probe"
printf '%s\n' "$trial"
```

In the pilot's trusted Deploy command, replace `/absolute/trial` with the printed directory. Build in the detached checkout, with the output outside it. Supply the absolute Go tool path and configure the offline toolchain and cache in the trusted wrapper. The runner supplies a fresh HOME and a short PATH.

```sh
d=/absolute/trial
GOPROXY=off /absolute/path/to/go build -buildvcs=true -o "$HOME/mw" ./cmd/mw
"$d/mw-release" deploy -binary "$HOME/mw" -root "$d/engine" -probe "$d/probe"
```

Use a separate Live command.

```sh
d=/absolute/trial
"$d/mw-release" live -root "$d/engine" -probe "$d/probe"
```

The sample probe executes the installed binary and reads its embedded version. A real service needs trusted activation and probe logic that restarts the intended process idempotently, exercises the serving interface, and writes its actual full commit ID to the fresh file at `MW_OBSERVED_REVISION`. The executable path is `MW_ACTIVE_BINARY`. Probe diagnostics go to the private job log. Only Live probes receive the named proof inputs and output path from [operations](operations.md). The sample probe provides no named proofs. Set the project deadline above build time plus two probe deadlines. The default deadline is 30 seconds per probe, adjustable with `-timeout`.

## Recover a switch

Pause new assignments and let active writers finish. Read the private `engine/journal.json` and inspect `readlink "$trial/engine/current"`. Use the trusted deployment probe for recovery and rollback. First confirm the target version remains compatible with persistent state.

```sh
"$trial/mw-release" recover -root "$trial/engine" -probe "$trial/probe"
"$trial/mw-release" rollback -root "$trial/engine" -probe "$trial/probe" \
  -from "$ACTIVE_FULL_SHA" -to "$PREVIOUS_FULL_SHA"
```

Use **recover** only for a pending switch. It resumes before or after the rename and refuses an unrelated active link. Use **rollback** only for an exact active and previous pair. A failed deploy probe automatically restores and probes the last copy that passed Live. With no such baseline the failed activation is removed. A failed restoration leaves recovery pending. Failure of a later independent Live check remains visible for investigation and an explicit rollback decision.

The installation lock serializes local operations. The journal records the highest attempted revision before activation. A rollback leaves that fence intact, so the next deployment must descend from the withdrawn version. The command checks the Go build stamp and installed binary digest. These checks assume a trusted build and private directory. They cannot authenticate a compromised build host.

Rollback changes neither Git main nor release tags nor historical ledger events. Preserve the journal with the binaries, reconcile the active version against the ledger and ship corrections forward. Verify the restored service and data before resuming the writer. Retain the previous binary and journal until reconciliation completes. This trial does not establish production cutover readiness.

The first deployment uses the immutable tag `mw-ID`. When RepairLive routes a failed release back to the Builder, each subsequent deployment uses `mw-ID-repair-N`. Retrying the same deployment reuses its own tag. Previous tags stay intact.

## Restart a Linux dashboard with the release

An operator can use `scripts/dashboard-service` as the `mw-release` probe
for a dedicated systemd user unit. It manages only the dashboard. Keep the
Coordinator separate and use the [handoff procedure](cutover.md) for writer
changes. Upgrading a dashboard never switches database ownership.

1. Install the probe outside the checkout with Python 3. Run the release
   adapter as the user who owns the service. Configure a dedicated loopback
   port and a direct service process. For example, the service section
   might use

   ```ini
   [Service]
   EnvironmentFile=/srv/mainworks/dashboard.env
   ExecStart=/srv/mainworks/release/current serve -port 18754
   ```

   Set MW_DATABASE_URL and MW_PROJECT in the private environment file.
   Use the same release root for deploy, live and rollback. Reload the user
   manager after installing the unit.
2. Pass the absolute path of an executable wrapper as `-probe`. Pin the unit
   and port in the wrapper.

   ```sh
   #!/bin/sh
   exec /srv/mainworks/bin/dashboard-service mainworks-dashboard.service 18754
   ```

3. Rehearse on a disposable unit with its own database and port. Deploy A,
   deploy B, then roll back to A. Confirm the uncached `/api/version`
   response follows each switch. A repeat live probe should keep the same
   process ID. A rejected first activation must leave the port closed.

The probe checks the service executable and the revision returned by HTTP.
Use a separate protected ScenarioProducer for required application checks.
Keep the existing deployment and live gates enabled.

After installing a new engine, run the active release link by its path to check browser QA readiness, for example `/srv/mainworks/release/current qa-setup` (or `./current qa-setup` from the release root). Run it as the service user with the project's environment file loaded. It is read-only and changes no policy or sharing setting. See [Check readiness](qa.md#check-readiness).

The interactive QA adapter contract gains per-step observations and a return-to-start action in this release. Each model call now receives the last five observations of its own run: the landing path without query or fragment, the viewport, the action and, when a clicked control names itself, a short label taken only from its `aria-label` or title. The driver never stores that history anywhere and never accepts filled values, raw markup, tokens or screenshots into it. A model may answer `restart` to return to the starting screen; the driver revisits only the original validated preview URL and rejects any reply that names another destination, so origin and revision checks are unchanged and returning alone still is not proof of an interaction. Roll out by copying the new `qa-interactive.cjs` and `qa-interactive-wrapper.cjs` together during a paused installation; the wrapper contract, project policy and stored data are unchanged, and models that ignore the new fields and never send `restart` keep working. Rollback only needs the previous pair of scripts.

## Classify release observations

A release probe and a Live command report exactly one of three outcomes. Only a
valid observation can fail a release. The absence of an answer is never a negative.

| Exit | Meaning | Effect |
|---|---|---|
| 0 | Every configured observation was read and matched. The probe wrote the observed full revision to `MW_OBSERVED_REVISION`. | Live may pass. |
| 1 | A valid observation contradicted the release: a different full revision, an explicit unhealthy result, an unsafe vendor flag set to `true`, a different deployment target value or a different version `Cache-Control` policy. | `mw-release live` reports a failed Live verdict. Repair and the existing fenced rollback apply. |
| 75 | No verdict. A transport error (refused connection, DNS failure, TLS handshake or certificate error), timeout, retryable or unexpected HTTP status, oversized, truncated, malformed or wrongly typed response, missing field, CLI error or unreadable configuration persisted until the deadline. | `mw-release live` exits 75 and the ledger retries within its existing bounds. Nothing is rolled back, no receipt is written and no evidence is produced. |

`mw-release live` treats only probe exit 1 and a well-formed wrong revision in
the receipt as a failed Live verdict. A probe timeout, a partial receipt and every
other status give no verdict. Deploy is unchanged. Until a newly activated
revision passes its probe, any probe failure restores the last copy that passed
Live, and a deliberate rollback still fences the withdrawn revision.

`scripts/dashboard-service` follows this contract. It retries an unreadable
`/api/version` response for 10 seconds and then exits with status 75. A failed
`systemctl` query or restart exits 75 immediately; only a failure observed after
a successful version read is retried until the deadline. Set `MW_PROBE_SECONDS`
(at most 300) in the operator wrapper to change the bound and keep it below the
`mw-release -timeout`. A version response without `no-store`, a different full
revision or a unit that does not run the active binary still exits 1. The probe
budget is absolute: `systemctl`, connect, the status line, headers and the whole
body share one monotonic deadline. Every socket operation is re-armed against
the remaining time and the clock is checked again immediately after it returns,
so even a byte-at-a-time reply or a dripping header cannot outlive the budget,
and the deadline is checked again before any receipt is published.

### Use the operator example

`scripts/release-observe` is a reusable example for projects whose Live check
reads HTTP/JSON endpoints and a CLI with JSON output. It reads the health,
version, root marker, vendor state and deployment target, then reads the version
again. Health runs before the version read so that, when both share one endpoint
(for example a single `/health` carrying `ok` and `commit`), an explicit
unhealthy verdict wins even when the commit field is absent. Each inconclusive
read is retried until one shared deadline, which also bounds the CLI and is
checked again before the receipt. Connection-level failures (a refused port, DNS
failure or TLS handshake error) are inconclusive too: the probe retries them and
returns 75. Plain http and https (including self-signed certificates trusted
through the operator's `SSL_CERT_FILE`) get the same socket deadline guard.
Install it outside the candidate checkout with an operator-owned configuration
file.

```json
{
  "base_url": "https://service.example",
  "seconds": 60,
  "limit": 65536,
  "version": {"path": "/api/version", "field": "revision", "cache_control": "no-store"},
  "health": {"path": "/api/health", "field": "ok"},
  "vendors": {"path": "/api/vendors", "names": ["payments", "mail"], "unsafe": ["test_mode"]},
  "target": {
    "command": ["/usr/local/bin/railway", "status", "--json"],
    "expect": {"service.name": "web", "environment.name": "production"}
  }
}
```

Fields use dotted JSON paths. Confirm each `target.expect` path against the
output of the installed CLI version before enabling it. The example does not
know a provider's schema. The command inherits the wrapper's environment, so
keep credentials in the operator's private environment file. The expected
revision is `MW_REVISION`, or the release link at `MW_ACTIVE_BINARY` when run as
an `mw-release` probe. Health may return 200 or 503 with a JSON boolean. Any
other HTTP status is inconclusive, never a verdict by itself. A 503 without a
readable boolean gives no verdict. Every vendor in `names` must report each
`unsafe` flag as a boolean.

Two alternative observation shapes cover projects whose endpoints do not follow
the object form above. Both preserve the same rule: only a parsed boolean or
string can produce a verdict.

- Vendor arrays. Services that answer `/api/vendors` with
  `{"vendors":[{"name":"mail","live":false,"keySet":false}]}` use the
  `list` form. The list must exist and be nonempty, and every entry must carry
  its `name_field` (default `name`) in `names` and every `unsafe` flag as a
  boolean false. A `true` flag on any entry, including an unlisted or unnamed
  one (reported as `unlisted`, never by its response name), exits 1; an unlisted
  or unnamed entry with all unsafe flags false, a missing flag, an empty list or a wrong type exits 75:

  ```json
  "vendors": {"path": "/api/vendors", "list": "vendors", "name_field": "name",
              "names": ["mail"], "unsafe": ["live", "keySet"]}
  ```

- Root marker. Services whose Live check requires `GET /` to answer 200 with a
  marker in the body use the `marker` endpoint. A non-200 status, an oversized
  body or a body without the marker is inconclusive, never a verdict by itself:

  ```json
  "marker": {"path": "/", "contains": "OpenSDR"}
  ```

Run the offline regression checks from `v3/`. They use only a loopback stub, a
fake `systemctl` and a fake CLI.

```sh
python3 tests/dashboard-service.py
python3 tests/release-observe.py
```

The suites cover the actual audited shapes: OpenSDR's vendor array with `live`
and `keySet`, the `GET /` marker, and Cortex's single `/health` carrying `ok`
and `commit` (a 503 with `ok:false` and no commit exits 1). The opt-in service
trial (`MW_RELEASE_TRIAL=service`) also sends a Live command whose probe leaves
a partial receipt through the Coordinator. It requires an outcome other than
failed or passed and an unchanged active release. A genuine Live failure still
records failed.

### Migrate an installation

Each project operator applies these steps. This repository changes no operator
files or provider configuration.

1. Verify the installed bindings before any rollout. Compare the installed probe
   with the reviewed release, confirm the wrapper pins it and confirm the Live
   command calls that wrapper.

   ```sh
   git -C /path/to/trusted/mainworks show "$RELEASE:v3/scripts/dashboard-service" | sha256sum
   sha256sum /srv/mainworks/bin/dashboard-service
   cat /srv/mainworks/bin/dashboard-probe
   ```

   Record both digests. Local partial project files are not proof of the active
   configuration. Read the active Live command and rollback setting from the
   operator's own records.
2. Install the new probe or example only after the digests and bindings match
   the reviewed release. Use `exec` in wrappers so exit 75 reaches `mw-release`
   unchanged.
3. For adapters with their own scripts, return 75 when `curl` itself fails,
   when `jq` cannot parse a response, when a required field is missing or has
   the wrong type and when a CLI exits non-zero or prints unreadable JSON. Keep
   exit 1 for a parsed unhealthy value, a parsed wrong revision, a parsed unsafe
   vendor flag and a parsed target mismatch. Apply the same rule to every
   version read, including the final one.
4. Allow more than one Live attempt so a no-verdict outcome is retried. Keep the
   bound small and keep every existing gate.

Known mappings from a read-only audit, to be confirmed by each operator:

| Installation | Current behavior | Change |
|---|---|---|
| OpenSDR `observe` and `adapters/observe` | The first version read returns 75. Later health and vendor reads and the final version read return 1 on `curl` or `jq` failure. | Return 75 for those transport and parse failures. |
| Cortex `observe` | Health `curl`/`jq` errors and Railway CLI or JSON errors exit 1. Live allows one attempt. | Return 75 for those errors and allow a few bounded Live attempts. |
| Mainworks `scripts/dashboard-service` | Malformed JSON and missing keys are unhandled and exhausted transport retries raise, so the probe exits 1 and `mw-release live` reports failed Live. | Install this release's probe after verifying its digest. |

OHuck is handled by its own operator and is outside this rollout.

## Upgrade a paused legacy installation

A transfer directory with a regular `./mw` and `./dashboard.env` run by the
`mw3-prod-PROJECT` and `mw3-coordinator-PROJECT` user units does not use
`mw-release`. Follow [Upgrade a paused V3 installation](upgrade.md) instead.
