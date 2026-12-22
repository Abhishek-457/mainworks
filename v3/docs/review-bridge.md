# Connect the shared review adapter to real probes and launcher requests

The shared DeepInfra review path has three pieces, all offline-tested in
`tests/review-bridge.py`:

- **The trusted launcher adapter** — `scripts/entry.py adapter <project>`
  (also `scripts/entry.py <project>`, the installed gateway's argv shape).
  It speaks BOTH installed caller contracts on stdin, in ONE priced
  process that integrates the #6102 gateway contract directly (the same
  job identity, reservation protocol, catalog verification and pricing
  bounds as the installed gateway-side adapter `review-gateway.py`):

  - the **gateway protocol** — one JSON array `[task, ctx, number]`,
    exactly what the real Mainworks paid_gateway launches
    (`python3 -I <adapter> mainworks`, HOME and PATH forwarded,
    cwd set to the gateway's own directory, no `MW_SPENT_FILE`), with
    the payload shape observed on the real caller: `task` carries the
    task instructions, `ctx` carries the frozen briefing the caller
    built (`revision`, `paths`, `files`, `diff`, `test_report`) and
    `number` is the launch number. The VALIDATED ctx is serialized
    verbatim as the provider user message on every request, first call
    and retries alike — whatever the real caller put in the ctx reaches
    the reviewer; it is never replaced by a placeholder. Tests drive the
    adapter through a faithful mock of the REAL paid_gateway launch
    (env built from scratch with HOME and PATH only, cwd = gateway
    directory, payload built exactly in the observed caller shape) and
    assert the ctx sentinels in the outbound provider request body. On a
    stop finish the reply must be a COMPLETE, well-shaped,
    revision-bound verdict before it is printed: a verdict naming
    another revision, a whitespace-only reason and non-JSON prose each
    exit 1 with EMPTY stdout — the same fail-closed contract as the
    installed adapter (validation is delegated to the shared
    `review_reply.check_reply` when it is installed beside the script,
    so the whole install speaks one reply contract, including the #6091
    structured findings protocol and its blocking-reason checks under
    `REVIEW_GATEWAY_REPLY=structured`), so `exit 0` from this contract
    always means a validated verdict and nothing is ever silently
    approved. The ONE authorized alternative before the verdict is a
    read request — exactly one JSON object
    `{"revision": …, "read": ["relative/path", …]}` — which THIS
    process honors in-process, serving the paths ONLY from candidate
    sources bound to the job (below), at most `MAX_READ_TURNS` (4)
    turns, each one more priced request against the SAME per-job USD 1
    reservation, all inside ONE invocation. A read request is never
    printed as a verdict, never settles the job and never approves
    anything; a malformed or wrong-revision read request falls to the
    strict verdict shape check and is never honored. FAIL CLOSED ON
    MISSING EVIDENCE: a requested path that no bound source can provide
    closes the launch with no verdict and no further provider call —
    the adapter never answers a read with "(not available)" and keeps
    reviewing, so a reviewer without evidence for a declared path can
    never reach a verdict over it and no partial answer is ever
    silently approved.
  - the **trusted launcher protocol** — one JSON object
    `{"prompt", "schema", "revision", "token", "candidate_root"}`, what
    `scripts/review-launcher` sends through `REVIEWER_ADAPTER`. Here the
    launcher alone decides what counts as a verdict: a non-verdict stop
    reply is returned verbatim (the launcher owns the format repair),
    and a read request is never treated as a verdict by the adapter.
    When the launcher forwards its own checkout as `candidate_root`
    (below), the adapter honors a read turn in-process from that
    verified snapshot inside the SAME invocation, token, reservation and
    deadline; otherwise the launcher serves the reads itself.

  The project is always forwarded explicitly as argv (`mainworks`,
  `opensdr`, `ohuck`; there is no silent default). The gateway-side
  adapter itself is **never edited or replaced** — an isolated mock that
  replaced it passed single-verdict cases when configured, but replacing
  the installed adapter breaks its actual callers, so the documented
  replacement approach is withdrawn. Nothing in this work changes any
  caller; the entry point is deployable beside the existing callers and
  an operator points a caller's existing entry at it.

- **The account probe** — `scripts/entry.py probe`. With empty stdin it
  prints ONE bare decimal on stdout: the remaining LIFETIME USD of the
  EXISTING shared reservation ledger (`reserved.jsonl`,
  `{"utc", "job", "usd": 1}` rows) against the trusted review module's
  `BUDGET_USD` ceiling. Real Mainworks `subscriptions/probe` reads the
  whole stdout with `Number(...)`, so no JSON and no wrapper text is ever
  printed — anything else is read as NaN and reported as exhausted. It is
  read-only (shared lock, read, validate, release without writing — no
  ledger write and no `__pycache__/` dropped into the deploy directory),
  never creates or rewrites the ledger, and performs no provider call. It
  works with only HOME and PATH forwarded: the ledger directory is
  `REVIEW_GATEWAY_LEDGER` or, unset, the script's own deploy directory,
  and the lifetime ceiling comes from the trusted module installed beside
  it — no second budget is created. THE PROBE NEEDS NO KEY: it makes no
  provider call, so no credential is required to answer it and the
  lifetime figure it prints is honest whether or not a key is configured.
  READINESS IS A SEPARATE CHECK: the adapter refuses to launch without a
  usable operator key (same lookup as always — the private runtime
  environment, else the private HOME key file) with no provider call and
  no ledger write, which is the readiness gate operators verify during
  cutover (step 2 below); the probe never reports a spendable-looking
  number that the adapter could not spend, and it never hides the real
  lifetime behind an unrelated credential state.

- **Read turns in the shared launcher** — `scripts/review_reply.py` +
  `scripts/review-launcher`. Before its final verdict the reviewer may
  request candidate files: exactly one JSON object
  `{"revision": …, "read": ["relative/path", …]}`. At most
  `MAX_READ_TURNS` (4) read turns follow, each one more priced request
  against the SAME per-job USD 1 reservation. The launcher forwards its
  own checkout as `candidate_root`, so the adapter serves the verified
  read in-process; for an adapter without that support the launcher
  reads the files itself from the candidate checkout (relative, no
  traversal, git blobs tracked at the assigned revision only). FAIL
  CLOSED EITHER WAY: a declared path that the checkout cannot provide
  IN FULL (not tracked at the revision, not a regular blob, symlinked
  out, over the 64 KiB per-file or 256 KiB per-batch bound) closes the
  launch with NO verdict — never "(not available)", never a partial
  answer, never a silent approval over missing evidence. A COMPLETE
  four-read-turn review of a realistically sized candidate (8 × 60 KiB
  files) is tested to fit the SAME one-dollar reservation: the
  prospective per-request ceiling is computed from the actual serialized
  request (every character priced as at least half a token, plus the
  full 4096-token output cap), never from the full catalog context
  length and never from the last observed spend — so realistic read
  turns are not refused mid-review, while an over-large request still
  is, before it is sent. The launcher's own briefing feeds the reviewer
  directly: the accepted test report and the most recent rejection are
  embedded INLINE in the prompt (bounded), never referenced by absolute
  path, because read requests are relative paths inside the candidate
  checkout and a Coordinator scratch path could never be requested —
  the reviewer never has to review blind.

## Only committed candidate bytes are ever served

Every served read — adapter side or launcher side — is read out of the
git OBJECT DATABASE as a regular blob TRACKED AT THE VERIFIED REVISION
(`git ls-tree` + `git cat-file`), never from the working tree:

- a dirty tracked file yields its COMMITTED content only;
- an untracked file cannot be served at all;
- a `.git/*` path is not a tracked blob and cannot be served (and the
  path validator refuses any `.git` path component outright);
- a committed symlink is not a regular blob and cannot be served, so a
  symlink pointing outside the checkout can never leak its target;
- path bounds: relative, no traversal, at most 8 paths per turn, 64 KiB
  per file, 256 KiB per batch.

## Where gateway-protocol reads come from

The real Mainworks paid_gateway launches the adapter with its working
directory set to the GATEWAY's own directory (`cwd=gateway.parent`) and
forwards only HOME and PATH, so the adapter's cwd is NOT the candidate
checkout and is NEVER read. Gateway read requests are served from
candidate sources bound to the assigned job:

1. **The caller's snapshot.** When the validated ctx carries a `files`
   object (`{relative path: text content}`), those contents ARE the
   candidate files for this job: the trusted caller supplied them bound to
   the revision it assigned. Requested paths present in the snapshot are
   served from it verbatim.
2. **The per-invocation candidate-root binding.** The operator binds the
   assigned candidate checkout for THIS review, and the binding travels
   where the real caller can actually deliver it — the paid_gateway
   builds the adapter subprocess environment from scratch (HOME and PATH
   only), so every outer export is stripped and the binding MUST live
   under the forwarded HOME:
   - **Per-invocation file (the tested cutover).** The operator's
     trusted review wrapper writes the absolute checkout path for THIS
     review to
     `$HOME/.config/mw-review/candidate-root/<job>` (a regular file,
     never a symlink, at most 4 KiB; `<job>` is the adapter's job
     identity `project-review-<number>-<revision>`). Concurrent reviews
     of different projects, numbers or revisions each read their own
     binding file — a shared file can never serve one review another
     review's tree. Tests drive two different jobs, alive at the same
     time under one HOME, and each is served exactly its own verified
     tree.
   - **Environment override (only where a caller provably forwards
     it).** `REVIEW_CANDIDATE_ROOT`, when present in the adapter's
     environment, takes precedence as a per-launch override. The real
     paid_gateway never forwards it; it is for callers verified to
     forward their child environment.
   - **Legacy single-review file.** `$HOME/.config/mw-review/candidate-root`
     (a regular file) is still honored for operators running one review
     at a time; a per-invocation binding always wins when it exists. It
     is NOT the cutover mechanism: one global file cannot serve
     concurrent projects with different revisions.

   Before anything is read, the adapter runs `git -C <root> rev-parse
   HEAD` and accepts the binding ONLY when the checkout HEAD equals the
   assigned revision exactly — so the adapter can only ever serve a
   VERIFIED snapshot of the assigned candidate, never the gateway
   checkout, an operator directory, or another revision's tree. A
   configured binding that does not verify FAILS THE LAUNCH before any
   read: serving a wrong tree would be worse than serving none.

3. **The launcher's forwarded checkout.** Under the launcher contract,
   `review-launcher` forwards its own working checkout as
   `candidate_root` in the payload; the adapter verifies it the same way
   (git HEAD equal to the assigned revision) before serving any read
   from it — a verified revision snapshot independent of any gateway
   working directory. The launcher runs the review from the candidate
   checkout the Coordinator assigned (it also refuses a dirty tree
   before launching), so the forwarded root is the assigned candidate's
   verified snapshot; if the checkout's HEAD ever differs from
   `MW_REVISION` the verification fails the launch closed rather than
   serving any tree.

FAIL CLOSED ON MISSING EVIDENCE: every requested path must be served in
full from a bound source. A read request with NO bound source at all —
no `files` snapshot and no configured binding — fails the launch closed,
and so does a declared path that the bound sources cannot provide (not
tracked at the revision, not a regular blob, over a size bound): exit 1,
no verdict, no settled marker and no further provider call. The adapter
never answers a read with "(not available)" and keeps reviewing, because
a reviewer that receives no candidate evidence must never be able to
reach a verdict over a missing file. Tests drive the adapter from a
gateway-like working directory seeded with marker files and assert that
NO gateway-directory content ever reaches the provider, while candidate
content from a verified binding or the snapshot does — including under
an environment where the binding can ONLY come from the private HOME
file (HOME and PATH forwarded, no `REVIEW_CANDIDATE_ROOT`), exactly as
the real paid_gateway launches it. Bounds: 64 KiB per file, 256 KiB per
batch, at most 4 read turns and 8 paths per turn, all inside the
caller's overall timeout and the ONE per-job USD 1 reservation.

## Credential bridge (HOME and PATH only)

The Mainworks paid_gateway forwards only HOME and PATH, so the operator
key cannot be assumed in the adapter's environment. The adapter resolves
the key through the existing private-runtime lookup first
(`REVIEW_GATEWAY_KEY` in the account's private runtime environment, as
documented in docs/gateway.md) and, when the environment does not carry
it, through the account's private key file
`$HOME/.config/mw-review/key` — a regular file, never a symlink, at most
4 KiB, read once into the adapter process. The key is never written to
stdout, `MW_SPENT_FILE`, `usage.jsonl`, `reserved.jsonl` or any other
channel; the private configuration (model id, host, lifetime ceiling)
comes only from the trusted `review.py` module installed beside the
script. Tests assert the key never leaks into any channel, that the
file bridge works with HOME and PATH only, and that the adapter fails
closed before any provider call or ledger write when no key is
configured anywhere (the readiness gate; the probe itself needs no key).

## Guarantees that do not change

- A read request is never a verdict. Only a complete, stop-terminated,
  well-shaped reply that says approve with the exact assigned revision
  approves. A wrong-revision or malformed read request falls to the strict
  verdict shape check and its one format repair (launcher contract) or is
  refused outright (gateway contract). Under the gateway contract even a
  well-shaped reply is checked before it is printed: an invalid verdict
  exits 1 with empty stdout and never settles the job.
- No double charge, no duplicate bypass. Every turn of one job keeps the
  same job identity (`project-review-<number>-<revision>`), so the
  gateway's per-job USD 1 duplicate protection applies: the duplicate
  check and the existing trusted `review.reserve()` run inside one
  critical section (exclusive flock on the ledger directory), recording
  ONE `{"utc", "job", "usd": 1}` reservation per job no matter how many
  read turns, truncation retries or format repairs the job makes, and
  each paid call is charged exactly once — as one
  `{"job": job, "usage": usage}` row in `usage.jsonl`, the existing row
  shape with no cents and no finish reason added, and no finish reason
  ever inferred from usage. THE PER-JOB DOLLAR IS ATOMIC: the bound
  check before every request reads the job's proven rows under the
  exclusive ledger-directory lock, and the usage row of every paid call
  is appended under the SAME lock with the bound re-checked inside that
  one critical section — so no interleaving of concurrent writers of
  the same job can slip a row between a check and a charge on either
  side, and the dollar bound can never be exceeded regardless of
  interleaving.
- SAME-JOB INVOCATIONS NEVER OVERLAP. An exclusive PER-JOB LEASE — a
  1-byte `lockf` region of ONE private `jobs.lock` file beside the
  ledger, at the offset given by the first 7 bytes of the job's SHA256
  as an unsigned big-endian integer, so no lock files accumulate and
  UNRELATED jobs hold different offsets and keep running fully
  concurrently — is held for the WHOLE adapter invocation: from before
  the catalog verification through the reservation, every provider
  call, every usage record and the settlement. Reservation and
  dollar-bound atomicity alone are not enough: without an exclusion
  spanning the provider call, two overlapping same-token invocations
  could both pass the reservation (the token matches the continuation)
  and both issue a provider request before either usage row lands. With
  the lease, a second same-job invocation fails closed ("another
  invocation of this review job is already in progress") BEFORE any
  provider call, no matter how it interleaves — one chat call, one
  verdict, one settled row, never a double charge. Tested with two REAL
  subprocesses racing one job's continuation token and a barrier inside
  the fake provider counting ACTUAL chat calls (not stored rows, not
  approval counts).
- Authorized continuation is distinguished from replay. When a job's
  complete, well-shaped verdict is returned — an APPROVE or a REJECT —
  the job is recorded as settled beside the ledger; any further invocation
  for a settled job exits 1 before any provider call, whatever it
  presents (a settled reject is final for the job; rework happens through
  the Coordinator's ordinary new attempt, a new job, not by re-serving the
  settled one). A reserved but unsettled job may continue only through the
  trusted launcher: each launcher launch carries a per-launch random
  token, recorded privately beside the ledger at reservation time and
  presented again by every later request of the same launch (read turn,
  truncation retry, format repair). A request without that token — an
  external replay of the job, including a repeat of an identical
  successful gateway-protocol request — exits 1 before any provider call
  and never draws on the used reservation. Tests assert the second
  provider-request count stays at one for both the approve and the reject
  settle paths.
- The verdict is printed before the job is settled. The adapter writes
  the validated verdict to stdout and flushes BEFORE appending the
  settled marker, so a process killed in between can never lose an
  already-produced verdict: the caller holds the complete text, and the
  reserved-but-unsettled job is still refused to any later invocation
  without the launcher's continuation token — no ordering of a crash can
  produce a second provider call, a second verdict or a double charge.
- Bounded within the caller timeout. Read turns, truncation retries and
  format repair all draw on the same `MW_TIME_BUDGET_SECONDS` deadline and
  `MW_MAX_CENTS` allowance, with the trusted prospective ceiling reserved
  before every request and each provider request additionally bounded by
  the remaining caller time (`MW_REQUEST_SECONDS`, Mainworks 225 s) and by
  the per-job dollar: a request whose bounded cost would exceed the
  reservation is refused BEFORE it is sent (tested: five proven 20-cent
  calls exhaust the dollar and the sixth is refused with no provider
  traffic). The launcher's cumulative per-invocation allowance
  (`MW_REQUEST_MAX_CENTS`) is checked against what THIS invocation has
  already proven spent plus the next request's ceiling, so read turns can
  never stack past one invocation's reservation. A gateway-protocol
  caller that forwards no `MW_REQUEST_SECONDS` gets the adapter's own
  overall invocation budget (`ADAPTER_TOTAL_SECONDS`, 220 s, inside the
  Mainworks 225 s command timeout): the catalog, the first call AND the
  in-invocation length retry together are bounded by it, so the whole
  invocation can never exceed the caller's timeout (tested with a
  provider that never answers in time). Exactly ONE truncation recovery
  mechanism ever applies to one truncation, ON EVERY TURN: the adapter
  retries a length finish in-invocation ONLY for gateway-protocol
  callers; when `MW_SPENT_FILE` is set the trusted launcher owns the
  typed recovery, and the adapter reports the truncation immediately
  instead of compounding a second retry loop against the same reservation
  and deadline.
- Per-invocation spend reporting. When `MW_SPENT_FILE` is set, the
  adapter writes `{"cents": N, "finish_reason": …}` where `cents` is
  THIS invocation's proven cost — the delta of its own paid calls, never
  the cumulative spend of the job — so the launcher records each request
  exactly once and never re-reports prior turns' spend. The proven delta
  is reported when a later turn of the same invocation ends in a typed
  truncation; a turn whose usage cannot be PROVEN reports nothing at all,
  so the launcher retains the reserved worst case and a prior turn's
  cents are never presented as the invocation's final usage.
- Fail closed. Unknown or unpriceable usage of THIS job (verified against
  the catalog's nested metadata pricing contract), a provider request
  whose cost cannot be proven, a missing digit job number, a missing
  operator key or a missing trusted module never produces a verdict and
  never prices by assumption. Cached prompt tokens are charged at the
  catalog's `cache_read_tokens` rate, never silently at zero. Corrupt
  lines in the shared `usage.jsonl` that carry no readable job are
  skipped — the file is append-only and the installed adapter never reads
  it — so one bad line can never fail every job; a row OF the current job
  whose usage cannot be priced still fails closed. Importing the trusted
  modules writes no `__pycache__/` into the deploy directory.

## Staged operator cutover

No live change happens in this work. Cut over per consumer, one stage at
a time, in an operator-coordinated window; the gateway-side adapter and
the trusted review module are not edited at any stage.

**How the V3 Coordinator really launches a review** (verified against
`v3/internal/runner/runner.go`): the runner builds a FIXED environment for
the review script — `PATH`, a FRESH per-job `HOME` under its own scratch
directory, and the `MW_*` briefing variables — plus the approved guidance
files (`MW_GUIDANCE_DIR`). It does NOT forward exported variables from the
Coordinator process: `REVIEWER_ADAPTER`, `REVIEW_GATEWAY_LEDGER`,
`REVIEW_GATEWAY_KEY`, `REVIEW_CANDIDATE_ROOT` or `MW_SHARED_LEDGER`
exported in the Coordinator environment never reach the launch, and the
fresh per-job `HOME` contains no `$HOME/.config/mw-review/key`. The real
paid_gateway then launches the adapter subprocess with ITS OWN `HOME` and
`PATH` only (`env=dict(HOME=..., PATH=...)`, `cwd=gateway.parent`), so
the account HOME — not the Coordinator scratch HOME — is where private
configuration must live, and `cwd` is never a source of candidate files.
The cutover below is written against those facts.

1. **Deploy the entry point.** Copy `scripts/entry.py` and
   `scripts/review_reply.py` + `scripts/review-launcher` together to the
   versioned, operator-controlled path, next to the existing trusted
   `review.py`, sharing its ledger directory (leave
   `REVIEW_GATEWAY_LEDGER` unset — the entry point defaults its ledger
   directory to its own deploy directory, exactly where the installed
   `review.py` and `reserved.jsonl` already live; no extra configuration
   is needed for shared per-job reservations). Configure the operator key
   ONLY where the fixed launch environment can see it: either inside the
   operator-controlled review wrapper that the project's `Review` entry
   runs (export `REVIEW_GATEWAY_KEY` there, sourced from the account's
   private runtime, never from any checkout), or point that wrapper's
   HOME at the account home so the existing private key file
   `$HOME/.config/mw-review/key` is found. For reviewer read access to
   candidate files, bind the assigned candidate checkout PER INVOCATION
   in the account's private configuration: the trusted review wrapper
   writes the absolute checkout path of THIS review to
   `$HOME/.config/mw-review/candidate-root/<project>-review-<number>-<revision>`
   (a regular file, never a symlink) right before it triggers the launch,
   and removes it when the job settles. The wrapper knows all three
   values — it runs the review for a given project, checkout and
   `MW_ID`. Do NOT write one shared `candidate-root` file: concurrent
   reviews of different projects or revisions would each verify it
   against their own revision and all but one would fail closed (or, if
   it were not verified, be served the wrong tree). The adapter verifies
   the per-invocation binding against the assigned revision before
   reading anything, so a stale or wrong binding fails closed rather
   than serving the wrong tree. Under the launcher contract no binding
   file is needed at all: `review-launcher` forwards its own checkout as
   `candidate_root` and the adapter verifies it. No project file changes
   yet, nothing points at it.
2. **Verify the probe and readiness separately.** Run
   `python3 -I entry.py probe` with empty stdin under the forwarded
   environment (HOME and PATH, optionally `REVIEW_GATEWAY_LEDGER`). It
   must print one bare decimal — the remaining lifetime USD from the
   existing `reserved.jsonl` — leave every ledger file byte-identical,
   drop no `__pycache__/` and make no provider call. The probe needs no
   key and its number is the honest lifetime regardless of credential
   state. THEN verify READINESS: run the adapter once without letting it
   reach the provider (for example with an unreachable host) and confirm
   it refuses with `no operator key is configured` while no key is
   reachable — exit 1, no provider call, no ledger write — and stops
   refusing once the stage-1 key configuration is in place. Cutover
   stage 3 must not start until that readiness check passes.
3. **Switch one project.** Point that project's `Review` at the launcher
   (the operator wrapper exports `REVIEWER_ADAPTER` as
   `python3 <deployed>/entry.py adapter <project>` with the project named
   explicitly — remember the Coordinator never forwards it, so it must be
   exported inside the wrapper), or, for a caller that launches the
   gateway entry shape directly, point that caller's existing adapter
   path at `python3 -I <deployed>/entry.py <project>` — the argv shape is
   identical, so this is a one-line caller configuration change, not a
   code change.
4. **Verify one real review end to end.** Run one review for the switched
   project and check: the adapter's job appears ONCE in `reserved.jsonl`
   as `{"utc", "job", "usd": 1}`; each paid call appends exactly one
   `{"job", "usage"}` row to `usage.jsonl` (no cents, no finish reason);
   the verdict output is a complete JSON verdict naming the assigned
   revision; a `settled.jsonl` marker exists beside the ledger; and a
   repeated identical request for the same job is refused with no
   provider call. If the reviewer requested files, confirm the served
   content came from the bound checkout's git objects at the assigned
   revision and that no gateway-directory or working-tree-only file
   appears in any request body.
5. **Roll back.** Redeploy the previous versioned adapter/launcher pair
   and repoint the caller's entry. The ledger files
   (`reserved.jsonl`, `usage.jsonl`, `settled.jsonl`,
   `continuation.jsonl`) keep their existing shapes and are shared with
   the installed adapter, so rollback loses no accounting; remove the
   per-invocation binding files the wrapper wrote (the private
   `jobs.lock` lease file can stay — its byte regions are address-space,
   not content). No gateway-side or Coordinator change is involved at any
   point, so rollback is the same one-line repoint plus the previous
   deploy.

## Test coverage (offline, no provider)

`python3 tests/review-bridge.py` in `v3` drives the real `entry.py` and
the real `review-launcher` against a local fake provider for all three
project labels; see docs/reviewer-truncation.md for the enumerated
coverage, including the probe, the REAL caller contract (a faithful mock
of the installed paid_gateway launch: env built from scratch with HOME
and PATH only, cwd set to a gateway-like directory, payload in the
observed caller shape), outbound provider content, gateway verdict
validation, per-invocation read-turn binding and concurrency, committed-
bytes-only serving (dirty tree, untracked and `.git` reads fail closed),
fail-closed missing-evidence cases, the credential bridge, one
reservation per job, replay refusal, the atomic per-job dollar bound
(with a concurrent same-job writer), the per-job invocation lease shown
across two REAL subprocesses with a barrier counting ACTUAL chat calls
(one call, one verdict, one settled row, at most 100 accounted cents),
truncation single-mechanism on every turn, expiry and isolation
assertions. The #6091 structured findings protocol and blocking-reason
checks keep passing unchanged (`python3 tests/review-launcher.py` on this
merged tree), and the #6102 gateway adapter contract keeps passing
unchanged (`python3 tests/review-gateway.py`). No live provider calls are
involved.
