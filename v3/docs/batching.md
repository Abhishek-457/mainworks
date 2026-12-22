# Ordered merge queue

Mainworks can test two candidates at once by default. The second includes the first change, so it can start testing before the first finishes. If the first change fails, Mainworks rebuilds the second on the corrected base and runs its checks again. Only one merge updates main at a time.

If a check fails while the change directly underneath it is still in testing, Mainworks retries the submission on its own once the changes underneath have passed testing or left the queue. Other work can start in the meantime. The retry can start before review or merge.

## Settings

| Field | Meaning |
| --- | --- |
| `TestLanes` | Maximum number of concurrent candidates from testing through approval. The default is 2. Set 1 for serial execution or up to 16 for more parallel work. |

Omitting `TestLanes` keeps the existing policy key on upgrade. Explicit changes are policy changes. For a capacity-only change, pause dispatch, wait for current assignments to finish, then run `mw extend-testlanes NEW_PROJECT.json` and switch to the new file before resuming. The command never unpauses, accepts a file that changes nothing but `TestLanes`, and refuses to lower the count while items still wait for or run speculative tests; once nothing is pending, the same command with the lower count rolls the raise back and both keys land in `mw3_policy_history`. Both `loop` and `drain` start ten workers by default, or one per lane if you configure more than ten lanes. A drain exits once all its workers are idle. An explicit `mw loop -workers 1` still runs one assignment at a time. Test machines and eligible review accounts also limit concurrency.

## How the queue works

- Entry is ordered. A queued item enters only while the pipeline has spare capacity and no earlier queued item (by priority, then age) is waiting. Solo work, dependencies, holds, attention and retry backoff gate entry exactly as before.
- Each candidate starts from the exact commit proposed by the previous lane. Publishing that proposal to the queue lets the next test start. It grants no approval. If the predecessor merges unchanged, its successor keeps its test and review results.
- If a direct push changes main, the conflict scan checks whether the first candidate and main have diverged. If they have and other work depends on that candidate, it releases obsolete checks and tests the saved submissions again. A merge already in progress finishes its own revision check.
- One ordered merge writer. An approved item never publishes while an earlier lane member is still in the pipeline, and only one approved item holds the publication lease at a time. Publication keeps the exact-base compare-and-swap, so a stale approval can never advance main.
- Invalidation without blame. When an unpublished predecessor fails, is cancelled, conflicts, moves base or an outside push diverges main, every descendant bound to its expected candidate is requeued once for verification on the new base. The requeue releases leases and reservations, never charges a defect, and the rebuilt candidates are rechecked from the Test Runner. The requeue events are recorded after the causal outcome, with fresh transactional timestamps.
- Proofs stay bound to their exact revision. Another revision's evidence is never reused, isolation and live checks always run, and no lane exceeds the configured capacity.

With adaptive batching, a group shares one lane. Two groups can test at the same time. A failed combined test sends its members through individual tests and requeues any later candidates that included the failed group.

If a change conflicts while Mainworks assembles a batch, it goes back to the queue for a separate test. The compatible changes start testing together. The next lane can start as soon as their combined commit is ready.

When an individual test fails while the change directly beneath it is still testing, Mainworks saves the failed result and waits for that earlier change to merge or leave the queue. The same submission must pass a fresh test before review. A failure on main counts against the submission as usual.

## Merge and deployment order

With two or more test lanes, the merge writer can advance main while an earlier revision deploys or runs live checks. Only one writer updates main at a time. The Deployer installs one revision at a time in merge order. A higher priority or a retry cannot move a later revision ahead of an earlier release.

For example, change A has merged and is deploying. Change B passed its checks on top of A. The writer can merge B now. In [Factory → Delivery](factory.md#reading-the-stages), B moves from **Approved** to **Merged**. It waits there while the live checks for A run. Once A passes, B can deploy. B still needs its own live check before it counts as **Live**.

Setting `TestLanes` to 1 keeps merges, deployments and live checks in sequence.

## Check parallel operation

Run `python3 benchmarks/parallel_upgrade.py OLD_MW NEW_MW` with a disposable test database to check upgrades, fresh projects, serial mode, overlapping batches and recovery after a failed batch. The adaptive trials use batches of two and four. Each trial queues two full batches plus one item and checks that the two batches can test concurrently. When the first batch fails, the next batch must requeue without charging its builders for the failure.

To check arrivals during a running test, use `python3 benchmarks/parallel_upgrade.py OLD_MW NEW_MW --growth`. The old binary queues five changes. The upgraded loop starts testing and accepts three more through `mw add` before the first test can finish. The trial requires two simultaneous tests, eight distinct changes reaching Live in eight attempts, no invalidations, and a served revision matching main.

The last trial makes the first reviewer retry once. During the one-minute wait, the next change can earn approval but cannot publish. All five changes must reach Live after exactly five test runs with no requeues.

## Measured 63-waiting scenario

`TestOrderedQueueSixtyThreeWaiting` in `internal/runner` drains 63 queued items on real disposable PostgreSQL and Git with scripted adapters (0.4s test, 0.3s validation, 0.3s review, 0.1s live). It takes minutes, so it is gated: run it explicitly with `MW_QUEUE_BENCH=1 go test ./internal/runner/ -run TestOrderedQueueSixtyThreeWaiting -v`.

With a shared local PostgreSQL database the runner test took 88.37 seconds with one lane and 15.93 seconds with eight lanes. These scripted durations measure scheduling and overlap. Actual delivery time also depends on model, review and test duration.

A separate test ran the actual `mw loop` command with 63 queued submissions, disposable Git repositories and PostgreSQL. The CLI finished in 84.6 seconds with one lane, 41.3 seconds with two lanes after upgrading, 22.9 seconds with four lanes, and 15.0 seconds with eight lanes. Each run made 63 test attempts and verified all 63 live revisions.

On an idle, disposable Linux host with nested Bubblewrap available, run `python3 benchmarks/host_slots.py` from `v3`. The script starts two independent checkouts with the shipped wrapper and gate, confirms both reached their required check, verifies that a third receives the busy status and runs it again once the slots are free.

These are scripted checks. Real throughput depends on available test hosts, reviewer capacity and how often earlier changes fail.

# Combined releases

By default each work item gets its own Test Runner job, publication and deployment. A project can opt in to sharing those steps across compatible items. Each item still gets its own review, validation, required proofs and live check, all bound to the exact combined revision.

## Settings

| Field | Meaning |
| --- | --- |
| `ReleaseStrategy` | Omit it or set `individual` for the original behavior and policy key. Set `adaptive` to share the Test Runner job, publication and deployment. |
| `MaxBatchSize` | The most items in one combined candidate with `adaptive`. The default is 4 and the maximum is 16. Use 1 to keep every item solo. |
| `BatchGroups` | Optional map of a test environment group name to the repository path prefixes it covers, for example `{"web":["web"],"api":["api","shared/protocol"]}`. Only with `adaptive`. Omit it for the original behavior. |

Other values are rejected when the project loads, and `BatchGroups` prefixes must be repository-local slash paths without a trailing slash that do not overlap or nest between groups. Both settings change the policy, so configure them while no work is outstanding. Projects with `RehearsalChecks` always run items individually. In a migrated installation with `MigrationChecks`, native work can share a candidate. Resumed migration work, items with source checks, live repairs and solo work always run alone, and never lead a group.

## Test environment groups

One combined candidate runs every member's tests in the same tree with the same setup, so a heavy or specialized environment must not absorb changes that do not belong to it. With `BatchGroups` configured, the Coordinator classifies each item from its actual submitted change paths in Git - read from the trusted repository with plain reads, outside every coordination transaction, using each item's own base and head. Rework of a submission is reclassified from its new head. A rename counts through its new path and a deletion still appears, so every affected path is classified.

Only items whose every changed path stays inside one group are compatible. A submission that spans two groups, touches no listed path, changes nothing, or whose paths cannot be read is unclassified and always runs individually, and it never leads a group. A group forms only from members with the same classification: the Coordinator classifies the priority-ordered ready queue in order until every member slot holds a compatible item, so later compatible work passes an incompatible neighbor instead of waiting behind it, however far back the neighbor sits. Priority order, Builder-history independence, explicit solo work, leases and every existing check are unchanged: the classification only narrows who may share a candidate, and the ledger still re-checks each member's stage, lease and exact head when membership commits, so an item whose head moved since the read simply runs individually.

Setting up `BatchGroups` on a fresh project: add the map to `project.json` together with `"ReleaseStrategy":"adaptive"` before creating work. Upgrading an existing adaptive project: pause and drain until every current item has left the queue and every group has dissolved, verify with `mw state` that nothing is outstanding, then add the map - the new policy key is rejected while any lease or unfinished work remains, exactly like the other batching settings. For example, a project with items still in `verifying` keeps rejecting the edit; wait for them to reach `live` or pause and let them drain first. The prefixes bind into the project's policy key, so a change to them requires the same drain as a change to the commands. Removing the map restores the original behavior under the original policy key after the same drain.

## How a group forms

When the automatic loop starts a Test Runner assignment, it adds other queued items that are already ready, in priority order, up to the limit. It never waits for more work. Each member's prerequisites have already passed their live checks. Only items with the same Builder history join, so no member's review can use the identity of any Builder that contributed to the combination. Membership and leases commit in one transaction and appear in each item's history.

The Coordinator combines the submissions in order on the base selected for their lane. A submission that conflicts with the combination is requeued for an individual run. One Test Runner job checks the combined revision with `MW_GROUP` set to the member IDs. Review and Validate also receive the item's own commit in `MW_SUBMISSION`.

The group can merge only after every remaining member is approved. One member publishes and runs Deploy once. While it deploys, every other member is leased with it, so no other worker can claim a second deployment. Every member gets its `mw-<work ID>` tag and runs its own live check.

To keep a risky change alone, add `"solo":true` to its brief or use `mw add -solo`. Manual `mw step` and `mw run` never form groups.

## Adapting to outcomes

The automatic loop adapts how many items share the next candidate to real outcomes. The feedback is one ledger row per project, so it survives a restart and never crosses projects. Each shared attempt counts once, however many members it requeues.

- A failed combined test, review or validation that sends the members to individual runs counts as one split, even when all four members isolate. A conflict that keeps a submission out of the combination, a stale base, a transport retry, a lost run, a human attention hold or a requeue because an earlier candidate in the queue did not land ends the attempt without counting.
- After two consecutive splits the effective size halves, and each further split halves it again, down to one item per run, which behaves like individual releases.
- Only a passed live check is a delivery. Merging and deploying never count on their own, and a failed deployment counts nothing. A group counts once, when its last member passes its own live check. An item tested alone counts once, unless it was isolated from a failed group or runs solo, audited or as a repair.
- A failed live check removes the credit for good: the item and, for a group, the whole shared attempt never count, even after a retry passes. Items rolled back from a failed release, items deployed with a repair and repairs themselves never count either.
- Two counted deliveries raise the effective size by one, up to `MaxBatchSize`, and a counted shared delivery ends a split streak.
- Dispatch reads the effective size with one bounded query per automatic Test Runner assignment. If the ledger cannot answer, the item runs alone instead of returning to full-size sharing. A lower `MaxBatchSize` caps the size at once. `TestLanes`, free lanes and `BatchGroups` never change how outcomes are counted, and groups still form only from compatible items.
- An attempt that never reaches a verdict, for example after a Coordinator stops for good, is removed after a week by the next feedback write in the same project.

Evidence, failure budgets, independent review and proofs are unchanged. Manual, rehearsal, solo and individual work never form groups, and only compatible items with the same Builder history join. No daemon, dependency, policy rebinding or operator action is involved.

Factory → Settings shows the configured maximum. While the effective size is lower it reads, for example, `Adapting · up to 2 items per combined candidate · configured up to 4 · Repeated shared candidates split; sharing fewer items`, or `Adapting · every item tests alone for now` at size one.

`TestBatchFeedback` in `internal/ledger` checks the counters on disposable PostgreSQL: sibling isolation counted once, conflicts and transport retries that never count and leave no open attempt, restart and per-project scope, and failed deployments and failed live checks that never earn recovery for an item alone or for a group. `TestAdaptiveBatchesShrinkAndRecover` in `internal/runner` drives the real dispatch loop with Git and PostgreSQL through repeated failed groups, individual runs, clean deliveries and restored sharing. `TestBatchAdaptationCost` logs and compares test starts, deployments and elapsed time for the same deterministic workload with individual and adaptive releases.

## Failures and recovery

If all eligible reviewers are busy, Mainworks preserves the running tests behind that review for one minute. The Coordinator continues looking for a free session. If the wait continues, the next poll frees the lane and requeues dependent work. An unavailable account releases the lane immediately.

After the merge, a deployment or live check failure keeps the release safeguards in place. Changes tested on the commit that reached main keep their results while that commit remains their base.

- A failed combined Test Runner job, review or validation requeues every unmerged member for an individual run on a fresh candidate. Shared approvals are discarded and no member is charged a failure. An isolated item stays solo until its Builder submits a new commit, so the failed group does not form again.
- Members of a shared candidate can be reviewed in parallel. While its Review command runs, each such review checks every few seconds, with a plain read and no transaction, that the ledger still holds its own assignment. When a sibling's failure has isolated and requeued it, the review's job is cancelled: its process group is killed and its account slot released, using the normal job cleanup. The stale result is rejected as before, so no verdict or counter changes. The check stops before the review records its own verdict. Only the revoked assignment is affected, never a newer one, and other roles are unchanged.
- An infrastructure fault (any exit other than 1, or a timeout) returns members to the queue with the normal retry delay and no isolation. Members that already passed on the shared candidate return to the queue too.
- If main moves before publication, every approved member returns to the queue and can form a new group on the new main.
- If the Coordinator dies during a combined test, the member recovered from an expired lease returns to the queue. Every other unmerged member returns at once, and its shared candidate and approvals are discarded. A fresh group can form from these and other ready items, so the recovered member does not necessarily run alone, as the crash rehearsal showed. Nobody is isolated or charged a failure. Pause, leases, account exclusions and work locks still apply to each member, and a stale worker cannot record a verdict.
- An interrupted or failed deployment releases the other members for the next attempt. Their leases also expire with the deployer's.
- A member waiting for an account or past its retry limit holds the group's merge. Find it with `mw attention`, then use `mw step ID`.

### If a live check fails

With `RepairLive` enabled, the failed item returns to its Builder for a repair on current main. The repair runs alone through testing, independent review and validation. If `Rollback` is configured, Mainworks restores the last fully verified revision. A release with unfinished live checks cannot serve as the rollback target.

In a parallel project, later changes may already be on main. They wait at **Merged** while the repair is underway. For example, if A fails after B has merged, deploying B would also put the broken A back into service. When the repair merges, Mainworks includes B in the repair deployment, records B's original revision and runs B's own live check on the repaired revision.

Other members of the failed release also need fresh live checks in parallel projects or after a rollback. They wait at **Released** and no longer satisfy dependencies, even if they previously passed. Their earlier evidence remains in history. After the repair passes live checks, each waiting member checks the repaired revision. Inspect outstanding items with `mw state`.

## Conflicts before merge

If another writer updates main, a worker that detects the change records which earlier commit is stale. New tests wait until that commit leaves the active queue. Workers then test against the updated main and reuse the existing builder branches.

If a change conflicts only with an earlier unmerged candidate, Mainworks waits for that candidate to land or leave the queue. Unrelated branches can still test. If the earlier candidate fails review, the waiting branch gets a fresh verification without a builder retry. A conflict with main can be detected while the change waits or when the Test Runner prepares the proposed merge. Either way the Builder gets the change back for repair before the tests run. Each such return increments `conflicts` separately from `failures`. The third conflict parks the item. A clean early check grants no approval and skips no tests.

## Tests

`go test ./internal/gitops ./internal/ledger ./internal/runner` exercises combined success with one shared test and one deployment, failure isolation, stopping an overlapping review whose sibling failed (TestSiblingFailureStopsParallelReview), the individual default, stale-base safety, crash recovery, deploy fencing, concurrent group verdicts, group rollback with repair and recheck, separate Builder histories, batching in migrated installations, and environment groups: classification of renames, deletions, mixed, unlisted and cross-group paths (TestBatchGroupClassification), an interleaved four-item queue split between two environments with exact membership, no starvation and a setup failure confined to its group (TestBatchGroupsSplitTheQueue, TestBatchGroupSetupFailureStaysConfined), interleaved compatible jobs with multiple lanes (TestBatchGroupsMultipleLanes), the settings and policy binding (TestBatchGroupsSettings), and the ledger filter with stale heads, unclassified leads, incompatible neighbors and a long incompatible run past the member window (TestJoinBatchCompatibleKeys, TestJoinBatchCompatibleSkipsPastNeighbor, TestJoinBatchCompatiblePastLongRun). Without MW_TEST_DATABASE_URL the ledger and runner batching tests start a private PostgreSQL cluster from a local installation (initdb and pg_ctl on PATH, under /usr/lib/postgresql/*/bin, or in MW_TEST_POSTGRES_BIN). Set MW_REQUIRE_DATABASE_TESTS=1 so a missing database fails the run instead of skipping.

## Measure queue throughput

Run the following on the same disposable database with two distinct `mw` builds.

```sh
python3 benchmarks/parallel_upgrade.py OLD_MW NEW_MW --backlog
```

Each run builds 63 independent commits before starting the clock. The first run uses one lane. The second starts with the old binary and upgrades with no lane setting. The last two runs pause a one-lane project, switch to four or eight lanes with `extend-testlanes`, and resume with the new settings.

Compare elapsed time, peak simultaneous tests and total test attempts. Every run must deliver all 63 original submissions with exactly 63 test starts. The final Git tree and the served revision must agree. The benchmark uses real Git, PostgreSQL and Coordinator processes with scripted agents and checks. It measures scheduling overhead and overlap. Use the Performance page for actual delivery rates and retry counts.

## Check changes before queuing and after merging

Two optional project commands let operators catch errors early and run broader
checks on the exact revision awaiting deployment. Existing projects keep their
current checks. Adding either command leaves the Test Runner, independent
review, validation, deployment observation and live checks in place.

* `Preflight` checks each saved Builder submission before it enters the queue.
  Aim for one or two minutes. Run checks that can catch a mistake in that
  submission alone. The Test Runner still checks the combined candidate.
* `PostMerge` checks each merged snapshot before deployment. It requires
  `RepairLive` and at least two test lanes. Later merges can proceed during
  this check. Releases stay in order. A single check covers a shared snapshot.
  The ledger records a `checked` event for each member. A deployment retry
  can reuse that result only for the same revision. Each member still needs
  its own live evidence.

Use a trusted adapter that runs project code in isolation. Each command gets a
fresh checkout, `MW_ID`, `MW_BASE`, `MW_REVISION` and `MW_PHASE` (either
`preflight` or `post-merge`). The Builder and preflight share one assignment
deadline. Post-merge testing gets its own assignment. Exit 0 for a pass, 1 for
a confirmed defect or 75 for an inconclusive check. A timeout or infrastructure
error leaves deployment unverified. Keep diagnostics free of secrets.

A confirmed post-merge failure leaves production untouched. The Builder gets
the failed revision and diagnostics to repair on current main. Newer merged
work waits for the repair. Mainworks checks that the repair contains those
merges before deployment. A failed shared check identifies the snapshot only.
The Builder must diagnose which change caused it. Mainworks never resets main.

To add checks with unfinished work, prepare a copy of the project file with
only the new commands. Pause dispatch and let assignments finish. Run
`mw extend-checks NEW_PROJECT.json` with the old file as `MW_PROJECT`.
Switch all processes to the new file and restart before `mw resume`.
Already queued submissions have passed the Builder stage and will first see
preflight on their next build. Already deployed snapshots keep their live checks.

## Keep combined changes small enough to review

On the Coordinator, set `MW_BATCH_DIFF_BYTES` to the number of bytes available
for patches after allowing space for instructions, test reports and requested
files. For example, `131072` budgets 128 KiB for the sum of submission diffs.
This estimate only guides grouping. A large submission runs individually.
Smaller compatible changes can still share a run. Reviewers still require full
evidence. Leaving the setting unset preserves the existing grouping rules.
