#!/usr/bin/python3 -I
"""Offline tests for the trusted gateway-side review adapter.

Drives the real production entry point scripts/review-gateway.py against a
local mock gateway and a FAITHFUL mock of the installed trusted review
module. Faithful means the installed contract exactly:

- BUDGET_USD is the shared LIFETIME ceiling (default 5000), never a
  per-job cost;
- reserve(path, job) flocks the reserved.jsonl inode itself, checks the
  lifetime limit under that lock, appends {"utc", "job", "usd": 1} with
  fsync, and IMPLICITLY RETURNS None on success;
- reserve returns False when the job is already in the ledger, and raises
  SystemExit when the lifetime budget is exhausted.

No live provider is contacted: every request goes to a 127.0.0.1 server
this test owns, which is shut down in a finally block, and every child
process has a timeout.

The fixtures reproduce the installed gateway protocol exactly: stdin is
the JSON array [task, ctx, number], the catalog nests context_length and
pricing under each model's "metadata", and per-invocation spending is
tracked privately by the adapter, never by shared log position.

Covered: valid stop on all three projects, length then stop, repeated
length, duplicate invocation rejected without spending, simultaneous
DISTINCT jobs, simultaneous SAME job (the atomic check-and-reserve race),
the inode-lock interop counterexample, per-job dollar bound with
implausible usage, reserve returning False, SystemExit lifetime
rejection, missing/malformed usage, refusal, wrong revision, insufficient
lifetime budget, structurally bad provider answers, input validation,
defaults, and the ledger invariants: one dollar total reserved per job,
one usage record per paid call, zero partial verdicts, no live calls, no
sidecar lock file.

Run from v3/:  python3 tests/review-gateway.py
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ENTRY = HERE.parent / "scripts" / "review-gateway.py"

REVISION = "a" * 40
REVISION2 = "b" * 40

TASK = ("Independently review this candidate against the criteria. "
        "Reply with the exact JSON schema.")

TRUSTED_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash-1017"
TRUSTED_HOST = "https://api.deepinfra.com/v1/openai/"

# The FAITHFUL mock of the installed trusted review module: BUDGET_USD is
# the shared lifetime ceiling, reserve() returns None on success, False on
# a job already in the ledger, and raises SystemExit on lifetime
# rejection. Same inode lock on reserved.jsonl itself, same row shape.
REVIEW_PY = '''"""Faithful mock of the installed trusted gateway review module."""
import fcntl, json, os, time

BUDGET_USD = float(os.environ.get("REVIEW_MOCK_BUDGET_USD", "5000"))
model = os.environ.get("REVIEW_MOCK_MODEL", %r)
host = os.environ.get("REVIEW_MOCK_HOST", %r).rstrip("/") + "/"
LEDGER_DIR = os.environ["REVIEW_GATEWAY_LEDGER"]
RESERVE_CALLS = os.path.join(LEDGER_DIR, "reserve-calls")
RESERVE_ANSWER = os.environ.get("REVIEW_MOCK_RESERVE_ANSWER", "none")


def reserve(name, job):
    with open(os.path.join(LEDGER_DIR, "reserve-calls"), "a") as c:
        c.write(name + "\\n")
    path = os.path.join(LEDGER_DIR, name)
    with open(path, "a+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        f.seek(0)
        total = 0.0
        jobs = set()
        for line in f:
            line = line.strip()
            if line:
                row = json.loads(line)
                total += float(row["usd"])
                jobs.add(row["job"])
        if total + 1 > BUDGET_USD:
            raise SystemExit(3)
        if RESERVE_ANSWER == "false":
            return False  # the installed duplicate answer, no row written
        if job in jobs:
            f.seek(0, 2)
            return False
        f.seek(0, 2)
        f.write(json.dumps({"utc": time.time(), "job": job, "usd": 1}) + "\\n")
        f.flush()
        os.fsync(f.fileno())
    if RESERVE_ANSWER == "true":
        return True
    return None  # the installed contract: implicit None on success
''' % (TRUSTED_MODEL, TRUSTED_HOST)


def payload(number="17", revision=REVISION):
    return [TASK,
            {"diff": "--- a/x\n+++ b/x\n", "test_report": "all green",
             "revision": revision},
            number]


def verdict(revision=REVISION, v="approve"):
    return json.dumps({"revision": revision, "verdict": v,
                       "reason": "criteria hold"})


PRICING = {"input_tokens": 0.1, "output_tokens": 0.5,
           "cache_read_tokens": 0.0}


class Gateway:
    """Mock DeepInfra-compatible gateway with the nested metadata catalog."""

    def __init__(self, replies):
        self.replies = list(replies)
        self.requests = []
        self.pricing = dict(PRICING)
        self.context_length = 1048576
        self.nested = True
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.handler())
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()

    def handler(self):
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, code, body):
                data = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.path.endswith("/models"):
                    entry = {"id": TRUSTED_MODEL}
                    if outer.nested:
                        entry["metadata"] = {
                            "context_length": outer.context_length,
                            "pricing": outer.pricing}
                    else:
                        entry.update({"context_length": outer.context_length,
                                      "pricing": outer.pricing})
                    return self._send(200, {"data": [entry]})
                self._send(404, {})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                body = json.loads(self.rfile.read(length) or b"{}")
                outer.requests.append(body)
                if not outer.replies:
                    return self._send(500, {"error": "scripted out"})
                script = outer.replies.pop(0)
                if isinstance(script, int):
                    return self._send(script, {})
                finish, content = script[0], script[1]
                usage = script[2] if len(script) > 2 else \
                    {"prompt_tokens": 1200, "completion_tokens": 300}
                return self._send(200, {
                    "choices": [{"finish_reason": finish,
                                 "message": {"content": content}}],
                    "usage": usage})

        return H

    @property
    def url(self):
        return "http://127.0.0.1:%d/v1/openai/" % self.server.server_address[1]

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


class Case:
    """A private ledger directory with the adapter and trusted module."""

    def __init__(self):
        self.dir = tempfile.TemporaryDirectory(prefix="gw-test-")
        self.ledger = Path(self.dir.name)
        (self.ledger / "review-gateway.py").write_text(
            ENTRY.read_text())
        (self.ledger / "review.py").write_text(REVIEW_PY)

    def close(self):
        self.dir.cleanup()

    def entry(self):
        return str(self.ledger / "review-gateway.py")

    def env(self, **extra):
        env = dict(os.environ)
        env["REVIEW_GATEWAY_LEDGER"] = str(self.ledger)
        for k in ("REVIEW_MOCK_HOST", "REVIEW_MOCK_MODEL",
                  "REVIEW_MOCK_BUDGET_USD", "REVIEW_MOCK_RESERVE_ANSWER"):
            env.pop(k, None)
        env.update(extra)
        # The trusted review module owns the host; keep every request on
        # the mock server, never on the live gateway.
        if "REVIEW_GATEWAY_HOST" in extra:
            env["REVIEW_MOCK_HOST"] = extra["REVIEW_GATEWAY_HOST"]
        if "REVIEW_MOCK_HOST" not in env:
            raise AssertionError("tests must always pin the mock host")
        return env

    def run(self, argv, payload_obj, extra_env=None, timeout=30):
        return subprocess.run(
            [sys.executable, self.entry()] + argv,
            input=json.dumps(payload_obj), capture_output=True, text=True,
            env=self.env(**(extra_env or {})), timeout=timeout)

    def spawn(self, argv, env):
        return subprocess.Popen(
            [sys.executable, self.entry()] + argv,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, env=env)

    def reserved(self):
        return self.rows("reserved.jsonl")

    def usage_rows(self):
        return self.rows("usage.jsonl")

    def reserve_calls(self):
        p = self.ledger / "reserve-calls"
        if not p.exists():
            return []
        return [l for l in p.read_text().splitlines() if l.strip()]

    def rows(self, name):
        out = []
        p = self.ledger / name
        if p.exists():
            for line in p.read_text().splitlines():
                if line.strip():
                    out.append(json.loads(line))
        return out


fails = []


def check(name, condition, detail=""):
    if condition:
        print("ok   " + name)
    else:
        fails.append(name)
        print("FAIL " + name + ("  " + detail if detail else ""))


def job_of(project, number, revision):
    return "%s-review-%s-%s" % (project, number, revision)


def assert_one_dollar_one_usage_per_call(case, project, number, revision,
                                         calls, tag):
    rows = [r for r in case.reserved() if r["job"] == job_of(project, number, revision)]
    check(tag + ": exactly one reserved dollar for the job",
          len(rows) == 1 and rows[0]["usd"] == 1, repr(case.reserved()))
    usage = [r for r in case.usage_rows()
             if r["job"] == job_of(project, number, revision)]
    check(tag + ": one usage record per paid call",
          len(usage) == calls, repr(case.usage_rows()))
    check(tag + ": usage rows carry no cents and no finish reason",
          all("usd" not in json.dumps(r) and "finish" not in json.dumps(r)
              for r in usage))


def scenario_stop(project):
    case = Case()
    gw = Gateway([("stop", verdict())])
    try:
        done = case.run([project], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("stop/%s: exit 0" % project, done.returncode == 0, done.stderr)
        check("stop/%s: prints verdict" % project,
              done.stdout.strip() == verdict())
        check("stop/%s: array protocol reached provider" % project,
              len(gw.requests) == 1)
        check("stop/%s: system task preserved exactly" % project,
              gw.requests[0]["messages"][0]["content"] == TASK)
        check("stop/%s: ctx serialized exactly" % project,
              gw.requests[0]["messages"][1]["content"] ==
              json.dumps(payload()[1]))
        check("stop/%s: trusted model id used" % project,
              gw.requests[0]["model"] == TRUSTED_MODEL)
        check("stop/%s: 4096 cap" % project,
              gw.requests[0]["max_tokens"] == 4096)
        check("stop/%s: no sidecar lock file" % project,
              not (case.ledger / "reserved.jsonl.lock").exists())
        check("stop/%s: no private temp file left behind" % project,
              not list(case.ledger.glob("usage-*.jsonl")) and
              not list(case.ledger.glob("tmp*")))
        check("stop/%s: reserve called exactly once with absolute path" % project,
              case.reserve_calls() == [str(case.ledger / "reserved.jsonl")],
              repr(case.reserve_calls()))
        assert_one_dollar_one_usage_per_call(
            case, project, "17", REVISION, 1, "stop/" + project)
        check("stop/%s: reservation row shape matches trusted format" % project,
              case.reserved()[0].get("usd") == 1 and
              "utc" in case.reserved()[0], repr(case.reserved()))
    finally:
        gw.close()
        case.close()


def scenario_length_then_stop():
    case = Case()
    gw = Gateway([("length", "partial"), ("stop", verdict())])
    try:
        done = case.run(["mainworks"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("length-then-stop: exit 0", done.returncode == 0, done.stderr)
        check("length-then-stop: prints final verdict",
              done.stdout.strip() == verdict())
        check("length-then-stop: two paid calls", len(gw.requests) == 2)
        check("length-then-stop: retry carries the partial answer",
              any(m["role"] == "assistant" and m["content"] == "partial"
                  for m in gw.requests[1]["messages"]))
        check("length-then-stop: retry asks for shorter complete answer",
              any("shorter answer" in m["content"]
                  for m in gw.requests[1]["messages"] if m["role"] == "user"))
        check("length-then-stop: one reservation for both calls",
              len(case.reserved()) == 1 and len(case.reserve_calls()) == 1)
        assert_one_dollar_one_usage_per_call(
            case, "mainworks", "17", REVISION, 2, "length-then-stop")
    finally:
        gw.close()
        case.close()


def scenario_repeated_length():
    case = Case()
    gw = Gateway([("length", "partial"), ("length", "still cut")])
    try:
        done = case.run(["ohuck"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("repeated-length: exit 1", done.returncode == 1)
        check("repeated-length: nothing on stdout", done.stdout == "")
        check("repeated-length: exactly two calls", len(gw.requests) == 2)
        check("repeated-length: no traceback on stderr",
              "Traceback" not in done.stderr)
        assert_one_dollar_one_usage_per_call(
            case, "ohuck", "17", REVISION, 2, "repeated-length")
    finally:
        gw.close()
        case.close()


def scenario_duplicate_invocation():
    """A repeated invocation of one job must not spend against it again."""
    case = Case()
    gw = Gateway([("stop", verdict())])
    try:
        env = {"REVIEW_GATEWAY_HOST": gw.url, "REVIEW_GATEWAY_KEY": "test-key"}
        one = case.run(["opensdr"], payload(), env)
        two = case.run(["opensdr"], payload(), env)
        three = case.run(["opensdr"], payload(number="17"), env)
        check("duplicate: first invocation succeeds", one.returncode == 0,
              one.stderr)
        check("duplicate: second invocation fails closed",
              two.returncode == 1 and two.stdout == "", two.stderr)
        check("duplicate: third invocation also fails closed",
              three.returncode == 1 and three.stdout == "")
        check("duplicate: no extra paid calls", len(gw.requests) == 1)
        check("duplicate: reserve still called once in total",
              len(case.reserve_calls()) == 1, repr(case.reserve_calls()))
        check("duplicate: still one dollar total",
              [r["job"] for r in case.reserved()] ==
              [job_of("opensdr", "17", REVISION)] and
              len(case.reserved()) == 1, repr(case.reserved()))
        check("duplicate: one usage record total", len(case.usage_rows()) == 1)
    finally:
        gw.close()
        case.close()


def scenario_simultaneous():
    """Two DISTINCT jobs at once: each gets exactly one dollar of its own."""
    case = Case()
    gw = Gateway([("stop", verdict()), ("stop", verdict(REVISION2))])
    try:
        env = case.env(**{"REVIEW_GATEWAY_HOST": gw.url,
                          "REVIEW_GATEWAY_KEY": "test-key"})
        procs = [case.spawn([project], env)
                 for project in ("mainworks", "ohuck")]
        try:
            outs = [p.communicate(json.dumps(payload(number=n, revision=r)),
                                  timeout=30)
                    for p, (n, r) in zip(procs, [("1", REVISION),
                                                 ("2", REVISION2)])]
        finally:
            for p in procs:
                if p.poll() is None:
                    p.kill()
        codes = [p.returncode for p in procs]
        check("simultaneous: both exit 0", codes == [0, 0],
              repr([o[1] for o in outs]))
        check("simultaneous: each prints its own verdict",
              outs[0][0].strip() == verdict() and
              outs[1][0].strip() == verdict(REVISION2))
        jobs = sorted(r["job"] for r in case.reserved())
        check("simultaneous: one dollar per job, distinct jobs",
              jobs == sorted([job_of("mainworks", "1", REVISION),
                              job_of("ohuck", "2", REVISION2)]),
              repr(case.reserved()))
        usage_jobs = sorted(r["job"] for r in case.usage_rows())
        check("simultaneous: usage rows carry correct jobs, none stolen",
              usage_jobs == sorted([job_of("mainworks", "1", REVISION),
                                    job_of("ohuck", "2", REVISION2)]),
              repr(case.usage_rows()))
    finally:
        gw.close()
        case.close()


def scenario_simultaneous_same_job():
    """Two concurrent invocations of ONE job: exactly one reserves and pays.

    This is the reviewer's counterexample shape: both processes race
    through the duplicate check. The atomic check-and-reserve critical
    section must let exactly one of them reserve, pay once and print one
    verdict; the other fails closed with no provider call.
    """
    case = Case()
    gw = Gateway([("stop", verdict()), ("stop", verdict())])
    try:
        env = case.env(**{"REVIEW_GATEWAY_HOST": gw.url,
                          "REVIEW_GATEWAY_KEY": "test-key"})
        procs = [case.spawn(["opensdr"], env) for _ in range(2)]
        try:
            outs = [p.communicate(json.dumps(payload()), timeout=30)
                    for p in procs]
        finally:
            for p in procs:
                if p.poll() is None:
                    p.kill()
        codes = sorted(p.returncode for p in procs)
        check("same-job-race: exactly one exit 0", codes == [0, 1],
              repr(codes) + repr([o[1] for o in outs]))
        verdicts = [o[0].strip() for o in outs]
        check("same-job-race: exactly one verdict printed",
              sorted(r == verdict() for r in verdicts) == [False, True] or
              (verdicts[0] == verdict()) != (verdicts[1] == verdict()),
              repr(verdicts))
        check("same-job-race: exactly one paid call", len(gw.requests) == 1,
              repr(len(gw.requests)))
        check("same-job-race: exactly one reserved dollar",
              [r["job"] for r in case.reserved()] ==
              [job_of("opensdr", "17", REVISION)] and
              len(case.reserved()) == 1, repr(case.reserved()))
        check("same-job-race: one usage record",
              len(case.usage_rows()) == 1, repr(case.usage_rows()))
    finally:
        gw.close()
        case.close()


def scenario_lock_interop():
    """The reviewer's deterministic counterexample: hold the reserved.jsonl
    inode lock, start two same-job processes, release. Exactly one dollar,
    one paid call, one verdict."""
    import fcntl
    case = Case()
    gw = Gateway([("stop", verdict()), ("stop", verdict())])
    try:
        path = case.ledger / "reserved.jsonl"
        lock = open(path, "a+")
        procs = []
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            env = case.env(**{"REVIEW_GATEWAY_HOST": gw.url,
                              "REVIEW_GATEWAY_KEY": "test-key"})
            procs = [case.spawn(["opensdr"], env) for _ in range(2)]
            for p in procs:
                p.stdin.write(json.dumps(payload()))
                p.stdin.close()
            time.sleep(1.5)
            check("lock-interop: both wait while the inode lock is held",
                  all(p.poll() is None for p in procs))
            check("lock-interop: no sidecar lock created",
                  not (case.ledger / "reserved.jsonl.lock").exists())
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
            lock.close()
        try:
            outs = [p.communicate(timeout=30) for p in procs]
        finally:
            for p in procs:
                if p.poll() is None:
                    p.kill()
        codes = sorted(p.returncode for p in procs)
        check("lock-interop: exactly one success after release",
              codes == [0, 1], repr(codes) + repr(outs))
        check("lock-interop: exactly one verdict",
              sum(1 for o in outs if o[0].strip() == verdict()) == 1,
              repr([o[0] for o in outs]))
        check("lock-interop: exactly one paid call", len(gw.requests) == 1)
        check("lock-interop: exactly one reserved dollar",
              len(case.reserved()) == 1 and
              case.reserved()[0]["job"] == job_of("opensdr", "17", REVISION),
              repr(case.reserved()))
        check("lock-interop: one usage record", len(case.usage_rows()) == 1)
    finally:
        gw.close()
        case.close()


def scenario_per_job_bound():
    """A length finish whose usage is implausible for the verified bounds
    fails closed before any retry or further spend; the per-job maximum is
    explicitly one dollar, never the 5000-dollar lifetime ceiling."""
    case = Case()
    huge = {"prompt_tokens": 5000000, "completion_tokens": 300}
    gw = Gateway([("length", "partial", huge), ("stop", verdict())])
    try:
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("per-job-bound: implausible usage fails closed",
              done.returncode == 1 and done.stdout == "", done.stderr)
        check("per-job-bound: no retry after implausible usage",
              len(gw.requests) == 1 and len(case.usage_rows()) == 1)
        check("per-job-bound: still one reserved dollar",
              len(case.reserved()) == 1)
    finally:
        gw.close()
        case.close()


def scenario_reserve_false():
    """A reserve() that reports the job already reserved (False) fails
    closed instead of spending against a used reservation."""
    case = Case()
    gw = Gateway([("stop", verdict())])
    try:
        (case.ledger / "reserved.jsonl").write_text("")
        # Remove the adapter's own dedup target: pre-seed via a direct mock
        # answer flag instead, so reserve returns False on a fresh job.
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key",
                         "REVIEW_MOCK_RESERVE_ANSWER": "false"})
        check("reserve-false: fail closed",
              done.returncode == 1 and done.stdout == "", done.stderr)
        check("reserve-false: no provider call", gw.requests == [])
        check("reserve-false: no usage rows", case.usage_rows() == [])
    finally:
        gw.close()
        case.close()


def scenario_insufficient_budget():
    """An exhausted shared lifetime ceiling: the trusted reserve raises
    SystemExit; the adapter fails closed with a fixed reason, no provider
    call, no verdict, nothing spent."""
    case = Case()
    gw = Gateway([("stop", verdict())])
    try:
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key",
                         "REVIEW_MOCK_BUDGET_USD": "0"})
        check("insufficient-budget: exit 1", done.returncode == 1)
        check("insufficient-budget: no traceback", "Traceback" not in done.stderr,
              done.stderr)
        check("insufficient-budget: no provider call", gw.requests == [])
        check("insufficient-budget: no verdict", done.stdout == "")
        check("insufficient-budget: nothing reserved", case.reserved() == [])
        check("insufficient-budget: no usage rows", case.usage_rows() == [])
        # A sub-dollar remaining lifetime budget is also rejected by the
        # trusted reserve before any call.
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key",
                         "REVIEW_MOCK_BUDGET_USD": "0.5"})
        check("insufficient-budget: sub-dollar limit also rejected",
              done.returncode == 1 and gw.requests == [] and
              case.reserved() == [])
    finally:
        gw.close()
        case.close()


def scenario_missing_usage():
    case = Case()
    gw = Gateway([("stop", "text", None)])
    try:
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("missing-usage: fail closed", done.returncode == 1)
        check("missing-usage: no verdict printed", done.stdout == "")
        check("missing-usage: no second call", len(gw.requests) == 1)
        check("missing-usage: one dollar reserved", len(case.reserved()) == 1)
        check("missing-usage: paid call still logged once",
              len(case.usage_rows()) == 1 and
              case.usage_rows()[0]["usage"] is None)
    finally:
        gw.close()
        case.close()


def scenario_malformed_usage():
    for name, usage in (("boolean", {"prompt_tokens": True,
                                     "completion_tokens": 300}),
                        ("fractional", {"prompt_tokens": 1200.5,
                                        "completion_tokens": 300}),
                        ("string", {"prompt_tokens": "1200",
                                    "completion_tokens": 300}),
                        ("negative", {"prompt_tokens": -5,
                                      "completion_tokens": 300}),
                        ("absent", {"completion_tokens": 300}),
                        ("over-context", {"prompt_tokens": 1048577,
                                          "completion_tokens": 300}),
                        ("over-cap", {"prompt_tokens": 100,
                                      "completion_tokens": 4097})):
        case = Case()
        gw = Gateway([("stop", verdict(), usage)])
        try:
            done = case.run(["opensdr"], payload(),
                            {"REVIEW_GATEWAY_HOST": gw.url,
                             "REVIEW_GATEWAY_KEY": "test-key"})
            check("malformed-usage/%s: fail closed" % name,
                  done.returncode == 1 and done.stdout == "", done.stderr)
            check("malformed-usage/%s: exactly one paid call" % name,
                  len(gw.requests) == 1)
            check("malformed-usage/%s: no retry, no extra spend" % name,
                  len(case.usage_rows()) == 1)
        finally:
            gw.close()
            case.close()


def scenario_refusal():
    case = Case()
    gw = Gateway([("stop", "I cannot review this candidate.")])
    try:
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("refusal: exit 1, nothing approved", done.returncode == 1)
        check("refusal: no partial verdict on stdout", done.stdout == "")
        check("refusal: one paid call, one usage record",
              len(gw.requests) == 1 and len(case.usage_rows()) == 1)
        check("refusal: one dollar reserved", len(case.reserved()) == 1)
    finally:
        gw.close()
        case.close()


def scenario_whitespace_reason():
    case = Case()
    gw = Gateway([("stop", json.dumps({"revision": REVISION,
                                       "verdict": "approve",
                                       "reason": "   \n  "}))])
    try:
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("whitespace-reason: exit 1", done.returncode == 1)
        check("whitespace-reason: nothing printed", done.stdout == "")
    finally:
        gw.close()
        case.close()


def scenario_wrong_revision():
    case = Case()
    gw = Gateway([("stop", verdict(revision="c" * 40))])
    try:
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("wrong-revision: exit 1", done.returncode == 1)
        check("wrong-revision: nothing printed", done.stdout == "")
        check("wrong-revision: one dollar, one usage record",
              len(case.reserved()) == 1 and len(case.usage_rows()) == 1)
    finally:
        gw.close()
        case.close()


def scenario_structurally_bad_answer():
    """choices[0] not an object must give a fixed safe reason, not a crash."""
    case = Case()

    def make_raw_handler(body):
        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, code, payload_body):
                data = json.dumps(payload_body).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.path.endswith("/models"):
                    return self._send(200, {"data": [{
                        "id": TRUSTED_MODEL,
                        "metadata": {"context_length": 1048576,
                                     "pricing": PRICING}}]})
                self._send(404, {})

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                self._send(200, body)

        return H

    server = ThreadingHTTPServer(("127.0.0.1", 0), make_raw_handler(
        {"choices": ["not-an-object"],
         "usage": {"prompt_tokens": 10, "completion_tokens": 10}}))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        url = "http://127.0.0.1:%d/v1/openai/" % server.server_address[1]
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("bad-answer-shape: exit 1", done.returncode == 1)
        check("bad-answer-shape: no traceback", "Traceback" not in done.stderr,
              done.stderr)
        check("bad-answer-shape: no output", done.stdout == "")
        check("bad-answer-shape: usage still logged for the paid call",
              len(case.usage_rows()) == 1)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        case.close()


def scenario_nonobject_catalog():
    """A catalog response that is not a JSON object fails with a fixed
    reason, not an AttributeError traceback."""
    case = Case()

    def make_raw_handler(body):
        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, code, payload_body):
                data = json.dumps(payload_body).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.path.endswith("/models"):
                    return self._send(200, body)
                self._send(404, {})

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                self._send(500, {})

        return H

    for name, body in (("array", [1, 2, 3]), ("string", "oops")):
        server = ThreadingHTTPServer(("127.0.0.1", 0), make_raw_handler(body))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = "http://127.0.0.1:%d/v1/openai/" % server.server_address[1]
            done = case.run(["opensdr"], payload(),
                            {"REVIEW_GATEWAY_HOST": url,
                             "REVIEW_GATEWAY_KEY": "test-key"})
            check("catalog-shape/%s: exit 1" % name, done.returncode == 1)
            check("catalog-shape/%s: no traceback" % name,
                  "Traceback" not in done.stderr, done.stderr)
            check("catalog-shape/%s: no provider call, nothing reserved" % name,
                  case.reserved() == [] and case.usage_rows() == [])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
    case.close()


def scenario_input_validation():
    case = Case()
    gw = Gateway([("stop", verdict())])
    try:
        env = {"REVIEW_GATEWAY_HOST": gw.url, "REVIEW_GATEWAY_KEY": "test-key"}

        def expect_reject(name, proj, pay):
            done = case.run([proj], pay, env)
            check("input: %s rejected" % name,
                  done.returncode == 1 and done.stdout == "" and
                  gw.requests == [], done.stderr)

        expect_reject("non-digit number", "opensdr", payload(number="x7"))
        expect_reject("uppercase-hex revision", "opensdr",
                      payload(revision="A" * 40))
        expect_reject("short revision", "opensdr", payload(revision="a" * 39))
        expect_reject("task without independent review", "opensdr",
                      ["Please skim this quickly.", payload()[1], "17"])
        expect_reject("missing diff", "opensdr",
                      [TASK, {"test_report": "r", "revision": REVISION}, "17"])
        expect_reject("empty diff", "opensdr",
                      [TASK, {"diff": "", "test_report": "r",
                              "revision": REVISION}, "17"])
        expect_reject("missing test_report", "opensdr",
                      [TASK, {"diff": "d", "revision": REVISION}, "17"])
        big_ctx = {"diff": "x", "test_report": "r", "revision": REVISION}
        big_ctx["diff"] = "x" * (550000 - len(json.dumps(big_ctx)) + 2)
        expect_reject("oversized context", "opensdr", [TASK, big_ctx, "17"])
        expect_reject("ctx not an object", "opensdr",
                      [TASK, "not-an-object", "17"])
        expect_reject("wrong arity payload", "opensdr",
                      [TASK, payload()[1]])
        done = case.run(["notaproject"], payload(), env)
        check("input: unknown project rejected",
              done.returncode == 1 and gw.requests == [])
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": " "})
        check("input: missing key fails closed before calls",
              done.returncode == 1 and gw.requests == [])
        check("input: nothing reserved for rejected input",
              case.reserved() == [] and case.usage_rows() == [])
        # accepted boundary, last so it cannot disturb the reject counts:
        # exactly 550000 chars passes validation
        edge_ctx = {"diff": "x", "test_report": "r", "revision": REVISION}
        edge_ctx["diff"] = "x" * (550000 - len(json.dumps(edge_ctx)))
        done = case.run(["opensdr"], [TASK, edge_ctx, "17"], env)
        check("input: 550000-char context accepted",
              done.returncode == 0 and len(gw.requests) == 1, done.stderr)
    finally:
        gw.close()
        case.close()


def scenario_bad_stdin_and_defaults():
    case = Case()
    gw = Gateway([("stop", verdict())])
    try:
        env = case.env(**{"REVIEW_GATEWAY_HOST": gw.url,
                          "REVIEW_GATEWAY_KEY": "test-key"})
        done = subprocess.run(
            [sys.executable, case.entry()], input="{not json",
            capture_output=True, text=True, timeout=30, env=env)
        check("defaults: bad stdin exits 1", done.returncode == 1)
        done = subprocess.run(
            [sys.executable, case.entry()],
            input=json.dumps(payload()), capture_output=True, text=True,
            timeout=30, env=env)
        check("defaults: argv defaults to opensdr",
              done.returncode == 0 and
              case.reserved()[0]["job"].startswith("opensdr-review-"),
              done.stderr)
        # The dict protocol of the rejected candidate must NOT be accepted.
        done = subprocess.run(
            [sys.executable, case.entry(), "opensdr"],
            input=json.dumps({"task": TASK, "ctx": payload()[1],
                              "number": "17"}),
            capture_output=True, text=True, timeout=30, env=env)
        check("defaults: dict payload rejected (array protocol required)",
              done.returncode == 1 and done.stdout == "", done.stderr)
        check("defaults: no extra paid calls", len(gw.requests) == 1)
    finally:
        gw.close()
        case.close()


def scenario_nested_metadata_required():
    """A flat catalog entry (as the rejected candidate assumed) must fail."""
    case = Case()
    gw = Gateway([("stop", verdict())])
    gw.nested = False
    try:
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("nested-catalog: flat entry fails closed",
              done.returncode == 1 and done.stdout == "", done.stderr)
        check("nested-catalog: no provider call", gw.requests == [])
        check("nested-catalog: nothing reserved", case.reserved() == [])
    finally:
        gw.close()
        case.close()


def scenario_oversized_context_length_metadata():
    """A model whose verified context exceeds the accepted bound fails."""
    case = Case()
    gw = Gateway([("stop", verdict())])
    gw.context_length = 1048577
    try:
        done = case.run(["opensdr"], payload(),
                        {"REVIEW_GATEWAY_HOST": gw.url,
                         "REVIEW_GATEWAY_KEY": "test-key"})
        check("context-bound: unbounded model fails closed",
              done.returncode == 1 and done.stdout == "")
        check("context-bound: no provider call", gw.requests == [])
    finally:
        gw.close()
        case.close()


def main():
    for project in ("mainworks", "opensdr", "ohuck"):
        scenario_stop(project)
    scenario_length_then_stop()
    scenario_repeated_length()
    scenario_duplicate_invocation()
    scenario_simultaneous()
    scenario_simultaneous_same_job()
    scenario_lock_interop()
    scenario_per_job_bound()
    scenario_reserve_false()
    scenario_insufficient_budget()
    scenario_missing_usage()
    scenario_malformed_usage()
    scenario_refusal()
    scenario_whitespace_reason()
    scenario_wrong_revision()
    scenario_structurally_bad_answer()
    scenario_nonobject_catalog()
    scenario_input_validation()
    scenario_bad_stdin_and_defaults()
    scenario_nested_metadata_required()
    scenario_oversized_context_length_metadata()
    print()
    if fails:
        print("FAILED: " + ", ".join(fails))
        return 1
    print("all gateway adapter checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
