## What would we lose by switching today?

The audit below describes the earlier pilot. Current development adds [optional host scheduling, account probes, budget reservations, Lead follow-up and release rollback](operations.md#optional-controls-for-the-existing-worker-loop) and [batch intake](cutover.md#resume-a-reviewed-batch). Production readiness still depends on each project’s adapters and evidence.

**Keep the production writer on V2 for now.** The V3 pilot delivered real changes to its own isolated copy. A customer project also depends on account isolation, its original checks, a deployment policy and a safe route back. A successful restoration by itself covers only the data.

### <span id="operational-review">December 14 operational review</span>

**Development update after the audit.** The Coordinator can reserve shared local sessions from a fresh operator registry, skip unavailable accounts and exclude prior Builders from review. Private commands show assignments and work needing attention. Projects can require protected observations on all intake paths and send failed live checks back for repair. A verified item can be rehearsed on a private mirror. The pilot below still runs its previous build.

Disposable tests exercised contention, fallback, review waits, required observations, live repair with a dependent item and repeat rehearsal intake. These tests used synthetic identities. Provider health collection, real spending constraints, distributed placement, ongoing Lead intervention and production writer transfer still require installation tests. See the operating guide and cutover procedure.

The earlier review grouped capabilities by screen. It correctly listed eligible account selection as unfinished, but it treated a recorded role assignment as evidence of automatic staffing. A Builder label tells us who should act next. It does not tell us which account reserved a session, whether it has credit or whether the reviewer can act independently.

An independent code review compared V2 `dbfcab80840`, the deployed pilot `mw-26` (`281045b`) and development `0153f02`. Each row below needs a demonstration on the target installation before claiming production parity. The last column describes the test to run.

| Workflow | What we verified | What would establish readiness |
|---|---|---|
| Assign an eligible agent | Both builds lease work to a role and reject stale results. The pilot Builder imports a prepared Git bundle. Development can rotate aliases on retry. Neither implements V2's live account registry. | With one account exhausted and a second at capacity in another project, select an eligible third account or show a specific wait. Recover edits after interruption and release the reservation. |
| Keep review independent | A disposable runner test on development assigned the same alias to Builder and Code Reviewer for one change. Separate commands alone permit this. | Reject the actual Builder identity for review, including after retries. If there is no independent reviewer, wait and explain why. |
| Enforce required checks | Plans can name observations. The single-item add path has no required proof list. Development adds an optional external producer. The pilot accepts evidence from the configured validation command. | Require the project's checks on every intake path. Reject missing, unauthorized, stale and wrong-environment evidence before advancing. |
| Resume imported work | Restores preserve history. All 117 unfinished items in the rehearsals stayed held. The development cutover command evaluates proposals only. | Resume an eligible item once with its original code, requirements and dependencies. Demonstrate that the former writer cannot also act and that blocked work remains held. |
| Recover a bad release | The pilot checks an installed copy on a temporary port. The serving dashboard restarts afterward. A failed live check stays at Released and repeated failures can park it. Development can restore a binary after a failed switch. | Detect failure at the actual serving address, identify the affected change, restore service or ship a repair, then resolve dependencies without double publication. |
| Supervise stalled work | The Lead plans a supplied goal. The Coordinator can dispatch and retry without the Lead. No ongoing process owns the full V2 follow-up workflow. | Interrupt a job, exhaust retries and restart the Coordinator. Show a single accountable repair or decision request with a path back to progress. |
| Place work on machines | Dashboard readings describe the machines. Development can reject or reroute selected heavy tests. This does not coordinate every role across projects. | Load one host with two projects. Verify that reservations prevent overload, another eligible host takes work and capacity returns after a crash. |

**Evidence for the comparison.** For account selection compare V2 `src/model/registry-sessions.ts` (`chooseSession`) with V3 `internal/runner/runner.go` (`Load` and `execute`). The alias test used one dummy identity in each pool and ran both commands against a disposable Git repository. It made no provider calls. For authorization compare V2 `src/engine/commands/evidence.ts` with V3 `internal/ledger/ledger.go`, `cmd/mw/operator.go` and `internal/runner/scenario.go`. For continuity see `internal/migrate/adopt.go`, `internal/migrate/cutover.go` and `internal/ledger/dispatch.go`. For recovery compare V2 `src/daemon/cycle-merge-reverts.ts`, `cycle-master.ts` and `lead-repair.ts` with V3 `cmd/mw/goal.go`, `cmd/mw/dispatch.go` and `cmd/mw-release/main.go`.

The comparison covers code and pilot configuration. Only the alias experiment was newly executed in this review. The failure drills above remain production acceptance criteria. A permanent model session, a particular scheduler and a copy of every old screen are optional.

### Earlier screen comparison

This review used V2 Graphyard at dbfcab80840, including the navigation in web/pages/index.tsx, its settings, and the delivery contracts in all three project mirrors. The table records the useful behavior behind each screen. It distinguishes a tested pilot capability from remaining work. December 13, 2026.

| V2 experience | V3 today | Decision and remaining work |
|---|---|---|
| Overview and incidents | Overview separates paused dispatch, assignments, delayed retries, dependencies, expired assignments and parked items. A stale request leaves a warning. | Keep the causes visible. Add a last successful Coordinator tick so an idle project can be distinguished from a dead loop. |
| Work and Needs you | Factory filters by stage and replays events. Work opens by ID with criteria and prerequisites. The private archive accepts historical keys. | Keep one work view. Production needs routing for decisions about money, priorities or credentials. |
| Milestones and Product | Goals group work and count live results. A plan can run independent outcomes together and wait for several predecessors. | Keep the original product brief and architectural decisions alongside the plan. Long-term reprioritization and milestone editing remain gaps. |
| Lead and operator automation | A read-only planner can turn a goal into a plan. The Coordinator runs it without an active Lead session. The private Lead view adds individual briefs, pauses and resumes. | Keep planning separate from dispatch. V2's standing Lead, messages and intervention history are not replaced. |
| Delivery, Tests and Test cases | Independent checks run on the integrated candidate. Named observations can be required on candidate and live. The roots trial used Chromium. | Keep the Validator. General screenshot retention, registered scenario versions and protected evidence producers remain essential for migrated projects. |
| Releases, release settings and environments | A merge advances local main. Deploy observes the installed revision. Live checks it independently. A failed rollout cannot silently downgrade a later one. | Keep the three distinct states. V2's remote merge writer, staged promotion, schedules and rollback need project-specific adapters. |
| Map and Features | The help icon opens the Mainworks architecture and 20 design questions. Product contains project features, dependencies, quality checks and releases. The project map can display V2 routes and testing notes from a selected config. | Keep both meanings separate. The cards do not infer test coverage or component ownership. Defer alternate graph renderers. |
| Agent sessions, Fleet and hosts | Factory displays CPU, memory, disk and I/O pressure. Test jobs skip unavailable hosts and use a pinned image with bounded scratch storage. | Keep the refusal reason in private logs. Shared reservations across projects and safe placement of every role remain open. |
| Spend, usage and accounts | Performance shows windowed outcomes, failed attempts by item and elapsed times. Local edit recovery can resume an interrupted Builder. | Preserve provider budget limits, eligible account selection and attribution before handing over unattended work. |
| Setup, access, SRE and pause | CLI, private loopback operator console and read-only pilot dashboards. Pause persists. Operators can inspect and retry. | Keep raw logs private. A shared temporary operator password cannot replace individual authorization or an audit of who acted. |
| Help, Slack and appearance | Guide, feature decisions and a responsive factory display. | Keep the guide. Defer chat integration and alternate themes unless a specific installation depends on them. |

### What the trials tell us

- The invoice Validator caught a second customer receiving 11 bytes. The fix returned HTTP 403 with no body. Omitting that customer's observation or replaying candidate evidence for the live run also prevented success.
- Three independent Builders triggered six test suites when they tested competing bases. One integration lane brought that down to three suites. Elapsed times were about 13 seconds in both runs. That saved compute in this trial. It does not establish a speedup.
- The first two changes added JSON version output and the Git revision. A third upgraded the local engine and exercised actual delivery with the installed binary.
- A synthetic ledger with 5,894 work items and 88,410 events returned 13.33 MB of event metadata. The compact Overview returned 1.13 MB. Thirty unchanged requests revalidated with no response body and a local p95 under 2 ms in one run. Replay and Performance still load all event metadata when the project changes. Browser rendering and wide-area network time were outside the measurement.

### Transfer one production writer at a time

1. **Mainworks first.** Keep V2 planning and dispatch paused. Reconcile active holds, review providers and protected cases. Its source contract contains 15 core checks, affected test selection and browser checks for dashboard paths. Prove those checks and the real merge and install procedure in isolation. A local bare branch is insufficient.
2. **OpenSDR second.** Preserve its five-change cap, UAT and production deploy commands, and version verification. Keep the six-hour setting in the migration record. V2 onboarding displays this schedule for non-local candidates. OpenSDR uses local mode, so check the actual release trigger before scheduling a new job. An empty pre-merge list does not cancel per-item requirements.
3. **Cortex third.** Its build requirement names a workflow without a local command. Resolve that build and the required device and service journeys. Do not substitute an empty shell success. Restore normal disk responsiveness before running trials on the shared host.
4. **At each switch**, drain and fence the old writer. Capture a final verified snapshot and current refs. Reconcile every item including edits outside Git, resolve holds, retain external evidence and issue new scoped identities. Transfer only after a shadow release has exercised the same gates. Compare observed version and live behavior. Stop on lost work, wrong revision, duplicate publication or a missing requirement.
5. **To revert**, stop V3, reconcile its Git and deployment writes, verify the served revision and restore the prior writer and policy. A restored database alone cannot undo a deployment. Compare time to verified live delivery, intervention count, cost and defects on matched work before expanding.

### Checks on the restored dashboards

The browser compared every exported case and every work key, title, goal and stage from OpenSDR and Cortex. It opened the first and last work records on phone and desktop layouts. See [the rehearsal results](status.md) for test counts and missing source pins. An archived pass is historical evidence. It cannot unlock a new revision.
