# Benchmark: two independent deliveries through one shared runner

`internal/runner/twodeliveries_test.go` measures what it costs to deliver two
independent changes when they share one V3 runner, two automatic dispatch
workers and one integration main. It exists to quantify the redundant test
work reported on #6012: both tests started against the same base, so one
reran after the first merge. The fixture is reusable for that follow-up.

## What runs

The fixture (`twoDeliveryFixture`) builds, per run:

- A disposable bare Git repository with one seed commit. No network, no
  remote host.
- A real disposable PostgreSQL cluster started by `pgtest` from the local
  `initdb`/`pg_ctl` (or `MW_TEST_DATABASE_URL`). Nothing is kept.
- A `runner.Project` with deterministic fake roles and no model providers,
  accounts or deployments:
  - Builder: commits a per-work file `feature-$MW_ID.txt` in two commits
    under its own author, so every submission has a distinct, nonconflicting
    history. A 0.25 s sleep stands in for build time.
  - Test Runner: 0.6 s, checks its feature file, and appends work ID, tested
    base, tested revision and the actual start and end nanosecond timestamps
    to `test-starts.log`. The start timestamp is taken before the test sleep,
    so the window measures the test itself.
  - Code Reviewer: 0.25 s, asserts the diff scope is exactly that file.
  - Validator: checks the feature file.
  - PostMerge check: runs inside the merged stage while the runner holds the
    repository fence, and appends work ID plus start and end timestamps to
    `merge-windows.log`. These windows measure the serialized merge and
    publication gate separately from the deploy duration. PostMerge requires
    `RepairLive` and at least two test lanes, so the one-lane variant does
    not record merge windows.
  - Deployer: 0.2 s, installs the revision atomically under `live/`, reports
    the observed revision, and appends revision, start and end timestamps to
    `publish.log`.
  - Live check: verifies the active deployment serves the approved revision
    and appends work ID, revision and a timestamp to `live.log`.
- Two briefs planned with `Needs: &[]int{}`. An empty needs list is the
  supported way to plan independent outcomes; without it the ledger chains
  each outcome onto the previous one and delivers them one by one.

The two dispatch slots (`runTwoDeliveries`) poll `Store.Next` and call
`Project.Automatic` exactly like the production `mw dispatch loop` worker,
including `SetLanes(p.LaneLimit())` after `Open`. They exercise the shared
runner: the per-work flock in `Project.step` serializes steps on one work ID
while different work IDs proceed in parallel. The benchmark implements no
scheduling of its own and depends on no unmerged code.

## How to run it

From `v3/`:

    # one checked pass with all criteria enforced
    go test ./internal/runner -run TestTwoDeliveries -v

    # as a benchmark (repeat trials)
    go test ./internal/runner -run '^$' -bench BenchmarkTwoDeliveries -benchtime 10x

PostgreSQL must be available: either `MW_TEST_DATABASE_URL` pointing at a
disposable database, or a local install with `initdb` and `pg_ctl` on the
path (see `internal/pgtest`). The test stays fully offline.

## What it reports

Per run the log shows:

- Wall time from planning to the second `live` stage.
- Every actual test start: work ID, tested candidate, tested base, window.
- Test starts total, delivered changes, and redundant tests per delivered
  change (`starts - delivered`).
- The measured overlap between the two works' test windows.
- Stale results discarded: review or validation attempts that ended
  `base-moved` because main moved past the tested base.
- Serial publication order and the live revision.
- The serialized merged-stage gate: merge windows and their overlaps.

A baseline run with a 0.6 s test, 0.25 s review and 0.2 s deploy takes about
2.5 s for two changes. Under the current supported configuration the ledger
parks queued work while another item is in verify/review/approval
(`holdsLane` in `internal/ledger/dispatch.go`), so the second change tests
against the merged base and no rerun occurs. Runs where both tests start
against the same base will show one extra start and one stale result here —
that is the #6012 effect this fixture records. Timing is for comparison
only; treat differences below the run-to-run spread as noise.

## What it enforces

The audit (`auditProblems`) reads the logs, not the ledger alone, and fails
the run when any of these hold:

- A check is missing: no recorded test start for a delivered work ID, no
  passed live event for a delivered work ID, no merge window for a delivery,
  or a work that did not reach `live`. Missing evidence is a hard failure,
  never a skip.
- The tested and published revisions disagree: the passed live event of a
  work must carry exactly the candidate that work's last test verified
  (matching against any published revision would hide swapped or removed
  evidence), the live stream must match the publication order element by
  element, and main must descend from a delivered work's tested base.
- Publication was concurrent: two deployments overlap in time, or a merge
  window overlaps a deployment interval.
- A delivery was incomplete, the live installation does not serve the last
  published revision, or test evidence names a work that never delivered.

`TestTwoDeliveriesAuditRejections` proves these failures: it runs a clean
delivery, then rejects tampered evidence — truncated test starts, a removed
live event, swapped work IDs, reordered published revisions, concurrent
publication and a dropped merge window.

`TestTwoDeliveriesSharedTestLock` runs the same two deliveries with
`TestLanes: 1` and fails if the two works' test windows overlap: one lane
means the shared test lock serializes testing, two slots with two lanes
measure the overlap they actually achieve.

## Limits

Two works, one machine, fake roles. It measures scheduling and redundancy
behavior of the runner, not builder or test quality. Repeat trials and
compare medians, not single runs.
