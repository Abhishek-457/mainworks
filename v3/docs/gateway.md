# Trusted gateway review adapter

This document installs the trusted gateway-side review adapter
`scripts/review-gateway.py`. It is the recovery path for the P0 integration
regression demonstrated against the fixture shim shipped with Mainworks
#6089, revision `4c993cfdd8`.

## Supersession of the fixture shim

The #6089 fixture shim (`4c993cfdd8`,
`tests/fixtures/reviewer-truncation/gateway_adapter_compat.py`) and the
usage-log scraper it contained are **superseded, removed from this
checkout, and must not be installed anywhere**. Their demonstrated faults:

- The shim exited 1 and printed no verdict for both `stop` and `length`
  finish reasons, so valid approvals and valid rejections were both dropped
  and every review paid for a reply it never returned.
- Two attempts of one review reserved two dollars: the reservation had no
  per-job deduplication, so a retry spent against a fresh dollar.
- The scraper inferred its own usage record from a shared log position
  (`records[before]`), so a concurrent job's usage row could be attributed
  — and charged — to this job.

The superseding install guidance in `docs/reviewer-truncation.md` has been
corrected accordingly. Synthetic keys and a mock provider are used only in
tests; never point a checkout script at the live provider, and never log
private credentials.

## What the trusted adapter guarantees

One invocation reads one JSON **array** `[task, ctx, number]` on stdin (the
installed gateway protocol; a JSON object is rejected) and the project as
`argv[1]`, one of `mainworks`, `opensdr`, `ohuck` (default `opensdr`). It
validates the task requests an independent review, that `ctx.diff` and
`ctx.test_report` are nonempty strings, that `ctx.revision` is 40 lowercase
hex digits, that the number is ASCII digits, and that `json.dumps(ctx)` is
within 550000 characters, before anything is reserved or paid.

- The job name is `project-review-number-revision`; the project identity and
  the exact review inputs are preserved verbatim (system message is the
  task, user message is `json.dumps(ctx)`).
- Trusted configuration is **inherited from the local trusted review
  module** `review.py`, installed beside the adapter under one
  operator-controlled path. The adapter imports `BUDGET_USD`, `model`,
  `host` and `reserve` from it; there are no local defaults for the model
  id, gateway host or lifetime limit, so an installation can never quietly
  run against the wrong model or budget.
- `review.BUDGET_USD` is the installation's **shared lifetime ceiling**
  (default 5000 dollars across all jobs, ever) — never a per-job cost. The
  per-job maximum is the adapter's explicit `PER_JOB_BUDGET_USD = 1`, which
  covers the original call and the shorter retry together, and every call
  is bounded against that dollar **before** it is made.
- `reserve(path, job)` is the existing trusted reservation: it flocks the
  `reserved.jsonl` **inode itself** (no sidecar lock), checks the shared
  lifetime limit under the lock, and appends one durable
  `{"utc", "job", "usd": 1}` row with fsync. On success it returns None;
  it returns False when the job is already in the ledger and raises
  SystemExit when the lifetime budget is exhausted. The adapter handles all
  three outcomes.
- **Atomic duplicate check and reserve.** Because `reserve()` does not
  itself refuse a repeated job, the adapter performs its duplicate check
  and the `reserve()` call inside ONE critical section: an exclusive flock
  on the ledger directory serializes concurrent adapter invocations sharing
  that ledger. Two simultaneous invocations of the same job can never both
  pass the check and reserve two dollars; exactly one reserves and pays,
  the other exits 1 without calling the provider. The check addresses the
  same absolute `REVIEW_GATEWAY_LEDGER/reserved.jsonl` path that is handed
  to `reserve()`, so the dedup can never go vacuous against a differently
  resolved ledger. `reserve()` is called exactly once per invocation.
  A repeated invocation never spends against a used reservation, while a
  distinct authorized job reserves fresh. The `length` retry happens
  inside the same invocation and shares the original dollar.
- Cost is bounded **before** each call from the model's verified catalog
  metadata — nested under `metadata` in the gateway catalog — using the
  verified `context_length` (at most 1048576) plus the 4096-token output
  cap, with `input_tokens` at most 0.2, `output_tokens` at most 0.6 and
  `cache_read_tokens` at most 0.2 per million tokens. Catalog verification
  happens before the reservation, so a fail-closed verification never
  strands a dollar. Unknown costs and malformed usage fail closed, and a
  paid response whose token counts exceed the verified context length or
  the 4096 output cap is malformed.
- Every paid provider request appends `{"job": job, "usage": usage}` to
  `usage.jsonl`. The row carries the job name so accounting never depends
  on shared log positions — the scraper's fatal shortcut. Spending is
  tracked privately in the process. No cents or finish reason is written
  to that log.
- Content is returned only on `finish_reason` `stop`. A `length` finish
  gets exactly one retry inside the same reservation, carrying the partial
  answer and asking for a shorter complete answer. A repeated `length`, any
  other finish reason, a refusal, or a verdict that fails the independent
  revision-bound shape check (exact keys, this exact revision,
  approve/reject, nonempty reason within 4 KiB) ends the launch with exit 1,
  no output, and zero partial verdicts.

## Installation

Deploy the adapter and the trusted review module together under a versioned,
operator-controlled path outside every checkout, for example
`/usr/local/lib/mw-review/`, keeping `reserved.jsonl` and `usage.jsonl` in
that same private directory:

```sh
install -m 750 v3/scripts/review-gateway.py /usr/local/lib/mw-review/review-gateway.py
install -m 640 v3/scripts/review_reply.py /usr/local/lib/mw-review/review_reply.py
# review.py is the existing trusted gateway module; it stays where it is.
```

### Reply protocol adoption

Installed next to it (above), `review_reply.py` is the ONE shared reply
contract: the adapter delegates final verdict validation to
`review_reply.check_reply` instead of keeping its own copy of the shape
check. Its default keeps this adapter's installed legacy three-key reply
contract exactly as before, so existing callers are never silently
changed. Setting `REVIEW_GATEWAY_REPLY=structured` opts the adapter into
the complete structured protocol (findings, blocking subset, verdict after
the reasoning, decision follows the findings); a verdict that contradicts
its own blocking findings then fails closed with no printed verdict, the
same inconsistency the shared launcher blocks end to end. The final gate
is always the launcher: `scripts/review-launcher` requests the structured
protocol by default (`REVIEW_REPLY_LEGACY=1` for the explicit compatible
legacy mode) and never lets a contradictory approval decide the exit.

The adapter resolves the ledger against `REVIEW_GATEWAY_LEDGER` and hands
`reserve()` that same absolute path; the installed `review.py` must resolve
the ledger names it is given against that same directory (`REVIEW_GATEWAY_LEDGER`)
so the duplicate check and the reservation always address one ledger file.

The operator key is provided only through the private runtime environment of
that account — never in a checkout, project file or log:

- `REVIEW_GATEWAY_KEY`      the operator key (required; missing key fails closed)
- `REVIEW_GATEWAY_LEDGER`   directory for `reserved.jsonl` / `usage.jsonl`
- `REVIEW_GATEWAY_TIMEOUT`  provider request timeout in seconds (default 300)

The model id, gateway host and lifetime limit come from `review.py` and are
deliberately not overridable here.

## Coordinated upgrade

Upgrade every installation that still runs the #6089 shim or the usage-log
scraper in one coordinated step:

1. Stop accepting new review launches and let in-flight launches finish or
   drain.
2. Replace the entry point with this adapter next to the existing trusted
   `review.py`; remove the shim and scraper files.
3. Resume accepting launches.

Ledger compatibility, stated precisely: the adapter reads and writes the
same `reserved.jsonl` inode-lock protocol and the same
`{"utc", "job", "usd": 1}` row shape as the trusted `reserve()`, so
reservations made by any gateway version remain durable and are honored by
the lifetime limit. It is **not** behavior-compatible with the shim's
re-spend: where the shim would run a second paid attempt of an already
reserved job against a second dollar, the adapter exits 1 without calling
the provider. That is the fix, not a migration concern — step 1 exists so no
legitimate retry is cut off mid-upgrade. No ledger migration is required in
either direction, and `usage.jsonl` rows are unchanged in shape (the adapter
adds the job name to every row; the shim's position-inferred rows need no
rewrite, only no new ones). The directory-flock critical section is taken
only by this adapter version; during the upgrade window, mixed
adapter/shim processes for the same job are excluded by step 1, not by the
lock.

## Rollback

Restore the previous adapter (or shim, if rollback is forced) at the entry
point, keep the ledger directory as it was — both directions use the same
`reserved.jsonl` and `usage.jsonl` formats and the same inode lock — and
restart the review entry. Reservations made by the adapter remain valid for
the lifetime limit under either version. Understand before rolling back that
the shim re-spends on repeated attempts; rollback should follow the same
stop → replace → resume sequence.

## Test

Offline, no live provider, no real credentials:

```sh
python3 tests/review-gateway.py
```

It drives the real production entry point for all three projects against a
local mock gateway and a FAITHFUL mock of the installed trusted review
module (lifetime-ceiling `BUDGET_USD`, `reserve()` returning None on
success, False on a duplicate job and raising SystemExit on lifetime
rejection; the installed array protocol, nested metadata catalog,
inode-locked reservation). It covers a valid stop, length then stop,
repeated length, duplicate invocations rejected without spending,
simultaneous distinct jobs, simultaneous same-job invocations (exactly one
reserves and pays), the inode-lock counterexample, the explicit per-job
dollar bound, reserve returning False, SystemExit lifetime rejection,
missing and malformed usage, refusal, wrong revision, insufficient budget,
structurally bad provider answers, non-object catalogs, input validation,
defaults, and the ledger invariants: one dollar total reserved per job, one
usage record per paid call, zero partial verdicts, and no live calls.
