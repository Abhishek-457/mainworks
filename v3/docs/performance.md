# Reading Performance

Performance opens at `/performance` on every installation. Each project has its own ledger, so the page describes one project. The cards, **Quality and flow**, **Delivery trend** and **Failed attempts** keep their existing definitions. Machine diagnostics stay in Factory.

## Goals and comparisons

**Goals and comparisons** sits below the cards. Each row is one collapsed line: its figure, one summary line with the sample, the previous window and the goal. Select a row to read its definition and the work IDs that contribute in this window and the previous one. Open rows stay open across refreshes and window changes.

Every figure reads explicit ledger events from the shared `/api/state`. Windows are half-open: an event at a boundary belongs to the earlier window, so the current and previous windows never share an event. Each figure counts distinct work items, so an item merged or verified twice counts once. A dash (—) with **No samples** means no item qualified; it is never shown as zero. Count figures can legitimately read zero — zero merges means no merge was recorded, and that is stated as zero rather than hidden.

| Row | Window | Definition |
| --- | --- | --- |
| Merged to main | Rolling 60 minutes | Distinct items with a passing merge into main. The sample counts merge events, so duplicates are visible. Compared with the 60 minutes before. |
| Live verified | Rolling 60 minutes | Distinct items whose live check passed, counted apart from merges. |
| First assignment → live | Selected | For each distinct item with a passing live check in the window, the time from its first assignment to its passing live check. Median and P90 (9 in 10 finished within), with the item count. |
| First-pass rate | Selected | Of the distinct items live in the window, the share with no failure, retry, reassignment after interruption, restart because main changed or held interactive check along the way. An item that needed an operator before its live pass is not first-pass. Denominator: those live items. This row can differ from the **First pass** card: the card scores every live item over its whole history, while the row only counts items live in the window, with events up to the window end. |
| Retries per item | Selected | Labeled cohort: items first assigned in the window, including unfinished ones. Explicit interrupted runs (`retry`) and recovered assignments, recorded by the end of the window, divided by the cohort size. The summary line also shows every disruption, counted apart. |
| Attention rate | Selected | Share of the cohort whose events include an explicit `attention-resolved` record: an operator resolved a held interactive QA check. Distinct items, and only interventions the ledger records. |

## Retries, disruptions and their causes

Retries and disruptions are classified only by explicit recorded fields — never from timing, titles or text:

- **Infrastructure retries** · a `retry` (an interrupted run) or `recovered` (an expired assignment taken over) that carries no blocked QA verdict and is not a validation or released event with withheld QA results.
- **QA blocks** · any event whose shared QA verdict is `blocked`, whatever its action — a validation retry can carry one — plus an `attention` record from interactive QA.
- **Product rework** · a `failed` check that returned the item to Rework.
- **Retests after a base change** · `base-moved`, when main moved before an approved candidate merged.
- **Unknown** · the shared record cannot name a cause: a failure with private QA results or one that did not return the item to Rework, or a validation or released retry whose QA outcome was withheld.

Disruptions are the sum of all five causes. The Retries per item figure counts only infrastructure retries; the expanded row lists every cause with its count. That figure differs from the **Retries** card, which counts every retry event including QA-blocked ones and excludes recovered assignments, so equal numbers can name different sets.

## Configure goals

Goals are per project. Add `performance` to the project file selected by `MW_FEATURE_MAP` and restart `mw serve`.

```json
{
  "performance": {
    "targets": {
      "mergedPerHour": 10,
      "livePerHour": 8,
      "firstPassRate": 0.9,
      "retriesPerItem": 0.2,
      "claimToLiveMinutes": 15,
      "attentionRate": 0.05
    },
    "benchmarkGoals": ["Hard math benchmark"],
    "benchmarkWorkIDs": [42]
  }
}
```

- `mergedPerHour` and `livePerHour` are distinct items per rolling 60 minutes. Higher is better.
- `firstPassRate` and `attentionRate` are fractions from 0 to 1. `firstPassRate` is higher is better; `attentionRate` is lower is better.
- `retriesPerItem` is explicit retry events per cohort item. Lower is better.
- `claimToLiveMinutes` is the median first assignment to live time in minutes. Lower is better.

Omit any goal the project does not track. The numbers above are examples, not universal targets. Goals only label the figures. They never pause, park, approve or block work, and delivery gates are unchanged. A negative number, a rate above 1, a blank benchmark goal or a work ID below 1 stops the dashboard from loading the file. Without the field the page reads **No goals configured** and still shows every comparison.

The dashboard publishes only these numbers and labels at `/api/performance-config`. The Performance page adds no fields to `/api/state` and shows the same titles and IDs as other pages.

## Benchmark work

Benchmark runs, such as the [hard math benchmark](benchmark.md), use a separate disposable database and never share a ledger with production work. Never point a benchmark at a production ledger. If a project ledger does hold benchmark items, list their exact goal in `benchmarkGoals` or their IDs in `benchmarkWorkIDs`. Performance then removes them from every card, score, chart and comparison and lists them under **Benchmark work** with their own count.

## Suite time and reuse

Performance counts work items, not suites. Suite time lives in each Test Runner and Validator result. With `TestFlows` the Test Runner records every required suite it executed with its cases, reported seconds, suite digest and runner identity, plus the time of the whole command. With `ReuseSuites` the Validator result lists the suites it executed apart from the suites it reused, and each reuse names the Test Runner event it came from. The private log shows the same lines, such as `Suite qa-wrapper reused from Test Runner event 812` and `Validator command 21.400s`. Compare the Validator command time for the same candidate before and after enabling reuse. See [Reusing Test Runner suites in validation](premerge.md#reusing-test-runner-suites-in-validation).

## Verification

`go test ./internal/dashboard -run Performance` checks the configuration and endpoint. With Playwright installed, `MW_URL=http://127.0.0.1:PORT node tests/metrics.cjs` serves synthetic history and checks windows, duplicates, benchmark separation, retry causes, operator holds, drill-down links, the empty state, both themes and desktop and mobile widths.
