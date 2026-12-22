#!/usr/bin/python3 -I
"""Trusted gateway-side review adapter for the DeepInfra compatibility path.

Installable recovery path for the P0 regression introduced by the fixture
shim shipped with #6089 (4c993cfdd8). The shim dropped every valid verdict:
it exited 1 without printing the reply for both `stop` and `length` finish
reasons, reserved a fresh dollar per attempt instead of sharing the original
reservation, and attributed usage rows by shared-log position, so a
concurrent job's row could be charged to this job. This adapter replaces the
shim at the same call site. See v3/docs/gateway.md for install, upgrade and
rollback.

Contract, one process per review launch:

- argv[1]  the project identity, one of mainworks, opensdr, ohuck
           (default opensdr). The job name is built from it verbatim.
- stdin    one JSON array: [task, ctx, number]  (the installed gateway
           protocol; a JSON object is rejected).
- stdout   on success, the reviewer's complete, validated verdict text and
           nothing else. Nothing partial is ever printed.
- exit     0 with a verdict, 1 without one (fixed safe reason on stderr).

Trusted configuration is inherited from the local trusted review module,
imported as `review` from this script's own directory (they are installed
together under one operator-controlled path):

- review.BUDGET_USD  the shared LIFETIME review ceiling of the gateway
                     installation (dollars across all jobs, ever). It is
                     never the per-job cost: the per-job maximum is the
                     explicit PER_JOB_BUDGET_USD = 1 below, covering the
                     original call and the shorter retry together.
- review.model       the served model id (no local default).
- review.host        the gateway base URL (no local default).
- review.reserve(path, job)  the existing durable reservation. It flocks
  the reserved.jsonl inode itself, checks the shared lifetime limit under
  that lock, appends {"utc", "job", "usd": 1} and fsyncs. On success it
  returns None; it returns False only when the job is already reserved in
  the ledger, and it rejects an exhausted lifetime budget by raising
  SystemExit. It does not itself refuse a repeated job, so this adapter
  performs the duplicate check and the reserve() call inside ONE critical
  section (an exclusive flock on the ledger directory), which serializes
  concurrent invocations of the same job against each other and against
  the trusted reserve; there is no separate unlocked check-and-reserve
  race. reserve() is called exactly once per invocation and is handed the
  absolute ledger path, so the duplicate check and the reservation always
  address the same ledger file whatever the trusted module resolves.

Guarantees:

- One durable reservation of one dollar per job, made atomically with the
  duplicate check. A repeated invocation of the same job is rejected
  before any provider call and never spends against a used reservation;
  a distinct authorized job reserves fresh. The length retry happens
  inside the same invocation and shares the original dollar.
- Every paid provider request appends {"job": job, "usage": usage} to
  usage.jsonl. The row carries the job name so accounting never depends
  on log position; spending is tracked privately in this process. No
  cents or finish reason is written to the log.
- Cost is bounded BEFORE each call from the model's verified catalog
  metadata (nested under "metadata": context_length at most 1048576,
  pricing input_tokens at most 0.2, output_tokens at most 0.6,
  cache_read_tokens at most 0.2 per million tokens) using the verified
  context_length plus the 4096-token output cap, against the explicit
  per-job dollar. Unknown costs and malformed usage fail closed, and a
  paid response whose token counts exceed the verified context length or
  the 4096 output cap is malformed.
- Content is returned only on finish_reason "stop". A "length" finish gets
  exactly one retry in the same reservation, asking for a shorter complete
  answer. Any other finish reason fails closed.
- The verdict is validated independently: one JSON object with exactly
  revision, verdict and reason; the revision equal to the assigned one;
  verdict approve or reject; a nonempty reason within 4 KiB. Approval is
  never inferred and a reply is never rewritten.

The module is stdlib-only and stays offline when pointed at a test host.
"""
import fcntl
import json
import os
import re
import sys
import urllib.request
from pathlib import Path

PER_JOB_BUDGET_USD = 1
MAX_TOKENS = 4096
MAX_CONTEXT_LENGTH = 1048576
MAX_CONTEXT_CHARS = 550000
MAX_INPUT_PRICE = 0.2
MAX_OUTPUT_PRICE = 0.6
MAX_CACHE_READ_PRICE = 0.2
MAX_REASON = 4096
PROJECTS = ("mainworks", "opensdr", "ohuck")
VERDICTS = ("approve", "reject")
REPLY_KEYS = {"revision", "verdict", "reason"}
REVISION_RE = re.compile(r"[0-9a-f]{40}")
NUMBER_RE = re.compile(r"[0-9]+")
DEFAULT_PROJECT = "opensdr"

LEDGER_DIR = Path(os.environ.get("REVIEW_GATEWAY_LEDGER",
                                 str(Path(__file__).resolve().parent)))
REQUEST_TIMEOUT = float(os.environ.get("REVIEW_GATEWAY_TIMEOUT", "300"))

try:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import review  # the local trusted gateway module, installed alongside
except ImportError:
    review = None

# Adoption of the shared trusted review module: when review_reply.py is
# installed next to this adapter (see docs/gateway.md), final verdict
# validation is delegated to review_reply.check_reply so the whole install
# speaks one reply contract. With REVIEW_GATEWAY_REPLY=structured the
# adapter validates the complete structured protocol (findings, blocking,
# verdict after the reasoning, decision follows the findings; a
# contradictory verdict is a Fail, never a printed verdict). The default
# keeps this adapter's installed legacy three-key contract exactly as
# before, so existing callers are never silently changed; when the shared
# module is absent the local check below is kept as the fallback.
try:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import review_reply as _review_reply
except ImportError:
    _review_reply = None
STRUCTURED_REPLY = os.environ.get("REVIEW_GATEWAY_REPLY", "").strip().lower() == "structured"


class Fail(Exception):
    """The launch produced no verdict. Exit 1; nothing was approved.

    The message is a fixed safe reason and never quotes reply content.
    """


def _trusted():
    """The imported trusted review module, or fail closed."""
    if review is None:
        raise Fail("the trusted review module is not installed beside this adapter")
    return review


def job_reserved(f, job):
    """True when the already-open, locked reserved.jsonl holds this job."""
    f.seek(0)
    for line in f:
        line = line.strip()
        if not line:
            continue
        try:
            if json.loads(line).get("job") == job:
                return True
        except (ValueError, TypeError, AttributeError):
            raise Fail("reservation ledger holds an unreadable row") from None
    return False


def reserve_once(job):
    """Reserve one dollar durably, atomically with the duplicate check.

    The duplicate check and the trusted.reserve() call share one critical
    section: an exclusive flock on the ledger directory serializes every
    adapter invocation that shares this ledger, so two concurrent processes
    for the same job can never both pass the check and reserve twice, and
    the check is serialized with the trusted reserve's own inode lock.
    """
    trusted = _trusted()
    path = LEDGER_DIR / "reserved.jsonl"
    dfd = os.open(str(LEDGER_DIR), os.O_RDONLY)
    try:
        fcntl.flock(dfd, fcntl.LOCK_EX)
        try:
            if path.exists():
                with open(path, "a+") as f:
                    fcntl.flock(f, fcntl.LOCK_EX)
                    try:
                        if job_reserved(f, job):
                            raise Fail(
                                "this review job was already attempted and reserved")
                    finally:
                        fcntl.flock(f, fcntl.LOCK_UN)
            # Exactly one trusted reservation per invocation, addressed by
            # the absolute ledger path. Success returns None; an exhausted
            # shared lifetime budget raises SystemExit.
            try:
                reserved = trusted.reserve(str(path), job)
            except SystemExit:
                raise Fail("the lifetime review budget is exhausted") from None
            except Fail:
                raise
            except Exception:
                raise Fail("the durable reservation failed") from None
            if reserved is False:
                raise Fail("this review job was already attempted and reserved")
        finally:
            fcntl.flock(dfd, fcntl.LOCK_UN)
    finally:
        os.close(dfd)


def check_verdict(content, revision):
    """Independent revision-bound verdict validation.

    The reply must be one JSON object with exactly revision, verdict and
    reason; the revision must equal the assigned one exactly; the verdict
    must be approve or reject; the reason must be nonempty (not only
    whitespace) within 4 KiB. Returns the parsed reply or raises Fail.
    Never rewrites a reply.
    """
    if not isinstance(content, str):
        raise Fail("the provider returned no text")
    if _review_reply is not None:
        try:
            _review_reply.check_reply(content, revision,
                                      structured=STRUCTURED_REPLY)
        except _review_reply.Truncated as cut:
            raise Fail("the provider did not finish the answer (finish_reason "
                       + str(cut.finish_reason) + ")") from None
        except _review_reply.Malformed as bad:
            raise Fail("the reply failed the strict shape check: "
                       + bad.detail) from None
        except _review_reply.Conflict as bad:
            # The decision must follow the findings: a verdict that
            # contradicts its own blocking findings is never printed as a
            # verdict and never decided here.
            raise Fail("the reply contradicted its own blocking findings: "
                       + bad.detail) from None
        return json.loads(content)
    try:
        reply = json.loads(content)
    except ValueError:
        raise Fail("the reply was not valid JSON") from None
    if not isinstance(reply, dict) or set(reply) != REPLY_KEYS:
        raise Fail("the reply did not have the exact required keys")
    if reply["revision"] != revision:
        raise Fail("the reply named another revision")
    if reply["verdict"] not in VERDICTS:
        raise Fail("the reply was not an approve or reject verdict")
    reason = reply["reason"]
    if not isinstance(reason, str) or not reason.strip() or len(reason) > MAX_REASON:
        raise Fail("the reply had no usable reason")
    return reply


def pricing(key):
    """Verified catalog pricing for the trusted model, or fail closed.

    The installed gateway catalog nests context_length and pricing under
    each model's "metadata"; a flat entry is not accepted, because it is
    not what the gateway serves.
    """
    trusted = _trusted()
    req = urllib.request.Request(
        trusted.host + "models", headers={"Authorization": "Bearer " + key})
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as r:
            catalog = json.load(r)
    except (OSError, ValueError) as e:
        raise Fail("the gateway catalog was unreadable") from e
    if not isinstance(catalog, dict):
        raise Fail("the gateway catalog was unreadable")
    rows = catalog.get("data")
    if not isinstance(rows, list):
        raise Fail("the gateway catalog was unreadable")
    entry = None
    for row in rows:
        if isinstance(row, dict) and row.get("id") == trusted.model:
            entry = row
            break
    if entry is None:
        raise Fail("the model is missing from the gateway catalog")
    meta = entry.get("metadata")
    if not isinstance(meta, dict):
        raise Fail("the model has no verified metadata")
    context_length = meta.get("context_length")
    p = meta.get("pricing")
    if not isinstance(p, dict):
        raise Fail("the model has no verified pricing")
    if isinstance(context_length, bool) or not isinstance(context_length, (int, float)) \
            or not 0 < context_length <= MAX_CONTEXT_LENGTH:
        raise Fail("the model context length is out of the accepted range")
    try:
        input_price = p["input_tokens"]
        output_price = p["output_tokens"]
        cache_read = p["cache_read_tokens"]
    except (KeyError, TypeError):
        raise Fail("the model pricing is incomplete or malformed") from None
    for value in (input_price, output_price, cache_read):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise Fail("the model pricing is incomplete or malformed")
    if not 0 < input_price <= MAX_INPUT_PRICE:
        raise Fail("the input price is out of the accepted range")
    if not 0 < output_price <= MAX_OUTPUT_PRICE:
        raise Fail("the output price is out of the accepted range")
    if not 0 <= cache_read <= MAX_CACHE_READ_PRICE:
        raise Fail("the cache read price is out of the accepted range")
    return context_length, input_price, output_price


def bound_cost(context_length, input_price, output_price, spent):
    """Bound the cost of the next call before making it. Fails closed.

    The upper bound uses the verified catalog context_length (never a
    characters/4 guess) plus the 4096-token output cap, against the
    explicit per-job dollar (PER_JOB_BUDGET_USD) that covers the original
    call and the shorter retry together — never against the shared
    lifetime ceiling review.BUDGET_USD.
    """
    cost = (context_length * input_price + MAX_TOKENS * output_price) / 1e6
    if spent + cost > PER_JOB_BUDGET_USD:
        raise Fail("the bounded request cost exceeds the reserved budget")


def read_usage(usage, context_length):
    """Verified token usage from a paid call, or fail closed.

    Token counts must be real nonnegative integers: booleans, fractional
    values, numeric strings and missing counts are all malformed. Counts
    beyond the verified context length or the 4096 output cap are also
    malformed, so an implausible bill can never quietly pass.
    """
    if not isinstance(usage, dict):
        raise Fail("the paid response carried no usable usage")
    tokens = []
    for name, limit in (("prompt_tokens", context_length),
                        ("completion_tokens", MAX_TOKENS)):
        value = usage.get(name)
        if isinstance(value, bool) or not isinstance(value, int):
            raise Fail("the paid response usage was malformed")
        if value < 0 or value > limit:
            raise Fail("the paid response usage was malformed")
        tokens.append(value)
    return tokens[0], tokens[1]


def usage_row(job, usage):
    """The durable log row for one paid call: job and usage, nothing else.

    No cents and no finish reason is ever written, and the row is keyed by
    the job name, so accounting never infers anything from a shared log
    position.
    """
    return json.dumps({"job": job, "usage": usage}) + "\n"


def provider_call(job, messages, key, context_length, input_price,
                  output_price, spent):
    """One bounded paid provider call inside the existing reservation."""
    trusted = _trusted()
    bound_cost(context_length, input_price, output_price, spent)
    body = json.dumps({"model": trusted.model, "max_tokens": MAX_TOKENS,
                       "stream": False, "messages": messages}).encode()
    req = urllib.request.Request(
        trusted.host + "chat/completions", data=body,
        headers={"Authorization": "Bearer " + key,
                 "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as r:
            result = json.load(r)
    except (OSError, ValueError) as e:
        raise Fail("the provider request failed") from e
    if not isinstance(result, dict):
        raise Fail("the provider returned no usable answer")
    usage = result.get("usage")
    # Every paid call is logged exactly once, keyed by this job.
    with open(LEDGER_DIR / "usage.jsonl", "a") as shared:
        shared.write(usage_row(job, usage))
    prompt, completion = read_usage(usage, context_length)
    choices = result.get("choices")
    if not isinstance(choices, list) or not choices:
        raise Fail("the provider returned no answer")
    answer = choices[0]
    if not isinstance(answer, dict):
        raise Fail("the provider returned no usable answer")
    message = answer.get("message")
    if not isinstance(message, dict):
        raise Fail("the provider returned no usable answer")
    content = message.get("content")
    finish_reason = answer.get("finish_reason")
    if not isinstance(finish_reason, str):
        raise Fail("the provider returned no finish reason")
    return finish_reason, content, prompt, completion


def run(project, payload):
    trusted = _trusted()
    if project not in PROJECTS:
        raise Fail("the project is not one of the served projects")
    # Installed protocol: stdin is the JSON array [task, ctx, number].
    if not isinstance(payload, list) or len(payload) != 3:
        raise Fail("the launch payload is not a [task, ctx, number] array")
    task, ctx, number = payload
    if not isinstance(task, str) or "Independently review" not in task:
        raise Fail("the task does not request an independent review")
    if not isinstance(ctx, dict):
        raise Fail("the context was not a JSON object")
    for field in ("diff", "test_report"):
        value = ctx.get(field)
        if not isinstance(value, str) or not value:
            raise Fail("the context is missing " + field)
    revision = ctx.get("revision")
    if not isinstance(revision, str) or not REVISION_RE.fullmatch(revision):
        raise Fail("the context revision is not 40 lowercase hex digits")
    number_text = str(number) if isinstance(number, int) and not \
        isinstance(number, bool) else (number if isinstance(number, str) else None)
    if not isinstance(number_text, str) or not NUMBER_RE.fullmatch(number_text):
        raise Fail("the launch number is not digits")
    if len(json.dumps(ctx)) > MAX_CONTEXT_CHARS:
        raise Fail("the review context exceeds the accepted size")
    key = os.environ.get("REVIEW_GATEWAY_KEY", "").strip()
    if not key:
        raise Fail("no operator key is configured for the gateway")

    job = project + "-review-" + number_text + "-" + revision
    # Verify the catalog and cost bound before anything is reserved, so a
    # fail-closed verification never strands a dollar for this job.
    context_length, input_price, output_price = pricing(key)
    reserve_once(job)

    messages = [{"role": "system", "content": task},
                {"role": "user", "content": json.dumps(ctx)}]
    spent = 0.0
    finish_reason, content, prompt, completion = provider_call(
        job, messages, key, context_length, input_price, output_price, spent)
    spent += (prompt * input_price + completion * output_price) / 1e6

    if finish_reason == "length":
        # One retry, same reservation: ask for a shorter complete answer.
        messages = messages + [
            {"role": "assistant", "content": content or ""},
            {"role": "user", "content":
             "Your previous answer was cut off before it was complete. "
             "Produce a shorter answer that stays within the limit and "
             "ends with the complete final verdict JSON."},
        ]
        finish_reason, content, prompt, completion = provider_call(
            job, messages, key, context_length, input_price, output_price,
            spent)
        spent += (prompt * input_price + completion * output_price) / 1e6
    if finish_reason != "stop":
        raise Fail("the provider did not finish the answer")
    if not isinstance(content, str) or not content:
        raise Fail("the provider returned no content")
    check_verdict(content, revision)
    return content.strip()


def main():
    project = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_PROJECT
    try:
        payload = json.load(sys.stdin)
    except ValueError:
        print("The launch payload was not valid JSON", file=sys.stderr)
        return 1
    try:
        sys.stdout.write(run(project, payload) + "\n")
    except Fail as e:
        print(e.args[0], file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
