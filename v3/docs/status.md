## December 15 · 21:48 Pacific · Production cutovers pending

- Mainworks now compares restored scenario requirements with the original inventory. A disposable PostgreSQL test removed a requirement and confirmed reconciliation refused the restore. The previous full rehearsal pair matched 5,894 items and 44 pins. The Go race suite and vet passed. The V2 mirror and V3 Go branch have separate histories. The held TypeScript submissions belong to V2.
- OpenSDR passed a deployment and rollback on isolated data from f08f1e5 to 51cf853 and back. The same deployment script defaults to one directory and port for both environments. Keep staging separate. Five Builder assignments were still active at 21:45. Drain before a final snapshot.
- Cortex staging was missing the initial schema. After verifying the empty staging database, backing it up, and testing a fresh bootstrap twice on disposable PostgreSQL, the installation received the original baseline and migrations through f7a3c1e90b21. The API and worker deployed at 2172e70. Health reported that revision and the signed-out screen rendered at 375 and 1440 pixels. The native ARM64 check on main covers the same agent code and workflow as GY-16 and GY-17 only. GY-26 still needs rework and the submitted revisions need independent evidence.
- The local quarter-hour reminder checks all three revision sets. The first three-way check found 32, eight and five changed revisions in Mainworks, OpenSDR and Cortex respectively. Compare content separately. The previous Cortex comparison excluded revisions.

## December 15 evening · Production remains on V2

The Mainworks V2 browser suite passed all 464 tests in one 19.8 minute run. All 4,526 tracked files matched dbfcab80840. The page guard checked ten routes with no opt-outs. The V3 Go race suite, vet, and isolated engine and service rollback trials passed. These checks ran outside the production evidence pipeline.

The Mainworks read-only dashboard showed 5,894 work items and 775 cases at both 375 and 1440 pixels. A later native PostgreSQL copy contained the same number of items but 32 revisions had changed. Reconciliation correctly rejected the older adoption. The legacy CLI restore also omitted six public tables including webhook receipts. Use a native copy for full database comparison and generate the logical archive from that same frozen state.

At 21:19 Pacific the isolated Mainworks switch and rollback passed. The legacy verifier accepted the fresh backup. V3 exported an identical file and reconciled all 5,894 work items (5,827 archived and 67 held) and all 44 scenario pins. All 54 public tables matched. The destination recorded staged, active and rollback in order. The reopened source contained 5,894 items. The refreshed dashboard passed the same desktop and phone checks.

The live database had moved again on 32 revisions. The preceding hour included 5,143 github.observed events across 32 work items despite paused dispatch. Stop the source observation jobs together with the other writers before making the final snapshot. Preserve revision checks. A database rehearsal does not establish agent access, trusted QA or deployment authority. Mainworks and Cortex both lack configured UAT and production commands in their source manifests.

Cortex had 38 matching work records and no assignments. Five proposed merges passed 1,410 API tests across the five runs. GY-16 and GY-17 shared one agent tree. The four distinct trees passed 592, 614, 602 and 592 agent tests respectively with five deselected per run. GY-26 failed the pinned Ruff formatting check in agent/latency.py. Reformatting the http_client signature on a disposable copy passed lint, formatting and the 592 tests. The source submission still needs that fix. Both distinct Android trees passed testDebugUnitTest and assembleDebug on Java 21. Both produced nonempty APKs. The native Linux ARM64 agent job remains outstanding.

The refreshed OpenSDR archive contained 87 items, 69 archived and 18 held. Its 57 scenarios and 366 runs matched the snapshot. The display exposed 64 cases. At 21:19 Pacific eight records differed and five assignments remained active. Drain and refresh before cutover.

## December 15 · Worker controls and batch migration

The existing Coordinator now supports host slots, account probes, spending limits, Lead follow-up and release rollback. See [operations](operations.md#optional-controls-for-the-existing-worker-loop). A disposable two-release test exercised all stages on one host, restored the prior revision after a failed live check and returned the change for repair. Service-specific rollback remains unverified in production.

[Batch intake](cutover.md#resume-a-reviewed-batch) found five submitted cases in Cortex and three in OpenSDR. Each needs independent evidence. At 12:01 Pacific, Cortex matched all 38 records. OpenSDR had 85 records against 84 saved, seven changed records and five unfinished assignments. Refresh after draining.

Mainworks passed its original type check and upgrade test in the [offline sandbox](migration-checks.md). Two browser tests still failed in the unchanged suite. Check the Herdr fixture and offline xterm asset before the full gate run. All three production writers remain on V2.

## December 15 · Cortex and OpenSDR migration rehearsal

The two read-only V3 dashboards now use refreshed snapshots. Both matched every work record through HTTP and opened the first and last records at 375 and 1440 pixels. Neither runs production dispatch.

| Project | Work | Unfinished | Cases | Source events | Database handoff on disposable copy |
|---|---:|---:|---:|---:|---|
| Cortex | 38 | 9 | 30 | 176,206 | Switched and rolled back. All 38 items returned. |
| OpenSDR | 84 | 23 | 61 | 164,674 | Refused with four unfinished assignments. |

Cortex GY-16, 17, 18, 21 and 26 passed their named scenario commands against isolated proposed merges. GY-21 needed a Dockerfile conflict resolution preserving PostgreSQL and the current Android toolchain. The diagnostic used embedded PostgreSQL and did not build the trial image. The source manifest lacks a production deployment command.

OpenSDR GY-25, 31 and 69 passed type checks and targeted tests. GY-25 needed a local conflict resolution moving the default persona setup into the shared project creation function. GY-61 arrived after the backup and passed the same diagnostic process. The four runs passed 71 automated tests and 14 browser tests. The two specified HTTP checks returned 200. Three assignments remained at the next comparison.

These are diagnostic results. The original revisions remain unchanged. Each of the eight saved submissions contains a case file without a corresponding V2 scenario revision in the snapshot. A case submitted by a Builder cannot serve as its own independent approval. Retain the source requirements, establish trusted scenario mappings, finish the project adapters and repeat the comparison on a drained source before switching. Use a fresh backup for any source changes.

## December 15 · Resume an imported work item

[Single-item intake](cutover.md#resume-one-imported-item) passed a disposable PostgreSQL handoff test. Two concurrent requests for one synthetic V2 item produced the same V3 ID. A local fixture exercised the Builder, source checks, independent review, candidate receipts, merge, deployment and live receipts. The original held record stayed linked and a repeat request after release returned the same ID. The switch without a project file kept intake disabled. Rollback succeeded before intake and refused to discard accepted work.

Production remains on V2. Each project still needs a fresh drained source, a reviewed target configuration, validated mappings and an isolated run with its own adapters. The pilot and historical snapshots have no release authority.

## December 15 · OpenSDR refresh

The newer snapshot at main d7bedd8 reconciled all 79 items, 40 unfinished, and all five scenario pins. Four assignments were recorded. The private dashboard showed 61 cases and all 79 items at desktop and mobile widths. The saved GY-11 revision now conflicts in server/index.ts. GY-68 merges cleanly. These are point-in-time observations while the original workers continue. Across the latest three restores, 6,011 items reconciled and 116 unfinished copies remain held.

## December 15 · Database handoff

A disposable source cloned from the Cortex restore switched to an isolated V3 archive and rolled back. The old database refused connections during the switch and returned all 38 items after rollback. A separate schema change caused a safe refusal and reopened the source. An active client also blocked the switch. The standby test verifies that rollback refuses newly accepted V3 work. See [database ownership](cutover.md#transfer-database-ownership). No production writer changed.

## December 15 · Restores and live changes

The isolated copies contain 6,009 items. All 116 unfinished copies remain held. Production ownership stays with V2. The current V3 cutover command only evaluates a plan.

| Project | Restored | Unfinished | Findings after restoration |
|---|---:|---:|---|
| Mainworks | 5,894 | 67 | 32 monitoring updates. All 15 pending checks belong to held items without leases. |
| OpenSDR | 77 | 40 | The source continued building and reviewing changes. Four saved submissions merged cleanly in isolation. |
| Cortex | 38 | 9 | Five monitoring updates. Four saved submissions merged cleanly. GY-21 conflicts in graphyard.trial.Dockerfile. |

The [source comparison](migration.md#check-for-changes-since-backup) caught changes even when counts matched. Both refreshed dashboards passed desktop and mobile checks. The OpenSDR reviewer flagged a billing link on unrelated failures. A subsequent revision of GY-11 passed 19 automated checks and 10 browser tests in isolation. The saved snapshot predates that fix.

The diagnostic replay passed on five of 15 Mainworks revisions, including two successful reruns. These results carry no release authority. The original check producers need current assignments. Three OpenSDR and five Cortex submissions lack pinned end-to-end scenarios. OpenSDR GY-76 has a pinned scenario that still needs a destination mapping and independent checks.

Before production, exercise the database handoff with the project’s own workers, checks and deployment commands. Preserve holds and local edits. After source activity drains, take fresh snapshots and rerun reconciliation. Keep the pilot separate from production.

## December 14 · Comparing saved work with main

All 6,007 restored work items and 49 unfinished scenario references reconciled. The 117 unfinished copies remain held. The live OpenSDR and Cortex lists matched the restored unfinished IDs, keys, goals, titles, stages and submitted commits. Neither list showed a lease at the time of comparison. Both projects still have V2 authority.

The [merge check](continuity.md#check-for-merge-conflicts) found these results against each saved main. A single item can have a submission and a newer pending check.

| Project | Clean comparisons | Conflicting comparisons |
|---|---:|---:|
| Mainworks | 38, including all 15 pending checks | 9 earlier submissions |
| OpenSDR | 5 | 0 |
| Cortex | 4 | 1 |

The Mainworks conflicts belong to GY-5638, 5658, 5701, 5756, 5757, 5770, 5775, 5785 and 5841. Check the revision before scheduling repairs. Cortex GY-21 had overlapping comments in graphyard.trial.Dockerfile. The isolated copy retained the JDK 21 and PostgreSQL requirements. The source branch still needs that resolution.

On the combined trees, OpenSDR GY-68 passed 10 assertions and 12 browser tests. Cortex GY-16, 17, 18 and 21 passed the dictionary, voice capture, desktop level and browser checks. Both Python checks passed for GY-26. The earlier Android check used the same Android and Ogg sources. These trials used submitted test definitions in isolation. They cannot replace independent approval, the complete project checks or fresh release evidence.

## December 14 evening check

Follow the 15 saved Mainworks checks. The half-hourly check reads the results of a separate service. The saved revisions matched both restored databases and the control plane by work key, lease epoch and commit. The V2 queue marked all 15 running because they had assigned executors. Their restored start times were empty. Keep the original holds and review each result before moving work.

- **Mainworks** · GY-5638 passed 163 of 164 tests and four of five E2E cases. The guide exceeded its word limit on this revision. The same test passed on its branch point and on the saved main. The replay does not issue an official V2 result.
- **Mainworks GY-5664** · 320 of 328 automated checks passed. Five failed and three were cancelled. Running the eight affected files serially passed all 12 tests in them. Four of five E2E cases passed. The smoke command timed out at 120 seconds with both 12 and four browser workers. In both repeats, the two dashboard version checks had no recorded verdict. Keep the original failure open.
- **OpenSDR** · The running app reported `f08f1e5`, 57 commits behind the saved main. The isolated deployment rehearsal served that commit, verified `a90e361` on a separate test port, promoted it to the simulated production port and restored the original commit. All four version checks matched. The real app was unchanged.
- **Cortex** · At 99dcc37, Gradle reported success even though a background thread raised a null pointer exception. The log shows an unavailable BinaryDictionary.openNative function while SubtypeTest was running just beforehand. Causation remains unconfirmed. The refreshed plan now accounts for GY-26. Six items across OpenSDR and Cortex still require independently approved scenarios. No production writer has been transferred.

The development CLI binds migration plans to one local mirror. A second copy with identical Git history rejected the first copy’s plan. The three refreshed plans retained 117 holds.

## Pilot upgrade mw-27 verified

Work item 27 finished after item 28. The numbers identify work items. The installed binary and HTTP endpoint both reported `6cc2bf3`. The reviewed tree matched development commit `97d18e9`. The Validator confirmed a second customer received HTTP 403 with no invoice content. The dashboard kept private command logs out of the response. The four reviewed screenshots for items 27 and 28 opened at phone and desktop widths.

The pilot includes account reservations, independent reviewer selection, isolated rehearsal checks and repair after a failed live check. No paid pool was activated. All three production installations retain their existing ownership. The V3 copies of all 117 unfinished items remain held.

### What is waiting to move

All 15 pending Mainworks trials had a saved commit. In six cases the work item still pointed to an earlier commit, and nine had no submitted head. The new continuity report reads the pending checks separately. Each of those 15 revisions matched its clean local worktree and merged individually without conflicts in a temporary Git calculation against the snapshot. The check results remain pending. The comparison made no changes to the source branches. See [migration](migration.md) for the new field.

The service release trial and the independent dashboard probe passed against isolated targets. The V1 migration command matched both records in each of two legacy fixtures and refused to overwrite the restored databases.

## Private pilot release mw-28

Help explains what the factory remembers between handoffs. Quality separates imported cases, current checks and validation history. Work item 28 shows the reviewed screenshots for candidate and installed pilot revision 712bb60. They show Help on an isolated invoice fixture. The Validator exercised the access denial separately.

Open **Factory → Work → Activity** to inspect one attempt. A return can carry a reviewed reason and a screenshot. Earlier attempts stay in Activity even when a later check passes. Reviewed notes and images are optional. The pilot keeps raw command output private.

## December 14 migration evidence

The old systems still own production. The isolated copies preserved 75 OpenSDR items and 60 cases, and 38 Cortex items and 30 cases. Six submitted changes had test commands on their branches with no corresponding scenario pin in the source backup. Testing those commands independently showed that they run. A branch can change its own assertions, so the results alone cannot carry approval into V3.

| Project and item | Isolated run on the submitted commit | Result |
|---|---|---|
| OpenSDR GY-68 | Founder trust brief and prototype assertions | 10 passed |
| Cortex GY-16 | Dictionary learning | 1 passed |
| Cortex GY-17 | Phone capture through storage | 1 passed |
| Cortex GY-18 | Desktop level display | 22 passed |
| Cortex GY-21 | Browser task with disposable PostgreSQL | 1 passed |
| Cortex GY-26 | API latency, desktop timing, Android compression and streaming | 5 API, 3 desktop and 10 Android tests passed |

The refreshed mirror contains the sixth commit, Cortex GY-26 at `df2a8bf`. The original snapshot table below describes an earlier backup. The new Android run used an isolated Java 21 toolchain on Omarchy. Its audio fixture compressed from 96,044 to 9,451 bytes. The API tests reported unclosed sockets. The separate Gradle cache setup on the base project logged the background exception noted below. These tests leave real hardware behavior unverified.

The first five remote working trees matched the submitted commits for tracked files and had no untracked non-ignored changes. Leave the original workspaces intact. They contain local settings and generated files. Confirm the source contracts independently before resuming these items. The simulated phone and desktop journeys still need device validation.

## December 14 pilot update

Release mw-26 at 281045b puts the filters and pager above the results in Work and Test cases. Choose 20, 40 or 80 rows. Press Enter repeatedly on Next to move through pages, then Tab to the first result. The pilot showed 5,909 work items and 778 entries under All cases, including 3 current checks. Open Validation history for the time range, summary cards and individual attempts.

Factory → Work brings current and archived work into one list in mw-23. Select a goal or search by key. Old history links open the same list with Archived selected. The December 13 snapshot contains 5,894 work items and 136 goals. Archived entries stay out of delivery counts and replay.

Product → Quality opens on 666 repository E2E cases in mw-24. Select **All cases** to browse all 775 imported entries. Choose a case name to open its run summary. Current observations and automated job verdicts are separate from the dated V2 results. Both catalogs were checked on the pilot at widths of 320 and 1,440 pixels.

Release mw-25 at 8fb55a0 shows exact keys first within current and historical work. It also carries goals into new adoptions from older backups. The upgraded reader verified the original OpenSDR and Cortex inventory checksums for 75 and 38 items respectively.

### Production handoff remains paused

The new independent dashboard probe built the pilot revision in a private environment, then checked the running pilot over HTTP. The revision, state response and Factory page matched. A wrong revision and an unrelated requirement were rejected. A separate test commit confirmed it could not write to the mounted source, observer or receipt location. This is a development-branch check. It does not replace application journeys. A disposable release also restored the previous service after an intentionally failed probe.

| Installation | Work matched | Unfinished and held in the copy | With a recorded blocker |
|---|---:|---:|---:|
| Mainworks | 5,894 | 67 | 67 |
| OpenSDR | 75 | 41 | 40 |
| Cortex | 38 | 9 | 4 |

The six items without a recorded blocker still need workspace and proof checks. In Mainworks the source has 15 pending checks that never started. The 43 local worktrees checked were clean and every commit had a reference in the backup mirror. Two matched the proposed head, 30 differed and 11 lacked a proposed head. A separate Git bundle restored all 43 refs into an empty repository and passed a full integrity check. This preserves committed work. It does not account for ignored files or other machines.

Before switching, reconcile the holds and pending checks, confirm provider limits and scoped identities, prove the real release rules and rollback in a shadow deployment, then freeze the original writer and verify a final snapshot. OpenSDR and Cortex stay on their own existing releases until Mainworks passes.

**V1 and V2 rehearsal.** The development branch's [migration command](migration.md) backed up and restored two early Graphyard schemas in isolated databases. Each fixture contained two records. The command rejected an occupied destination. An upgrade never transfers production ownership automatically.

The three project snapshots matched 6,007 work keys and all 49 references to required scenarios on unfinished items. Mainworks accounted for 5,894 keys and 44 references, OpenSDR for 75 and 5, and Cortex for 38 and 0. The rehearsal left 67, 41 and 9 items held respectively. The final Mainworks proposal query took about one second after reading the snapshot format once per query. The previous run took over four minutes. The two proposal files were byte-identical. These timings exclude backup, restore and comparison.

**Legacy baseline.** All 15 core scenarios on the isolated V2 checkout at dbfcab808 passed across runs. The disk-backed run passed 12. After allowing nested test containers in the isolated runner and providing their expected mount directories, the host and smoke scenarios passed. Accounts also needed network access to fetch its checksum-pinned OpenCode package. The test's version check rejected the installed version string with its leading v. These results establish the V2 baseline only. They do not establish V3 production parity.

**December 14 migration rehearsal.** All 5,894 Mainworks work keys matched. All 1,497 scenario rows and 26,505 run rows matched. The 32 work items that differed from the restored snapshot had newer revisions and update times after the backup. Only observation, update time and revision changed. All 44 unfinished scenario pins matched. The rehearsal did not transfer production ownership. See the rollout guide.

The tenth release, mw-21 at 80b23a2, separates Delivery and Machines. Factory and the architecture guide now agree on the nine delivery stages, Live and Rework. Switching tabs retains the work item, stage and replay event.

**Two simultaneous items, one repository.** Using the installed mw-21 binary with two workers in an isolated project, #18008 added minutes and #18009 added hours to a seconds converter. The scripted Builders each waited three seconds to make overlap observable. Both held assignments together for 2.73 seconds. Factory showed two Building and then two Live. Both passed testing, scripted review, validation, separate updates to main, deployment and live checks. The installed revision matched main and contained both functions. This tests coordination on one machine. It does not measure model throughput or multi-host scheduling.

The ninth release, mw-20 at e50c95a, explains Product, adds the delivery legend and separates Validator observations, automated jobs and the V2 archive. The December 13 snapshot lists 666 repository E2E cases among 775 tracked entries. Historical results never count toward V3 approvals.

The eighth release, mw-19 at 28e83af, shows validation results for #17 and all work in its goal. Verified the installed receipt text and navigation in Chromium at 375 and 1440 pixels. The two dashboard and invoice observations are shared on reviewed receipts only. The 75 activity entries scroll within the work card. Product screenshots were refreshed after installation and are separate from the historical Validator evidence.

The seventh release, mw-18 at 6a164c5, separates Product from the Mainworks guide. Product has Features, Architecture, Quality and Releases. The pilot map includes eight feature demos and nine Go packages. It uses a snapshot of package imports and explicitly linked work IDs. The ledger refreshes work and quality results automatically. The screenshots show the installed pilot at release time.

The sixth release, mw-17 at 19d612a, opens Overview with a remembered time range. The same window applies to Product and Performance. Live checks count once per work item. Current holds and outstanding release waits remain visible across time ranges. Factory now includes stage filters, work details and replay. Guide holds the 20 design decisions and architecture. The pilot tracks the dashboard revision separately from the last project check. External project runtime and owner decision requests still need integrations.

The fifth release, mw-16 at 5a4efed, puts the Delivery pipeline first. Read the number for the item count and the arc for its share of unfinished work. Live and archived items are excluded from that share. The connected dials wrap on phones and load independently of machine readings. Browser checks passed on the installed pilot, including delayed telemetry and pause and resume. Production remains on V2.

## What actually ran on December 13

**The V3 pilot upgraded itself. Production is still on V2.** Open the self-hosting trial, release history or live machine readings on the private network. These show the engine trial. The invoice and math projects have separate histories.

The engine delivered four changes to its isolated main branch. The third installed revision cd25214, which has the same tree as development commit aa2c6bd. The deployed binary ran a fresh invoice project, rejected a privacy bug, delivered the repair and served the correct dashboard state. A second machine reached the read-only dashboard. This trial did not write to a production branch.

The fourth release, mw-15 at 570184c, puts explanations behind the small information buttons. Hover, focus or tap for help. Escape or a tap outside dismisses it. Operational warnings stay visible. Acceptance checks on the feature map expand inline. The running process matched the approved revision. Browser checks passed on eight views at widths of 320, 390 and 1,440 pixels.

### Why reviews took so long

The dashboard change went through ten rejected reviews. One submission repeated an unchanged build. Later reviews found additional issues individually, and two gave conflicting guidance about keyboard focus during mouse hover. Now hovering previews help and keyboard scrolling returns to the focused control. The pilot ran the browser test on the exact candidate. A separate development change gives the reviewer the previous rejection alongside the new test report, so the reviewer can check the repair against the original finding. We still need to measure whether that reduces repeat reviews.

### What the migration rehearsal proved

- All three project archives restored. All 117 unfinished items remain on hold in the draft. The Mainworks mirror now has its two missing parent commits in a separate verified copy.
- A disposable Git server rejected an unauthorized update and accepted the intended revision after the test restriction was removed. A live GitHub deployment remains untested.
- Five starts of the real V3 dashboard exercised normal activation, manual rollback and automatic recovery after a failed health check. Both builds could read the same database schema.
- In a separate capacity drill, one heavy Docker job held a local slot. Another skipped that slot and could not use worker-west because unattended sudo was unavailable. Its next local attempt passed all 11 tests. The new limit applies only to V3 Test Runners sharing an execution account.

### What failed and what changed

1. Two first-time clients raced to create the PostgreSQL tables. Startup now serializes schema setup. A fresh database passed vet and the race suite.
2. The Code Reviewer could read the diff but had no evidence that tests had run. It stopped the upgrade. The Coordinator now supplies the accepted Test Runner report for that exact candidate. The reviewer still has no ledger credentials.
3. AGY identified a parked item that remained parked even after manual repair and a deploy lock that could stop independent Builders. An explicit retry of parked work now starts a new retry budget. Short claim decisions serialize in PostgreSQL. Only publication holds the local deployment lock. AGY also raised a timeout concern. The checkpoint code already starts its own ten-second deadline after cancellation. Claude had no credits for this second pass.
4. The archive initially missed two holds that had no written explanation and one historical test setup contract. The importer now preserves both. The new reconciliation command compares fields and dependencies as well as counts.

### How much work is waiting?

| Snapshot | Items | Events | Unfinished | Already held in V2 | Unfinished candidate commits found | Required proof references on unfinished work |
|---|---:|---:|---:|---:|---:|---:|
| Mainworks | 5,894 | 1,866,936 | 67 | 58 | 32 of 32 | 217 |
| OpenSDR | 75 | 92,218 | 41 | 2 | 5 of 5 | 115 |
| Cortex | 38 | 161,179 | 9 | 1 | 4 of 4 | 30 |

Every unfinished item is held in the V3 copy, including previously runnable items. A source hold, an assignment and a blocker can overlap. Mainworks had 16 unfinished assignments and 15 pending worker checks. None has authority in V3. The 43 local worktrees found for unfinished Mainworks tasks were clean in a read-only Git check. This does not cover ignored files or missing worktrees. Completed V2 items include closures. They are never counted as new V3 live deliveries.

**The three isolated restores passed.** The V3 archives reproduced the backups byte for byte. The isolated V2 databases restored with matching business table counts. All 6,007 projected work items matched the restored fields checked by reconciliation, including proof lists, prerequisites and policies. The 44 pinned scenarios on unfinished Mainworks work and five on OpenSDR matched the stored versions, environments and hashes. Cortex had no pins on unfinished work. Mainworks also preserved 1,759 screenshot records. All 479 worker checks matched on ID, work ID, candidate head and outcome.

The Mainworks restore alone took about 36 minutes. That is a real recovery cost. Preserve a tested standby and rehearse the final update before scheduling a switch. Of the 5,827 completed Mainworks items, 2,315 carried closure records. Keep these distinct from successful deployments. In total, 117 unfinished items remain held in V3. The comparison covers the snapshots, so it cannot establish that newer production activity is included.

### Application checks in isolation

- **OpenSDR** at a90e361 passed type checking, 195 non-browser tests and 103 Playwright tests in nine files. The standard run skipped six owner sign-in tests. Rerunning them with a disposable owner password and a fresh database passed all six. Each browser file used a separate server. The deployment test preserved data during redeploy and kept the previous release serving on failure. Its offline run used a populated npm cache. Screenshots stayed private.
- **Cortex** at 99dcc37 passed 275 API tests on Python 3.12 with 77 warnings, the web script syntax check and a Chromium journey through sign-in and first capture. The first sandbox lacked a localhost mapping. Adding it allowed the original test to reach the real app with its simulated identity provider. On Omarchy the Android debug unit-test task passed with JDK 21 and SDK 37. It logged an uncaught background dispatcher exception that needs investigation. The offline debug APK build completed in 175 seconds on a RAM-backed filesystem. The temporary APK was discarded. Native ARM desktop CI, desktop acceptance and physical-device checks remain outstanding.

These applications ran in network-isolated copies on the control host. Production data and credentials stayed outside. The runs establish that these specific journeys work on the mirrored code. They do not exercise each project's full V3 release process.

### Mainworks V2 browser baseline before switching

An offline copy of dbfcab80840 built from the lockfile. Five workers ran all 464 browser tests in 16.1 minutes on the ROG. **461 passed and three failed.** This is the V2 baseline, separate from the V3 dashboard and its isolated delivery trial.

- The map painted again while paused. It passed in a single-worker rerun. The cause of the first failure remains open.
- The terminal test expected a missing Herdr binary. The first environment exposed a host installation without a running server. The missing-binary case passed when the host installation was excluded.
- Two Lead requests needed external terminal assets. The page guard failed again offline. In a separate diagnostic, supplying the local xterm.js 6.0.0 files with identical SHA-384 hashes let all ten routes pass. Keep the original failure on record and provision those assets before the next offline trial.

The development engine also ran an isolated invoice through a second bare Git target and a separate scenario producer. It rejected unauthorized access, accepted the repair, verified the deployed response and matched the installed revision with both Git repositories. This fixture runs trusted demo code. It does not prove isolation from hostile code.
