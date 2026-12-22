#!/usr/bin/python3
"""Offline stand-in for the INSTALLED shared gateway (gated-review.py).

Implements the real installed gateway stdin protocol exactly, so protocol
fixtures can drive it end to end without touching any installed gateway,
live machine, credential or network:

- stdin   one JSON array [task, context, number]; the gateway validates
          that task mentions the independent review, that context carries
          nonempty diff and test_report fields plus a 40-hex revision,
          that number is a digit string, and that the context fits the
          transport bound.
- model   the metadata and pricing contract is verified per request
          (context_length <= 1048576, input <= $0.20, output <= $0.60,
          cache_read <= $0.20 per million tokens) and max_tokens stays at
          the default 4096; unknown or out-of-range usage terms fail
          closed instead of being priced by assumption.
- reserve ONE durable $1 job reservation record per invocation (job id
          project-review-<number>-<revision>), appended under an exclusive
          lock with fsync; no refund.
- usage   every invocation appends one usage record {job, usage,
          finish_reason, cents} to USAGE_FILE (the installed gateway's
          usage.jsonl), whether the reply completed or not.
- stdout  only the reply content, and only on finish_reason == "stop"
          (exit 0). On length termination it exits 1 with one generic
          message and never prints partial content. MW_SPENT_FILE is
          never read or written - that is the launcher adapter's channel,
          not the gateway's.

The provider is faked offline from GATEWAY_RESPONSES (colon-separated
response JSON files, last one repeating); GATEWAY_PROJECT selects the
label (mainworks, opensdr or ohuck). Test fixture only.
"""
import fcntl
import json
import math
import os
import sys
from pathlib import Path

INPUT_PER_MILLION = 0.20
OUTPUT_PER_MILLION = 0.60
CACHE_READ_PER_MILLION = 0.20
MAX_CONTEXT_LENGTH = 1048576
MAX_OUTPUT_TOKENS = 4096  # the installed gateway's default, unchanged
KNOWN_USAGE_TERMS = {"prompt_tokens", "completion_tokens", "total_tokens",
                     "cache_read_tokens"}


def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)


task, ctx, number = json.load(sys.stdin)
if not (isinstance(task, str) and "Independently review" in task
        and isinstance(ctx, dict) and ctx.get("diff") and ctx.get("test_report")
        and isinstance(ctx.get("revision"), str)
        and len(ctx["revision"]) == 40
        and isinstance(number, str) and number.isdigit()):
    fail("the reviewer request did not match the gateway input contract")
if len(json.dumps(ctx)) > 550000:
    fail("the reviewer request context exceeded the transport bound")

project = os.environ.get("GATEWAY_PROJECT", "opensdr")
if project not in ("mainworks", "opensdr", "ohuck"):
    fail("unknown project label")
job = project + "-review-" + number + "-" + ctx["revision"]

# Verified model metadata and pricing contract, as the installed gateway
# checks it before every request.
meta = json.loads(Path(os.environ["GATEWAY_MODEL_META"]).read_text())
pricing = meta["pricing"]
if (meta["context_length"] > MAX_CONTEXT_LENGTH
        or not 0 < pricing["input_tokens"] <= 0.2
        or not 0 < pricing["output_tokens"] <= 0.6
        or pricing["cache_read_tokens"] > 0.2):
    fail("the model metadata did not satisfy the gateway pricing contract")

# ONE durable $1 job reservation per invocation: exclusive lock, append,
# flush, fsync. No refund, no duplicate.
reserved = Path(os.environ.get("GATEWAY_RESERVED_FILE", "reserved.jsonl"))
with open(reserved, "a", encoding="utf-8") as f:
    fcntl.flock(f.fileno(), fcntl.LOCK_EX)
    f.write(json.dumps({"job": job, "reserved_cents": 100}) + "\n")
    f.flush()
    os.fsync(f.fileno())
    fcntl.flock(f.fileno(), fcntl.LOCK_UN)

# The provider call is faked offline from recorded responses. Each gateway
# invocation is exactly one provider request; tests observe it via CALLS_FILE.
calls_file = os.environ.get("CALLS_FILE")
if calls_file:
    with open(calls_file, "a") as f:
        f.write("call\n")
responses = [Path(p) for p in os.environ["GATEWAY_RESPONSES"].split(":")]
usage_log = Path(os.environ["GATEWAY_USAGE_FILE"])
with usage_log.open("r", encoding="utf-8") as f:
    count = sum(1 for line in f if line.strip())
src = json.loads((responses[count] if count < len(responses) else responses[-1]).read_text())

choice = src["choices"][0]
finish_reason = choice["finish_reason"]
usage = src.get("usage")
cents = None
recorded = None
if isinstance(usage, dict) and not (set(usage) - KNOWN_USAGE_TERMS) \
        and isinstance(usage.get("prompt_tokens"), int) and not isinstance(usage.get("prompt_tokens"), bool) \
        and usage["prompt_tokens"] >= 0 and usage["prompt_tokens"] <= MAX_CONTEXT_LENGTH \
        and isinstance(usage.get("completion_tokens"), int) and not isinstance(usage.get("completion_tokens"), bool) \
        and usage["completion_tokens"] >= 0 and usage["completion_tokens"] <= MAX_OUTPUT_TOKENS:
    prompt = usage["prompt_tokens"]
    # Cache reads replace input billable tokens; they never add to them.
    billable_input = prompt - usage.get("cache_read_tokens", 0)
    cents = math.ceil(100 * (billable_input * INPUT_PER_MILLION
                             + usage["completion_tokens"] * OUTPUT_PER_MILLION) / 1e6)
    recorded = {"prompt_tokens": prompt,
                "completion_tokens": usage["completion_tokens"],
                "total_tokens": usage.get("total_tokens")}
else:
    # Missing, malformed or unknown-term usage is never priced by
    # assumption: the cost stays unknown and nothing is assumed.
    recorded = None

# Usage is recorded for every paid invocation, complete or truncated.
with usage_log.open("a", encoding="utf-8") as f:
    fcntl.flock(f.fileno(), fcntl.LOCK_EX)
    f.write(json.dumps({"job": job, "usage": recorded,
                        "finish_reason": finish_reason, "cents": cents}) + "\n")
    f.flush()
    os.fsync(f.fileno())
    fcntl.flock(f.fileno(), fcntl.LOCK_UN)

if finish_reason != "stop":
    fail("The reviewer reply ended at the provider output limit")
content = choice["message"]["content"]
if not content:
    fail("The provider returned no reply content")
print(content)
