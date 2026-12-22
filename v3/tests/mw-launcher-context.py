"""Disposable checks for scripts/mw-launcher-context with fake models.

Run from v3/ with python3 tests/mw-launcher-context.py. Everything is a fake
model and in-memory fixtures: no service, credential, network, real worker,
live installation or downstream application is touched.
"""
import json
from pathlib import Path
import runpy

helper = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" / "mw-launcher-context"))
LauncherContext = helper["LauncherContext"]
LaunchSession = helper["LaunchSession"]
ContextTooLarge = helper["ContextTooLarge"]
BudgetExhausted = helper["BudgetExhausted"]
RESERVED_KEYS = helper["RESERVED_KEYS"]
serialized_length = helper["serialized_length"]
LIMIT = helper["LIMIT"]
GATES = {"path": True, "isolation": True, "review": True, "cost": True, "proof": True}


def context_with_three_reads(extra_task_characters=0):
    """Three individually permitted 190000-character reads plus a revision."""
    mandatory = {"task": "x" * (1 + extra_task_characters), "revision": "r"}
    context = LauncherContext(mandatory)
    for name in ("old", "mid", "new"):
        context.add_read(name, "r" * 190000)
    return context


# Three permitted reads already exceed the bound before any trim.
plain = context_with_three_reads()
before = serialized_length({"task": plain.mandatory["task"], "revision": plain.mandatory["revision"],
                            "notices": [], "file_reads": {read["path"]: read["content"] for read in plain.reads}})
assert before == 570094, before

# The same fixture trims under the bound while keeping the most recent whole read.
payload = plain.payload()
assert serialized_length(payload) <= LIMIT, serialized_length(payload)
assert payload["file_reads"] == {"mid": "r" * 190000, "new": "r" * 190000}
assert len(plain.notices) == 1 and "oldest" in plain.notices[0]

# Eviction is permanent: a second payload() without new input neither re-evicts
# the same read nor duplicates notices or reconsumes trim cycles.
again = plain.payload()
assert again == payload, "payload() is stable once trimmed"
assert len(plain.notices) == 1, "no duplicate eviction notice"
assert [read["path"] for read in plain.reads] == ["mid", "new"], "evicted reads leave the state"

# A fake-model sequence accumulates reads beyond the limit and continues with
# bounded trimmed context and notices on every call. Mandatory review fields
# (criteria, prior feedback, diff, test evidence) survive every trim.
observed = []

context = LauncherContext({"task": "recover", "revision": "9f2a" * 10,
                           "criteria": "c" * 500, "prior_feedback": "keep feedback",
                           "diff": "d" * 500, "test_evidence": "e" * 500})
counter = [0]


def accumulating_model(payload):
    observed.append(payload)
    assert serialized_length(payload) <= LIMIT, serialized_length(payload)
    for field in ("task", "revision", "criteria", "prior_feedback", "diff", "test_evidence"):
        assert payload.get(field), f"{field} survives every trim"
    if payload.get("notices"):
        assert any("dropped the oldest file read" in notice for notice in payload["notices"])
        assert len(payload["notices"]) == len(set(payload["notices"])), "notices are never duplicated"
        assert "seed" not in payload["file_reads"], "the oldest read is the one evicted"
    elif len(observed) > 1:
        assert len(payload["file_reads"]) <= 2, "no notice means no eviction happened on this call"
    assert payload["file_reads"].get("read1") == "r" * 190000 or len(payload["file_reads"]) < 3, "whole reads are kept, never truncated"
    assert all(value in ("s" * 200000, "r" * 190000) for value in payload["file_reads"].values())
    if len(observed) < 3:
        counter[0] += 1
        context.add_read(f"read{counter[0]}", "r" * 190000)  # Individually permitted reads accumulate.
        return {}
    return {"done": True}


context.add_read("seed", "s" * 200000)
session = LaunchSession(context, accumulating_model, "builder", GATES)
outcome = session.run()
assert outcome["approved"] is False, "a builder session never approves"
assert outcome["calls"] == 3
assert all(serialized_length(payload) <= LIMIT for payload in observed)
assert len(context.notices) >= 1, "the accumulated sequence needed trimming"
assert observed[-1]["notices"], "the final call carries the eviction notice"
assert context.notices == observed[-1]["notices"], "state notices match the delivered payload"

# Calling payload() again after the run does not duplicate notices or evictions.
count = len(context.notices)
reads = list(context.reads)
context.payload()
assert len(context.notices) == count and context.reads == reads

# The context really exceeded the bound during the run: the seed read was
# evicted and the notice records it, so the trims were needed.
assert len(context.reads) == 2, "the oldest read was evicted from the state"
assert any("seed" in notice and "dropped" in notice for notice in context.notices)
assert "seed" not in observed[-1]["file_reads"], "the final call ran on the trimmed context"

# A deliberate reread supersedes the earlier copy instead of doubling it.
context = LauncherContext({"task": "t", "revision": "rev"})
context.add_read("a.log", "first")
context.add_read("b.log", "second")
context.add_read("a.log", "reread-and-replace")
assert [read["path"] for read in context.reads] == ["b.log", "a.log"]
assert context.reads[-1]["content"] == "reread-and-replace"
assert context.payload()["file_reads"]["a.log"] == "reread-and-replace"

# Bounded cycles of trimming: a pathological context fails clearly instead of looping.
context = LauncherContext({"task": "t" * (LIMIT - 1000), "revision": "rev"}, max_trim_cycles=2)
for index in range(3):
    context.add_read(f"read{index}", "r" * 100000)
try:
    context.payload()
    raise AssertionError("the trim cycle bound must fail clearly")
except ContextTooLarge as error:
    assert "trim cycle bound reached" in str(error)
# The two evictions that happened before the bound are committed with notices.
assert len(context.notices) == 2 and [read["path"] for read in context.reads] == ["read2"]

# One oversized mandatory payload cannot fit even alone; it fails before any model call.
context = LauncherContext({"task": "t", "criteria": "c" * (LIMIT + 1)})
try:
    context.payload()
    raise AssertionError("an oversized mandatory context must fail clearly")
except ContextTooLarge as error:
    assert "untrimmable" in str(error)


def refusing_model(payload):
    raise AssertionError("no model call may happen for an untrimmable context")


try:
    LaunchSession(context, refusing_model, "reviewer", GATES).run()
    raise AssertionError("the session must stop before a model call")
except ContextTooLarge:
    pass

# Reserved mandatory keys collide with the helper's own payload fields and are
# rejected at construction, so mandatory data is never silently clobbered.
for key in RESERVED_KEYS:
    try:
        LauncherContext({"task": "t", key: ["required"]})
        raise AssertionError(f"a mandatory {key!r} key must be refused")
    except ValueError as error:
        assert key in str(error), str(error)

# Builder path: a model that keeps working without finishing terminates without approval.
context = context_with_three_reads()
calls = []


def never_done(payload):
    calls.append(serialized_length(payload))
    return {}


session = LaunchSession(context, never_done, "builder", GATES, max_model_calls=4)
try:
    session.run()
    raise AssertionError("the session must end without approval")
except BudgetExhausted as error:
    assert "without approval" in str(error) and "builder" in str(error)
assert len(calls) == 4, "model calls stay bounded"
assert all(length <= LIMIT for length in calls)

# Reviewer path: the model may approve only when every retained gate passed,
# and gates are strict booleans over the full required set.
def approving_model(payload):
    return {"done": True, "approved": True, "revision": payload["revision"]}


session = LaunchSession(context_with_three_reads(), approving_model, "reviewer",
                        {**GATES, "proof": False}, max_model_calls=3)
outcome = session.run()
assert outcome["approved"] is False, "a failed gate blocks approval even with an approving model"
assert outcome["status"].startswith("gates failed:") and "proof" in outcome["status"]
assert session.calls == 0, "a failed gate launches no model call"

# A partial gate dict (missing path/isolation/cost/proof) is not a pass.
session = LaunchSession(context_with_three_reads(), approving_model, "reviewer", {"review": True})
outcome = session.run()
assert outcome["approved"] is False and "path" in outcome["status"]
assert session.calls == 0, "an empty gate set launches no model call"
session = LaunchSession(context_with_three_reads(), approving_model, "reviewer", {})
assert session.run()["approved"] is False and session.calls == 0

# Installation-specific extra gates are enforced too: a failing extra gate
# blocks the launch and approval, exactly like a required gate.
session = LaunchSession(context_with_three_reads(), approving_model, "reviewer",
                        {**GATES, "custom_gate": False})
outcome = session.run()
assert outcome["approved"] is False, "a failed installation-specific gate blocks approval"
assert "custom_gate" in outcome["status"] and session.calls == 0

# A truthy non-boolean extra gate value is not a pass.
session = LaunchSession(context_with_three_reads(), approving_model, "reviewer",
                        {**GATES, "custom_gate": "yes"})
outcome = session.run()
assert outcome["approved"] is False and "custom_gate" in outcome["status"] and session.calls == 0

# A passing extra gate still permits approval.
session = LaunchSession(context_with_three_reads(), approving_model, "reviewer",
                        {**GATES, "custom_gate": True})
outcome = session.run()
assert outcome["approved"] is True and outcome["calls"] == 1

# Truthy non-boolean approval values are never coerced into an approval.
session = LaunchSession(context_with_three_reads(),
                        lambda payload: {"done": True, "approved": "false",
                                         "revision": payload["revision"]}, "reviewer", GATES)
outcome = session.run()
assert outcome["approved"] is False, 'approved: "false" is not an approval'

session = LaunchSession(context_with_three_reads(),
                        lambda payload: {"done": True, "approved": 1,
                                         "revision": payload["revision"]}, "reviewer", GATES)
assert session.run()["approved"] is False, "truthy numbers are not approvals"

# Strict boolean gates: 1 is not True.
session = LaunchSession(context_with_three_reads(), approving_model, "reviewer",
                        {**GATES, "cost": 1})
assert session.run()["approved"] is False, "non-boolean gate values do not pass"

# The exact candidate revision guard: a reviewer answer approves only when its
# revision exactly matches the mandatory candidate revision (a required
# non-empty string). Missing, null, empty, non-string, wrong and matching
# revisions are all exercised with the full gate set.
def make_session(answer_factory):
    model = lambda payload: answer_factory(payload)
    return LaunchSession(context_with_three_reads(), model, "reviewer", GATES)

session = make_session(lambda payload: {"done": True, "approved": True})
assert session.run()["approved"] is False, "a missing revision is not an approval"

session = make_session(lambda payload: {"done": True, "approved": True, "revision": None})
assert session.run()["approved"] is False, "a null revision is not an approval"

session = make_session(lambda payload: {"done": True, "approved": True, "revision": ""})
assert session.run()["approved"] is False, "an empty revision is not an approval"

session = make_session(lambda payload: {"done": True, "approved": True, "revision": 7})
assert session.run()["approved"] is False, "a non-string revision is not an approval"

session = make_session(lambda payload: {"done": True, "approved": True, "revision": "r0"})
assert session.run()["approved"] is False, "a wrong revision is not an approval"

session = make_session(lambda payload: {"done": True, "approved": True, "revision": payload["revision"]})
outcome = session.run()
assert outcome["approved"] is True and outcome["calls"] == 1, "the exact matching revision approves"

# A mandatory context without any revision can never approve, even with an
# exact-boolean approved flag and all gates passed.
no_revision = LauncherContext({"task": "t"})
no_revision.add_read("a", "x")
session = LaunchSession(no_revision,
                        lambda payload: {"done": True, "approved": True, "revision": "anything"},
                        "reviewer", GATES)
assert session.run()["approved"] is False, "no mandatory revision means no approval"

session = LaunchSession(context_with_three_reads(), approving_model, "reviewer", GATES)
outcome = session.run()
assert outcome["approved"] is True and outcome["calls"] == 1

# Reviewer independence: a builder session returning an approving answer is
# never an approval; only reviewer sessions can carry approved: True.
session = LaunchSession(context_with_three_reads(),
                        lambda payload: {"done": True, "approved": True, "revision": payload["revision"]},
                        "builder", GATES)
outcome = session.run()
assert outcome["approved"] is False, "a builder session must never approve"
assert outcome["role"] == "builder" and outcome["status"] == "model finished"

# The helper itself never fabricates approval: an empty answer yields no approval.
session = LaunchSession(context_with_three_reads(), lambda payload: {}, "builder", GATES, max_model_calls=1)
try:
    session.run()
    raise AssertionError("a silent model must not end in approval")
except BudgetExhausted:
    pass
assert all(not isinstance(answer, dict) or not answer.get("approved") for answer in session.answers)
assert session.notices == session.context.notices, "notices stay visible to the caller"

# Invalid roles and settings are refused.
try:
    LaunchSession(context_with_three_reads(), lambda payload: {}, "lead", GATES)
    raise AssertionError("unknown roles are refused")
except ValueError:
    pass
try:
    LaunchSession(context_with_three_reads(), lambda payload: {}, "builder", GATES, max_model_calls=0)
    raise AssertionError("a model-call bound below 1 is refused")
except ValueError:
    pass
try:
    LaunchSession(context_with_three_reads(), lambda payload: {}, "builder", ["path"])
    raise AssertionError("a non-dict gates value is refused")
except ValueError:
    pass
try:
    LauncherContext({"task": "t"}, limit=0)
    raise AssertionError("a nonpositive bound is refused")
except ValueError:
    pass
try:
    LauncherContext({"task": "t"}, max_trim_cycles=0)
    raise AssertionError("a nonpositive trim bound is refused")
except ValueError:
    pass

# --- Optional bounded replacement notes on builder read replies ---

# A note records the builder's latest findings on a deliberate reread.
context = LauncherContext({"task": "t", "revision": "rev"})
context.add_read("src/a.go", "old contents")
context.add_read("src/a.go", "new contents", note="the patch moved the handler; rereading the shifted lines")
assert context.replacement_notes == ["src/a.go read: the patch moved the handler; rereading the shifted lines"]
payload = context.payload()
assert payload["replacement_notes"] == context.replacement_notes, "the note reaches the model"
assert payload["file_reads"]["src/a.go"] == "new contents", "newest source stays authoritative"

# A note on a FIRST read is also kept: it is a latest finding, not a reread marker.
context = LauncherContext({"task": "t", "revision": "rev"})
context.add_read("first.txt", "c", note="the fix belongs to the retry loop")
assert context.replacement_notes == ["first.txt read: the fix belongs to the retry loop"], context.replacement_notes
assert context.payload()["replacement_notes"] == context.replacement_notes

# A note on a reread AFTER the path was evicted is kept too.
context = LauncherContext({"task": "t", "revision": "rev"})
context.add_read("gone.log", "r" * 400000)
context.add_read("kept.log", "r" * 400000)
context.payload()  # Forces the eviction of gone.log.
assert all(read["path"] != "gone.log" for read in context.reads)
context.add_read("gone.log", "fresh contents", note="the eviction notice named this path; reread it")
assert context.replacement_notes[-1] == "gone.log read: the eviction notice named this path; reread it"
assert context.payload()["file_reads"]["gone.log"] == "fresh contents"

# A whitespace-only note is ignored: no empty "read:" entry is appended.
context = LauncherContext({"task": "t", "revision": "rev"})
context.add_read("a.txt", "x")
context.add_read("a.txt", "y", note="   \n\t  ")
assert context.replacement_notes == [], context.replacement_notes

# Empty optional keys are never serialized: a fitting context stays fitting.
context = LauncherContext({"task": "t", "revision": "rev"})
assert context.replacement_notes == [] and context.path_history == [] and context.notices == []
empty_payload = context.payload()
assert "replacement_notes" not in empty_payload and "recent_paths" not in empty_payload, \
    "empty optional keys must not cost bound characters"

# A note is bounded: one line, at most MAX_NOTE_CHARACTERS characters.
context = LauncherContext({"task": "t", "revision": "rev"})
context.add_read("big.txt", "x")
context.add_read("big.txt", "y", note="  noisy\n note\twith   gaps  " + "z" * 500)
(note,) = context.replacement_notes
assert "\n" not in note and "\t" not in note and "  " not in note, "a note is one line"
assert len(note) <= helper["MAX_NOTE_CHARACTERS"] + len("big.txt read: "), "notes are bounded"
assert note.endswith("z" * 10), "the note is truncated, never dropped silently"

# Only the newest MAX_REPLACEMENT_NOTES notes survive repeated reads.
context = LauncherContext({"task": "t", "revision": "rev"})
for index in range(helper["MAX_REPLACEMENT_NOTES"] + 4):
    context.add_read("loop.txt", f"v{index}", note=f"cycle {index}")
assert len(context.replacement_notes) == helper["MAX_REPLACEMENT_NOTES"]
assert context.replacement_notes[-1].endswith("cycle %d" % (helper["MAX_REPLACEMENT_NOTES"] + 3))
assert context.replacement_notes[0].endswith("cycle 4"), "oldest notes fall off first"

# --- Short deduplicated recent path history ---

context = LauncherContext({"task": "t", "revision": "rev"})
for name in ("a", "b", "c", "a", "d"):
    context.add_read(name, "content of " + name)
assert context.path_history == ["b", "c", "a", "d"], context.path_history
assert len(context.path_history) <= helper["MAX_RECENT_PATHS"]
for index in range(helper["MAX_RECENT_PATHS"] + 6):
    context.add_read(f"p{index}", "x")
assert len(context.path_history) == helper["MAX_RECENT_PATHS"], "the path trail stays short"
assert context.path_history[-1] == "p%d" % (helper["MAX_RECENT_PATHS"] + 5)
assert all(len(path) < 40 for path in context.path_history), "paths only, never file contents"

# The trail survives eviction.
context = LauncherContext({"task": "t", "revision": "rev"})
context.add_read("doomed.log", "r" * 400000)
context.add_read("kept.log", "r" * 400000)
payload = context.payload()
assert "doomed.log" not in payload["file_reads"], "the oldest read was evicted"
assert "doomed.log" in payload["recent_paths"], "the evicted path stays in the trail"
assert "kept.log" in payload["recent_paths"]
assert not any("r" * 100 in path for path in payload["recent_paths"]), "no private contents in the trail"

# --- Mandatory assignment and newest source ahead of optional metadata ---

context = LauncherContext({"task": "fix the ledger", "revision": "rev"})
context.add_read("old.src", "r" * 400000)
context.add_read("new.src", "r" * 400000)
context.add_read("new.src", "r" * 400001, note="reread after the rebase")
context.add_read("newer.src", "r" * 400000)
serialized = json.dumps(context.payload())
assert serialized.index("fix the ledger") < serialized.index("newer.src"), "mandatory assignment comes first"
assert serialized.index("\"newer.src\"") < serialized.index("[launcher notice]"), "newest source ahead of notices"
assert serialized.index("\"newer.src\"") < serialized.index("read: reread after the rebase"), "newest source ahead of notes"
assert serialized.index("\"newer.src\"") < serialized.index("recent_paths"), "newest source ahead of the path trail"

for key in ("replacement_notes", "recent_paths"):
    try:
        LauncherContext({"task": "t", key: ["required"]})
        raise AssertionError(f"a mandatory {key!r} key must be refused")
    except ValueError as error:
        assert key in str(error), str(error)

# --- Optional metadata and notices are shed before any read is evicted ---

mandatory = {"criteria": "c" * 250000}
context = LauncherContext(mandatory)
context.add_read("0", "x" * 2000)
context.add_read("latest", "y" * 299860, note="remember progress")
payload = context.payload()
assert serialized_length(payload) <= LIMIT, serialized_length(payload)
assert payload["file_reads"] == {"latest": "y" * 299860}, "the newest source survived"
assert "read 0" in context.notices[0], "the older read was evicted with a notice"
assert context.audit()["evictions"] == 1
# Shed counts reflect exactly what the delivered payload omitted, once each:
# 1 note, 2 paths, and the eviction notice (the payload could not afford it).
assert context.audit()["shed_replacement_notes"] == 1, context.audit()
assert context.audit()["shed_recent_paths"] == 2, context.audit()
assert context.audit()["shed_notices"] == 1, context.audit()
assert "latest" in context.path_history and "0" in context.path_history
assert len(context.replacement_notes) == 1 and "latest read: remember progress" in context.replacement_notes
# Repeated idempotent payload() calls never inflate the shed counters.
before_counts = dict(context.shed)
assert context.payload() == payload
assert dict(context.shed) == before_counts, "shed counts stay stable across repeated calls"

# A long read sequence with eviction and a near-limit source.
near_limit = "n" * (LIMIT - 8000)
context = LauncherContext({"task": "long sequence", "revision": "rev"})
context.add_read("early.log", "e" * 30000)
context.add_read("huge.source", near_limit, note="near-limit source, keep it whole")
observed = []


def sequence_model(payload):
    observed.append(payload)
    assert serialized_length(payload) <= LIMIT, serialized_length(payload)
    assert payload["task"] == "long sequence" and payload["revision"] == "rev"
    assert len(payload["recent_paths"]) == len(set(payload["recent_paths"])), "the trail is deduplicated"
    assert len(payload["recent_paths"]) <= helper["MAX_RECENT_PATHS"]
    assert payload["file_reads"].get("huge.source", "").startswith("nnn"), "the near-limit source stays whole"
    if len(observed) == 1:
        assert any("near-limit source" in note for note in payload["replacement_notes"]), \
            "the near-limit note reaches the model on the first call"
    assert len(payload["replacement_notes"]) <= helper["MAX_REPLACEMENT_NOTES"], "notes stay bounded"
    if len(observed) < 12:
        context.add_read(f"step{len(observed)}.log", "s" * 2000, note=f"progress {len(observed)}")
        context.add_read("huge.source", near_limit)  # Keep the near-limit source the newest read.
        return {}
    return {"done": True}


session = LaunchSession(context, sequence_model, "builder", GATES)
outcome = session.run()
assert outcome["approved"] is False and outcome["calls"] == 12
assert all(serialized_length(payload) <= LIMIT for payload in observed)
assert len(context.notices) >= 1, "older reads were evicted while the near-limit source stayed"
assert all(read["path"] != "early.log" for read in context.reads), "the oldest read was evicted"
assert "huge.source" in observed[-1]["file_reads"], "the near-limit newest source survived every eviction"
assert observed[-1]["file_reads"]["huge.source"] == near_limit, "never truncated"
assert any("progress 11" in note for note in observed[-1]["replacement_notes"]), "latest notes reach the model"
assert len(observed[-1]["replacement_notes"]) <= helper["MAX_REPLACEMENT_NOTES"]
assert "early.log" in observed[-1]["recent_paths"], "the evicted path stays auditable"

frozen = (list(context.reads), list(context.notices), list(context.replacement_notes),
          list(context.path_history), dict(context.shed), context.evictions)
assert context.payload() == observed[-1]
assert frozen == (list(context.reads), list(context.notices), list(context.replacement_notes),
                  list(context.path_history), dict(context.shed), context.evictions)

# --- Count-only auditing without private contents ---

counts = context.audit()
assert all(isinstance(value, int) for value in counts.values()), counts
expected_keys = {"reads", "read_characters", "distinct_paths_read", "evictions", "notices",
                 "replacement_notes", "recent_paths", "shed_notices", "shed_replacement_notes",
                 "shed_recent_paths", "serialized_limit"}
assert set(counts) == expected_keys, set(counts) ^ expected_keys
assert counts["evictions"] >= 1 and counts["notices"] >= 1 and counts["distinct_paths_read"] >= 2
audit_text = json.dumps(session.audit())
assert all(isinstance(value, (int, str)) for value in session.audit().values())
for private in ("huge.source", "early.log", "progress", near_limit[:50], "launcher notice"):
    assert private not in audit_text, "audit must stay count-only"
assert session.audit()["calls"] == 12 and session.audit()["role"] == "builder"

# The reported defect stays fixed: with a near-limit mandatory context and
# accumulated eviction notices, payload() sheds notices idempotently instead
# of failing on the call after the shed, and a mandatory context within a few
# serialized characters of the limit sheds the empty "notices" key rather
# than raising before the loop can.
c = LauncherContext({"criteria": "c" * 250000})
c.add_read("0", "x" * 2000)
c.add_read("latest", "y" * 299860, note="remember progress")
first_payload = c.payload()
assert c.payload() == first_payload, "payload() is idempotent after shedding notices"

edge = LauncherContext({"task": "t"}, limit=125)
edge.add_read("old", "X" * 120)
edge.add_read("new", "y")
first = edge.payload()
assert first == {"task": "t", "file_reads": {"new": "y"}}, first
assert edge.payload() == first, "the call right after a shed succeeds with no new reads"

print("mw-launcher-context checks passed")
