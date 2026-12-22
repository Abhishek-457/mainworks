# Following work in Factory

Open **Factory → Delivery** at `/factory`. Select a dial to see the items at that stage, then select an item to see what it needs next. The number in a dial counts work items. Several items can share a single test run. The arc shows that stage's share of unfinished work, including holds and rework in the total and excluding archived items.

- **Running** means the item has an active assignment. An expired assignment no longer counts.
- **Waiting** includes items waiting for a worker, a prerequisite, a retry or their turn. Ready items wait here until a Builder starts.
- **Blocked** means a hold needs attention. **Parked** means another attempt needs authorization. Neither counts as waiting. The summary includes holds across all stages, including **Rework**.

Open **Inspect work & replay** to follow a change through its history. Replay uses the assignments and holds recorded at the selected time. Joining a batch keeps each member's assignment active. Replay can show recorded attention holds but cannot reconstruct past parking decisions.

**Machines** opens at `/factory?tab=machines`. Each host card shows four bars: CPU busy, I/O pressure, Memory and Disk, plus free space and the one-minute I/O average. They include load from all projects. Switching tabs retains the work, stage and replay position in the URL. Machine readings always describe the present. Freeze display pauses updates on that page while the factory continues running.

**Agents** opens at `/factory?tab=agents`. The **Agents** link in the header opens the same tab. Each row is one alias from this project's `BuilderAccounts` or `ReviewAccounts`, with its roles, a status in words, occupied slots and links to active work. Each status also has its own symbol, so none relies on color alone.

- **Available** · a fresh health record says the alias accepts work and has a free slot for this project.
- **Busy** · every slot is occupied by this project's unexpired assignments.
- **Exhausted** · the record reports no remaining credit. Assignments skip the alias until a fresh record says otherwise.
- **Unavailable** · the record is fresh but the alias is disabled, has no slots, or would be refused by dispatch on this Coordinator because the record names another machine, lacks the configured role or has invalid spending limits. The row never says which.
- **Unknown** · the record is missing, expired or unreadable. Missing health never counts as capacity.

Each row shows how long its health record stays valid or how long ago it expired. Occupied slots and active work count this project only, although other projects can share an alias. The list refreshes every 10 seconds while visible, and Freeze display pauses it. **Pools and setup** keeps the pool counts and the private Coordinator commands. The tab is read only and never changes dispatch. See [Name the project and review agent setup](operations.md#name-the-project-and-review-agent-setup) for what it publishes.

**Settings** opens at `/factory?tab=settings`, and **Pools and setup** on the Agents tab links to it. It shows the effective limits in one read-only place. **Accounts and sessions** counts each configured alias once, even when it is in both pools, and gives the Builder and Code Reviewer pool sizes. Each alias shows its sessions in use against the sessions its health record configures. The total adds only aliases with a current reading. A stale, missing or unreadable record shows capacity unknown, says why, and is left out of the total. An exhausted alias keeps its configured sessions but takes no new work. Sessions in use count this project only. **Delivery** shows the effective release strategy and maximum batch size, the command timeout with its lease, the single merge writer and whether Code Reviewers must be independent of the item's Builders. **Lead QA holds** shows whether the Coordinator asks the Lead to investigate blocked QA holds automatically (`LeadQA`, see [Automatic Lead investigation](qa.md#automatic-lead-investigation)). When it is not configured, blocked holds wait for the operator to run `mw qa-retry`. The setting never changes the checks themselves, and the page never shows a diagnosis or adapter failure. A session is one concurrent run an account accepts. Loop workers are set per `mw loop` process with `-workers`; without it a loop or drain starts ten workers, or one per test lane when the project configures more than ten lanes, and the running count is not visible to the dashboard. Machine limits come from the optional `Machines` file. The page never estimates a value it cannot read and changes nothing. Change these settings in the project file, pausing and draining first because they change the policy. `LeadQA` is the exception: it is not policy, so restart each `mw loop` after changing it.

On first startup and after an upgrade, `mw serve` and `mw operator` show the Linux control host when MW_FLEET is unset. Every dashboard viewer can see its hostname and host-wide CPU, memory, disk and I/O pressure readings. To opt out, start the dashboard with an empty MW_FLEET (`MW_FLEET=`). To select trusted SSH hosts, set a space-separated list of aliases such as `MW_FLEET='local build1'`. The list is used exactly, so omit `local` to hide the control host. Mainworks does not discover hosts. A host that cannot be read appears offline rather than idle. Machine readings never change dispatch or SSH policy.

## Validation and evidence

A change passes four checks before it counts as Live. Each attempt is recorded as an event on the work item.

| Check | Stage | What it checks | What is recorded |
| --- | --- | --- | --- |
| Test Runner | Testing | The project's test command runs on the proposed merge, which can include earlier changes still under review. | One verdict for the whole job: passed, failed or interrupted, with a safe one-sentence diagnosis when Mainworks recognizes the failure. Command output, test names and file paths stay in the private log. |
| Code Reviewer | Review | An independent reviewer compares the change with the acceptance criteria. | Passed, or failed with findings that return the item to Rework. |
| Candidate check | Validation | The Validator checks the candidate revision before merge. | A Candidate verdict for that revision and any named observations. |
| Live check | Released | After the Deployer publishes, the Validator confirms the live app serves the same revision and checks it. | A Live verdict. A pass requires the observed revision to match. |

Results come from three kinds of evidence.

- **Automatic checks** run for every item. The test command and the Validator's configured commands each record a verdict.
- **Scenario proofs** apply only when the work lists **Required checks**. The scenario producer writes a receipt with one observation per named proof. A pinned E2E scenario must match its approved definition.
- **AI screenshot review** is optional and configured per project. The capture saves 1 to 8 screenshots and possibly a video, and the QA agent returns pass, fail or blocked. See [Visual QA](qa.md).

Not every run has a readable summary, log excerpt, screenshot, recording or AI verdict. A run can pass without any of them.

To choose these checks from a specification, see [Planning tests and proof](testing.md).

### Example: candidate and live proof

Work #7 has the full revision `4f2c9a1e07b3d5c6e8f9a0b1c2d3e4f5a6b7c8d9`. Both pages abbreviate it: Factory shows the first 10 characters, `4f2c9a1e07`, and Product → Quality shows the first 9, `4f2c9a1e0`. After the candidate check passes and the merge writer advances main, the item waits at **Merged** for the Deployer. At that point **Validation results** in **Factory → Work** shows **Candidate · Passed** for `4f2c9a1e07` with its named observation, and **Live · No result recorded**. In **Product → Quality → Current checks** the same proof lists `#7 · Candidate passed` with `4f2c9a1e0`, and `#7 · Awaiting deployment · live · 4f2c9a1e0`. Earlier, at Validation and Approved, only the candidate row appears. After the Deployer publishes and the live check passes, both pages also show a Live pass for the same revision. A candidate pass never stands in for the live check.

### Inspect evidence

- Open **Factory → Work** and select the item. Read **Validation results**, then expand **Activity** to see every attempt, newest first, including earlier revisions.
- Open **Product → Quality**. **Current checks** lists each required observation and its recorded results. **Validation history** labels attempts as Automated tests, Candidate validation or Live validation.
- A failed check shows **Failed** in history and **Returned for rework** in Activity, with the diagnosis described in [Why a check failed](#why-a-check-failed). Without a diagnosis or published summary it reads, for example, "Pre-merge validation failed. Details are in the private log." The operator reads the full output with `mw state`, as described in [Product → Quality](quality.md#read-a-work-items-evidence).
- **No screenshot shared for this run** means no image or recording was published for that pass. The note then says what is known: named required checks, a QA or Browser QA verdict recorded without media, private QA results, or that Mainworks recorded only that the configured checks passed and no browser walkthrough is recorded. It never implies that a screenshot was captured. QA screenshots and recordings stay in the operator's private archive unless the dashboard sets `MW_SHARE_QA=1`. An attempt that stopped before capture has no recording, and a removed archive file breaks its link.
- **Served revision check passed** on a Live pass means the live app reported the same revision as the candidate, shown by its first 10 characters. It confirms which revision is deployed. It is not a browser walkthrough and captures nothing. Only **Browser QA** results come from an agent using a browser.
- Shared screenshots appear as thumbnails and shared recordings as players in **Validation results** and on the last return for rework. A recording loads only when played. **Activity** keeps compact links.

### Read the activity

**Activity** describes each recorded event, newest first, in a short sentence for its role and stage, for current and earlier attempts alike. For example: **Builder started building**, **Builder submitted a change**, **Tests passed · 42 tests**, **Code review approved**, **Candidate validation passed**, **Merged into main**, **Deployed** and **The live check passed**. A failure or interruption that sends the item back reads **Returned for rework**. The line below gives the time, how long the step took when its start was recorded, the first 10 characters of the revision when known, and the handoff, such as **Next: Code Reviewer** or **Now Live**. The full revisions stay under **Revision and assignment details**, and every evidence link stays in place.

The test count appears only when it is unambiguous. The Test Runner output must hold either exactly one Node test runner summary with no failures, using the `# tests`, `# pass` and `# fail` lines that `node --test` prints in TAP or the `ℹ` lines of its spec reporter, or a complete numbered set of full suite shards, each announced by a line such as `Full suite shard 3/8 (exit 0)` and followed by its own summary. For shards the count is the sum of each shard's first summary, so a focused rerun before the shards or after a shard's summary is not counted twice. A missing, repeated or failed shard, any failing test, missing lines or inconsistent totals show no count, and Playwright totals are never counted. The database reduces the output to those lines and the dashboard publishes only the number. Activity never shows raw logs, reviewer text or observations, and the private output stays in `mw state`.

### Recorded harness and model

**Factory → Agents** lists, under each alias, one line per configured role with the harness and model from its shared health record, such as `Builder · Harness claude-code · Model opus`. An alias can use different models for building and review, and several aliases can share one model. A missing label, missing record or unreadable registry shows unknown. In **Activity**, each Builder and Code Reviewer assignment, including retries and recoveries, has a compact line such as `Harness codex · Model gpt-5`. The value was recorded when the work was assigned and never changes when the registry does. When an assignment ends, including when a shared candidate is requeued, the item no longer reports a current harness or model. Assignments recorded before 3.1.6 or without metadata read `Harness unknown · Model unknown`. The labels describe the run only. They never change who may review, quotas or delivery checks. See [operations](operations.md#sharing-accounts-across-projects-on-one-coordinator) for the registry format.

### Why a check failed

When a check fails or stops, the dashboard reads the private runner output with fixed rules and publishes one sentence in history and on the last return for rework. It recognizes eight causes: the change did not compile, a test result did not match the expected value, a browser check did not find the expected page state, a check ran past its time limit, a response was not in the expected format, code review returned findings, the check environment failed on its host, and interactive QA lacked the evidence for a verdict. For example: "Testing failed because the change did not compile; a Builder will rework the change." Any other failure reads "failed for a reason Mainworks does not recognize" with its stage and next step.

The sentence uses only fixed wording and, when several tests failed, their count. It never quotes test names, file paths, log lines, test data or model output. The sentences for a host fault and for blocked QA stay neutral: they name what stopped the check without claiming the change was innocent, because a quoted fault or a missing QA step never proves anything either way. A code review that quotes the same fault prose inside its findings is still a rejection, not a host outage. An explicit `summary` for the same attempt in `MW_ACTIVITY_FILE` replaces it. No model or extra service is involved, and verdicts, access and `mw state` output are unchanged.

A Builder returning to rework receives a private summary at the start of `MW_REASON`: the check and its stage, any required check, the latest failing test, its location, and expected and actual values when the output shows them. The start and end of the diagnostics follow within the 8 KiB limit, because test runners report failures last. The full, unmodified output stays in the ledger for `mw state`.

The summary keeps a cause that does not prove a product failure apart from one that does, and starts with `Diagnosis` and `Category` so a tight limit keeps them. A sandbox or host fault, such as `bwrap` failing to create a nested user namespace or a full disk, reads `Diagnosis: infrastructure failure` with a fixed `Infrastructure` line, and a time limit it caused appears as `Also seen` instead of replacing it. A runner reporting its own timeout as an assertion is not treated as proof of a defect: a real expected and actual mismatch, such as `got 200, want 404`, Playwright's `Expected:` / `Received:` pair, or a node assertion like `expected 404 to equal 200`, is required, and it stays the diagnosis even when a deadline or a fault appears later in the same log. Interactive QA that stopped as blocked reads `Diagnosis: missing evidence` with the `Missing step` the wrapper named, or the `QA reason` when it named none, even when a host fault is also present. A proven compiler, assertion, browser or format failure stays the diagnosis, with any infrastructure fault or missing QA step listed beside it.

Quoted QA text is one line of at most 200 characters, with URLs (including bare host addresses), paths, email addresses and anything that looks like a credential, including unlabeled hex tokens and access tokens, replaced by placeholders. Log text is only matched, never followed. The Lead QA adapter receives the same summary, limited to 1 KiB, as described in [Automatic Lead investigation](qa.md#automatic-lead-investigation). The dashboard shows only the fixed sentence. Nothing is retried, and no verdict or policy changes because of a diagnosis.

## Tab views and loading

The Factory page has five views: Delivery, Work, Machines, Agents and Settings. The `tab` query parameter selects a view and stays a deep link, so `/factory?tab=machines` opens the Machines view directly.

The chosen view is decided before the first paint. A small synchronous script in `<head>`, next to the theme script, reads `tab` and marks the document before the rest of the page renders; matching style rules then hide the other sections. A deep link to Machines, Agents or Settings therefore never flashes the Delivery pipeline while `/dispatch.js` or the view's data request is still loading. Once the page script runs, `updateTabs` owns the final state: it sets the same view, marks the selected tab with `aria-current="page"`, clears the early `data-view` mark so it alone decides the view, and refreshes every tab link. Delivery stays the default for `/factory`, `/factory?tab=work`, history deep links and unknown `tab` values.

## Reading the stages

| Stage | Role | What happens |
| --- | --- | --- |
| Ready | Builder | Work waits for its prerequisites and a free Builder. |
| Building | Builder | A Builder prepares a commit. |
| Testing | Test Runner | The change waits for a turn, then automated checks run on the proposed merge. |
| Review | Code Reviewer | An independent reviewer compares the change with the requirements. |
| Validation | Validator | The Validator checks the candidate before merge. |
| Approved | Merge writer | The change passed review and validation. The writer checks that its base still matches main before merging. |
| Merged | Deployer | The change is on main and awaits deployment or is deploying. |
| Released | Validator | The Validator checks the installed revision. |

**Live** counts changes that passed the deployed check. **Rework** sends findings back to a Builder. A held item needs attention before it can proceed. Open the Mainworks architecture guide for a walkthrough of each stage.

In a project with parallel tests, a change can merge while the previous revision deploys or runs live checks. Deployments still run one at a time in merge order. If a live check fails, later merged work can wait for a repair. See [Merge and deployment order](batching.md#merge-and-deployment-order).

### Why work is queued

Open **Testing** to see all changes waiting for tests or already in testing. Its filter offers **All testing** (`?stage=testing`), **Before tests** (`?stage=queued`) and **Tests started** (`?stage=verifying`). Existing links keep their original scope.

If an earlier change drops out, later changes need a fresh test against the new code. Within each priority, Mainworks puts changes that already passed independent review first. Each gets its own test run and must pass review and validation again.

The summary under the dials explains delays before testing. Select a change for its own reason.

- **Waiting on earlier work** links to a change that must progress first. When available, the summary shows how many test lanes are in use. A lane can stay occupied through review and validation even after its tests finish.
- **Waiting their turn** means another change can start first. **Waiting for a free test slot** means the test machines had no free slot on the last attempt. Mainworks retries automatically.
- **Waiting for prerequisites** means another item must pass its live check. Open the waiting change for the item IDs.
- **Ready to start** means the next available Test Runner can take the change. A project pause or retry delay can defer assignment. Open the item to check its retry time.

If Mainworks has no recorded reason, the summary says so. It gives no estimated start time. Replay hides current wait reasons. **Freeze display** keeps the last reading on screen.

A **Merge conflict** sends the change back to the Builder before tests run. **Revision and assignment details** counts conflicts separately from failed checks. The third conflict parks the item for review. See [Conflicts before merge](batching.md#conflicts-before-merge).

## Finding current and archived work

Open **Factory → Work**. Current items appear first. Use All work to narrow the list to current or archived items or an original stage. Selecting a dial or replaying events shows only the current pipeline. The date is the backup time. Archived rows never count as active, whatever replay position is selected. Search a key such as GY-42, a title or a goal. The filters combine. As in Product → Quality, choose 20, 40 or 80 rows per page and use Previous and Next to browse. Choose **No goal recorded** to find ungrouped work. V2 stages keep their original meanings. Done includes closed work, so use V3 Delivery to check current releases.

The optional archive adds read-only metadata to the same list. It never schedules a job or supplies current delivery evidence. To include it, add `--work` to the [case export](quality.md) for a trusted, isolated V2 restore. Review the titles and goal labels for your audience before enabling it on a private dashboard. The work endpoint shares the archive’s repository checks and exposes only keys, titles, goal labels, source stages and the snapshot time. Full records remain in the private migration archive.

### Inspect change impact

In Product → Architecture, select a component. Follow **Used by** to see its direct callers. Indirect callers are grouped by the shortest number of dependency links to the selected component. **Depends on** shows what the selected component calls. Only configured links appear.

Assigned work and items that need attention appear beside component names. Open an unfinished item to inspect its activity. Expand linked changes to browse their latest updates, newest first. A date describes the work item’s last update. The diagram shows the current configured dependencies.

The required check count covers distinct proof names on available linked items. Open a work item to see the evidence. A live check applies to that change and does not measure code coverage.
