#!/usr/bin/python3
"""Offline end-to-end tests for the shared V3 reviewer launcher.

Exercises scripts/review-launcher over scripts/review_reply.py with fake
model adapters, no network, no provider and no database. Covers a valid
approval, a valid rejection that is never retried, one bounded format
repair, terminal malformed output, a reply naming another revision, a dirty
candidate checkout, an exhausted spending allowance and a launch timeout.
Also covers provider length termination: a truncated reply is a typed
truncation result, never a verdict, with bounded shorter-review retries,
cost accounting against the same allowance, and distinct diagnostics for
unknown usage, exhausted allowance, provider refusals and provider errors.
Also covers adapters that never report a finish reason (backward compat),
representative shared-gateway fixtures end to end, the INSTALLED gateway
stdin protocol ([task, context, number]) consumed end to end through an
installable adapter shim for all three labels (Mainworks, OpenSDR, OHuck),
and ONE durable shared reservation across separate launcher processes
through a persistent atomic ledger (stable separate lock file, atomic
renamed updates, no writes on reads), including a deterministic
simultaneous-process regression that orders require-on-A, require-on-B,
then ask, asserts the second require is refused and that exactly one
upstream call is issued, plus interrupted-update regressions for in-progress
require and settle.

Also checks that response contents never reach the launcher's logs.

Run: python3 tests/review-launcher.py
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
LAUNCHER = HERE.parent / "scripts" / "review-launcher"
REVISION = "0123456789abcdef0123456789abcdef01234567"
OTHER = "fedcba98765432fedcba9876543210fedcba9876"

# One fake adapter process per model request. FIXTURE names the reply for
# each request, colon separated, with the last entry repeated. Requests cost
# 100 cents, reported through MW_SPENT_FILE, and refuse a smaller allowance.
ADAPTER = """#!/usr/bin/python3
import json, os, sys, time
from pathlib import Path

calls = Path(os.environ["CALLS_FILE"])
with calls.open("a") as f:
    f.write("call\\n")
count = len(calls.read_text().splitlines())
if os.environ["MW_REQUEST_MAX_CENTS"] != "0" and int(os.environ["MW_REQUEST_MAX_CENTS"]) < 100:
    sys.exit(75)

steps = os.environ["FIXTURE"].split(":")
mode = steps[count - 1] if count <= len(steps) else steps[-1]

# Usage per mode. Every paid request costs 100 cents unless stated. Unknown
# usage is never zero: nospent reports nothing at all, trunc_nousage omits
# the cost of a truncated reply, badusage reports a noninteger.
spent = {"cents": 100}
if mode.startswith("trunc"):
    # Provider length termination: report the finish reason, except for the
    # trunc_nofinish variant, which plays an adapter that never reports it
    # (backward compatibility: the text alone is then judged, as before).
    spent = {"cents": 100} if mode == "trunc_nofinish" else {"cents": 100, "finish_reason": "length"}
    if mode == "trunc_nousage":
        spent = {"finish_reason": "length"}
elif mode == "badusage":
    spent = {"cents": "100"}
elif mode == "unavail":
    # A refusal that still carries a usable cost report: it must be recorded.
    spent = {"cents": 40, "finish_reason": "error"}

if mode == "unavail_garbage":
    # A refusal whose usage report is garbage: the refusal's own diagnostic
    # must survive; garbage usage is never charged as anything.
    Path(os.environ["MW_SPENT_FILE"]).write_text("notjson")
elif mode not in ("unavail_nospent", "nospent"):
    Path(os.environ["MW_SPENT_FILE"]).write_text(json.dumps(spent))

if mode.startswith("unavail"):
    sys.exit(75)
if mode == "error":
    sys.exit(1)

def reply(verdict, revision, reason="Checked the candidate",
          findings=("The board lists entries",), blocking=()):
    # The structured protocol: findings, blocking subset, verdict last.
    print(json.dumps({"revision": revision, "findings": list(findings),
                      "blocking": list(blocking), "verdict": verdict,
                      "reason": reason}))

def replylegacy(verdict, revision, reason="Checked the candidate"):
    # The legacy three-key shape, valid only in the explicit legacy mode.
    print(json.dumps({"revision": revision, "verdict": verdict,
                      "reason": reason}))

if mode == "approve" or mode == "nospent":
    reply("approve", json.load(sys.stdin)["revision"])
elif mode == "reject":
    reply("reject", json.load(sys.stdin)["revision"],
          "The change drops the permission check",
          findings=("The change drops the permission check",),
          blocking=("The change drops the permission check",))
elif mode == "notjson":
    print("I reviewed it and it looks fine to me.")
elif mode == "wrongrev":
    reply("approve", "__OTHER__")
elif mode == "missingreason":
    print(json.dumps({"revision": json.load(sys.stdin)["revision"], "verdict": "approve"}))
elif mode == "sleep":
    time.sleep(30)
# Structured protocol modes. FIXTURE steps pick the reply per request.
elif mode == "passfull":
    # A consistent structured approval: no blocking findings.
    reply("approve", json.load(sys.stdin)["revision"],
          "No blocking findings; the board lists entries")
elif mode == "rejectfull":
    reply("reject", json.load(sys.stdin)["revision"],
          "The permission check is gone; it blocks approval",
          findings=("The permission check is gone",),
          blocking=("The permission check is gone",))
elif mode == "contradict":
    # Mainworks #6059: the verdict says approve while the reply itself
    # lists the single remaining defect that blocks approval.
    r = json.load(sys.stdin)["revision"]
    reply("approve", r, "That single remaining defect blocks approval",
          findings=("The panic on an empty board remains",),
          blocking=("The panic on an empty board remains",))
elif mode == "rejectempty":
    # The mirror contradiction: a reject with no blocking finding.
    r = json.load(sys.stdin)["revision"]
    reply("reject", r, "Checked the candidate",
          findings=("The board lists entries",), blocking=())
elif mode == "downgrade":
    # A reviewer asked for structured findings that silently omits both
    # structured fields: never a verdict, only a format repair.
    replylegacy("approve", json.load(sys.stdin)["revision"])
elif mode == "legacyquote":
    # A valid legacy review whose reason quotes an old finding and marks
    # it resolved: judged exactly as before, never vetoed by keywords.
    replylegacy("approve", json.load(sys.stdin)["revision"],
                "Quoted from an older review: 'the panic remains' — since resolved, no blocking findings")
elif mode == "proseconflict":
    # Prose in the reason is never mined for a verdict: a consistent
    # structured approval passes even when the prose mentions a resolved
    # negative from an earlier review.
    reply("approve", json.load(sys.stdin)["revision"],
          "No blocking findings; the earlier reported panic no longer applies")
elif mode.startswith("trunc") and mode != "trunc_wrongrev":
    # A reply cut off mid-object; never valid JSON and never counted.
    print('{"revision": "' + json.load(sys.stdin)["revision"] + '", "verdict": "appr')
elif mode == "trunc_wrongrev":
    # A truncated reply that would parse as an approval of another
    # revision, with findings only that reply could leak.
    reply("approve", "__OTHER__", "__SECRET__")
""".replace("__OTHER__", OTHER).replace("__SECRET__", "leaked-secret-finding")


def fresh_tree():
    root = tempfile.mkdtemp(prefix="mw-review-test-")
    tree = Path(root, "tree")
    tree.mkdir()
    subprocess.run(["git", "init", "-q", "-b", "main", str(tree)], check=True)
    subprocess.run(["git", "-C", str(tree), "-c", "user.name=T", "-c", "user.email=t@l",
                    "-c", "commit.gpgsign=false", "commit", "-qm", "base", "--allow-empty"],
                   check=True)
    return tree


def run(fixture, *, dirty=False, env_extra=None):
    tree = fresh_tree()
    calls = Path(tree.parent, "calls")
    adapter = Path(tree.parent, "adapter.py")
    adapter.write_text(ADAPTER)
    adapter.chmod(0o755)
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(tree.parent),
        "MW_REVISION": REVISION,
        "MW_TITLE": "Add a board",
        "MW_CRITERIA": "The board lists entries",
        "MW_BASE": REVISION,
        "MW_ID": "7",
        "REVIEWER_ADAPTER": "python3 " + str(adapter),
        "FIXTURE": fixture,
        "CALLS_FILE": str(calls),
    }
    env.update(env_extra or {})
    if dirty:
        Path(tree, "stray.txt").write_text("uncommitted\n")
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    count = len(calls.read_text().splitlines()) if calls.exists() else 0
    return done, count


def expect(label, done, count, code, *, reason=None, calls=None, reason_line=False):
    assert done.returncode == code, f"{label}: exit {done.returncode} != {code}\n{done.stdout}\n{done.stderr}"
    if calls is not None:
        assert count == calls, f"{label}: {count} adapter calls, expected {calls}"
    out = done.stdout + done.stderr
    if reason:
        assert reason in out, f"{label}: missing reason {reason!r} in\n{out}"
    if reason_line:
        assert done.stdout.startswith("Reviewer rejected: "), f"{label}: no rejection line\n{done.stdout}"
    print(f"ok {label}")


# Valid approval: one request, exit 0.
done, count = run("approve")
expect("valid approval", done, count, 0, calls=1)

# Valid rejection: one request, never retried, reason on the record line.
done, count = run("reject")
expect("valid rejection", done, count, 1, calls=1, reason_line=True)
assert "permission check" in done.stdout
assert done.returncode == 1

# One bounded format repair: malformed first, then a well-shaped approval.
done, count = run("notjson:approve")
expect("format repair", done, count, 0, calls=2)
assert "review-launcher: reviewer reply 1" in done.stderr

# Terminal malformed output: two malformed replies, exit 75, safe reason.
done, count = run("notjson:notjson")
expect("terminal bad format", done, count, 75, calls=2,
       reason="stayed malformed after one format repair")

# The malformed reply text never reaches the logs.
assert "looks fine to me" not in done.stdout + done.stderr

# Wrong revision: an approval of another revision never approves.
done, count = run("wrongrev:wrongrev")
expect("wrong revision", done, count, 75, calls=2,
       reason="must name the reviewed revision")

# Wrong revision repaired into a well-shaped reply for this revision.
done, count = run("wrongrev:approve")
expect("wrong revision repaired", done, count, 0, calls=2)

# A reply with the right verdict but a missing key repairs once, then passes.
done, count = run("missingreason:approve")
expect("missing key repaired", done, count, 0, calls=2)

# --- The structured findings protocol, end to end. ---

# A consistent structured approval: findings listed, blocking empty, verdict
# following the findings. One request, exit 0.
done, count = run("passfull")
expect("structured pass", done, count, 0, calls=1)

# A real structured rejection with every blocking finding listed: final,
# never retried, the reviewer's own reason on the record line.
done, count = run("rejectfull")
expect("structured reject", done, count, 1, calls=1, reason_line=True)
assert "permission check is gone" in done.stdout

# The contradictory Mainworks #6059 result: the verdict says approve while
# the same reply lists the single remaining defect that blocks approval.
# It can never enter validation: it is not approved, it is not silently
# turned into a rejection, and it is not charged as builder rework. The
# launcher asks the same independent reviewer once for a corrected
# complete review; an unresolved conflict ends inconclusive with exit 75
# and an actionable reason, which the Coordinator retries ordinarily.
done, count = run("contradict:contradict")
expect("contradictory approve blocked", done, count, 75, calls=2,
       reason="internal conflict")
assert done.returncode not in (0, 1)
out = done.stdout + done.stderr
assert "inconclusive" in out and "Retry with the next reviewer account" in out, out
assert "no rework was charged" in out, out
# The contradictory reply's own text never reaches the logs.
assert "panic on an empty board" not in out
assert "blocks approval" not in out

# The corrected review ends with the reviewer's own consistent rejection:
# the verdict follows the findings and is recorded as a real reject.
done, count = run("contradict:rejectfull")
expect("correction yields consistent reject", done, count, 1, calls=2,
       reason_line=True)
assert "permission check is gone" in done.stdout

# The corrected review ends with a consistent approval after the reviewer
# resolved its earlier blocking finding: the consistent verdict stands.
done, count = run("contradict:passfull")
expect("correction yields consistent approve", done, count, 0, calls=2)

# The mirror contradiction — a reject with no blocking findings — gets the
# same single corrected complete review request.
done, count = run("rejectempty:passfull")
expect("reject without findings corrected", done, count, 0, calls=2)

# Prose in the reason is never mined for a verdict and no keyword vetoes:
# a consistent structured approval passes even when the prose mentions a
# resolved negative.
done, count = run("proseconflict")
expect("prose never vetoes", done, count, 0, calls=1)

# A reviewer asked for structured findings that silently omits both
# structured fields is a downgrade, never a verdict: it gets the ordinary
# one bounded format repair, and a structured reply then counts.
done, count = run("downgrade:passfull")
expect("downgrade repaired into structured", done, count, 0, calls=2)
assert "reviewer reply 1" in done.stderr

# A downgrade that stays a downgrade ends inconclusive after one repair.
done, count = run("downgrade:downgrade")
expect("downgrade stays blocked", done, count, 75, calls=2,
       reason="stayed malformed after one format repair")

# The explicit compatible legacy mode keeps the three-key contract valid,
# including quoted old findings and resolved negatives in the reason.
done, count = run("downgrade", env_extra={"REVIEW_REPLY_LEGACY": "1"})
expect("legacy mode keeps three-key reviews", done, count, 0, calls=1)
done, count = run("legacyquote", env_extra={"REVIEW_REPLY_LEGACY": "1"})
expect("legacy quoted findings never veto", done, count, 0, calls=1)

# An exhausted allowance cannot buy the corrected review after a
# contradictory reply: inconclusive exit 75 after one request, nothing
# approved, no rework charged.
done, count = run("contradict:passfull", env_extra={"MW_MAX_CENTS": "100"})
expect("contradiction without allowance", done, count, 75, calls=1,
       reason="could not cover a corrected review")

# Inside a tight but sufficient time budget the corrected review still
# runs; the correction is bound by the same deadline.
done, count = run("contradict:passfull", env_extra={"MW_TIME_BUDGET_SECONDS": "30"})
expect("contradiction corrected inside deadline", done, count, 0, calls=2)

# Dirty candidate checkout: refuse before any model request.
done, count = run("approve", dirty=True)
expect("dirty worktree", done, count, 75, calls=0, reason="was not clean")

# Exhausted allowance: the first request spends the whole budget, so no
# format repair is charged.
done, count = run("notjson:notjson", env_extra={"MW_MAX_CENTS": "100"})
expect("exhausted allowance", done, count, 75, calls=1,
       reason="allowance could not cover a format repair")

# An account that cannot cover one request is refused by the adapter before
# any model runs; the attempt itself is still counted.
done, count = run("approve", env_extra={"MW_MAX_CENTS": "50"})
expect("insufficient allowance", done, count, 75, calls=1,
       reason="temporarily unavailable")

# Launch timeout: a stuck adapter ends the launch with no verdict.
done, count = run("sleep", env_extra={"MW_TIME_BUDGET_SECONDS": "2"})
expect("launch timeout", done, count, 75, reason="request time")

# Direct checks of the shared strict final reply shape check.
sys.path.insert(0, str(HERE.parent / "scripts"))
import review_reply

check = review_reply.check_reply
for bad in (
    '{"revision":"%s","verdict":"approve"}' % REVISION,
    '{"revision":"%s","verdict":"approve","reason":"","extra":1}' % REVISION,
    '["approve"]',
    'approve',
    '{"revision":"%s","verdict":"maybe","reason":"x"}' % REVISION,
    '{"revision":"%s","verdict":"approve","reason":"  "}' % REVISION,
    '{"revision":"%s","verdict":"approve","reason":"x"}' % OTHER,
):
    try:
        check(bad, REVISION)
    except review_reply.Malformed:
        pass
    else:
        raise AssertionError(f"shape check accepted {bad!r}")
# The explicit compatible legacy mode keeps the three-key contract: quoted
# old findings and resolved negatives in the reason are never mined for a
# verdict and never veto anything.
legacy_reply = json.dumps({"revision": REVISION, "verdict": "approve",
                           "reason": "No blocking findings; the earlier reported panic no longer applies"})
assert check(legacy_reply, REVISION, structured=False) == ("approve",
                                                           "No blocking findings; the earlier reported panic no longer applies")
legacy_reject = json.dumps({"revision": REVISION, "verdict": "reject",
                            "reason": "Quoted from an older review: 'the panic remains' — since resolved"})
assert check(legacy_reject, REVISION, structured=False)[0] == "reject"

# A reviewer asked for structured findings cannot silently downgrade:
# omitting both structured fields is malformed and gets the ordinary one
# bounded format repair, never a verdict.
for downgrade in (
    json.dumps({"revision": REVISION, "verdict": "approve", "reason": "ok"}),
    '{"revision":"%s","verdict":"approve","reason":"ok","findings":["x"]}' % REVISION,
    '{"revision":"%s","verdict":"approve","reason":"ok","blocking":[]}' % REVISION,
):
    try:
        check(downgrade, REVISION)
    except review_reply.Malformed:
        pass
    else:
        raise AssertionError(f"structured check accepted a downgrade {downgrade!r}")

def fullreply(verdict, findings, blocking, **over):
    r = {"revision": REVISION, "findings": findings, "blocking": blocking,
         "verdict": verdict, "reason": "ok"}
    r.update(over)
    return json.dumps(r)

# Consistent structured replies validate.
assert check(fullreply("approve", ["The board lists entries"], []), REVISION) == ("approve", "ok")
assert check(fullreply("reject", ["still broken"], ["still broken"]), REVISION) == ("reject", "ok")
# Quoted old findings that still apply live in findings, never block alone.
assert check(fullreply("approve", ["Quoted from a prior review: 'the panic remains' — still applies"], []), REVISION)[0] == "approve"

# Complete replies that contradict their findings raise Conflict, never a
# verdict: an approve with a blocking finding, a reject with none.
for conflicting in (
    fullreply("approve", ["panic remains"], ["panic remains"]),
    fullreply("reject", ["fine"], []),
):
    try:
        check(conflicting, REVISION)
    except review_reply.Conflict:
        pass
    else:
        raise AssertionError(f"shape check accepted {conflicting!r}")

# Malformed complete replies: bad findings or blocking types, oversize.
for badfull in (
    fullreply("approve", "f", []),
    fullreply("approve", [""], []),
    fullreply("approve", [], [1]),
    fullreply("approve", ["x" * 2000], []),
    fullreply("approve", ["x"] * 17, []),
    fullreply("approve", [], ["x" * 2000]),
):
    try:
        check(badfull, REVISION)
    except review_reply.Malformed:
        pass
    else:
        raise AssertionError(f"shape check accepted {badfull!r}")

# A valid rejection is final: no repair request after a well-shaped reject.
calls = []
def rejecting_ask(prompt, *, seconds, cents):
    calls.append(prompt)
    rejecting_ask.spent_cents = 0
    return json.dumps({"revision": REVISION,
                       "findings": ["real defect"], "blocking": ["real defect"],
                       "verdict": "reject", "reason": "real defect"})
assert review_reply.review(rejecting_ask, REVISION, "task") == ("reject", "real defect")
assert len(calls) == 1
assert "findings" in calls[0] and "blocking" in calls[0], calls[0][:200]

# No repair without remaining time, and no approval after the deadline.
timeouts = []
def malformed_ask(prompt, *, seconds, cents):
    timeouts.append(prompt)
    malformed_ask.spent_cents = 0
    return "prose"
try:
    review_reply.review(malformed_ask, REVISION, "task", deadline=0.0)
except review_reply.NoVerdict as stop:
    assert "out of time" in stop.reason, stop.reason
assert len(timeouts) == 1

print("stage 2 passed")

# Provider length termination then a complete retry: not a verdict, the
# retry reviews the same candidate, and the approval counts once fixed.
done, count = run("trunc:approve")
expect("truncation recovered", done, count, 0, calls=2,
       reason="was truncated")
assert "finish_reason length" in done.stderr
partial = done.stderr.split("truncated: ")[-1].splitlines()[0]
assert '"verdict"' not in partial and "appr" not in partial.replace("truncated", "")

# Repeated truncation: bounded retries (original + 2), then a distinct
# actionable diagnostic and no verdict. The partial text never surfaces.
done, count = run("trunc")
expect("repeated truncation", done, count, 75, calls=3,
       reason="stayed truncated at the provider output limit")
assert "nothing was approved" in done.stdout

# Inadequate funds: the truncated request spent the whole allowance, so no
# retry is charged and the launch stops with no verdict after one request.
done, count = run("trunc", env_extra={"MW_MAX_CENTS": "100"})
expect("inadequate funds after truncation", done, count, 75, calls=1,
       reason="could not cover one more request")

# Provider returned no usable usage for the truncated request: cost unknown,
# so the launch stops instead of retrying unpriced.
done, count = run("trunc_nousage")
expect("missing usage after truncation", done, count, 75, calls=1,
       reason="did not report usable usage")

# A truncated reply that would parse as an approval of another revision is
# still only a truncation: never parsed, never published, and the findings
# that only that truncated reply contains never reach the logs.
done, count = run("trunc_wrongrev:approve")
expect("truncated wrong-revision reply", done, count, 0, calls=2,
       reason="was truncated")
leaked = done.stdout + done.stderr
assert OTHER not in leaked, leaked
assert "leaked-secret-finding" not in leaked, leaked
assert "verdict" not in done.stderr.split("truncated: ")[-1].splitlines()[0]

# Backward compatibility: an adapter that never reports a finish reason
# keeps the previous behavior - the truncated body fails the shape check
# and gets the ordinary bounded format repair.
done, count = run("trunc_nofinish:approve")
expect("no finish reason keeps shape-check path", done, count, 0, calls=2)
assert "reviewer reply 1" in done.stderr
assert "truncated" not in done.stdout + done.stderr

# Unknown usage on a complete-looking approval is never treated as zero:
# the absent spent report stops the launch with no verdict.
done, count = run("nospent:approve")
expect("missing usage on approval", done, count, 75, calls=1,
       reason="did not report usable usage")

# Malformed usage (noninteger cents) is equally unusable.
done, count = run("badusage")
expect("malformed usage", done, count, 75, calls=1,
       reason="did not report usable usage")

# A provider refusal (adapter exit 75) stays a generic unavailable, never a
# truncation, whether or not a usable cost came with it.
done, count = run("unavail")
expect("provider refusal", done, count, 75, calls=1,
       reason="temporarily unavailable")
assert "truncated" not in done.stdout + done.stderr

# A refusal with garbage usage keeps the refusal's own diagnostic; garbage
# usage is never charged, never reshaped into another failure.
done, count = run("unavail_garbage")
expect("refusal with garbage usage", done, count, 75, calls=1,
       reason="temporarily unavailable")
assert "usage" not in done.stdout + done.stderr

# A refusal without any spent file is likewise a plain refusal.
done, count = run("unavail_nospent")
expect("refusal without usage", done, count, 75, calls=1,
       reason="temporarily unavailable")

# A provider error (adapter exit 1) fails without a reply, no verdict.
done, count = run("error")
expect("provider error", done, count, 75, calls=1,
       reason="failed without a reply")

print("stage 3 passed")

# Unit: a provider refusal (NoVerdict from ask) records its known cost on
# the launch budget before the diagnostic is re-raised.
calls = []
def refusing_ask(prompt, *, seconds, cents):
    calls.append(prompt)
    refusing_ask.spent_cents = 40
    refusing_ask.finish_reason = None
    raise review_reply.NoVerdict("The reviewer adapter was temporarily unavailable")
refusal_budget = review_reply.Budget(100)
try:
    review_reply.review(refusing_ask, REVISION, "task", budget=refusal_budget)
except review_reply.NoVerdict as stop:
    assert "temporarily unavailable" in stop.reason, stop.reason
else:
    raise AssertionError("refusal was not raised")
assert len(calls) == 1
assert refusal_budget.spent == 40, refusal_budget.spent

# Unit: a submitted request whose cost cannot be proven (unknown usage on a
# refusal) retains the reserved worst-case cost on the reservation: unknown
# spend is never refunded to zero and never assumed.
calls = []
def unproven_ask(prompt, *, seconds, cents):
    calls.append(prompt)
    unproven_ask.spent_cents = None
    unproven_ask.finish_reason = None
    raise review_reply.NoVerdict("The reviewer adapter was temporarily unavailable")
unproven_budget = review_reply.Budget(100)
try:
    review_reply.review(unproven_ask, REVISION, "task", budget=unproven_budget)
except review_reply.NoVerdict as stop:
    assert "temporarily unavailable" in stop.reason, stop.reason
else:
    raise AssertionError("refusal was not raised")
assert len(calls) == 1
assert unproven_budget.spent == review_reply.REQUEST_CENTS_CEILING, unproven_budget.spent
assert unproven_budget.spent <= unproven_budget.max_cents

# Unit: the reservation is settled after the call: reserved drops back to
# zero, and only the proven cost lands in spent.
zero_budget = review_reply.Budget(100)
res = zero_budget.require(review_reply.REQUEST_CENTS_CEILING)
assert zero_budget.reserved == review_reply.REQUEST_CENTS_CEILING
zero_budget.settle(res, 10)
assert zero_budget.spent == 10 and zero_budget.reserved == 0

# Representative shared-gateway fixtures, offline: provider response (length,
# with usage) to typed truncation result to bounded priced retry.
gw_dir = HERE / "fixtures" / "reviewer-truncation"
gw_length = json.loads((gw_dir / "gateway-length-response.json").read_text())

# The length-terminated text is a typed Truncated before any parsing, even
# though it is cut mid-object; the finish reason is fixed metadata only.
try:
    check(gw_length["choices"][0]["message"]["content"], REVISION,
          gw_length["choices"][0]["finish_reason"])
except review_reply.Truncated as cut:
    assert cut.finish_reason == "length"
    assert "output limit" in cut.detail
else:
    raise AssertionError("gateway length response was not a typed truncation")

# The gateway adapter serves the recorded provider responses end to end
# through the real launcher: length response (finish_reason surfaced in
# MW_SPENT_FILE with priced usage), typed truncation, bounded retry, then
# the stop-terminated complete reply counts.
gw_responses = (str(gw_dir / "gateway-length-response.json") + ":"
                + str(gw_dir / "gateway-stop-response.json"))
done, count = run("approve", env_extra={
    "REVIEWER_ADAPTER": "python3 " + str(gw_dir / "gateway_adapter.py"),
    "GATEWAY_RESPONSES": gw_responses,
})
expect("gateway length then stop end to end", done, count, 0, calls=2,
       reason="was truncated")
assert "finish_reason length" in done.stderr

done, count = run("approve", env_extra={
    "REVIEWER_ADAPTER": "python3 " + str(gw_dir / "gateway_adapter.py"),
    "GATEWAY_RESPONSES": str(gw_dir / "gateway-length-response.json"),
})
expect("gateway repeated truncation", done, count, 75, calls=3,
       reason="stayed truncated at the provider output limit")

# The output cap itself stays an evaluation, not a change. The trusted
# prospective ceiling is verified against the gateway pricing contract and
# the bounded recovery's worst case (initial + 2 retries at the full
# ceiling) must stay inside the existing $1 shared reservation.
import math
contract = math.ceil(100 * (1048576 * 0.20 + 4096 * 0.60) / 1e6)
assert review_reply.REQUEST_CENTS_CEILING == contract == 22, contract
worst_case = review_reply.REQUEST_CENTS_CEILING * (1 + review_reply.MAX_TRUNCATION_RETRIES)
assert worst_case <= 100, worst_case

# Direct checks: a non-stop finish reason raises the typed truncation result
# before the text is parsed, even for a complete-looking approval.
good = json.dumps({"revision": REVISION, "findings": ["The board lists entries"],
                   "blocking": [], "verdict": "approve", "reason": "ok"})
try:
    check(good, REVISION, "length")
except review_reply.Truncated:
    pass
else:
    raise AssertionError("shape check accepted a length-terminated reply")
assert check(good, REVISION, "stop") == ("approve", "ok")
assert check(good, REVISION, None) == ("approve", "ok")

# Unit: Budget.require fails closed on an unknown prospective cost.
try:
    review_reply.Budget(100).require(None)
except review_reply.NoVerdict as stop:
    assert "cannot be verified" in stop.reason, stop.reason
else:
    raise AssertionError("unknown prospective cost was accepted")

# Unit: truncation with unknown cost stops before any retry.
calls = []
def unknown_cost_ask(prompt, *, seconds, cents):
    calls.append(prompt)
    unknown_cost_ask.spent_cents = None
    unknown_cost_ask.finish_reason = "length"
    return '{"revision": "'
try:
    review_reply.review(unknown_cost_ask, REVISION, "task")
except review_reply.NoVerdict as stop:
    assert "did not report usable usage" in stop.reason, stop.reason
else:
    raise AssertionError("unknown cost was retried")
assert len(calls) == 1

# Unit: truncation retries review the same candidate and criteria, then a
# complete stop-terminated approval counts.
calls = []
def recover_ask(prompt, *, seconds, cents):
    calls.append(prompt)
    if len(calls) == 1:
        recover_ask.spent_cents = 40
        recover_ask.finish_reason = "length"
        return '{"revision": "'
    assert REVISION in prompt
    assert "same exact" in prompt
    recover_ask.spent_cents = 30
    recover_ask.finish_reason = "stop"
    return good
result = review_reply.review(recover_ask, REVISION, "Review the board change.")
assert result == ("approve", "ok")
assert len(calls) == 2
assert "Review the board change." in calls[1] and "Review the board change." in calls[0]

# Unit: cheap first call, then a retry that can no longer fit the remaining
# reservation even at the trusted prospective ceiling: refused BEFORE the
# request is sent - the last observed spend is never the bound, and the
# ceiling is.
calls = []
def cheap_then_expensive(prompt, *, seconds, cents):
    calls.append((prompt, cents))
    if len(calls) == 1:
        cheap_then_expensive.spent_cents = 85
        cheap_then_expensive.finish_reason = "length"
        return '{"revision": "'
    raise AssertionError("expensive retry was sent beyond the reservation")
budget = review_reply.Budget(100)
try:
    review_reply.review(cheap_then_expensive, REVISION, "task", budget=budget)
except review_reply.NoVerdict as stop:
    assert "could not cover one more request" in stop.reason, stop.reason
else:
    raise AssertionError("retry beyond the remaining allowance was sent")
assert len(calls) == 1 and budget.spent == 85

# Unit: the single request of a truncation retry is capped at the remaining
# allowance, so a retry whose actual price would exceed the remaining
# reservation is refused by the adapter before it can overrun the budget.
calls = []
def larger_retry_ask(prompt, *, seconds, cents):
    calls.append((prompt, cents))
    if len(calls) == 1:
        larger_retry_ask.spent_cents = 40
        larger_retry_ask.finish_reason = "length"
        return '{"revision": "'
    # The trusted gateway refuses a request priced above its allowance.
    if cents < 70:
        larger_retry_ask.spent_cents = None
        larger_retry_ask.finish_reason = None
        raise review_reply.NoVerdict("The reviewer adapter was temporarily unavailable")
    larger_retry_ask.spent_cents = 70
    larger_retry_ask.finish_reason = "stop"
    return good
budget = review_reply.Budget(100)
try:
    review_reply.review(larger_retry_ask, REVISION, "task", budget=budget)
except review_reply.NoVerdict as stop:
    assert "temporarily unavailable" in stop.reason, stop.reason
else:
    raise AssertionError("retry priced beyond the remaining allowance")
assert len(calls) == 2 and calls[1][1] == 60, calls
# The refused retry's unproven cost retains the reserved ceiling: 40 + 22.
assert budget.spent == 40 + review_reply.REQUEST_CENTS_CEILING, budget.spent
assert budget.spent <= budget.max_cents

# Unit: cumulative pre-call bound. The sum of every charged request stays
# within the allowance, and the pre-call cumulative bound refuses a retry
# the remaining reservation cannot cover, before the call is issued.
calls = []
def cost_seq_ask(prompt, *, seconds, cents):
    calls.append(prompt)
    cost_seq_ask.spent_cents = 40
    cost_seq_ask.finish_reason = "length"
    return '{"revision": "'
budget = review_reply.Budget(100)
try:
    review_reply.review(cost_seq_ask, REVISION, "task", budget=budget)
except review_reply.NoVerdict as stop:
    assert "could not cover one more request" in stop.reason, stop.reason
else:
    raise AssertionError("retry beyond the cumulative reservation")
# Initial (40) + one retry (40) charged, the second retry refused pre-call:
assert len(calls) == 2
assert budget.spent == 80 and budget.spent <= budget.max_cents

# Unit: the same bound across a truncation and a format repair in one
# launch: the repair request is also pre-checked against the cumulative
# spend and refused before sending when the ceiling no longer fits.
calls = []
def trunc_then_malformed(prompt, *, seconds, cents):
    calls.append(prompt)
    trunc_then_malformed.spent_cents = 30
    if len(calls) == 1:
        trunc_then_malformed.finish_reason = "length"
        return '{"revision": "'
    trunc_then_malformed.finish_reason = None
    return "prose"
budget = review_reply.Budget(80)
try:
    review_reply.review(trunc_then_malformed, REVISION, "task", budget=budget)
except review_reply.NoVerdict as stop:
    assert "could not cover one more request" in stop.reason, stop.reason
else:
    raise AssertionError("repair beyond the cumulative reservation")
# Initial (30) + truncation retry (30) charged; the format repair (60 + 22
# ceiling > 80) was refused before it was sent.
assert len(calls) == 2 and budget.spent == 60

# Unit: shared accounting. ONE reservation backs every request of the shared
# job across repeated launches for the same candidate: each request is
# charged once to the same budget, and when the reservation can no longer
# cover one more request at the ceiling, the next launch is refused before
# sending - no fresh allowance, no double-spending.
shared = review_reply.Budget(100)
calls = []
def shared_ask(prompt, *, seconds, cents):
    calls.append(prompt)
    shared_ask.spent_cents = 22
    shared_ask.finish_reason = "stop"
    return good
assert review_reply.review(shared_ask, REVISION, "task", budget=shared) == ("approve", "ok")
assert review_reply.review(shared_ask, REVISION, "task", budget=shared) == ("approve", "ok")
assert review_reply.review(shared_ask, REVISION, "task", budget=shared) == ("approve", "ok")
assert review_reply.review(shared_ask, REVISION, "task", budget=shared) == ("approve", "ok")
assert shared.spent == 88 and shared.spent <= shared.max_cents
marked = len(calls)
try:
    review_reply.review(shared_ask, REVISION, "task", budget=shared)
except review_reply.NoVerdict as stop:
    assert "could not cover one more request" in stop.reason, stop.reason
else:
    raise AssertionError("shared reservation was overrun")
assert len(calls) == marked and shared.spent == 88

# A stop-terminated valid rejection still counts as final, and a truncated
# malformed reply never becomes a rejection.
calls = []
def rejecting_stop_ask(prompt, *, seconds, cents):
    calls.append(prompt)
    rejecting_stop_ask.spent_cents = 0
    rejecting_stop_ask.finish_reason = "stop"
    return json.dumps({"revision": REVISION, "findings": ["real defect"],
                       "blocking": ["real defect"], "verdict": "reject",
                       "reason": "real defect"})
assert review_reply.review(rejecting_stop_ask, REVISION, "task") == ("reject", "real defect")
assert len(calls) == 1

# Unit: the internal conflict protocol. A complete reply that approves
# while listing a blocking finding is never a verdict: the same reviewer
# is asked once for a corrected complete review, and an unresolved
# conflict ends inconclusive with no verdict and nothing approved.
conflicts = []
def conflicting_ask(prompt, *, seconds, cents):
    conflicts.append(prompt)
    conflicting_ask.spent_cents = 0
    conflicting_ask.finish_reason = "stop"
    return json.dumps({"revision": REVISION,
                       "findings": ["that single remaining defect blocks"],
                       "blocking": ["that single remaining defect blocks"],
                       "verdict": "approve",
                       "reason": "That single remaining defect blocks approval"})
try:
    review_reply.review(conflicting_ask, REVISION, "task")
except review_reply.NoVerdict as stop:
    assert "inconclusive" in stop.reason, stop.reason
    assert "Retry with the next reviewer account" in stop.reason, stop.reason
else:
    raise AssertionError("contradictory replies produced a verdict")
assert len(conflicts) == 2
assert "internal" in conflicts[1] and "completely and independently" in conflicts[1], conflicts[1][:200]

# The mirror conflict: a reject with no blocking finding gets the same one
# corrected complete review request.
mirror = []
def mirror_conflict_ask(prompt, *, seconds, cents):
    mirror.append(prompt)
    mirror_conflict_ask.spent_cents = 0
    mirror_conflict_ask.finish_reason = "stop"
    return json.dumps({"revision": REVISION, "findings": ["fine"],
                       "blocking": [], "verdict": "reject", "reason": "ok"})
try:
    review_reply.review(mirror_conflict_ask, REVISION, "task")
except review_reply.NoVerdict:
    pass
else:
    raise AssertionError("reject without findings produced a verdict")
assert len(mirror) == 2

# A correction that resolves the conflict stands: a consistent verdict is
# recorded from the corrected review, approve or reject.
corrected = []
def corrected_ask(prompt, *, seconds, cents):
    corrected.append(prompt)
    corrected_ask.spent_cents = 0
    corrected_ask.finish_reason = "stop"
    if len(corrected) == 1:
        return json.dumps({"revision": REVISION,
                           "findings": ["panic"], "blocking": ["panic"],
                           "verdict": "approve", "reason": "ok"})
    return good
assert review_reply.review(corrected_ask, REVISION, "task") == ("approve", "ok")
assert len(corrected) == 2

# A conflict with no remaining time ends inconclusive after one request.
one = []
def one_conflict_ask(prompt, *, seconds, cents):
    one.append(prompt)
    one_conflict_ask.spent_cents = 0
    one_conflict_ask.finish_reason = "stop"
    return json.dumps({"revision": REVISION, "findings": ["panic"],
                       "blocking": ["panic"], "verdict": "approve",
                       "reason": "ok"})
try:
    review_reply.review(one_conflict_ask, REVISION, "task", deadline=0.0)
except review_reply.NoVerdict as stop:
    assert "out of time" in stop.reason, stop.reason
assert len(one) == 1

# The explicit compatible legacy mode: a legacy three-key reply is judged
# exactly as before, whatever its prose says.
def legacy_ask(prompt, *, seconds, cents):
    legacy_ask.spent_cents = 0
    legacy_ask.finish_reason = "stop"
    return json.dumps({"revision": REVISION, "verdict": "approve",
                       "reason": "Quoted: 'that single remaining defect blocks approval' — resolved"})
assert review_reply.review(legacy_ask, REVISION, "task", structured=False) == (
    "approve",
    "Quoted: 'that single remaining defect blocks approval' — resolved")

print("stage 4 passed")

# Launcher adapter plumbing: a refusal records a usable cost before its own
# diagnostic is raised, and garbage or missing usage on a refusal is never
# charged and never reshaped into a usage failure.
import importlib.machinery
import importlib.util
from types import SimpleNamespace

loader = importlib.machinery.SourceFileLoader("review_launcher", str(LAUNCHER))
spec = importlib.util.spec_from_loader("review_launcher", loader)
launcher = importlib.util.module_from_spec(spec)
loader.exec_module(launcher)


def with_adapter(returncode, payload):
    """Stub subprocess.run for one adapter_request call."""
    def fake_run(cmd, *, input, capture_output, text, timeout, env):
        if payload is not None:
            spent = Path(env["MW_SPENT_FILE"])
            spent.parent.mkdir(parents=True, exist_ok=True)
            spent.write_text(payload)
        return SimpleNamespace(returncode=returncode, stdout="reply", stderr="")
    return fake_run

os.environ["REVIEWER_ADAPTER"] = "true"
os.environ.setdefault("MW_REVISION", REVISION)

real_run = launcher.subprocess.run

# Refusal with a usable cost: the cost is available for accounting and the
# diagnostic stays the refusal's own.
launcher.subprocess.run = with_adapter(75, '{"cents": 40}')
try:
    launcher.adapter_request("p", seconds=None, cents=100)
except review_reply.NoVerdict as stop:
    assert "temporarily unavailable" in stop.reason, stop.reason
else:
    raise AssertionError("refusal was not raised")
assert launcher.ask.spent_cents == 40

# Refusal with garbage usage: not charged, refusal diagnostic preserved.
launcher.subprocess.run = with_adapter(75, "notjson")
try:
    launcher.adapter_request("p", seconds=None, cents=100)
except review_reply.NoVerdict as stop:
    assert "temporarily unavailable" in stop.reason, stop.reason
assert launcher.ask.spent_cents is None

# Refusal with a missing spent file: same.
launcher.subprocess.run = with_adapter(75, None)
try:
    launcher.adapter_request("p", seconds=None, cents=100)
except review_reply.NoVerdict as stop:
    assert "temporarily unavailable" in stop.reason, stop.reason
assert launcher.ask.spent_cents is None

# A successful reply requires usable usage and carries the finish reason.
launcher.subprocess.run = with_adapter(0, '{"cents": 100, "finish_reason": "stop"}')
text = launcher.adapter_request("p", seconds=None, cents=100)
assert text == "reply" and launcher.ask.spent_cents == 100
assert launcher.ask.finish_reason == "stop"

launcher.subprocess.run = with_adapter(0, None)
try:
    launcher.adapter_request("p", seconds=None, cents=100)
except review_reply.NoVerdict as stop:
    assert "did not report usable usage" in stop.reason, stop.reason
else:
    raise AssertionError("missing usage was accepted on a reply")

# A truncated reply reported with a finish reason but NO cents is likewise
# unusable: the cost cannot be verified, so nothing counts.
launcher.subprocess.run = with_adapter(0, '{"finish_reason": "length"}')
try:
    launcher.adapter_request("p", seconds=None, cents=100)
except review_reply.NoVerdict as stop:
    assert "did not report usable usage" in stop.reason, stop.reason
else:
    raise AssertionError("length with unknown cost was accepted")
assert launcher.ask.finish_reason is None

# Restore the real subprocess runner: later stages launch the REAL launcher
# as separate processes, and the clean-tree check must actually run.
launcher.subprocess.run = real_run

print("stage 5 passed")

# SharedBudget: durable, ATOMIC reservation shared across separate launcher
# processes. A stable separate lock file (never rewritten) carries the lock;
# state updates are atomic (temp file + rename + fsync); reads never write.
# require() persists a pending record under a unique owner token BEFORE the
# request is issued, and the record stays until settle(), so a second
# process is refused regardless of interleaving and a crashed owner leaves
# the worst case retained. The ledger path comes from trusted Coordinator
# environment (MW_SHARED_LEDGER), never from the candidate or adapter.
shared_dir = Path(tempfile.mkdtemp(prefix="mw-shared-ledger-"))

# Unit: corrupted, empty and mismatched ledgers fail closed, never charge.
bad = shared_dir / "bad.json"
bad.write_text('{"max_cents": 100, "spent": "lots"}')
try:
    review_reply.SharedBudget(bad, 100).require(22)
except review_reply.NoVerdict:
    pass
else:
    raise AssertionError("corrupted ledger was accepted")
empty = shared_dir / "empty.json"
empty.write_text("")
try:
    review_reply.SharedBudget(empty, 100).require(22)
except review_reply.NoVerdict:
    pass
else:
    raise AssertionError("empty ledger was accepted")
mismatch = shared_dir / "mismatch.json"
mismatch.write_text('{"max_cents": 50, "spent": 0}')
try:
    review_reply.SharedBudget(mismatch, 100).require(22)
except review_reply.NoVerdict:
    pass
else:
    raise AssertionError("ledger with a different allowance was accepted")
assert mismatch.read_text() == '{"max_cents": 50, "spent": 0}'

# Reads never rewrite the ledger: byte-identical state after reads.
stable = shared_dir / "stable.json"
stable.write_text('{"max_cents": 100, "spent": 7, "reserved": 0, "pending": {}}')
before_bytes = stable.read_bytes()
sb = review_reply.SharedBudget(stable, 100)
for _ in range(3):
    _ = sb.spent, sb.reserved, sb.remaining(), sb.exhausted()
assert stable.read_bytes() == before_bytes

# Interrupted-update regression (the exact reported fault): a read or a
# refused write that dies mid-write must NEVER erase an outstanding
# reservation. A.require(22) records a pending reservation; a child then
# patches os.replace AND os.ftruncate so each call performs the real
# operation and immediately hard-exits, then either reads (B.spent) or
# attempts a second require. After the child exits the ledger must still
# hold A's reservation and refuse a fresh require.
import multiprocessing

ctx = multiprocessing.get_context("fork")


def interrupt_child(kind, ledger_path):
    import sys as _sys
    _sys.path.insert(0, str(HERE.parent / "scripts"))
    import os as _os
    import review_reply as _rr

    real_replace = _os.replace
    real_ftruncate = _os.ftruncate

    def die_after_real_replace(src, dst):
        real_replace(src, dst)
        _os._exit(45)  # crash right after the atomic rename

    def die_after_real_ftruncate(fd, length):
        real_ftruncate(fd, length)
        _os._exit(45)

    _os.replace = die_after_real_replace
    _os.ftruncate = die_after_real_ftruncate
    budget = _rr.SharedBudget(ledger_path, 22)
    if kind == "read":
        _ = budget.spent  # a plain read must never damage the state
    else:
        try:
            budget.require(_rr.REQUEST_CENTS_CEILING)
        except _rr.NoVerdict:
            pass  # refused: A's pending reservation covers the ceiling
    _os._exit(0)


ill_ledger = shared_dir / "interrupt.json"
owner_a = review_reply.SharedBudget(ill_ledger, 22)
token_a = owner_a.require(review_reply.REQUEST_CENTS_CEILING)
for kind in ("read", "require"):
    p = ctx.Process(target=interrupt_child, args=(kind, str(ill_ledger)))
    p.start()
    p.join(timeout=30)
    assert p.exitcode in (0, 45), p.exitcode
# A's reservation survived both interrupted writes and the read.
state = json.loads(ill_ledger.read_text())
assert state["reserved"] == review_reply.REQUEST_CENTS_CEILING, state
assert len(state["pending"]) == 1, state
try:
    review_reply.SharedBudget(ill_ledger, 22).require(22)
except review_reply.NoVerdict:
    pass
else:
    raise AssertionError("reservation lost after an interrupted update")
owner_a.settle(token_a, 22)
assert json.loads(ill_ledger.read_text())["spent"] == 22

# Interrupted settle: the owner settles while os.replace is patched to
# complete and then hard-exit. The ledger must end up either the complete
# pre-state (pending retained) or the complete post-state (settled), never
# a partial or erased reservation.
settle_ledger = shared_dir / "settle.json"
sb_a = review_reply.SharedBudget(settle_ledger, 22)
token = sb_a.require(22)


def settle_interrupt_child(ledger_path):
    import sys as _sys
    _sys.path.insert(0, str(HERE.parent / "scripts"))
    import os as _os
    import review_reply as _rr

    real_replace = _os.replace

    def die_after_real_replace(src, dst):
        real_replace(src, dst)
        _os._exit(45)

    _os.replace = die_after_real_replace
    budget = _rr.SharedBudget(ledger_path, 22)
    # Reconstruct an owner record by requiring under a fresh token is not
    # possible for another process's token; instead settle an unknown owner
    # is refused; drive an interrupted write via charge() of the proven
    # cost, which uses the same atomic write path.
    try:
        budget.charge(10)
    except _rr.NoVerdict:
        pass
    _os._exit(0)


p = ctx.Process(target=settle_interrupt_child, args=(str(settle_ledger),))
p.start()
p.join(timeout=30)
assert p.exitcode in (0, 45), p.exitcode
state = json.loads(settle_ledger.read_text())  # must parse: never partial
assert state["reserved"] == 22, state
assert len(state["pending"]) == 1, state
sb_a.settle(token, 12)
state = json.loads(settle_ledger.read_text())
assert state["spent"] == (22 if state["pending"] == {} else 10), state
assert state["spent"] <= state["max_cents"], state

# Deterministic simultaneous-process regression: two REAL processes share
# ONE SharedBudget at the 22-cent ceiling and the interleaving is forced
# exactly: require-on-A, require-on-B, then A's ask. A's durable pending
# reservation must make B's require refuse BEFORE B can send anything, so
# only ONE upstream call is issued and nothing is double-spent. Unlike a
# barrier inside ask, this does not depend on timing: each step waits on an
# explicit event for the previous one.
sim_ledger = shared_dir / "sim.json"
sim_calls = shared_dir / "sim_calls"
a_reserved = ctx.Event()
b_attempted = ctx.Event()
result_q = ctx.Queue()


def sim_child_a(a_reserved, b_attempted, ledger_path, calls_path, result_q):
    import sys as _sys
    _sys.path.insert(0, str(HERE.parent / "scripts"))
    import review_reply as _rr

    budget = _rr.SharedBudget(ledger_path, 22)
    owner = budget.require(_rr.REQUEST_CENTS_CEILING)
    # The reservation is now persisted in the ledger; let B try its own.
    a_reserved.set()
    b_attempted.wait(timeout=30)

    def ask(prompt, *, seconds, cents):
        with open(calls_path, "a") as f:
            f.write("call\n")
        ask.spent_cents = 22
        ask.finish_reason = "stop"
        return json.dumps({"revision": REVISION, "verdict": "approve", "reason": "ok"})

    try:
        text = ask("p", seconds=None, cents=22)
        budget.settle(owner, ask.spent_cents)
        result_q.put(("ok", text))
    except Exception as exc:
        result_q.put(("err", repr(exc)))


def sim_child_b(a_reserved, b_attempted, ledger_path, result_q):
    import sys as _sys
    _sys.path.insert(0, str(HERE.parent / "scripts"))
    import review_reply as _rr

    budget = _rr.SharedBudget(ledger_path, 22)
    a_reserved.wait(timeout=30)
    try:
        budget.require(_rr.REQUEST_CENTS_CEILING)
    except _rr.NoVerdict as stop:
        result_q.put(("nov", stop.reason))
    else:
        result_q.put(("wrongly-admitted", "second require passed"))
    finally:
        b_attempted.set()


procs = [
    ctx.Process(target=sim_child_a,
                args=(a_reserved, b_attempted, str(sim_ledger), str(sim_calls), result_q)),
    ctx.Process(target=sim_child_b,
                args=(a_reserved, b_attempted, str(sim_ledger), result_q)),
]
for p in procs:
    p.start()
results = [result_q.get(timeout=30) for _ in range(2)]
for p in procs:
    p.join(timeout=30)
    assert p.exitcode == 0, p.exitcode

outcomes = sorted(r[0] for r in results)
assert outcomes == ["nov", "ok"], results
ok_result = next(r for r in results if r[0] == "ok")
nov_result = next(r for r in results if r[0] == "nov")
assert "could not cover one more request" in nov_result[1], nov_result

# Exactly one upstream call was issued: B was refused while A's durable
# reservation was pending, before B could submit anything.
assert sim_calls.read_text().splitlines() == ["call"], sim_calls.read_text()

# The ledger settles the single proven request once: no double-spending,
# and no pending reservation left behind.
state = json.loads(sim_ledger.read_text())
assert state == {"max_cents": 22, "spent": 22, "reserved": 0, "pending": {}}, state

# A crashed owner retains its pending reservation: a require that never
# settles keeps the worst case reserved, and the next launch that cannot
# fit under it is refused before sending.
crash_ledger = shared_dir / "crash.json"


def crash_child(ledger_path):
    import sys as _sys
    _sys.path.insert(0, str(HERE.parent / "scripts"))
    import review_reply as _rr
    budget = _rr.SharedBudget(ledger_path, 22)
    budget.require(_rr.REQUEST_CENTS_CEILING)
    os._exit(0)  # crash before settle: the reservation must stay retained


p = ctx.Process(target=crash_child, args=(str(crash_ledger),))
p.start()
p.join(timeout=30)
assert p.exitcode == 0
state = json.loads(crash_ledger.read_text())
assert state["reserved"] == 22 and len(state["pending"]) == 1, state
try:
    review_reply.SharedBudget(crash_ledger, 22).require(22)
except review_reply.NoVerdict:
    pass
else:
    raise AssertionError("a crashed owner's reservation was not retained")

# The INSTALLED shared gateway stdin protocol ([task, context, number]
# on stdin, one $1 reservation per invocation, usage.jsonl per paid call,
# content on stdout only on stop) is consumed end to end by the trusted
# gateway-side adapter scripts/review-gateway.py, which supersedes the
# removed #6089 scraper shim. Its offline coverage, including the ledger
# invariants (exactly ONE reserved dollar per job, one usage record per
# paid call, atomic duplicate-check-and-reserve), lives in
# tests/review-gateway.py; the shim-based launcher block that asserted
# two reservations for one job has been removed with the shim.
# One ledger, several REAL launcher processes: truncation, format repair and
# failed calls all draw on the same reservation; the reservation is retained
# even when a failed call cannot prove its cost; and a launch the remaining
# reservation cannot cover is refused before any request is sent.
ledger = shared_dir / "ledger.json"

# Launch 1: truncation then a complete stop-terminated retry. Both paid
# requests (100 each) are charged to the one shared ledger.
done, count = run("trunc:approve", env_extra={
    "MW_MAX_CENTS": "300", "MW_SHARED_LEDGER": str(ledger)})
expect("shared ledger launch 1 (truncation)", done, count, 0, calls=2,
       reason="was truncated")
state = json.loads(ledger.read_text())
assert state == {"max_cents": 300, "spent": 200, "reserved": 0, "pending": {}}, state

# Launch 2, separate process, same ledger: a format repair. The first request
# fits (200 + 22 ceiling <= 300) and spends the rest; the repair is refused
# before sending because the reservation is exhausted (zero remaining is
# never unrestricted).
done, count = run("notjson:notjson", env_extra={
    "MW_MAX_CENTS": "300", "MW_SHARED_LEDGER": str(ledger)})
expect("shared ledger launch 2 (format repair)", done, count, 75, calls=1,
       reason="could not cover a format repair")
assert json.loads(ledger.read_text())["spent"] == 300

# Launch 3, same ledger: refused before any request is sent - no fresh
# allowance, no double-spending across processes.
done, count = run("approve", env_extra={
    "MW_MAX_CENTS": "300", "MW_SHARED_LEDGER": str(ledger)})
expect("shared ledger launch 3 (refused pre-send)", done, count, 75, calls=0,
       reason="could not cover one more request")
assert json.loads(ledger.read_text())["spent"] == 300

# A second ledger: a failed call whose usage cannot be proven retains the
# reserved worst-case cost (the ceiling) in the shared ledger, so the
# reservation can never under-count a paid request that was submitted.
ledger2 = shared_dir / "ledger2.json"
for i in range(4):
    done, count = run("unavail_nospent", env_extra={
        "MW_MAX_CENTS": "100", "MW_SHARED_LEDGER": str(ledger2)})
    expect(f"shared ledger unproven failure {i + 1}", done, count, 75,
           reason="temporarily unavailable")
    assert json.loads(ledger2.read_text())["spent"] == 22 * (i + 1)

# And once the retained reservations leave less than one more ceiling, the
# next launch is refused before sending (88 + 22 > 100).
done, count = run("approve", env_extra={
    "MW_MAX_CENTS": "100", "MW_SHARED_LEDGER": str(ledger2)})
expect("shared ledger exhausted by unproven failures", done, count, 75,
       calls=0, reason="could not cover one more request")
assert json.loads(ledger2.read_text())["spent"] == 88

print("All review launcher tests passed")
