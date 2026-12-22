# Planning tests and proof

This guide shows how to turn a product specification into critical user journeys, tests and recorded proof in a Mainworks V3 project. It separates what the Coordinator enforces today from a continuous gap detection and test generation workflow that is only proposed. Mainworks does not write comprehensive tests for a project, and no command or dashboard page means that such tests exist.

## From specification to journeys

Start from the product specification, not from the code. For each capability, list the critical user journeys that people depend on. Record each journey in four parts.

- **Preconditions** · the account, data and state the journey starts from, such as a signed-in customer with one unpaid invoice.
- **Actions** · what the person does, in order, through the real interface.
- **Observable outcomes** · what the person can see or receive, such as a page state, a file, an HTTP status or a message. Choose outcomes that a check can read without trusting the implementation.
- **Risks and negative cases** · who must be refused, what must not appear, and which inputs are empty, very long, malformed, slow or concurrent.

Write the outcomes into the work item's acceptance criteria and name the scenarios that must be proven. For example, `Download my invoice` has the criteria "Alice gets invoice 123. Bob gets HTTP 403 and no bytes." and `"proofs":["Alice","Bob"]`. Bob is the negative case. Without him, a check would pass even if the app served every invoice to everyone. To show a journey on Product → Features, add it as a flow in the feature map, as described in [Feature flows](quality.md#feature-flows).

## Who covers what

| Layer | Owner | Runs where | What it should prove |
| --- | --- | --- | --- |
| Unit | Builder, in the same change | Test Runner command on the proposed merge | Rules, parsing and edge values in one component. |
| Integration | Builder, in the same change | Test Runner command on the proposed merge | Components working together with real dependencies such as Git or PostgreSQL. |
| End to end, candidate | Operator-controlled `Validate` command and `ScenarioProducer` | Validator on the candidate before merge | Each named journey through the real interface, with a receipt for each proof. |
| End to end, live | Operator-controlled `Live` command and `ScenarioProducer` | Validator after the Deployer publishes | The installed revision serves the same journeys. |
| Visual QA | Optional capture and QA agent | Validator on the candidate and on the live revision | Visible defects that a scripted assertion can miss. |
| Interactive QA | Optional interactive wrapper and model | Validator on the candidate only | Clicks, scrolling and viewport changes that reach states a fixed capture cannot. |
| Independent review | Code Reviewer | Review stage | The diff and its tests against the criteria, including missing negative cases. |

The Builder adds unit and integration tests in the same commit as the change. The Test Runner records one verdict for the whole job, so the verdict alone cannot show which journeys the job covered. Keep the end-to-end checks and the scenario producer outside the candidate and out of the Builder's reach, so a change cannot weaken the check that judges it. The Code Reviewer receives the Test Runner report at `MW_TEST_REPORT` and should return findings when a criterion, risk or negative case has no test. See [Require specific observations](operations.md#5-require-specific-observations) for receipts and [Validation and evidence](factory.md#validation-and-evidence) for each stage.

A planner that runs only the suite a patch edits can skip sibling suites the same journey needs. With `TestFlows` in the project file, each flow that applies to the candidate requires the Test Runner to report every listed suite as passed with at least one case, or the item is retried as a configuration fault. See [Required suites for a journey](premerge.md#required-suites-for-a-journey).

## Regression tests

When a defect reaches review, validation or live, add a test before closing the work. The test must fail on the defective revision and pass on the repair. Put it at the lowest layer that can observe the defect, and keep a journey check when a person could see it. Name the defect in the test so a later failure explains itself. The evidence is the recorded Test Runner or Validator verdict on each revision in the ledger.

### Example: a clipped campaign card

A campaign card on a dashboard shows its title, budget and an **Edit** action. On a 390-pixel phone the card's content is wider than the card. The card hides overflow, so **Edit** is cut off. The page itself still fits: the document is no wider than the viewport and nothing scrolls sideways.

- A check that only compares the document width with the viewport passes, because the document fits.
- A regression test checks each card at the phone width. The card's content must be no wider than its visible box, and the **Edit** action must lie inside the card and inside the viewport. In a browser test, compare the card's scroll width with its client width, and compare the bounding box of the action with the card's.
- Add the phone viewport and a long campaign title to the preconditions. Add "**Edit** is fully visible and can be selected" to the observable outcomes.
- Visual QA can also catch the defect from a screenshot, both on the candidate and on the live revision. A screenshot review is a judgment, not a regression test, so keep the assertion.

## Where proof is recorded

### Candidate and live checks

A candidate check proves the candidate revision before merge. A live check proves the installed revision after deployment. It passes only when the observed revision matches. A candidate pass never stands in for the live check. Both checks are recorded with their revision as events in the PostgreSQL ledger. A named proof is accepted only from a receipt for that exact revision and environment.

### The ledger

The ledger is the only source of V3 verdicts. **Factory → Work** and **Product → Quality** read from it. Product → Quality lists required observations and recorded results. A required observation alone does not establish coverage. A live pass applies to that change and does not measure code coverage.

### MW_FEATURE_MAP and the V2 map

`MW_FEATURE_MAP` names a trusted JSON file that `mw serve` and `mw operator` read once at startup. Field names match without regard to case, and the dashboard ignores fields it does not know. It refuses to start when the file is not valid JSON, a feature has no name, an `archiveKeys` entry is not `GY-` followed by digits, a `caseIDs` entry is blank, padded, repeated within one entry or contains a double quote or a backslash, a flow is invalid as described in [Feature flows](quality.md#feature-flows) and [Group cases by feature and user flow](quality.md#group-cases-by-feature-and-user-flow), the `performance` settings are invalid, or a `productArchitecture` component name is missing or repeated.

The page receives only display fields: `featureMap` cards with `name`, `url`, `traps`, `workIDs`, `archiveKeys`, `caseIDs`, `demoURL`, `screenshotURL` and `flows`, each flow with its `name`, `steps`, `expected`, `proofs`, `caseIDs` and declared `tests`; `productArchitecture` components with `name`, `description`, `dependsOn` and `workIDs`; `proofNames`; `browserSuites`; `productSpecURL` and `styleGuideURL`. Links are cleaned first. A `url` with credentials, a backslash or another unsafe form shows as Route withheld, and one with query values other than approved `tab` and `view` values shows its path with Query withheld. A demo, screenshot, spec or style guide link that holds credentials, a query, a fragment or a backslash, starts with `//` or uses a scheme other than HTTP(S) is dropped. Declared flow `tests` appear on Product → Quality as **Declared tests (plan)**. They are a plan, never a result.

Four fields are read but never sent to the page. `publicRouteValues` allows specific `tab` and `view` values in displayed routes. `architectureWorkIDs` links generated components to work on Product → Architecture. `performance` sets Performance goals, served on their own endpoint. `repository` binds a case archive: with `MW_CASE_ARCHIVE` set, `/api/case-archive` and `/api/work-archive` answer only when the map sets `repository`, the archive names the same repository, the archive was exported for the same bare repository the dashboard is bound to, and it holds cases and a snapshot time. `/api/work-archive` also needs a readable work list. Otherwise they report Archive unavailable. Imported case definitions are read from Git only for a bound archive. None of these fields runs a command, adds a check or changes a verdict. Traps are notes for readers. Restart the dashboard after changing the file. See [Mapping a project](../README.md#mapping-a-project) and [Bring the project map](operations.md#6-bring-the-project-map).

A flow has a `name`, ordered `steps`, an observable `expected` result and the exact `proofs` one Validator receipt must name. Product → Features reads each flow's result only from recorded receipts. `caseIDs` group imported cases on Product → Quality, and `tests` declare planned test files that [`mw coverage`](quality.md#test-coverage-from-flows) compares with main. The dashboard ignores `paths` on a feature or flow and the `flowAudit` settings, which only the opt-in [`mw flow-audit`](operations.md#audit-user-journeys-for-missing-tests) command reads. Flow `proofs` are not added to work automatically. Require the same names on the linked work, in the brief or through the project's `RequiredProofs`.

The V2 project file, `mainworks.json` or `graphyard.json`, also declared V2's checks. You can extend that file for V3, but the dashboard reads only the fields described here and never its checks. Only the opt-in [`mw-gate`](premerge.md) Test Runner reads the V2 check list, from the base commit. Required proofs come from the work item and the project's `RequiredProofs`, never from the map.

### Archives and imported history

A V2 case export in `MW_CASE_ARCHIVE` shows historical results in Product → Quality → Test cases. A work archive exported with `--work` adds imported records to Factory → Work, and `archiveKeys` list them on feature cards. Neither runs a case, approves a change or supplies V3 evidence. Imported records never count toward verified or live changes, and a historical V2 pass grants no V3 approval. See [migration](migration.md) and [Bringing over V2 cases](quality.md#bringing-over-v2-cases).

### Browser media

Visual and interactive QA store screenshots and recordings in the private `QAArchive` directory, and the ledger records their location. Back them up together. A visual QA capture writes one to eight PNG screenshots numbered from `1.png` without gaps, each up to 8 MiB, and an optional `run.webm` of up to 128 MiB, as described in [Visual QA](qa.md). For interactive QA the Validator checks `MW_QA_DIR` itself against the project's step limit, `InteractiveSteps`, 8 by default and at most 60, which also reaches the wrapper as `MW_QA_MAX_STEPS`. Only `1.png` up to that limit, for example `1.png` to `20.png` with `"InteractiveSteps": 20`, and `run.webm` are allowed. Any other entry, a missing `1.png`, a gap in the numbering, a screenshot that is not a regular, decodable PNG of at most 8 MiB and 32 million pixels, a video over 128 MiB or without the WebM signature, or a failure to archive the media stops the item for human attention before the wrapper's verdict is read, so even a fail is held. A timeout or a wrapper that exits with an error is held first with its own reason. Valid screenshots up to the first invalid one and a valid video are archived for every attempt, including one that stops, under names starting `interactive-`. The Validator itself does not require a video, but the shipped [interactive wrapper](qa.md#use-the-reusable-wrapper) turns a pass without `1.png`, a valid video, the confirmed revision and a running preview into a blocked verdict. A run without configured QA can pass with no media at all, so a missing screenshot never means a check failed, and a present screenshot never proves a journey worked.

### Private by default

Raw command output, observation text, Lead diagnostics and QA media stay on the Coordinator and the private operator console. The shared dashboard shows check names, verdicts, revisions and fixed failure sentences. To share more, set these on the read-only dashboard:

- `MW_SHARED_OBSERVATIONS` lists reviewed receipts, as `eventID:fullRevision:checkName`, whose observation text may be shown.
- `MW_SHARE_QA=1` shares QA screenshots and recordings. Set it only when every viewer may see them.
- `MW_PUBLIC_SCREENSHOTS` names a directory of reviewed screenshots for recorded Validator passes. Never point it at the QA archive.

Keep secrets and customer data out of test output, fixtures and screenshots. The private log and the Builder's rework reason still receive command output.

## Configure on a fresh or existing install

- **Fresh install.** Set `RequiredProofs`, `ScenarioProducer`, `TestFlows`, the QA settings and account pools in the project file before creating work, because the first bind records the policy and a later policy change waits until no item remains outside Live. Run `mw qa-setup` to check browser QA readiness and keep `MW_SHARE_QA` unset until every viewer is approved. Write journeys into briefs and the feature map from the first goal.
- **Existing install.** The ledger rejects a policy change while the project has any item whose stage is not live, archived items included, whether or not the project is paused. `mw pause` only stops new assignments, so it never makes a policy change acceptable by itself. A process started with the changed file refuses to bind, and processes still on the old file keep working. To change policy, stop adding work, let `mw loop` or `mw drain` finish the remaining items and confirm with `mw state` that no item has a stage other than live. Then change the project file, restart every `mw` process for the project and run `mw resume` if you paused. A process still on the old file stops with a policy error once the new policy is bound. If an item cannot reach Live, restore the previous file to keep working on it. Dedicated commands change policy under their own checks: `mw extend-reviewers` accepts a new file only when it appends Code Reviewer aliases and nothing else, and requires the bound policy to match `MW_PROJECT`, a paused project and no unexpired assignment. See [Add Code Reviewers to a stalled project](operations.md#add-code-reviewers-to-a-stalled-project). Projects without the new settings keep their existing checks, and new briefs can still name `proofs`.
- **Dashboard settings.** `MW_FEATURE_MAP`, `MW_CASE_ARCHIVE`, `MW_ARCHITECTURE_MAP`, `MW_SHARED_OBSERVATIONS`, `MW_SHARE_QA` and `MW_PUBLIC_SCREENSHOTS` belong to the dashboard process, not to the policy. Restart `mw serve` or `mw operator` after changing the feature map, case archive or sharing variables. A generated architecture map and new files under `MW_PUBLIC_SCREENSHOTS` are read on refresh. `mw flow-audit` and `mw coverage` read `MW_FEATURE_MAP` from their own environment.
- **Limits.** QA reasons are limited to 4 KiB. A visual QA capture holds 1 to 8 screenshots, as described in [Visual QA](qa.md). An interactive QA run takes at most `InteractiveSteps` steps and screenshots, 8 by default and at most 60, within `InteractiveMinutes`, 10 by default and at most 30. Mainworks passes them to the wrapper as `MW_QA_MAX_STEPS` and `MW_QA_RUN_MS`. Read [Interactive candidate validation](qa.md#interactive-candidate-validation) before changing them. `mw flow-audit` creates at most `maxNew` items per run, 1 by default and from 1 to 20, and creates nothing more once `maxOpen` audit items are unfinished, 3 by default and from 1 to 50. Other values stop the audit before any Lead call.

## Current behavior and a proposed workflow

**Enforced today.** When configured, the Coordinator does the following:

- runs the project's test command on each proposed merge, and with `TestFlows` requires every listed suite of an applicable flow to pass with at least one case;
- sends each item to an independent Code Reviewer, and with account pools never to an alias that built the item;
- requires a receipt for every named proof, for the exact revision, in both the candidate and live environments;
- runs visual QA on the candidate and the live revision, and interactive QA on candidates that touch `InteractivePaths` or carry `[UX]`;
- requires the live check to observe the released revision;
- never lets a candidate pass stand in for a live check.

It checks only what is configured and named. It does not measure code coverage, does not derive journeys from a specification and does not decide on its own that a journey is covered. Required observations, flows and declared tests in the map, files that exist and passing checks show what was recorded or planned, not that every journey or negative case is tested.

**Opt-in tools today.** [`mw flow-audit`](operations.md#audit-user-journeys-for-missing-tests) asks the configured Lead planner whether the tests on main exercise each flow and, with `-apply`, commissions ordinary test-writing work. A `no-gap` answer is the Lead's reading, never verified coverage. [`mw coverage`](quality.md#test-coverage-from-flows) compares the test files each flow declares with main and, with `-apply`, plans work for missing files. A present file is not evidence. Both run only when an operator or a timer invokes them, and the work they create passes the usual Builder, Test Runner, Code Reviewer, Validator, merge and live gates.

**Proposed, not implemented.** A continuous workflow would read the specification and every change without an operator or timer, keep a standing list of journeys, risks and negative cases without proof, and generate the missing tests as work is planned. No such workflow exists today. Until it ships and is documented, gaps are found by people, Code Reviewers and opt-in tool runs, and a feature with a passing live check may still have untested journeys.
