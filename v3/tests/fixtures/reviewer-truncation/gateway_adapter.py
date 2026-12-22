#!/usr/bin/python3
"""Offline representative shared-gateway adapter (no network, no provider).

Stands in for the shared DeepInfra gateway behind scripts/gated-review.py:
it serves recorded provider responses (the JSON files next to this script),
applies the gateway's verified pricing contract, reads the provider
finish_reason and reports it to the launcher through MW_SPENT_FILE next to
the priced usage, and prints the reply content as the adapter protocol
requires.

Pricing contract, verified without credentials or network against the
installed gateway sources: review.py bills USD per million tokens with
input $0.20 and output $0.60 (cache reads $0.20 replace input billable
tokens and never add to them); gated-review.py admits at most 1048576
context tokens per request and keeps max_tokens at the default 4096. Usage
with unknown or missing terms is rejected, never priced by assumption:

    cents = ceil(100 * (prompt_tokens * 0.20 + completion_tokens * 0.60) / 1e6)

The provider responses are selected in order from GATEWAY_RESPONSES (a
colon-separated list of response JSON files); the last one repeats. The
gateway refuses a request whose price exceeds the single-request allowance
(MW_REQUEST_MAX_CENTS) with exit 75, its ordinary unavailable signal.

This file is a test fixture only; it never changes any installed gateway.
"""
import json
import math
import os
import sys
from pathlib import Path

INPUT_PER_MILLION = 0.20
OUTPUT_PER_MILLION = 0.60
MAX_CONTEXT_TOKENS = 1048576
MAX_OUTPUT_TOKENS = 4096
# The only usage terms the verified pricing contract prices or permits.
KNOWN_USAGE_TERMS = {"prompt_tokens", "completion_tokens", "total_tokens",
                     "cache_read_tokens"}

calls = Path(os.environ["CALLS_FILE"])
with calls.open("a") as f:
    f.write("call\n")
count = len(calls.read_text().splitlines())

responses = [Path(p) for p in os.environ["GATEWAY_RESPONSES"].split(":")]
src = json.loads((responses[count - 1] if count <= len(responses) else responses[-1]).read_text())

choice = src["choices"][0]
usage = src.get("usage")
if not isinstance(usage, dict):
    # No usable usage at all: fail closed with no usage report.
    sys.exit(1)
unknown = set(usage) - KNOWN_USAGE_TERMS
prompt = usage.get("prompt_tokens")
completion = usage.get("completion_tokens")
if unknown or isinstance(prompt, bool) or not isinstance(prompt, int) or prompt < 0 \
        or isinstance(completion, bool) or not isinstance(completion, int) or completion < 0:
    # Unknown pricing terms (for example cache_write_tokens) or missing or
    # noninteger counts: fail closed, no usage report at all.
    sys.exit(1)
if prompt > MAX_CONTEXT_TOKENS or completion > MAX_OUTPUT_TOKENS:
    sys.exit(1)
cents = math.ceil(100 * (prompt * INPUT_PER_MILLION + completion * OUTPUT_PER_MILLION) / 1e6)
allowance = int(os.environ.get("MW_REQUEST_MAX_CENTS", "0"))
if allowance and cents > allowance:
    # The gateway refuses a request the account cannot cover. It still
    # reports what the request would have cost, then exits 75, its
    # ordinary unavailable signal.
    Path(os.environ["MW_SPENT_FILE"]).write_text(json.dumps({
        "cents": cents,
        "finish_reason": choice["finish_reason"],
    }))
    sys.exit(75)

Path(os.environ["MW_SPENT_FILE"]).write_text(json.dumps({
    "cents": cents,
    "finish_reason": choice["finish_reason"],
}))

request = json.load(sys.stdin)
_ = request  # the prompt and schema are served from the recorded responses
print(choice["message"]["content"])
