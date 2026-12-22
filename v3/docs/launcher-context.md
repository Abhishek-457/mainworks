# Launcher context bound (shared helper)

## Problem

Local launcher copies (for example the OpenSDR launcher) abort on
`require(len(json.dumps(context)) <= 550000)` once individually permitted file
reads accumulate past that bound. Three permitted 190000-character reads
already serialize to 570094 characters with a revision attached, so the
launch dies although no single read was oversized. The Mainworks adapter on
one installation carries a partial mitigation, but it is
installation-specific and untested as shared code.

## Shared implementation

[`scripts/mw-launcher-context`](../scripts/mw-launcher-context) is a reusable
trusted-launcher helper. It keeps the 550000-character serialized limit and
adds:

- **Oldest-first eviction, committed once.** Whole file reads are kept in
  order. When the serialized context, including notices, would exceed the
  bound, the oldest read is removed from the session state permanently and an
  explicit notice records the eviction exactly once. Rebuilding the payload
  never re-evicts the same read, duplicates notices or reconsumes trim
  cycles. Recent whole reads survive; nothing is silently truncated.
- **Deliberate rereads.** Reading the same path again supersedes the older
  copy instead of doubling the context.
- **Bounded trimming.** At most `MAX_TRIM_CYCLES` evictions per payload
  build; a context that still cannot fit fails with a clear
  `ContextTooLarge` message instead of looping. Evictions already made stay
  committed with their notices.
- **Untrimmable mandatory context fails clearly.** Task, criteria, candidate
  revision, prior feedback, diff and test evidence must fit the bound alone;
  otherwise the launch stops before any model call.
- **The limit is checked on every model call** with an explicit check (not an
  `assert`, so `python3 -O` cannot disable it), including the notices, even
  when nothing was trimmed.
- **Reserved keys are protected.** A mandatory key named `notices` or
  `file_reads` would be silently clobbered by the helper's own payload
  fields, so `LauncherContext` rejects such collisions at construction.
- **All original gates are retained.** `LaunchSession` requires every
  retained gate (path, isolation, review, cost and proof checks) to be
  present with the strict boolean `True` before any model call; missing gate
  names, empty gate sets, partial gate dicts or truthy non-boolean values
  block the launch and never approve. Installation-specific extra gates
  supplied by the caller are enforced exactly the same way: any key in the
  gates dict that is not exactly `True` fails the launch before any model
  call, so an installation cannot widen its way past a failed check.
- **No approval is fabricated or coerced, and builders cannot self-approve.**
  An answer approves only in a reviewer session, when it carries the exact
  boolean `True` for `approved` after the gates passed **and** its `revision`
  exactly matches the mandatory candidate revision (a required non-empty
  string). A missing, null, empty, non-string or wrong revision is never an
  approval. A builder session returns `approved: False` no matter what its
  model answers, so a builder model cannot approve its own work. Truthy
  strings or numbers (`"false"`, `1`) are not approvals. Model-call counts
  are bounded by `MAX_MODEL_CALLS` (validated to be at least 1); a session
  that exhausts its budget ends without approval and the item returns to the
  queue.

## Comparison with the OHuck six-trim approach

The OHuck launcher reference (base launcher `60a4c576…`, current
`d4a787b1…`, last changed 2026-12-20 04:43:44 PST per its operator) solves
the same bound with `fit_context` at 550000 characters and at most 6 trims.
This helper keeps the same observable contract — whole reads, a hard 550000
serialized limit checked on every model call, and bounded trimming — but
differs deliberately:

- **Bound is per payload build, session state is permanent.** OHuck's six
  trims are a per-fit budget; this helper commits each eviction to the
  session state with a one-time notice, so repeated payload builds are
  idempotent. The trim-cycle bound here guards a single build against
  looping, not the session's lifetime.
- **Explicit notices instead of silent drops.** Every eviction carries a
  launcher notice the model and the operator can see in the transcript.
- **Fail clearly instead of trimming past the bound.** An untrimmable
  mandatory context, or a context that exceeds the cycle bound, raises
  `ContextTooLarge` before any model call rather than proceeding.
- **Cycle bound is configurable** (`max_trim_cycles`), not fixed at six.

OHuck's diff also bundles changes this helper does **not** include, and none
of them are requirements or independently proven here:

- `with_headers` plus `drop_stray_blanks` for inter-file blank lines —
  a formatting concern, separate from the bound; adopt it independently if an
  installation wants it.
- Failed-patch feedback returning failing files with mismatched lines named —
  a diagnostics feature unrelated to context bounding.
- Malformed reviewer decision requesting resend — this helper instead applies
  a strict verdict (exact boolean `approved` plus exact revision) and the
  final verdict check is unchanged per the operator; a non-approving answer
  simply fails without approval.

Keep each installation's original scope and gates. Do not copy OHuck's
bundled diagnostics changes along with the bound fix.

## Optional builder read-reply metadata

Builder read replies can carry optional, strictly bounded metadata that
keeps findings visible when older source leaves the context:

- **Replacement notes.** `context.add_read(path, content, note=...)` accepts
  an optional note recording the builder's latest findings about the path.
  A note is recorded on any read that supplies a non-blank one: a first
  read, a deliberate reread, or a reread after the path was evicted. It is
  collapsed to one line, truncated to `MAX_NOTE_CHARACTERS` characters, and
  only the newest `MAX_REPLACEMENT_NOTES` notes are kept. They are delivered
  in the payload as `replacement_notes`, so a finding is never lost to
  silence — but it also cannot grow the context without bound.
- **Recent path history.** The payload carries `recent_paths`: a short,
  deduplicated history (newest last, at most `MAX_RECENT_PATHS` entries) of
  the paths the builder read, kept across evictions so older source that
  left the context still leaves an auditable trail. It contains paths only,
  never file contents.

The payload order is fixed: mandatory assignment fields first, then the
file reads with the newest source, then the optional metadata (`notices`,
`replacement_notes`, `recent_paths`). Empty optional keys are never
serialized, so they never cost bound characters. When the bound would
force an eviction, the optional metadata is shed from the payload first,
then the notices — the mandatory assignment and the newest source read
never yield to them, so a near-limit newest read always survives while
older, smaller reads are the ones evicted. Shed entries stay in the session
state and are delivered again on a later call that fits, and the shed
counters count each omitted entry exactly once no matter how many times
`payload()` is called. The untrimmable pre-check excludes the optional
`notices` key, so a payload that must shed notices to fit is built by the
trimming loop instead of rejected before it can, keeping repeated
`payload()` calls idempotent.

- **Count-only auditing.** `context.audit()` and `session.audit()` return
  plain counts (reads, retained characters, distinct paths read, evictions,
  notices, notes, trail entries, shed counts, limits) with no file
  contents, note text or paths, so transcripts can be audited without
  exposing private contents.

`replacement_notes` and `recent_paths` are reserved payload keys like
`notices` and `file_reads`; a mandatory field with such a name is rejected
at construction. Reviewer verdicts, approvals, gates and model-call bounds
are unchanged by this metadata.

## Converting launchers that accumulate reads under `files`

Some launchers (the OpenSDR non-native loop among them) keep their
accumulated file reads in a `files` mapping rather than a first-class read
list. The conversion is mechanical:

1. Build the helper context from the launcher's mandatory fields and
   `add_read(path, content)` for each entry of `files`, in the launcher's own
   order (oldest first), before the first model call.
2. On each loop iteration where the launcher previously added to `files`,
   call `context.add_read(path, content)` instead, and replace the launcher's
   `require(len(json.dumps(context)) <= 550000)` with
   `payload = context.payload()` passed to the model. Keep the launcher's own
   require as a second gate on the payload if desired.
3. Serve `payload["file_reads"]` to the model where it previously served
   `files`, and surface `payload["notices"]` so eviction is visible.
4. Note that the Native Pi launcher uses a separate path and needs no
   conversion.

A tested integration example:

```python
helper = runpy.run_path("/srv/mainworks/bin/mw-launcher-context")

context = helper["LauncherContext"]({
    "task": criteria, "revision": revision, "prior_feedback": feedback,
    "diff": diff, "test_evidence": evidence,
})
for path, content in sorted(files.items()):  # oldest first
    context.add_read(path, content)

session = helper["LaunchSession"](context, model, "builder", gates)
outcome = session.run()   # Bounded calls, trimmed payloads, no fabricated approval
```

The reviewer path is identical with `role="reviewer"`; approval still requires
the model's own exact-boolean answer with the exact candidate revision plus
every gate, including any installation-specific extras present in `gates`. The
model callable receives the bounded payload (mandatory context, notices,
`file_reads`) and must not be given credentials.

## Test

Run `python3 tests/mw-launcher-context.py` from `v3/`. It covers the exact
570094-character three-read fixture, a fake-model sequence that accumulates
reads beyond the limit, notices on every trimmed call, permanent single
evictions across repeated payload builds, deliberate rereads, bounded trim
cycles, a single oversized mandatory payload, builder and reviewer fake-model
paths, strict gate enforcement (empty, partial and non-boolean gate sets),
installation-specific extra gates (failing, truthy and passing), approval
coercion refusal, the exact candidate-revision guard (missing, null, empty,
non-string, wrong and matching revisions), reserved-key collision rejection,
builder self-approval refusal, and termination without an approval or
unbounded model calls. Bounded replacement notes on read replies (one
line, truncated, newest few kept, including first-read and post-eviction
notes), the deduplicated bounded recent path history (paths only,
surviving eviction), shedding of optional metadata and notices before any
eviction of a near-limit newest source, and count-only auditing without
private contents are exercised, including a long read sequence against a
near-limit source with forced evictions, and an idempotent second
`payload()` call after notices were shed. The tests use disposable in-memory
fixtures and fake models only; nothing touches a live installation or a
downstream application.

## Rollout

1. Confirm the current remote launcher hash with its operator first. The hash
   is unverified and rollout must not start before the operator records the
   expected digest for the launcher copy each installation runs. The live
   OpenSDR subscriptions launcher was observed read-only as
   `fa31f80a8215ebdcabe2cbb7685cebc7e2762d61b91f17eca19bfdc2839ab5ba`
   (aborting above 550000 serialized characters); that observation does not
   replace the operator's own confirmation.
2. Install the helper once per host in a trusted location outside every
   candidate checkout (for example `/srv/mainworks/bin/mw-launcher-context`),
   owned by the service user, mode 0755, next to the existing trusted
   scripts.
3. Stop dispatch, or drain the affected items, so no launch runs mid-change.
4. Switch one installation's launcher to build its context through the
   helper, keep the launcher's own
   `require(len(json.dumps(context)) <= 550000)` in place as a second gate,
   and run one builder item and one reviewer item end to end.
5. Compare the launch transcripts: evictions must appear as launcher notices,
   the serialized context on every model call must be at most 550000
   characters, each distinct eviction notice must appear exactly once, and
   verdicts must still come from the existing exit codes, receipts and review
   gates.
6. Roll the remaining installations out the same way, one at a time.

## Rollback

The helper is additive and stateless. To roll back, stop dispatch, point the
installation's launcher back to its previous copy (or re-set the unbound
environment), and restart. No state, ledger row or receipt references the
helper, so a rollback needs no data migration. Keep the previous launcher
copy in place until step 5 of the rollout has passed on that installation.

## Scope

No changes to downstream applications or live installations are part of this
change. Keep all existing path, isolation, review, cost and proof checks.
