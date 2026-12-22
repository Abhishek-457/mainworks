# Recover truncated reviewer replies (shared launcher)

The shared reviewer gateway (`gated-review.py`) runs the reviewer model with
a fixed `max_tokens` output cap (4096 by default). When a reply reaches the
cap, the provider ends it with `finish_reason: "length"`. A cut-off reply
carries no countable judgment: it is never parsed into an approve or a
reject, and no partial content is ever published as a verdict.

`scripts/review_reply.py` returns a typed truncation result
(`review_reply.Truncated`, with the finish reason as fixed provider
metadata) and the shared launcher recovers with bounded retries:

- The adapter reports the provider's finish reason in `MW_SPENT_FILE` as an
  optional `"finish_reason"` string next to a required integer `"cents"`.
  Adapters that never report a finish reason keep working; the text alone
  is then judged as before.
- A non-stop finish reason ends the reply's candidacy immediately, before
  any parsing. Only a complete, stop-terminated, well-shaped reply can
  count.
- At most `MAX_TRUNCATION_RETRIES` (2) shorter-review retries follow a
  truncation. Each retry reviews the same exact candidate against the same
  full criteria and prior findings; the only change is asking for a
  shorter, complete reply.
- Every request is priced against the same per-call usage recording, the
  same `MW_MAX_CENTS` allowance and the same deadline. The cumulative
  allowance is enforced BEFORE each provider call, not only after, with a
  trusted prospective upper bound: `REQUEST_CENTS_CEILING` (22 cents) is
  derived from the gateway's verified pricing contract, never from the
  last observed spend, which can understate a larger retry. Zero
  remaining allowance never means unrestricted. The bound is durably
  RESERVED on the budget before the request is issued — under an exclusive
  lock on a shared ledger, as a pending record keyed by a unique owner
  token that stays in the ledger until the request settles — so the
  reservation covers the actual in-flight request: any other process's
  reservation attempt is refused from the moment the record is persisted,
  regardless of interleaving, and the reservation is settled to the proven
  cost afterwards. Concurrent launcher processes can therefore never issue
  more requests than the reservation covers. A request whose adapter
  reports missing or malformed usage — on a truncated or on a complete
  reply — ends the launch with no verdict and a distinct, actionable
  diagnostic; unknown cost is never treated as zero. The same applies when
  the remaining reservation cannot cover the next request at the ceiling.
- Unproven spend is never dropped. When a request was actually submitted
  and the adapter then fails (refusal exit 75, another nonzero exit, or a
  timeout) without a usable usage report, the reserved worst-case cost
  (`REQUEST_CENTS_CEILING`) is retained on the reservation before the
  failure's own diagnostic ends the launch. A known reported cost is
  recorded as reported. The reservation therefore can never under-count a
  paid request, and nothing is ever refunded to zero on the strength of an
  assumption. A launcher that crashes between require() and settle()
  likewise leaves the pending reservation retained in the ledger.
- ONE reservation backs every request of a shared job across repeated
  launches and separate processes. When the trusted Coordinator sets
  `MW_SHARED_LEDGER` to an operator-controlled file path (never anything
  from the candidate checkout or adapter output), every launcher process
  reserves and settles against the same persistent ledger. Durability is
  structural: a STABLE SEPARATE LOCK FILE (the ledger path plus `.lock`)
  carries the exclusive advisory lock and is never rewritten; the state
  file is updated atomically (temporary file in the same directory,
  fsync, rename over the state file, directory fsync); and reads (spent,
  reserved, remaining, exhausted) take the lock, read and validate, and
  release WITHOUT WRITING anything. An interruption during a read, a
  reservation or a settlement therefore leaves either the complete old
  state or the complete new state on disk and can never erase an
  outstanding reservation or produce a truncated or empty ledger. The
  recorded allowance must match the configured one or the launch fails
  closed, a corrupted, empty or missing (when a read expects it) ledger
  fails closed, and a launch the remaining reservation cannot cover is
  refused before any request is sent. Without the variable each launch
  keeps its own in-process allowance, exactly as before. A deterministic
  simultaneous-process regression forces the exact interleaving — require
  on process A, require on process B, then A's request — and asserts that
  B's reservation is refused while A's is pending and that exactly ONE
  upstream call is issued. Interrupted-update regressions additionally
  crash a child immediately after the atomic rename during an in-progress
  require and settlement and assert the outstanding reservation survives,
  and crash a read mid-flight to prove reads never damage the ledger.
- The output cap itself stays at 4096 by default. A larger cap is a
  separate, operator-coordinated change, evaluated only against the
  verified total cost of the worst case inside the existing $1 reservation
  and each account's configured budget. Verified worst case under the
  pricing contract below: a full-ceiling request prices at 22 cents
  (`ceil(100 * (1048576 * 0.20 + 4096 * 0.60) / 1e6)`), and the bounded
  recovery makes at most 3 requests (initial + 2 retries), so the worst
  case is 66 cents — inside the existing $1 reservation. The test suite
  additionally drives the real retry path with a cheap first call followed
  by a retry the remaining allowance cannot cover, and proves the launch
  refuses it before the request is sent. No code path raises the cap,
  extends the reservation or double-spends: the reservation is shared
  accounting and every request is charged once to it.
- Truncation is not treated as approve, reject or provider outage: exit 75
  with a fixed safe reason, and the Coordinator's ordinary retry machinery
  applies. A genuine provider refusal (adapter exit 75) keeps its generic
  unavailable diagnostic — also when its usage report is missing or
  unusable — and its cost is still accounted for (as reported, or as the
  retained ceiling when unproven) before the exit is handled. A request
  refused because the allowance cannot cover it is refused BEFORE it is
  sent — its own diagnostic, distinct from truncation.

Existing guarantees are unchanged: usage is recorded per call, the reviewer
identity stays independent, all review gates stay fail-closed, and no reply
text is ever logged. This is distinct from #6081, which covers malformed
*completed* output; this change covers provider length termination.

## Read turns before the final verdict

The reviewer keeps independent access to the candidate: before its final
verdict it may request files by replying with exactly one JSON object
`{"revision": …, "read": ["relative/path", …]}`. At most
`MAX_READ_TURNS` (4) read turns follow, each one more priced request
against the SAME per-job USD 1 reservation (one `{"utc", "job", "usd"}`
row in the existing `reserved.jsonl`, never reserved twice), the same
allowance and the same deadline, so the whole launch, reads included,
stays inside the Coordinator's command timeout (Mainworks 225 s).

Where the reads are served:

- Under the trusted launcher contract the launcher forwards its own
  working checkout as `candidate_root` in the adapter payload; the
  trusted adapter (`scripts/entry.py adapter <project>`) verifies it —
  `git rev-parse HEAD` must equal the assigned revision exactly — and
  serves the read in-process inside the SAME invocation, token,
  reservation and deadline, independent of any gateway working
  directory. For an adapter without that support the launcher reads the
  files itself from the candidate checkout it runs in (relative paths,
  no traversal, git blobs tracked at the assigned revision only,
  regular blobs served through `git cat-file`).
- Under the gateway contract (the real paid_gateway launch: adapter cwd
  set to the GATEWAY's own directory, subprocess environment built from
  scratch with HOME and PATH only) the adapter serves reads ONLY from
  candidate sources bound to the job: the trusted caller's snapshot
  inside the validated ctx (`files`), and the operator's PER-INVOCATION
  candidate-root binding — the private HOME configuration file
  `$HOME/.config/mw-review/candidate-root/<job>`, written by the
  operator's trusted review wrapper for exactly this review, with
  `REVIEW_CANDIDATE_ROOT` as an override where a caller provably
  forwards its child environment (the real paid_gateway never does) and
  the legacy single-review `candidate-root` file only for operators
  running one review at a time. The binding's git HEAD is verified equal
  to the assigned revision before anything is read, so one shared file
  can never serve one review another review's tree, and a wrong or stale
  binding fails closed.

In EVERY case the served bytes are the git blobs TRACKED AT THE VERIFIED
REVISION, read through `git cat-file` out of the object database — never
working-tree bytes, never untracked files, never `.git` metadata. A dirty
tracked file yields its COMMITTED content only; an untracked file and a
`.git/*` path are not tracked blobs and cannot be served at all; symlinks
and trees are refused. Paths are bounded (relative, no traversal, never
inside `.git`), per file at most 64 KiB and per batch at most 256 KiB.

FAIL CLOSED ON MISSING EVIDENCE: every requested path must be served in
full from a bound source. A read request with neither snapshot nor
binding fails closed, and so does a declared path the bound sources
cannot provide (not tracked, not a regular blob, over the 64 KiB
per-file or 256 KiB per-batch bound): exit 1, no verdict, no settled
marker and no further provider call — never "(not available)", never a
partial answer, never a silent approval over missing evidence.

The prospective per-request ceiling is computed from the EXACT serialized
request body that is sent (including the model, `max_tokens` and stream
framing; every character priced as at least half a token, plus the full
4096-token output cap), never from the full catalog context length and
never from the last observed spend, so a complete multi-read-turn review
of a realistically sized candidate fits the SAME dollar while an
over-large request is still refused before it is sent. The launcher's
cumulative `MW_REQUEST_MAX_CENTS` allowance is likewise checked against
what the invocation has already proven spent plus the next request's
ceiling, so several read turns can never push one invocation past the
per-call reservation. A read request is never parsed into a verdict: only
a complete, stop-terminated, well-shaped reply decides, and under the
gateway contract the adapter additionally validates the verdict through
the shared `review_reply.check_reply` contract (including the structured
findings protocol and its blocking-reason checks under
`REVIEW_GATEWAY_REPLY=structured`) and prints it BEFORE settling the job,
so exit 0 always means a validated verdict and a crash between settlement
and output can never lose the produced verdict. Every turn keeps the
gateway job identity (`project-review-<number>-<revision>`) so the
per-job duplicate protection applies; a launcher launch authorizes its
own read turns and retries with a per-launch token recorded beside the
reservation, so an external replay of the job is refused before any
provider call, and a job whose verdict was returned is settled and never
reopened. Each paid call appends one `{"job", "usage"}` row to
`usage.jsonl`, the existing shape, and `MW_SPENT_FILE` reports each
invocation's own cost delta. Overlapping invocations of the SAME job are
additionally excluded from each other for the WHOLE invocation — ONE
exclusive per-job lease (a 1-byte lockf region of a private `jobs.lock`
file at the first-7-bytes SHA256 offset of the job, so unrelated jobs
never contend) held from before the catalog verification through
settlement — so two same-job processes can never both pass reservation
and both reach the provider: the loser fails closed before any call and
a job is never charged twice, no matter how the invocations interleave.
Exactly ONE truncation recovery mechanism ever applies to one truncation,
AND it applies on every turn: the adapter recovers a length finish
in-invocation ONLY for gateway-protocol callers (no `MW_SPENT_FILE`) —
on the first call and after a read turn alike — while under the launcher
contract the adapter reports the typed truncation immediately with the
invocation's proven cost so far, and the launcher retries within the same
reservation; a turn whose usage cannot be proven reports nothing and
keeps the launcher's worst-case reservation (a prior turn's proven cents
are never re-reported as the invocation's final usage). The launcher's
briefing embeds the accepted test report and the most recent rejection
INLINE (bounded), never by absolute path, because read requests are
relative paths inside the candidate checkout. `entry.py probe` (empty
stdin) prints the remaining lifetime USD of the existing shared
reservation ledger against the trusted module's `BUDGET_USD` as ONE bare
decimal (real Mainworks `subscriptions/probe` reads stdout with
`Number(...)`), read-only, with no provider call and no `__pycache__`
written; the probe needs no key because it makes no provider call, and
readiness is verified separately through the adapter's fail-closed key
lookup (docs/review-bridge.md). Cached prompt tokens are charged at the
catalog's `cache_read_tokens` rate, never silently at zero. See
docs/review-bridge.md for the connection, the credential bridge and the
staged operator cutover.

## Verified pricing contract (offline, no credentials)

Concrete local gateway pricing, verified from the installed sources without
credentials or network: `review.py` bills USD per million tokens, and
`gated-review.py` checks `context_length <= 1048576`, keeps
`max_tokens` at 4096, and bills input tokens at $0.20, output tokens at
$0.60 and cache-read tokens at $0.20 per million. Cache reads replace
input billable tokens and never add to them, so with no other billable
terms the worst case per request is

    ceil(100 * (1048576 * 0.20 + 4096 * 0.60) / 1e6) == 22 cents

Representative fixtures verify these assumptions and reject unknown
terms: the offline gateway fixtures refuse usage with missing or
noninteger token counts, counts above the context and output caps, or any
unknown term (for example `cache_write_tokens` or a different unit)
instead of pricing by assumption.

## Offline fixtures

`tests/fixtures/reviewer-truncation/` holds the offline, end-to-end
representatives of the shared gateway path:

- `gateway-length-response.json`, `gateway-stop-response.json` and
  `gateway-unknown-term-response.json`: DeepInfra-style provider responses
  (length-terminated at the 4096 cap with usage; complete stop-terminated
  retry; usage carrying an unknown pricing term).
- `gateway_adapter.py`: a fixture adapter standing in for the shared
  gateway. It serves the recorded provider responses, keeps the 4096
  default cap, prices usage under the verified contract above, refuses a
  request priced above its single-request allowance, rejects unknown
  usage terms, and reports the finish reason with the priced usage to
  `MW_SPENT_FILE`.
- `gated_review_fixture.py`: an offline stand-in for the INSTALLED
  gateway, implementing its real stdin protocol exactly: a JSON array
  `[task, context, number]` on stdin, the metadata and pricing-contract
  check per request, ONE durable $1 job reservation per invocation
  (exclusive lock, fsync, no refund), a usage record appended per paid
  invocation, only the reply content on stdout on `finish_reason ==
  "stop"` (exit 0), and exit 1 with one generic message on length. It
  never touches `MW_SPENT_FILE` — that is the launcher adapter's channel,
  not the gateway's.
- Superseded: the #6089 revision also shipped
  `gateway_adapter_compat.py`, an "installable" shim that scraped its usage
  row from a shared log position (`records[before]`) and reserved a fresh
  dollar per attempt. That scraper shim dropped every valid verdict, could
  charge a concurrent job's usage row to this one, and let two attempts
  reserve two dollars. It has been removed from this checkout and must not
  be installed. The trusted gateway-side recovery path is
  `v3/scripts/review-gateway.py` with install, upgrade and rollback
  instructions in `v3/docs/gateway.md`, which explicitly supersede the
  shim.

The offline test drives the real launcher through the shim against the
real gateway protocol for all three consumer labels — Mainworks, OpenSDR
and OHuck — covering length then a complete retry, repeated truncation, a
refusal above the allowance and an unknown pricing term, and checks the
per-invocation reservation and usage records.

## Gateway reporting (no gateway change)

The installed gateway-side adapter (`review-gateway.py`, the #6102
recovery path) is shared Mainworks V3 infrastructure and is NOT edited or
replaced here. The launcher-side trusted adapter (`scripts/entry.py
adapter <project>`) integrates the same contract in one priced process and
takes the provider's `finish_reason` from the provider response itself,
never inferred from usage. It reports `{"cents": N, "finish_reason": …}`
to `MW_SPENT_FILE` itself — `cents` being THIS invocation's proven cost
delta, reported even when a later turn of the same invocation ends in a
typed truncation — and the launcher treats any non-`stop` value as
truncation and everything else exactly as before. For gateway-protocol
callers (no `MW_SPENT_FILE`) a non-stop finish exits 1 with a fixed safe
message and no output, exactly like the installed adapter, and the whole
invocation (catalog, first call and the in-invocation length retry
together) is bounded by the caller's time budget (`MW_REQUEST_SECONDS`,
or the adapter's own 220 s overall default inside the Mainworks 225 s
command timeout). The installed adapter keeps its stdin protocol, its
default `max_tokens` 4096, its private credential lookup and its per-job
USD 1 duplicate protection, all unchanged; no second budget is created.
See docs/review-bridge.md.

## Deploy and roll out

The launcher-side change is confined to the shared trusted launcher set
(`scripts/review_reply.py`, `scripts/review-launcher` and the trusted
adapter/probe `scripts/entry.py`); the gateway-side
recovery path is the trusted adapter `scripts/review-gateway.py` installed
per `docs/gateway.md`, which supersedes the removed #6089 scraper shim. Consumers and their coordinated rollout:

- **Mainworks**: the shared launcher set is wired through the project's
  `Review` pointer; #6059 is the nested fixture profile that surfaced the
  fragile check, not a launcher (it is not itself a production launcher).
  Deploy the updated launcher set to the versioned, operator-controlled
  path and switch the `Review` pointer in an operator-coordinated window,
  pointing `REVIEWER_ADAPTER` at `entry.py adapter mainworks` with the
  project named explicitly. NOTE the real Coordinator launch environment:
  the runner (`v3/internal/runner/runner.go`) builds a fixed environment
  with a fresh per-job HOME and never forwards exported variables, and the
  real paid_gateway launches the adapter subprocess with its own HOME and
  PATH only, so `REVIEWER_ADAPTER` and the operator key must be configured
  inside the operator-controlled review wrapper, not exported in the
  Coordinator environment; reviewer read access is bound per invocation
  through `$HOME/.config/mw-review/candidate-root/<job>` or the launcher's
  forwarded `candidate_root`. See docs/review-bridge.md for the verified,
  executable staged cutover and rollback. The installed gateway-side
  adapter and the trusted review module are not edited or replaced at any
  point.
- **OpenSDR** (#145 launcher): same pair, same procedure, scheduled by its
  own operator window.
- **OHuck**: the operator-coordinated rollout is **only** through p24. No
  OHuck launcher, gateway or project file is edited anywhere else, and no
  installed gateway or project is changed by this work.

Offline test: `python3 tests/review-launcher.py` in `v3`. It covers length
termination then a complete retry, repeated truncation under the retry
bound, inadequate funds after truncation, missing or malformed usage (on
truncated and on complete replies), a truncated reply that would parse as
an approval of another revision (asserting neither the other revision nor
that reply's unique findings reach the logs), the backward-compatible
no-finish-reason path, provider refusals (exit 75, with usable, garbage
and missing usage) and a provider error (exit 1) that stay distinct from
truncation, the gateway fixture end to end, a refusal whose known cost is
recorded on the launch budget, a refused request whose unproven cost
retains the reserved ceiling, a retry priced above the remaining allowance
refused before it can overrun, a cheap first call followed by an
unaffordable retry refused before sending, the cumulative reservation
bound across initial, truncated and format-repair requests, corrupted,
empty and mismatched shared ledgers failing closed, reads leaving the
ledger byte-identical, the deterministic simultaneous-process regression
(require on A, require on B, then ask: B refused, exactly one upstream
call), a crashed owner retaining its pending reservation, interrupted
in-progress require and settlement updates leaving the reservation intact,
and one shared reservation across separate launcher processes (exercising
truncation, format repair and unproven failed calls) with no
double-spending. No live provider calls are involved.

Offline test for the connection: `python3 tests/review-bridge.py` in `v3`.
It deploys the real `entry.py` beside the real shared `review_reply.py` and
a faithful mock of the trusted review module and drives the REAL launcher
through `entry.py adapter <project>` against a local fake provider for all
three project labels (Mainworks, OpenSDR, OHuck): the probe (empty stdin,
HOME and PATH only) printing one bare decimal read-only from the existing
`reserved.jsonl` — key-free, with readiness verified separately through
the adapter's fail-closed key lookup — and failing closed on a missing
module, a missing budget or an unusable row, with no `__pycache__/` ever
written into the deploy directory; the REAL CALLER CONTRACT exercised
through a faithful mock of the installed paid_gateway launch (subprocess
environment built from scratch with HOME and PATH only, cwd set to a
gateway-like directory seeded with marker files, payload built in the
observed real caller shape: task instructions only, ctx carrying the
frozen briefing with revision, paths, files, diff and test_report) for a
single verdict per label with the project argv forwarded explicitly and
the exact `{"job", "usage"}` and `{"utc", "job", "usd"}` row shapes; the
OUTBOUND PROVIDER CONTENT asserted directly — the ctx diff and
test-report sentinels present in the user message on the first request
AND on the length-retry request, and no placeholder text anywhere;
gateway-protocol VERDICT VALIDATION — a wrong-revision verdict, a
whitespace-only reason and non-JSON prose each exit 1 with EMPTY stdout,
no settled marker and no second provider call; GATEWAY-PROTOCOL READ
TURNS with DISTINCT gateway cwd and candidate roots — reads served ONLY
from the caller's snapshot in the validated ctx and the verified
per-invocation candidate checkout (bound through the private HOME
configuration file `candidate-root/<job>` under the real caller's
stripped HOME-and-PATH environment, with `REVIEW_CANDIDATE_ROOT` as a
forwarded override and the launcher's forwarded `candidate_root` as a
third verified source), never the gateway cwd, including a two-job
concurrency case where each job is served exactly its own tree. Every
served byte is a git blob tracked at the verified revision: a DIRTY
TRACKED FILE yields its COMMITTED content only, an untracked file and a
`.git/config` read request fail closed with no gateway or working-tree
bytes ever reaching the provider; a read with NEITHER bound source fails
closed before a second provider call; a declared path missing from the
only bound source or from the VERIFIED binding fails closed with no
verdict; a symlink outside the verified root fails closed with no leak;
a binding whose HEAD does not equal the assigned revision fails closed
before any read; a read request is never printed as a verdict and never
settles the job; the whole multi-turn review stays inside ONE
reservation; the credential bridge (key only in the private HOME key
file, never in any channel, adapter refusing before any call with no key
anywhere); the launcher briefing embedding the accepted test report
INLINE with no absolute-path read instruction; launcher-contract read
turns served from the launcher's verified forwarded checkout (committed
content only) with the per-invocation cost delta in `MW_SPENT_FILE`; a
COMPLETE four-read-turn review of a realistically sized candidate
fitting the SAME per-job USD 1 reservation; reads past the bound ending
with no verdict; a wrong-revision read request taking the repair path;
truncation recovered by exactly ONE mechanism ON EVERY TURN (the
launcher's, when it owns the channel; the adapter's in-invocation retry
only for gateway callers, first call and post-read alike) and staying
truncated ending in the typed truncation with no verdict; a read turn
followed by a truncation recovering to the verdict inside the SAME
reservation; failure after a paid read reporting nothing and retaining
the launcher's worst-case reservation; nonzero cached usage charged at
the catalog's cache_read_tokens rate; the whole gateway invocation (call
and retry together) bounded by the caller's overall time budget; an
unknown usage term failing closed with nothing priced by assumption; a
corrupt usage line never failing an unrelated job; the per-job dollar
bound computed from the EXACT serialized request body and refusing a
request before it is sent (five proven 20-cent calls exhaust the dollar,
the sixth never reaches the provider), with the ATOMIC enforcement shown
by a concurrent same-job writer whose row lands between the check and
the record — the record still sees it and the launch fails closed with
no verdict; the SAME-JOB INVOCATION EXCLUSION shown across two REAL
subprocesses racing one job's continuation token with a barrier counting
ACTUAL chat calls — one chat call, one verdict, one settled row and at
most 100 accounted cents; a provider that never answers being bounded by
the remaining caller time; an identical repeated gateway-protocol request
after a successful verdict — approve AND reject — refused as a replay
with no second provider call and no second verdict; one USD 1 reservation
per job across every turn; and the isolation assertion that the operator
key and private configuration never reach stdout, `MW_SPENT_FILE`, usage
rows or reservation rows. No live provider calls are involved.

## Roll back

Revert the versioned launcher pair per project to the previously deployed
copy (and unset `MW_SHARED_LEDGER` where it was introduced). Because
truncated replies then simply fail the shape check as before (exit 75, no
verdict), rollback never turns a truncated reply into a verdict.
Adapter-side reporting of `finish_reason` may remain deployed: it is
ignored by the previous launcher. The ledger file itself can be kept or
archived by the operator; the previously deployed launcher never sets
`MW_SHARED_LEDGER` and so never reads or writes that ledger — only the
new launcher pair does.
