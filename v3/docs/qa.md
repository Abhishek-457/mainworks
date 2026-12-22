# Visual QA

For how optional AI review fits with tests, code review and live checks, see [Validation and evidence](factory.md#validation-and-evidence).

Screenshot review is a judgment, not a regression test. See [Planning tests and proof](testing.md#example-a-clipped-campaign-card).

The browser performs the steps. An AI agent inspects the resulting screens for visible defects, such as a clipped action or a confusing error. The agent cannot verify what happens behind a button from a screenshot. Keep the existing tests, access checks and live revision checks.

## Check readiness

Run `mw qa-setup` on the Coordinator with `MW_PROJECT` set, on a new install and after every upgrade. It validates the project file with the same rules as the Coordinator and reports the QA archive, the interactive wrapper, what triggers a run (`InteractivePaths` and `[UX]` titles) and whether the driver is configured. It also reports a missing or invalid project, prints a copyable example with `InteractiveQA`, `InteractivePaths` and `QAArchive`, and lists the next steps.

A configured driver is not a verified run. The command never reports a real run as verified: screenshots are archived for blocked and failed attempts too, so finding them only shows that an attempt ran. Confirm a pass verdict in **Factory → Work** or `mw state`. Sharing is a setting of the `mw serve` process, so the command only reports `MW_SHARE_QA` in its own shell. Check the dashboard's environment file, such as `dashboard.env`, for the setting actually in effect.

The command is read-only. It needs no database, starts no wrapper or model, changes no approval, sharing setting or project policy and prints no credentials. Apply its suggestions only after existing work finishes.

## Connect a project

Configure both executables and an absolute path to a private archive directory in the project file. Create the directory with mode 0700 for the runner. Restrict access and plan retention for recordings and screenshots.

```json
{
  "QACapture": "/opt/mainworks/qa/capture",
  "QAAgent": "/opt/mainworks/qa/review",
  "QAArchive": "/var/lib/mainworks/qa-archive"
}
```

Screenshots and video are available to the operator by default. Only set `MW_SHARE_QA=1` on the shared dashboard server if every viewer is allowed to see that evidence.

Keep both programs outside the candidate repository under operator control. Use a dedicated test account and synthetic records. The model provider will receive the task brief and screenshots. Obtain approval for that data and account usage before enabling review.

## Capture the journey

Install [qa-dashboard.cjs](../scripts/qa-dashboard.cjs) beside Playwright and install Playwright’s Chromium and FFmpeg in the browser directory. This example records the Help page from the first navigation through the final mobile interaction. It captures four screenshots, before and after opening the state machine explanation on desktop and mobile. Adapt the journey to the feature under review.

Use a trusted `capture` wrapper to choose the origin. Serve the candidate in an isolated preview and use a separate address for the live app. Only the candidate stage supplies `MW_SCENARIO_TREE` for a trusted sandbox launcher. Restrict the browser’s network access to the target.

```sh
#!/bin/sh
export PLAYWRIGHT_BROWSERS_PATH=/opt/mainworks/qa/browsers
case "$MW_ENVIRONMENT" in
  candidate) origin=http://127.0.0.1:18080 ;;
  live) origin=http://127.0.0.1:18081 ;;
  *) exit 75 ;;
esac
exec /opt/mainworks/qa/qa-dashboard.cjs "$origin"
```

The script checks `/api/version` against `MW_REVISION` before and after the journey. It writes the confirmed revision to `MW_OBSERVED_REVISION` once recording finishes. A custom capture must write one to eight numbered screenshots to `MW_QA_DIR` starting at `1.png` with no gaps, each up to 8 MiB. A single `run.webm` video up to 128 MiB is optional. The QA agent receives the screenshots and brief. The recording stays in the private archive for human playback.

## Review the images

Install `scripts/qa-codex` as an executable at the location below. Set up an approved, dedicated Codex login with image support and no connected tools. Point the operator’s `review` wrapper at the installed CLI and its private account directory.

```sh
#!/bin/sh
export PATH=/opt/codex/bin:/usr/bin:/bin
export CODEX_HOME=/var/lib/mainworks/qa-codex
exec /opt/mainworks/qa/qa-codex
```

The adapter uses a read-only, ephemeral Codex session. It ignores user configuration, disables shell and browser tools and rejects tool activity. Keep the account isolated from the app, deployment credentials and the Builder. Checks depend on the installed CLI supporting the adapter’s flags and JSON events.

A **pass** explains what looked correct. A **fail** identifies the image and the defect. **Blocked** means the evidence was insufficient. An unavailable model, exhausted account or malformed response cannot approve work.

## Explore interactively

[qa-interactive.cjs](../scripts/qa-interactive.cjs) lets a model drive the browser. Use it only with an isolated candidate preview that holds synthetic records. Mainworks supplies the driver and its layout probe, `qa-layout.cjs` beside it, which the driver loads from its own directory. Install both beside `qa-dashboard.cjs`. Run it from a trusted wrapper that fixes the preview URL and the model executable.

```sh
#!/bin/sh
export PLAYWRIGHT_BROWSERS_PATH=/opt/mainworks/qa/browsers
[ "$MW_ENVIRONMENT" = candidate ] || exit 75
exec /opt/mainworks/qa/qa-interactive.cjs http://127.0.0.1:18080/help /opt/mainworks/qa/explore
```

The driver checks `/api/version` against `MW_REVISION` before and after the run. It opens sandboxed Chromium at 1280 by 800 pixels. Before each step it saves a viewport screenshot to `MW_QA_DIR`, from `1.png` up to the step limit. Set `MW_QA_VIDEO=1` to keep `run.webm`. When the run finishes, the driver writes `MW_OBSERVED_REVISION` and prints `{"verdict": ..., "reason": ...}` on stdout.

`MW_QA_MAX_STEPS` sets the step limit, from 1 to 60 with a default of 8, and `MW_QA_RUN_MS` sets the run limit, from 10 seconds to 30 minutes with a default of 10 minutes. Mainworks sets both from the project's `InteractiveSteps` and `InteractiveMinutes`, which `mw qa-setup` and **Factory → Settings** show. Every step sends one screenshot to the model, so the step limit bounds spend.

Each step runs the model executable in an empty directory with only `PATH` set. The model receives one JSON brief on stdin with these fields: `title`, `criteria`, `step`, `maxSteps`, `secondsLeft`, `viewport`, `path`, the visible `actions`, `choices`, the visible status and alert `messages`, the privacy-safe `layout` observations described below, the base64 PNG `screenshot` and `history`, the last five observations of this run. Each action has an `id`, a `label` and a `kind`: `button`, `text`, `select`, `checkbox` or `radio`. Text fields and selects add their current `value`, selects their `options`, and checkboxes and radios `checked`. Each history entry holds `step`, the `path` of the page the action landed on without query or fragment, the `viewport`, the `action` and, for a click on a control that names itself, a short `evidence` taken only from that control's `aria-label` or title. When a click started a file download inside that click's own bounded window, the entry also carries the fixed word `download: "started"`. This is the Playwright download event only: with `acceptDownloads` false the transfer is cancelled and the driver never learns or records a filename, a URL or any bytes, and it can never say that anything was saved or correct. See [Test a download](#test-a-download). The history never holds filled values, raw markup, tokens or screenshots, it is never written to the QA directory or any public state, and a model reply cannot add to it. Evidence is untrusted data: it is length-limited and stripped of control and markup characters before it enters the brief. The model must print one JSON object of at most 16 KiB within two minutes. For example:

```json
{"action": "click", "target": 3}
```

The other replies are:

- `{"action": "fill", "target": 2, "text": "Ada Test"}` types into a text field and `{"action": "clear", "target": 2}` empties it;
- `{"action": "select", "target": 4, "option": "Pro"}` picks an offered option directly, without clicking the dropdown open;
- `{"action": "check", "target": 5, "checked": true}` sets a checkbox, or selects a radio;
- `{"action": "tap", "target": 3, "x": 10, "y": 85}` touches a point inside an observed control;
- `{"action": "press", "key": "Shift+Tab"}` sends one whitelisted key to the focused element;
- `{"action": "reload"}`, `{"action": "scroll", "direction": "down"}`, `{"action": "scroll", "to": {"target": 3, "edge": "top", "offset": 85}}`, `{"action": "scroll", "to": {"viewport": "bottom"}}`, `{"action": "viewport", "name": "mobile"}`, which switches between `desktop` (1280x800), `mobile` (390x844) and `short` (390x460), and `{"action": "restart"}`, which returns to the starting screen; the driver revisits only the original validated preview URL, and a reply that carries a destination with `restart` is rejected as invalid;
- a `pass`, `fail` or `blocked` action with a `reason`.

**Disclosure state.** Each entry in `actions` also carries `expanded`, and the brief carries a fixed `notes` text that explains it. `expanded` is the current state of a disclosure control, read from the page just before each step, so it reflects the last click, tap, key press, scroll, viewport change, reload or restart. It is `true` or `false` only when the page states it reliably: the `open` state of a native `<details>` for its first `<summary>`, or an `aria-expanded` of exactly `true` or `false`. Every other control, including one with any other `aria-expanded` value, reports `null` for unknown. A row opened on desktop that stays open after a resize to mobile is therefore reported as open, and activating it would close it. `notes` tells the model that activating an open control closes it and that scrolling reveals more of content that is already open. It describes the controls only and never suggests a verdict. The field adds no page HTML, selectors or page text beyond the existing labels, and it never enters the history. A model that ignores both fields keeps working. The wrapper contract, test evidence, screenshots, revision checks and fail-closed verdicts are unchanged, so upgrade by installing `qa-interactive.cjs` and `qa-interactive-wrapper.cjs` from the same release. A custom driver that follows this protocol should report the same fields. `node v3/tests/qa-interactive.cjs` checks this in real Chromium with a deterministic model: a case row left open on desktop is still reported open after a resize to 390px, its detail below the fold is reached by scrolling and back, the row closes and reopens, a native `<details>` reports its state, and a plain control and an invalid `aria-expanded` stay unknown. A page whose open row really lacks its detail still ends in a fail verdict.

**Precise positioning.** Besides the coarse `direction` scroll, the model may ask for bounded, precise scrolling: `{"to":{"target":<id>,"edge":"top"|"center"|"bottom","offset":<px>}}` scrolls by exactly the distance that places that control edge at `offset` whole pixels from the viewport top, and `{"to":{"viewport":"top"|"bottom"}}` jumps to a page end. The offset is clamped into the viewport and the result into the page, so the model can never scroll out of bounds. `tap` touches a point given as whole-pixel offsets from an observed control's top-left corner. The driver re-measures the control's frame and the hit target at action time and refuses the step as blocked when the point has left the control, fallen outside the viewport, or is covered by another element, such as a sticky header hiding the control's top. A covered or stale point is never clicked blindly. `tap` uses emulated touch in Chromium (`hasTouch`); that exercises the page's touch handling, but it is emulation in a desktop browser, not a test on a physical device. `press` sends one key from a fixed whitelist (`Tab`, `Shift+Tab`, `Enter`, `Escape`, `Space`, the arrow keys, `Home`, `End`, `PageUp`, `PageDown`) to the focused element and accepts no other key or field.

Typed text is synthetic: one line of at most 200 printable characters. The driver never offers password, file, payment card or one-time-code fields: it skips any field whose `autocomplete` holds a `cc-` token, `one-time-code`, `current-password` or `new-password`, in any case and position, such as `billing cc-number`. It types only into the field under the chosen control. The driver holds the exact element of every listed control outside the model's JSON and re-checks it on that element immediately before every click, tap or write, and again after the write: if the page replaced, moved, disabled or disqualified the control meanwhile, the run blocks with a reason instead of acting, so a swap during the model's think time can never reach a field the driver would never offer. A `press` lands only on a listed control or on empty focus: an autofocus password, card or one-time-code field, or an unlisted control covered by another control, is blurred and the run blocks instead. The model has no shell, code evaluation, file access or address bar, and the driver aborts requests to other origins, so a form cannot reach outreach, payment or other external services from the preview. Use synthetic records and never real credentials. Returning to the start or reloading alone is not a click or scroll, and a lone key changes nothing on screen: a pass still needs a real interaction, and a click still has to open something before a pass is believed. On the last step the model may only give a verdict. The driver prints a blocked verdict and exits 75 in these cases: a malformed reply, a missing reason, a model failure, the run limit, a spent step budget, a wrong revision, or leaving the preview.

A **fail** is the model's own finding, such as an invalid entry that was accepted, and returns the item to rework. Retry a blocked run with `mw qa-retry` after fixing its cause, for example by raising `InteractiveSteps` in the project file when the journey needs more steps: the limits never change a check, so the retry accepts them even while the item is held.

Each model call runs in its own process group. The driver kills the whole group, including any processes the wrapper started, and blocks the run in three cases: a step exceeds two minutes, the run exceeds its limit, or a reply exceeds 16 KiB. `MW_QA_STEP_MS` can only shorten the step limit.

The driver aborts browser requests to other origins, but the host network must enforce isolation. Run the wrapper where Chromium can reach only the preview, for example in a network namespace with a firewall. Only the model executable should reach its provider. Keep provider credentials in that executable's own wrapper and never in the candidate.

### Layout observations

A screenshot alone does not show that a nested table or a panel clipped its content: on a real candidate the document width passed while a long campaign name was cut off inside a mobile table, and another candidate clipped status columns. Every brief therefore carries `layout`, gathered from the same page at the same moment as the screenshot. It costs no extra provider request and names no new pages. Each step still ends in one independent model verdict; the observations never approve or fail work by themselves.

`layout` contains the `viewport` name and pixel size, `documentOverflowPx` for sideways document scroll, and at most four `issues`. Each issue carries only a safe element `kind` (`table`, `image`, `media`, `control`, `text` or `box`), an overflow `mode`, the `overflowPx` by which the content exceeds its box and rough `box` geometry rounded to eight pixels. It never carries raw HTML, private text, URLs or selectors. `mode` is `clipped` when hidden overflow cuts the content off, `overflows` when it paints outside its box, and `scrollable` when the element offers its own horizontal scrollbar. An intentional carousel or scrollable table is an observation, never an automatic defect; the model weighs it against the work's criteria.

Because a clipped column can hide behind a document that still fits, generated journey tests must assert that the relevant content itself fits, not only the document. For a Playwright step:

```ts
const overflow = await page.evaluate(() =>
  [...document.querySelectorAll('table, [role="region"]')]
    .filter(el => el.checkVisibility())
    .map(el => el.scrollWidth - el.clientWidth))
expect(Math.max(0, ...overflow)).toBeLessThanOrEqual(0)
```

Keep the document-width rule from the UX standard; it catches page-level sideways scroll. The element check above catches what it misses, and `v3/tests/qa-layout.cjs` proves the difference on offline Chromium fixtures at 390 and 1280 px: a long unbroken label in a nested table and an `overflow: hidden` box report as `clipped` with a zero document width, an intentional scroller reports as `scrollable`, and correctly wrapped content reports nothing. The offline browser harness runs this check after `v3/tests/qa-interactive.cjs`.

To check the driver, run `node v3/tests/qa-interactive.cjs`. It uses local fixtures and fake models, and it records a video. On a disposable profile form a scripted model completes a journey of 14 steps at 1280 pixels and 15 at 390 pixels: an invalid email is rejected, a valid entry saves, the values survive a reload, a cleared name is caught and the entry recovers, and a native select is set without opening it. The form also holds a password field and a `billing CC-Number` card field that must never be offered. An unrelated details page checks a single click plus history and restart. A second fixture replaces a listed Search field with a `billing cc-number` input, disqualifies another in place, redirects focus on focus, focusin or a timer, and swaps a listed button for an impostor on pointerenter, while the model thinks: the write and the click stop at 1280 and 390 pixels and nothing reaches the excluded field or the impostor. Key presses on a password, a card field, a one-time-code field and an obscured unlisted button are refused. Against a draft page with a sticky header, the fake model places the partially hidden note field with a precise scroll, taps 85px below its top on the visible area, verifies focus, label and first-line clearance, walks focus away with Shift+Tab and back with Tab, checks the draft is retained and that there is no overflow at both the 390x844 and 390x460 heights, and screenshots every step. A second model that taps the hidden 10px strip behind the header is refused as a blocked verdict with the screenshots retained. The test also covers the eight-step default, an action on the wrong control, a premature pass, a malformed reply, a reload-only run, a model timeout and a wrong revision. Against a synthetic export page it checks the download start: only the export click's own entry says `download: "started"`, an inert click and a stray download on a real scroll — whose stray really fired, proven by a status message the fake model checks — stay silent, a load-timer download that fires while the driver waits for the model, and a late download that fires after every click window has closed (each inert click schedules one 400 ms after its own window closes by construction, so the run proves it really fired) are never attributed to any click, nothing is saved into the QA directory, and missing or stale mapped proof blocks the pass. The offline browser harness runs this check after `v3/tests/metrics.cjs` with `CHROMIUM` set. That harness cannot nest user namespaces, so Chromium's own sandbox cannot start there. In that case the test confirms that the driver requests the sandbox. It then launches that browser without the sandbox and skips the video.

To check the reusable wrapper, run `node v3/tests/qa-interactive-wrapper.cjs`. The offline browser harness runs it after the driver test. See [Use the reusable wrapper](#use-the-reusable-wrapper).

### Test a download

A download journey is checked in two layers that must never be confused.

**Started.** When the driver performs a click, it watches for the Playwright download event only inside that click's own bounded window. The window opens at the click's actual dispatch — the moment the page itself stamps when the click is delivered, read back by the driver right after the dispatch returns — never during the driver's preparation, where it re-measures the control and confirms it is still offered. It closes a short grace of about two seconds later, always before the driver settles, takes the next screenshot or waits for the model. The driver always awaits the whole grace before deciding, and it reserves each event to at most one click, so one in-window event can never stand in for a second one. With `acceptDownloads` still false the transfer is cancelled and nothing is saved, executed or named. If an event fires inside that window and no earlier click reserved it, the next model call sees `download: "started"` on that click's own history entry, with the entry's viewport, on the candidate whose `/api/version` revision the driver confirmed before and after the run. That is all the browser can show: `started` never means saved, never means correct, and an entry without it says nothing either way — an inert button and a missing observation both stay silent.

**Correlation limits.** A download that starts outside every click window is discarded and never attributed: not during the driver's preparation of a click, not while it settles, takes a screenshot or waits for the model — the window is already closed there by construction — not on a scroll, viewport change or restart, not before the first click and not after the verdict. The window is still a timing window, not a causal proof: a download that a page timer or script happens to start inside a click's own two-second window would be attributed to that click if it is the first unreserved event there, because the browser cannot tell who ordered it. Keep the export the only plausible download source on the page under test, and treat `started` as one bounded signal beside the mapped assertions, never as proof of content.

**Saved and correct.** What arrives in the file is invisible to the browser and stays with the Test Runner. In the scenario file, map the fixture-only requirements to assertions with `asserts`, for example `"asserts":[{"flow":"invoice-export","suite":"invoice-export.spec.ts","assertion":"csv-content"},{"flow":"invoice-export","suite":"invoice-export.spec.ts","assertion":"export-rules"}]`, where the suite really downloads the export and asserts the CSV columns and rows, and another suite asserts the export rules, such as an empty export or an access denial. A pass on the visible flow completes these requirements only when the exact mapped assertions are reported for this work item and revision; see [Test Runner evidence](#test-runner-evidence). Missing or stale proof keeps the pass inconclusive and the driver blocks it.

**Seeded versus empty export.** Give the preview a fixture with seed rows for the happy path, so the model can watch a real export being offered, and give the mapped suite a second case that runs against an empty export and asserts what the empty file contains, such as headers only. Never assert the fixture rows in the browser: the model sees only that a download started, and the bytes belong to the suite. Do not branch the driver or the wrapper per feature; the observation and the mapping are generic.

The driver test proves this in a real isolated Chromium: `node v3/tests/qa-interactive.cjs` clicks a synthetic export and checks that only that click's entry says `download: "started"`, at 1280 and 390 pixels; an inert click and a stray download from a real scroll stay silent, and the test confirms the stray really fired through a status message the page publishes; a load-timer download that fires while the driver waits for the model (a 1250 ms timer against a 2000 ms model hold, on the same export fixture) is never attributed to the inert click and never suppresses a later real start; a late download that really fires after every click window has closed — each inert click on the export fixture schedules one 400 ms after its own window closes by construction — reaches no later entry; nothing is saved into the QA directory; and missing or stale mapped proof blocks the pass. A download after the verdict lands outside every window by construction; the test cannot fire one there because the context closes at the verdict.

## Find the evidence

Open **Factory → Work**, select an item and open its QA results or activity. **Product → Quality** shows the same evidence under Validation history. Each attempt has its own screenshot links and, if recorded, a **Watch recording** link. Visual review appears as **QA agent** and interactive QA as **Browser QA**, each with its own verdict, reason and media. Browser QA links keep the archived `interactive-` file names and the event ID. Numbered screenshots from `1.png` up to `60.png`, the highest `InteractiveSteps`, and `run.webm` are linked, so a journey beyond eight steps shows every step. The video includes the browser journey, not the time spent building or running unrelated tests.

Configure the same private archive path on the runner and dashboard. Keep it stable across upgrades. The archive holds the media while the Ledger records its location. Back them up together. Removing a recording breaks its link. Mainworks does not expire it automatically.

Configure QA after current work finishes. The Coordinator rejects changes to the project policy while work is unfinished. Existing projects without these settings continue their automated checks. Those checks must pass before AI review runs. An attempt that stops before capture has no recording.

## Interactive candidate validation

Some changes need a guided walkthrough of the running candidate before merge. A project can bind a trusted interactive QA wrapper to the paths that carry its user experience.

```json
{
  "QAArchive": "/var/lib/mainworks/qa-archive",
  "InteractiveQA": "/opt/mainworks/qa/interactive",
  "InteractivePaths": ["web/", "src/components/", "styles/app.css"]
}
```

`InteractiveQA` must be an absolute path to an operator-controlled executable outside the candidate repository. Each `InteractivePaths` entry is a relative file or directory prefix. Both settings are part of the project policy, so change them only after current work finishes. `QAArchive` is required. Projects without `InteractiveQA` keep their existing behavior.

`InteractiveSteps` (1 to 60, default 8) and `InteractiveMinutes` (1 to 30, default 10) limit each run, for example `"InteractiveSteps": 20` for a multi-step form. Mainworks passes them to the wrapper as `MW_QA_MAX_STEPS` and `MW_QA_RUN_MS` and accepts that many screenshots. They are not part of the project policy key: like `LeadQA` they bound spend, not a check, so raise them any time, even while an item is held at a limit, and run `mw qa-retry`. Restart each `mw loop` so future runs use the new values. `mw qa-setup` and **Factory → Settings** under Browser QA limits show the effective values. Keep `Seconds` above the run limit plus the `Validate` command and visual QA, because the Validator's time limit covers them all.

The Validator runs the wrapper on the pre-merge candidate after the `Validate` command, required evidence and any visual QA review pass. It runs when the diff from the recorded base to the candidate adds, changes, moves or deletes a path under a configured prefix, or when the work title contains `[UX]`. Live checks, the Code Reviewer, the Merge writer and rollback are unchanged.

### Wrapper contract

Mainworks starts the wrapper directly, without a shell, with a fixed `PATH` and only these variables:

- `MW_REVISION`, `MW_BASE`, `MW_ID`, `MW_TITLE`, `MW_CRITERIA` and `MW_ENVIRONMENT=candidate` describe the assignment.
- `MW_SCENARIO_TREE` is a private checkout of the exact candidate for an isolated preview.
- `MW_UX_PATHS` lists the matching paths, one per line. It is empty for an item marked only with `[UX]`.
- `MW_QA_DIR` receives one to `MW_QA_MAX_STEPS` numbered screenshots starting at `1.png`, each up to 8 MiB, and an optional `run.webm` up to 128 MiB.
- `MW_QA_MAX_STEPS` and `MW_QA_RUN_MS` hold the step and time limits from `InteractiveSteps` and `InteractiveMinutes`.
- `MW_OBSERVED_REVISION` receives the revision the isolated preview reported.
- `MW_TEST_EVIDENCE` names a private file with the bounded summary of the trusted Test Runner results for this work item and exact candidate. See [Test Runner evidence](#test-runner-evidence).
- `MW_QA_RESULT` receives `{"revision":"<MW_REVISION>","verdict":"pass|fail|blocked","reason":"..."}`. The reason is required and limited to 4 KiB.
- With `Guidance` set, `MW_GUIDANCE_DIR`, `MW_GUIDANCE_MANIFEST` and `MW_GUIDANCE_REVISION` hold the approved guidance from `MW_BASE`, never the candidate's. The visual QA agent receives the same variables from the tested base before merge and from the released revision on the live check. See [project guidance](operations.md#8-share-project-guidance). The shipped wrapper does not forward guidance to its model.

The wrapper starts the isolated candidate, runs `qa-interactive.cjs` against it with the approved model and dedicated account, writes the result and always stops the preview. Mainworks ships [qa-interactive-wrapper.cjs](../scripts/qa-interactive-wrapper.cjs) for this. A custom wrapper must meet the same contract.

### Use the reusable wrapper

The wrapper starts the operator's preview launcher, runs the existing [qa-interactive.cjs](../scripts/qa-interactive.cjs) driver against the printed origin, writes `MW_QA_RESULT` and stops the preview on every exit path. It checks that the launcher, model and driver are absolute paths outside `MW_SCENARIO_TREE` and never runs a file from the candidate checkout itself. It forwards none of its own environment to the driver except `PLAYWRIGHT_BROWSERS_PATH`, `MW_QA_STEP_MS` and the limits `MW_QA_MAX_STEPS` and `MW_QA_RUN_MS`, so credentials never reach the preview, browser or model. It allows the driver one minute beyond the run limit and checks every numbered screenshot it finds. The Validator's checks are unchanged.

Follow these steps on a new V3 installation. After an upgrade, repeat the first step and the test at the end.

**Install the scripts.** Copy `qa-interactive.cjs`, `qa-layout.cjs` and `qa-interactive-wrapper.cjs` from the same release into `/opt/mainworks/qa`, beside `qa-dashboard.cjs` and Playwright, and make them executable. The driver loads `qa-layout.cjs` from its own directory, so interactive QA fails to start without it. Install Playwright's Chromium and FFmpeg into `/opt/mainworks/qa/browsers`. Replace all three scripts together when you upgrade.

**Provide a trusted test environment.** Write a preview launcher outside the candidate repository, for example `/opt/mainworks/qa/start-preview`. It receives only `PATH`, a private `HOME`, `MW_SCENARIO_TREE` and `MW_REVISION`. It must:

- start the checkout inside a sandbox, such as a container or network namespace, with synthetic records and no production, deployment or provider credentials;
- serve `/api/version` with the candidate revision;
- print the loopback origin, such as `http://127.0.0.1:18080`, as its first line within the start limit;
- keep running until stopped and leave nothing behind when its process group receives SIGTERM.

The wrapper accepts only `http` or `https` origins on `localhost`, `127.0.0.0/8` or `[::1]`. It starts the launcher in its own process group and sends SIGTERM, then SIGKILL after five seconds. A preview that exits during the run blocks a pass.

**Choose a cheap vision model.** Write the model executable, for example `/opt/mainworks/qa/explore`, with the protocol in [Explore interactively](#explore-interactively). A low-cost model with image input is enough, because each step sends one screenshot and a short list of controls. Use a dedicated, approved account. The driver runs the model with only `PATH`, so the executable reads its provider key from a file only it can read. Only this executable may reach the provider.

**Create the operator wrapper.** Mainworks runs `InteractiveQA` without arguments, so fix the configuration in a small script:

```sh
#!/bin/sh
export PLAYWRIGHT_BROWSERS_PATH=/opt/mainworks/qa/browsers
exec /opt/mainworks/qa/qa-interactive-wrapper.cjs --launcher /opt/mainworks/qa/start-preview \
  --model /opt/mainworks/qa/explore --path /
```

`--launcher` and `--model` are required. `--path` is the first page on the preview and defaults to `/`. `--start-seconds` limits how long the launcher may take to print its origin and defaults to 120. `--driver` replaces the driver beside the wrapper and is meant for tests. Set `PLAYWRIGHT_BROWSERS_PATH`, because the driver runs with a private `HOME`. Then set `InteractiveQA` to this script, with `InteractivePaths` and `QAArchive`, once current work finishes.

**Evidence and verdicts.** The wrapper always sets `MW_QA_VIDEO=1`, so the driver saves numbered screenshots and `run.webm` in `MW_QA_DIR`. It writes `{"revision":"<MW_REVISION>","verdict":...,"reason":...}` to `MW_QA_RESULT` and prints the same line to the private log. A pass stands only with `1.png`, a valid video, the assigned revision in `MW_OBSERVED_REVISION` and a running preview. Otherwise it becomes blocked and names the missing evidence. A model error, timeout, driver failure, invalid origin or slow launcher is blocked too. On SIGTERM, SIGINT or SIGHUP the wrapper kills the preview, the driver and every process they started, and records a blocked verdict. SIGKILL cannot be intercepted, so before starting the preview the wrapper starts a small cleanup guard in its own process group, connected to the wrapper by a pipe. If the wrapper dies without finishing, for example when the Validator's time limit kills its process group, the pipe closes and the guard kills the preview and driver groups and every descendant, including Chromium and model calls in their own groups, then removes the scratch directory. The guard finds descendants through `/proc`.

**Protect the media.** Create `QAArchive` with mode 0700 and configure the same path on the runner and the dashboard. The operator dashboard serves the files privately without caching. Set `MW_SHARE_QA=1` only if every viewer of the shared dashboard may see the screenshots and recordings.

**Replay from Work.** Open **Factory → Work**, select the item and open its QA results. Each attempt links its screenshots and recording, stored as `interactive-1.png` onward and `interactive-run.webm`. The recording replays the browser journey from the first page to the verdict.

**Handle human attention.** A blocked verdict, missing evidence or a wrapper failure stops the item with **Needs human attention**. Follow [Recover after human attention](#recover-after-human-attention). For example, a missing video usually means FFmpeg or `PLAYWRIGHT_BROWSERS_PATH` is wrong. Fix the installation, not the candidate, then run `mw qa-retry`.

**Test the installation.** Run `node v3/tests/qa-interactive-wrapper.cjs`. Fixture launchers and drivers check a pass, missing video, a model error, a defect, a stale revision, a driver crash, a non-loopback origin, a silent launcher, a launcher in the checkout, a missing result path, a run interrupted with SIGTERM and a wrapper killed with SIGKILL. The test confirms that every preview and driver process stops, including a helper the driver started in its own process group, and that the scratch directory is removed. The offline browser harness runs this test after `v3/tests/qa-interactive.cjs`. With Playwright's Chromium installed and `CHROMIUM` unset, the test also runs the real driver against a fixture preview and checks the screenshots and video.

### Choose a scenario and starting page

With only `--path`, every item starts on the same page with the same data. Add `--scenarios` and `--fixtures` to let the wrapper choose an isolated scenario and its first page from explicit metadata: the work ID and the changed feature paths. It never matches words in the work title. The launcher learns which synthetic fixture to load.

```json
{
  "version": 1,
  "fixtures": ["shop-sample"],
  "scenarios": {
    "invoices": { "fixture": "shop-sample", "path": "/billing/invoices" },
    "onboarding": { "fixture": "shop-sample", "path": "/welcome" }
  },
  "work": { "412": "onboarding" },
  "features": [
    { "id": "invoices", "paths": ["web/billing/"], "scenario": "invoices" },
    { "id": "onboarding", "paths": ["web/welcome/", "web/invite.tsx"], "scenario": "onboarding" }
  ]
}
```

- `fixtures` lists the only fixtures a launcher may load. Each needs a real directory of the same name under `--fixtures`, not a symbolic link.
- `scenarios` give each scenario a listed fixture and a start path on the preview.
- `work` links a work ID, as in `MW_ID`, to a scenario. A link wins over every feature.
- `features` are checked in order. The first feature with a prefix that matches a path in `MW_UX_PATHS`, using the same rule as `InteractivePaths`, wins. A change that touches several features therefore always gets the same scenario. List the most specific feature first or add a work link.
- `default` optionally names a scenario for items that match nothing. Without it such an item is blocked.

Names use lowercase letters, digits and hyphens. The file and the fixtures directory must be absolute operator paths outside the candidate checkout, so a candidate cannot choose its own data. `--path` cannot be combined with `--scenarios`.

The launcher additionally receives `MW_QA_SCENARIO`, `MW_QA_FIXTURE` and `MW_QA_FIXTURE_DIR`. It loads only that directory into the sandboxed preview, for example by seeding a fresh database from it. If it does not provide the fixture it exits 78 without printing an origin. It still receives no guidance, credentials or other environment.

**Missing setup.** The wrapper checks the scenario file, the selection and the fixture directory before it starts the cleanup guard, the preview or a browser. Reasons that start with `Setup missing:` name configuration a person must add: an unreadable or invalid file, a missing fixtures directory or fixture, no scenario for the item, or a launcher that exits 78. A scenario that names a fixture not listed in `fixtures` is blocked as `Unknown fixture`. Both are blocked verdicts, stop the item for human attention and cost no browser session. Fix the file or install the fixture without changing the candidate, then run `mw qa-retry`. A selected scenario changes only the data and first page. Revision checks, the real browser run, video, isolation, independent evidence and every other gate are unchanged.

**Mainworks example.** [qa-scenarios/mainworks.json](../scripts/qa-scenarios/mainworks.json) maps the dashboard's Product features, Factory work journeys, Lead and Help guide code to four scenarios that share the synthetic fixture [mainworks-mixed](../scripts/qa-scenarios/fixtures/mainworks-mixed/fixture.json). The fixture holds mixed Product features, with and without journeys, work items that link those journeys, a synthetic guide and a synthetic Lead. It contains no real records, credentials or project guidance. Never copy them into a fixture. Your launcher seeds a fresh ledger, feature map and guidance file from it. The start paths are examples, so check them against your dashboard and add `work` links for items that need a particular page.

**Install.** Copy the scenario file to `/opt/mainworks/qa/scenarios.json` and each fixture directory under `/opt/mainworks/qa/fixtures`, owned by the runner with mode 0600 for files and 0700 for directories. Then extend the operator wrapper:

```sh
#!/bin/sh
export PLAYWRIGHT_BROWSERS_PATH=/opt/mainworks/qa/browsers
exec /opt/mainworks/qa/qa-interactive-wrapper.cjs --launcher /opt/mainworks/qa/start-preview \
  --model /opt/mainworks/qa/explore --scenarios /opt/mainworks/qa/scenarios.json --fixtures /opt/mainworks/qa/fixtures
```

**Upgrade.** Install the new `qa-interactive.cjs`, `qa-layout.cjs` and `qa-interactive-wrapper.cjs` together. A wrapper that uses `--path` keeps its behaviour, and no project policy changes. The wrapper contract is unchanged except that the engine's limits `MW_QA_MAX_STEPS` and `MW_QA_RUN_MS` are now forwarded, so per-step observations and the `restart` action live entirely inside the driver. A custom wrapper or model adapter only needs the updated brief and reply protocol above; older models that never send `restart` keep working. To adopt scenarios, first update the launcher to honour `MW_QA_FIXTURE_DIR` and exit code 78, install the file and fixtures, change the wrapper script after current work finishes and run `node v3/tests/qa-interactive-wrapper.cjs`. Compare your scenario file with the release's example after each upgrade.

**Test.** `node v3/tests/qa-interactive-wrapper.cjs` also checks the Mainworks example's selection and synthetic content, a work link, a feature match, a mixed change, a missing fixture, an unknown fixture, an item without a scenario, an invalid file, a launcher refusal and that no preview or driver starts for missing setup.

### Test Runner evidence

Interactive QA can use the matching automated Test Runner results for the exact candidate, kept apart from what the browser must show. A fixture-only requirement, such as a simulated outage or a budget denial that the preview cannot produce, is satisfied only by an explicitly mapped assertion that the Test Runner reported for this work item and revision. The model must still observe the real visible flow itself.

1. **Report.** With `TestFlows` configured, the Test Runner writes `MW_SUITE_RESULTS`. Each suite may list the assertion IDs it proved, for example `{"id":"inbox-translate.spec.ts","status":"passed","cases":3,"assertions":["simulated-outage","budget-denial","toggle-visible"]}`. IDs use letters, digits and `_.:@/+-`, with at most 64 per suite and no repeats. Only a passed suite may list assertions. Anything else is a configuration fault.
2. **Record.** When every declared journey executed, the flow check records each journey's suites with their status, case count and assertion IDs in the Test Runner event for that candidate. No test output is recorded with them.
3. **Match.** At the validation claim the Coordinator reads the latest Test Runner pass of the work item. If it names the assigned candidate, its receipts are `matched`. If it names another candidate, the proof is `stale`. Without one it is `missing`. The runner writes `{"status":"matched|stale|missing","work":<ID>,"revision":"<MW_REVISION>","flows":{"<journey>":{"<suite>":{"status":"passed","cases":<N>,"assertions":[...]}}}}` to a private file and passes its path as `MW_TEST_EVIDENCE`. Stale and missing proof carries no receipts.
4. **Map.** In the scenario file, a scenario lists `asserts`. Each entry names the journey (`flow`), the `suite` and the `assertion` that covers one fixture-only requirement, for example `{"flow":"inbox-translate","suite":"inbox-translate.spec.ts","assertion":"simulated-outage"}`. Entries must be distinct, at most 64. An invalid list is missing setup in the scenario file.

The wrapper checks the file against `MW_ID` and `MW_REVISION` and limits it to 64 KiB and 64 journeys, suites per journey and assertions per suite. It writes the checked copy into the driver's private directory and passes the driver `MW_TEST_EVIDENCE`, `MW_REQUIRED_ASSERTS` with the scenario's `asserts`, and `MW_ID` when it is a plain number. Nothing else is added to the driver's environment. The driver checks the copy again.

In the brief, `criteria` stays the visible journey the model checks on screen. `tests` holds the matched receipts, `asserts` the mapped assertions and `fixtureOnly` whether any are mapped. A pass still needs a click or scroll on the revision confirmed before and after the run. The driver then checks that every mapped assertion is listed by exactly that suite in exactly that journey. A passing suite name, its case count, another assertion or another journey proves nothing. A suite that reported only its ordinary case, or one of two mapped assertions, leaves the other assertion unproven.

- Missing, stale, malformed, oversized, another work item's or another revision's proof, or any unreported mapped assertion, turns a pass into a blocked verdict. Its reason starts with `Automated proof is missing` or `Automated proof is stale` and names the unproven assertions. The item stops for human attention and is never approved or sent to rework.
- A `fail` verdict about the visible flow is never changed. Automated evidence cannot override a visible defect, and it cannot approve a journey the model did not observe.
- A scenario without `asserts` receives the evidence as context only. Its pass rests on the observed flow and the usual revision, media and wrapper checks.
- An invalid `MW_REQUIRED_ASSERTS` blocks the run before the browser starts.

**Limitations.** The summary holds statuses, counts and IDs only, never test names, test output or private logs, and it makes no provider calls. Mainworks cannot check that an assertion really tests what its ID says. The suite author and the operator's mapping own that meaning. Without `TestFlows`, or when this work item has no recorded Test Runner pass for the candidate, every mapped assertion stays inconclusive. More than 64 journeys or suites makes the summary unreadable to the driver, which treats it as missing.

**Test.** `node v3/tests/qa-interactive.cjs` checks the brief separation, a matched pass, an ordinary case only, one of two assertions reported, another journey, zero cases, stale and missing proof, another work item or revision, malformed proof, an invalid mapping, a visible defect, and that a recorded download start lands only on the click whose bounded window it fired in, with an inert click, a scroll-borne stray (whose firing is independently confirmed), a load-timer download during the model wait and a late download that really fires after every window has closed left silent, and missing or stale mapped proof left inconclusive. `node v3/tests/qa-interactive-wrapper.cjs` checks the `asserts` mapping, the evidence checks and the forwarded `MW_ID`, then runs the real wrapper and driver in a browser against the same cases. In Go, `TestSuiteAssertionReceipts` covers the receipts the flow check records, `TestValidationTestEvidence` what a validation claim loads, `TestInteractiveQA` the file the runner writes and `TestInteractiveRealBrowser` the Coordinator, shipped wrapper and real driver together against a browser fixture. That test needs node, Playwright and a Chromium, through `CHROMIUM` or Playwright's own, and skips without them.

### Outcomes

- **Pass** continues to the Merge writer only with a reason, the assigned revision in both `MW_OBSERVED_REVISION` and the result, and valid screenshots.
- **Fail** returns the item to rework with the reason in the private log, like any other validation failure.
- **Blocked**, a non-zero exit, a timeout, missing or invalid screenshots, a different revision, a missing or malformed result, or a run that cannot start, for example without a candidate checkout, scope or archive, stops the item for human attention. It is never approved, retried automatically or released by Lead follow-up.

Every attempt records an interactive QA result with its verdict and reason, separate from the visual QA verdict of the same attempt. An attempt that stops is recorded as blocked with its cause. Media are stored in the same private archive under names starting `interactive-`, including the valid screenshots of an attempt that stopped. The verdict, reason and media follow the same `MW_SHARE_QA` rules as visual QA. The wrapper output stays in the private log.

A held member of a combined release does not hold its batch. Its siblings are requeued for a fresh candidate without blame. The held item waits in the queue and runs alone, from the Test Runner onward, once a person resolves it.

### Recover after human attention

1. `mw attention` lists the item. Its `attention` field states the problem and the exact command to run. **Factory → Work** shows **Needs human attention** with the same text.
2. Inspect the private log with `mw state` and the media on the operator dashboard. Fix the wrapper, preview, model access, account or archive. Do not edit the candidate.
3. On the Coordinator host, run `mw qa-retry ID EPOCH 'what changed'` with the ID and epoch from `mw attention`.

The command has no HTTP endpoint. It refuses an item that changed since you read it, is not waiting for attention, is assigned, or belongs to a different project policy. It records an Operator `attention-resolved` event with your note in the private audit trail and never approves work. The next assignment reruns the held stage in full, including `Validate`, required evidence, visual QA and interactive QA. If main moves before merge, the usual stale-base check requires a fresh test run.

### Automatic Lead investigation

Set `LeadQA` in the project file to the absolute path of a trusted Lead adapter outside the repository. The adapter can only record a diagnosis or commission ordinary work that passes every gate, so `LeadQA` is not part of the project policy key and can be set while items are already held. Restart every `mw loop` and `mw drain` process for the project after changing it. `mw loop` runs a dedicated supervision loop that asks the Lead about every new QA attention hold within about ten seconds, without waiting for a busy worker, three failures, retries or a 15-minute wait. `mw drain` runs the same loop while its workers run, stops it when they finish, makes one final pass for holds they created and then exits as before. The first pass after a start or restart reconciles every hold that is still open, including holds created before `LeadQA` was set. A hold is identified by its work, epoch and candidate, so restarts and concurrent loops ask the Lead once per hold. An undecided investigation expires after 10 minutes, so a lost process cannot stall a hold.

The adapter runs for at most 30 seconds with only `PATH`, `HOME` and `MW_ID` and receives one JSON object on stdin: `id`, `epoch`, `title`, `criteria`, `stage`, `base`, `revision` (the held candidate), `attention`, a `summary` reduced from the private log by the same fixed rules as the Builder's failure summary, `evidence` with the archive folder and stored QA file names (references only, never contents), `attempts` with the failure, retry, recovery and repair counts and every earlier interactive QA verdict, the linked `repair` with its stage when there is one, and `next`, the answer contract. It prints exactly one JSON object, for example one of these:

```json
{"action":"wait","diagnosis":"The preview launcher has no fixture for this scenario."}
{"action":"repair","diagnosis":"The QA browsers directory lacks FFmpeg, so no video is recorded.","repair_title":"Install FFmpeg for interactive QA","repair_criteria":"The interactive wrapper test records run.webm on this host."}
```

- The diagnosis and action are recorded as private `Lead` events, `hold-waiting` or `hold-repair`, in the item's audit trail. The shared dashboard never shows their text, the investigation state or a failure reason.
- `wait` keeps the hold. `mw attention` shows the diagnosis and the next action, `mw qa-retry ID EPOCH 'what changed'`.
- `repair` commissions one ordinary work item for a missing fixture, wrapper or infrastructure fault, with the goal `QA hold repair #ID epoch EPOCH`. Repeated passes, restarts and concurrent loops find the same item, so repair work is never duplicated. The repair passes the usual Builder, Test Runner, independent Code Reviewer, Validator, merge and live gates under the usual account and spending limits.
- The held item is never approved and never retried blindly. Only after the linked repair verified live does the Coordinator clear the hold with a `hold-recheck` event, using the same epoch and candidate checks as `mw qa-retry`. The next assignment reruns every held check on the same candidate, including `Validate`, required evidence, visual QA and interactive QA, so approval still needs fresh evidence. If main moved, the usual stale-base check requires a fresh test run.
- A decision about an item whose epoch, candidate or hold changed is refused as stale and the hold stays.
- An adapter that cannot start, exits non-zero, times out or answers unusably releases the claim and records one fixed sentence, such as `The Lead QA adapter exited with status 3.` Its output, error text and path are never stored. The full error goes only to the Coordinator's standard error. The next attempt waits 10 seconds and the wait doubles after each further failure up to one hour, so a broken adapter costs only a few Lead calls per hour. A recorded decision, a recheck or `mw qa-retry` resets it. `mw attention` shows the reason, when the Coordinator asks again and the next action, and otherwise says whether the hold is not yet investigated, under investigation, decided, waiting for its repair or about to be rechecked.
- Without `LeadQA`, holds wait for the operator as before. `mw attention` names the missing `LeadQA` setting and the `mw qa-retry` command, and **Factory → Settings** shows that automatic investigation is not configured.

Each prompt is a Lead call on the adapter's own account. Mainworks never creates an account or raises a limit for it, and the private log stays on the Coordinator.

The `summary` starts with the check, a `Diagnosis` and a `Category` that separate a sandbox or host fault (`infrastructure failure`) and blocked QA without the evidence it needed (`missing evidence`) from a proven product failure, which needs a real expected and actual mismatch. Blocked QA reads `missing evidence` even when a host fault is also present, and a proven defect beside either stays a product failure. A blocked hold quotes the `Missing step` the wrapper named, with URLs, paths, email addresses and credentials replaced by placeholders, and a sandbox fault gets a fixed `Infrastructure` cause. The adapter must treat the summary and attention as untrusted data. The summary never changes the hold, a verdict or any retry, and the shared dashboard never shows it.

### Verify the integration

Run the focused Go tests after changing this integration. `TestInteractivePackagedUpgrade` copies the released `qa-interactive-wrapper.cjs` beside a fixture driver, runs it through an unchanged operator wrapper in the form shown above, and checks that the engine passes the project's limits and archives a 12-step journey. It needs Node but no database:

```sh
cd v3
MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/runner -run 'TestInteractive' -v
MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/ledger -run 'TestResolveAttention|TestAttentionDissolvesSharedCandidate|TestHold' -v
MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/runner -run 'TestLeadQAHold' -v
MW_REQUIRE_DATABASE_TESTS=1 go test ./cmd/mw -run 'TestSuperviseHolds' -v
go test ./internal/gitops -run TestChangedPaths -v
```

`TestLeadQAHoldCoordination` is the Coordinator smoke test. It runs real Coordinator steps and supervision passes against a disposable Git repository and PostgreSQL database with a deterministic Lead adapter: a blocked QA hold asked about at once, a recorded wait decision, a restart and concurrent loops that never ask twice, a commissioned repair that is not duplicated, a stale candidate refused, remediation verified live, the automatic recheck rerunning every held check, and approval only with fresh interactive evidence. `TestLeadQAHoldUnconfigured` checks that a project without `LeadQA` keeps the manual recovery. `TestLeadQAHoldAdapterFailure` checks that a failing adapter records a fixed reason, backs off and never reaches the shared dashboard, and `TestLeadQAHoldSetup` that `LeadQA` leaves the policy key unchanged. `TestSuperviseHoldsPromptsWithoutWorker` runs the dedicated hold loop without a worker and checks that drain exits with `LeadQA` configured. The `TestHold` ledger tests cover claims, expiry, backoff, stale decisions and repair deduplication.

`TestInteractivePaths`, `TestInteractivePolicy` and `TestInteractiveScope` cover prefix and deletion scope, the `[UX]` marker and policy validation. `TestInteractiveQA` covers pass, fail, blocked with retained screenshots, stale revision, missing reason, no screenshots, an unavailable wrapper, a missing candidate and an archive failure. `TestInteractiveAttention` runs the full flow from hold to `mw qa-retry`, rerun and approval, and checks that the held and passing attempts each keep their own archived evidence. The database tests use `MW_TEST_DATABASE_URL` or a local PostgreSQL installation. `MW_REQUIRE_DATABASE_TESTS=1` makes a missing database fail instead of skipping.
