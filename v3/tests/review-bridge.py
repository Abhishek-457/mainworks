#!/usr/bin/python3 -I
"""Offline end-to-end tests for the trusted shared review entry point.

Covers scripts/entry.py in both modes, with no network, no real provider
and no real credentials. entry.py is deployed the way it is installed —
copied into a temporary operator path TOGETHER with the real shared reply
module (scripts/review_reply.py, so the install speaks ONE reply contract
including the structured findings protocol) and a faithful mock of the
trusted review module (BUDGET_USD lifetime ceiling; reserve() flocking the
reserved.jsonl inode, appending {"utc", "job", "usd": 1} with fsync,
returning None on success and False on an already-reserved job) — and then
driven:

- `entry.py probe` with EMPTY stdin: prints ONE bare decimal (real
  Mainworks subscriptions/probe reads stdout with Number(...)) — the
  remaining lifetime USD of the existing shared reservation ledger
  (reserved.jsonl rows) against the trusted module's lifetime ceiling,
  with only HOME and PATH forwarded, no provider call, no ledger write,
  no ledger creation and no `__pycache__/` dropped into the deploy
  directory. THE PROBE NEEDS NO KEY: it makes no provider call, so the
  lifetime figure is honest with or without a configured key. READINESS
  IS A SEPARATE CHECK, asserted here on the adapter: with no usable
  operator key anywhere it fails closed (exit 1) before any provider
  call or ledger write. The probe still fails closed on a missing
  module, a missing usable lifetime budget or an unusable row.
- `entry.py adapter <project>` (and the drop-in `entry.py <project>`
  gateway argv shape) driven by the REAL shared launcher
  (scripts/review-launcher) through REVIEWER_ADAPTER, against a local fake
  provider on 127.0.0.1 (catalog with nested metadata plus scripted
  chat/completions responses), for all three project labels — mainworks,
  opensdr and ohuck. The project argv is always forwarded explicitly. The
  launcher protocol (structured findings replies, REVIEW_GATEWAY_REPLY=
  structured on the launcher path) and the gateway [task, ctx, number]
  protocol (legacy three-key verdicts, the installed default) are both
  exercised through the same adapter.
- THE REAL CALLER CONTRACT: the installed paid_gateway launches the
  adapter as `python3 -I <adapter> <project>` with the subprocess
  environment built FROM SCRATCH (HOME and PATH only), cwd set to the
  gateway's own directory, and stdin [task, ctx, number] in the observed
  real shape — task carries the instructions only, ctx carries the frozen
  briefing (revision, paths, files, diff, test_report), number is the
  launch number. The tests build that payload in exactly that shape and
  drive it through a subprocess with exactly that environment and cwd.
- OUTBOUND PROVIDER CONTENT is asserted, not just mock output: the ctx
  sentinels — the candidate diff sentinel AND the accepted test report
  sentinel — must appear in the provider user message on the first
  request AND on the length-retry request. A placeholder instead of the
  real context is a failure.
- GATEWAY-PROTOCOL VERDICT VALIDATION: under the gateway contract an exit
  0 with output means a COMPLETE, well-shaped, revision-bound verdict and
  nothing else. A verdict naming another revision, a whitespace-only
  reason and non-JSON prose each exit 1 with EMPTY stdout, no settled
  marker and no second provider call — the same fail-closed contract as
  the installed adapter.
- GATEWAY-PROTOCOL READ TURNS with DISTINCT gateway cwd and candidate
  roots: reads are served ONLY from sources bound to the job — the
  caller's snapshot inside the validated ctx (`files`), the trusted
  launcher's forwarded per-invocation candidate_root, and the operator's
  per-invocation binding, which under the real caller can ONLY reach the
  adapter through the private HOME configuration file
  ($HOME/.config/mw-review/candidate-root/<job>; the checkout's git HEAD
  must VERIFIABLY equal the assigned revision). A gateway-directory
  marker file requested by name must NEVER reach the provider. ONLY
  COMMITTED BYTES ARE SERVED: files come out of the git object database
  as regular blobs tracked at the verified revision, so a DIRTY tracked
  file yields its committed content, an untracked file and a `.git/config`
  request fail closed, and no working-tree or repository metadata bytes
  ever reach the provider. FAIL CLOSED ON MISSING EVIDENCE: a requested
  path that no bound source can provide closes the launch with exit 1,
  NO verdict, NO settled marker and NO second provider call. A read
  request is never printed as a verdict and never settles the job; the
  whole multi-turn review stays inside ONE per-job USD 1 reservation.
- PER-INVOCATION BINDING: the per-job HOME binding file
  candidate-root/<job> takes precedence over the legacy single-review
  file, so concurrent reviews of different projects or revisions each
  read their own verified checkout — two jobs bound to two different
  trees, alive at the same time, are each served exactly their own tree.
- Credential bridge: with the operator key present ONLY in the private
  HOME key file ($HOME/.config/mw-review/key), never in the environment —
  the environment the real paid_gateway forwards is HOME and PATH only.
- Job identity and duplicate protection: every turn of one job keeps the
  same job id (project-review-<MW_ID>-<revision>), ONE {"utc","job","usd"}
  reservation per job no matter how many paid calls, one usage row
  {"job","usage"} per paid call, the per-job dollar bound computed from
  the EXACT serialized request body refuses a request above the
  reservation BEFORE it is sent, the bound check and the usage-row record
  share ONE exclusive ledger-directory critical section (a concurrent
  same-job writer between check and record still cannot push the job past
  the dollar — the record sees its row and the launch fails closed), and
  a replay of an identical successful gateway-protocol request after the
  verdict — an APPROVE or a REJECT — is refused with NO second provider
  call and NO second verdict.
- SAME-JOB INVOCATION EXCLUSION ACROSS PROCESSES: two overlapping
  same-token invocations of one job race for a per-job lease held across
  the WHOLE invocation (check -> catalog -> provider call -> record ->
  settle), so only ONE ever reaches the provider: a barrier inside the
  fake provider's chat handler counts ACTUAL chat calls from two real
  subprocesses and asserts one chat call, one verdict, one settled row
  and at most 100 accounted cents even with 99 preloaded one-cent rows.
- Read turns under the launcher contract before the final verdict:
  requested file contents reach the provider inside the same reservation,
  a read request is never a verdict, a COMPLETE multi-read-turn review of
  a realistically sized candidate (60 KiB files, several turns) stays
  inside the SAME per-job USD 1 reservation, reads past the bound end
  with no verdict, a wrong-revision read request falls to the strict
  verdict shape check and its format repair, and a symlink pointing
  OUTSIDE the checkout cannot be provided. MW_SPENT_FILE reports each
  invocation's OWN cost delta, never the cumulative job spend — and a
  turn whose usage cannot be PROVEN reports nothing, retaining the
  launcher's worst-case reservation.
- Truncation recovery applies on EVERY turn by exactly ONE mechanism: the
  adapter retries a length finish in-invocation ONLY for gateway-protocol
  callers (no MW_SPENT_FILE) — on the first call AND after a read turn —
  while under the launcher contract it reports the typed truncation
  immediately with its proven cost so far, and the LAUNCHER retries
  within the same reservation. The #6091 structured findings protocol and
  blocking-reason checks keep passing unchanged (tests/review-launcher.py
  on this same merged tree); the #6102 gateway adapter contract keeps
  passing unchanged (tests/review-gateway.py).
- Cached prompt tokens are charged at the catalog's cache_read_tokens
  rate, never silently at zero.
- Failure and expiry: an unknown usage term fails closed, a provider that
  never answers is bounded by the remaining caller time, and a corrupt
  line in the shared usage.jsonl never fails an unrelated job.
- Isolation: the operator key and private configuration never appear in
  MW_SPENT_FILE, usage rows, reservation rows or any printed channel.

Run from v3/:  python3 tests/review-bridge.py
"""
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent / "scripts"
ENTRY = SCRIPTS / "entry.py"
LAUNCHER = SCRIPTS / "review-launcher"
REVIEW_REPLY = SCRIPTS / "review_reply.py"

REVISION = "0123456789abcdef0123456789abcdef01234567"
OTHER = "fedcba9876543210fedcba9876543210fedcba98"
MODEL = "deepseek-ai/DeepSeek-V3"
KEY = "test-operator-key-not-secret"
CONTEXT_LENGTH = 1048576
PRICING = {"input_tokens": 0.2, "output_tokens": 0.6,
           "cache_read_tokens": 0.0}


def sverdict(revision=REVISION, verdict="approve",
             reason="criteria hold", blocking=None):
    """A consistent STRUCTURED verdict (the #6091 protocol the shared
    launcher requests): the decision follows the blocking findings."""
    if blocking is None:
        blocking = [] if verdict == "approve" else ["the board drops entries"]
    return json.dumps({"revision": revision,
                       "findings": ["reviewed the candidate"],
                       "blocking": blocking, "verdict": verdict,
                       "reason": reason})


def sread(revision, paths):
    return json.dumps({"revision": revision, "read": list(paths)})


def legverdict(revision=REVISION, verdict="approve", reason="criteria hold"):
    """A legacy three-key verdict: the installed gateway contract's default
    reply shape (the gateway tests below run without REVIEW_GATEWAY_REPLY)."""
    return json.dumps({"revision": revision, "verdict": verdict,
                       "reason": reason})


VERDICT = sverdict()  # structured, launcher-driven runs
LEGACY_VERDICT = json.dumps({"revision": REVISION, "verdict": "approve",
                             "reason": "criteria hold"})  # gateway default
LEGACY_REJECT = json.dumps({"revision": REVISION, "verdict": "reject",
                            "reason": "the board drops entries"})
READ_REQUEST = sread(REVISION, ["src/secret.txt"])

REVIEW_PY = '''"""Faithful mock of the installed trusted review module."""
import fcntl, json, os, time

BUDGET_USD = float(os.environ.get("REVIEW_MOCK_BUDGET_USD", "5000"))
model = os.environ.get("REVIEW_MOCK_MODEL", "")
host = os.environ.get("REVIEW_MOCK_HOST", "").rstrip("/") + "/"
LEDGER_DIR = os.environ.get("REVIEW_GATEWAY_LEDGER", "")


def reserve(name, job):
    path = os.path.join(LEDGER_DIR, name)
    with open(path, "a+") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        try:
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
            if job in jobs:
                return False
            f.seek(0, 2)
            f.write(json.dumps({"utc": time.time(), "job": job, "usd": 1}) + "\\n")
            f.flush()
            os.fsync(f.fileno())
        finally:
            fcntl.flock(f.fileno(), fcntl.LOCK_UN)
    return None
'''


class FakeProvider:
    """A 127.0.0.1 fake gateway: catalog plus scripted completions.

    hook, when set, is invoked inside the POST handler before the request
    is recorded — a faithful stand-in for a CONCURRENT WRITER of the
    shared ledger acting between the adapter's bound check and its
    usage-row record.

    barrier, when set to an integer N, makes every chat handler wait up
    to 2 seconds for N requests to be in flight AT THE SAME TIME — the
    observable of two processes genuinely issuing overlapping provider
    calls. After the wait elapses the handler proceeds; the test asserts
    on the ACTUAL number of chat calls that arrived.
    """

    def __init__(self, responses, delay=0.0, pricing=None):
        self.responses = list(responses)
        self.delay = delay
        self.requests = []
        self.lock = threading.Lock()
        self.pricing = pricing or PRICING
        self.hook = None
        self.barrier = None
        self.inflight = 0
        self.cv = threading.Condition()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, code, body):
                raw = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if not self.path.endswith("/models"):
                    self._send(404, {"error": "not found"})
                    return
                self._send(200, {"data": [{"id": MODEL, "object": "model",
                                           "metadata": {
                                               "context_length": CONTEXT_LENGTH,
                                               "pricing": outer.pricing}}]})

            def do_POST(self):
                if not self.path.endswith("/chat/completions"):
                    self._send(404, {"error": "not found"})
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length))
                with outer.lock:
                    if outer.hook is not None:
                        outer.hook()
                    outer.requests.append(body)
                    index = min(len(outer.requests) - 1, len(outer.responses) - 1)
                    response = outer.responses[index]
                if outer.barrier is not None:
                    deadline = time.monotonic() + 2.0
                    with outer.cv:
                        outer.inflight += 1
                        outer.cv.notify_all()
                        while outer.inflight < outer.barrier \
                                and time.monotonic() < deadline:
                            outer.cv.wait(max(0.0, deadline - time.monotonic()))
                        outer.inflight -= 1
                        outer.cv.notify_all()
                if outer.delay:
                    time.sleep(outer.delay)
                self._send(200, response)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()

    @property
    def host(self):
        return "http://127.0.0.1:%d/v1/openai/" % self.server.server_address[1]

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


def response(content, finish_reason="stop", prompt=5100, completion=180,
             usage=None):
    if usage is None:
        usage = {"prompt_tokens": prompt, "completion_tokens": completion,
                 "total_tokens": prompt + completion}
    return {"model": MODEL,
            "choices": [{"index": 0,
                         "message": {"role": "assistant", "content": content},
                         "logprobs": None, "finish_reason": finish_reason,
                         "stop_reason": None}],
            "usage": usage}


def deploy(tmp):
    """Deploy entry.py together with the real shared reply module and the
    mock trusted review module, exactly like one operator-controlled path."""
    home = Path(tmp, "deploy")
    home.mkdir()
    shutil.copy(ENTRY, home / "entry.py")
    shutil.copy(REVIEW_REPLY, home / "review_reply.py")
    (home / "review.py").write_text(REVIEW_PY)
    ledger = Path(tmp, "ledger")
    ledger.mkdir()
    return home, ledger


def install_key_file(tmp):
    """The account's private key file under HOME (the paid_gateway only
    forwards HOME and PATH; the key is not in the environment)."""
    key_dir = Path(tmp, ".config", "mw-review")
    key_dir.mkdir(parents=True, exist_ok=True)
    (key_dir / "key").write_text(KEY + "\n")


def commit_tree(tree, message="base"):
    subprocess.run(["git", "-C", str(tree), "add", "."], check=True,
                   timeout=30)
    subprocess.run(["git", "-C", str(tree), "-c", "user.name=T",
                    "-c", "user.email=t@l", "-c", "commit.gpgsign=false",
                    "commit", "-qm", message], check=True, timeout=30)
    head = subprocess.run(["git", "-C", str(tree), "rev-parse", "HEAD"],
                          capture_output=True, text=True, check=True,
                          timeout=30).stdout.strip()
    return head


def tree_head(tree):
    return subprocess.run(["git", "-C", str(tree), "rev-parse", "HEAD"],
                          capture_output=True, text=True, check=True,
                          timeout=30).stdout.strip()


def fresh_tree():
    tree = Path(tempfile.mkdtemp(prefix="mw-bridge-tree-"), "tree")
    (tree / "src").mkdir(parents=True)
    (tree / "src" / "secret.txt").write_text("MARKER-ONLY-IN-FILE\n")
    subprocess.run(["git", "init", "-q", "-b", "main", str(tree)], check=True,
                   timeout=30)
    commit_tree(tree)
    return tree


def write_binding(tmp, job, tree):
    """Write the PER-INVOCATION private HOME binding file for one job."""
    binding_dir = Path(tmp, ".config", "mw-review", "candidate-root")
    binding_dir.mkdir(parents=True, exist_ok=True)
    (binding_dir / job).write_text(str(tree) + "\n")


def launcher_env(tmp, home, ledger, project, *, max_cents="100", extra=None,
                 key_file=False, revision=None):
    """The launcher environment. HOME and PATH are always forwarded; the
    operator key travels only in the private runtime environment or in the
    private HOME key file, never in the checkout. The shared launcher set
    requests the structured findings protocol, so the adapter is told to
    validate structured verdicts (one reply contract across the install)."""
    revision = revision or REVISION
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(tmp),
        "MW_REVISION": revision,
        "MW_TITLE": "Add a board",
        "MW_CRITERIA": "The board lists entries",
        "MW_BASE": revision,
        "MW_ID": "7",
        "MW_MAX_CENTS": max_cents,
        "REVIEWER_ADAPTER": " ".join([
            sys.executable, str(home / "entry.py"), "adapter", project]),
        "REVIEW_GATEWAY_LEDGER": str(ledger),
        "REVIEW_GATEWAY_REPLY": "structured",
        "REVIEW_MOCK_MODEL": MODEL,
        "REVIEW_MOCK_HOST": "SET-BELOW",
    }
    if not key_file:
        env["REVIEW_GATEWAY_KEY"] = KEY
    env.update(extra or {})
    return env


def jsonl(path):
    # Tolerant: the shared usage log may hold corrupt lines from any
    # writer; the tests count the readable rows.
    rows = []
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except ValueError:
            pass
    return rows


def expect(label, done, code, *, reason=None, calls=None, ledger=None,
           spent=None):
    assert done.returncode == code, \
        "%s: exit %d != %d\nstdout:\n%s\nstderr:\n%s" % (
            label, done.returncode, code, done.stdout[-2000:],
            done.stderr[-2000:])
    out = done.stdout + done.stderr
    if reason:
        assert reason in out, "%s: missing %r in\n%s" % (label, reason, out[-2000:])
    if calls is not None:
        rows = jsonl(Path(ledger, "usage.jsonl"))
        assert len(rows) == calls, "%s: %d usage rows, expected %d\n%s" % (
            label, len(rows), calls, rows)
    if spent is not None:
        jobs = jsonl(Path(ledger, "reserved.jsonl"))
        total = sum(float(j["usd"]) for j in jobs)
        assert len({j["job"] for j in jobs}) == 1, jobs
        assert total == spent, "%s: reserved %r != %s" % (label, total, spent)
    print("ok " + label)
    return out


def gateway_payload(diff="the candidate diff", report="the accepted report",
                    files=None, revision=None, number=7):
    """The payload in the REAL installed paid_gateway shape, as observed on
    the actual caller: a [task, ctx, number] array where task carries the
    instructions only (never the candidate content) and ctx is the frozen
    briefing the caller built — revision, paths, files, diff, test_report.
    The candidate diff and test report live ONLY in the ctx, exactly as on
    the real caller; the tests assert they still reach the provider."""
    ctx = {"revision": revision or REVISION, "paths": ["v3/README.md"],
           "diff": diff, "test_report": report}
    if files is not None:
        ctx["files"] = files
    return json.dumps([
        "Independently review the candidate revision against the criteria."
        "\nCriteria: The board lists entries.",
        ctx,
        number,
    ])


def gateway_env(tmp, home, ledger, provider, *, extra=None):
    env = {
        "PATH": os.environ["PATH"], "HOME": str(tmp),
        "REVIEW_GATEWAY_KEY": KEY,
        "REVIEW_GATEWAY_LEDGER": str(ledger),
        "REVIEW_MOCK_MODEL": MODEL,
        "REVIEW_MOCK_HOST": provider.host,
    }
    env.update(extra or {})
    return env


# ----------------------------------------------------------------- probe

print("stage probe")

tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-probe-"))
home, ledger = deploy(tmp)
install_key_file(tmp)

# HOME and PATH only: the default ledger directory is the deploy directory.
# The key is reachable only through the private HOME key file — exactly the
# forwarded environment of the real paid_gateway.
probe_env = {"PATH": os.environ["PATH"], "HOME": str(tmp)}
done = subprocess.run(
    ["/usr/bin/python3", "-I", str(home / "entry.py"), "probe"],
    input="", capture_output=True, text=True, env=probe_env, timeout=30)
assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
# Real Mainworks subscriptions/probe reads stdout with Number(...): ONE
# bare decimal, nothing else.
assert done.stdout.strip() == "5000.00", repr(done.stdout)
assert done.stdout.count("\n") == 1, repr(done.stdout)
assert not (ledger / "usage.jsonl").exists(), "no provider artifacts"
assert not (home / "__pycache__").exists(), \
    "the probe must not write __pycache__ into the deploy directory"
print("ok probe prints one bare decimal with only HOME and PATH forwarded")

# The probe makes NO provider call, so it needs NO key: with NO operator
# key anywhere it still prints the honest lifetime figure. READINESS is a
# separate, adapter-side check (asserted right after).
lonely = Path(tmp, "lonely")
lonely.mkdir()
shutil.copy(ENTRY, lonely / "entry.py")
(lonely / "review.py").write_text(REVIEW_PY)
nokey_home = Path(tmp, "nokey-home")
nokey_home.mkdir()
done = subprocess.run(
    ["/usr/bin/python3", "-I", str(lonely / "entry.py"), "probe"],
    input="", capture_output=True, text=True,
    env={"PATH": os.environ["PATH"], "HOME": str(nokey_home)}, timeout=30)
assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
assert done.stdout.strip() == "5000.00", repr(done.stdout)
print("ok the key-free probe still reports the honest lifetime USD")

# READINESS (separate check): the ADAPTER with no key anywhere fails
# closed before any provider call or ledger write.
lhome, lledger = deploy(Path(tempfile.mkdtemp(prefix="mw-bridge-ready-")))
done = subprocess.run(
    [sys.executable, str(lhome / "entry.py"), "adapter", "mainworks"],
    input=json.dumps({"prompt": "Independently review.",
                      "schema": {}, "revision": REVISION}),
    capture_output=True, text=True, timeout=30,
    env={"PATH": os.environ["PATH"], "HOME": str(nokey_home), "MW_ID": "7",
         "REVIEW_GATEWAY_LEDGER": str(lledger),
         "REVIEW_MOCK_MODEL": MODEL,
         "REVIEW_MOCK_HOST": "http://127.0.0.1:1/v1/openai/"})
assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
assert "operator key" in done.stderr, done.stderr
assert done.stdout == "", done.stdout
assert not (lledger / "usage.jsonl").exists()
assert not (lledger / "reserved.jsonl").exists()
print("ok readiness is the adapter's fail-closed key lookup: no key, no"
      " call, no ledger write")

# An existing ledger with rows: remaining lifetime USD, read-only.
rows = "".join(json.dumps({"utc": 1, "job": "mainworks-review-7-" + REVISION,
                           "usd": 1}) + "\n"
               for _ in range(3))
reserved = Path(home, "reserved.jsonl")  # the probe's default ledger directory
reserved.write_text(rows)
before = reserved.read_bytes()
done = subprocess.run(
    ["/usr/bin/python3", "-I", str(home / "entry.py"), "probe"],
    input="", capture_output=True, text=True, env=probe_env, timeout=30)
assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
assert float(done.stdout.strip()) == 4997.0, repr(done.stdout)
assert reserved.read_bytes() == before, "the probe must never write the ledger"
assert not (home / "__pycache__").exists(), "no __pycache__ beside the module"
print("ok probe reports remaining lifetime USD from the existing shared ledger")

# An explicit ledger directory and fractional rows.
ledger2 = Path(tmp, "ledger2")
ledger2.mkdir()
Path(ledger2, "reserved.jsonl").write_text(
    json.dumps({"utc": 1, "job": "j1", "usd": 0.5}) + "\n")
probe_env2 = dict(probe_env, REVIEW_GATEWAY_LEDGER=str(ledger2))
done = subprocess.run(
    ["/usr/bin/python3", "-I", str(home / "entry.py"), "probe"],
    input="", capture_output=True, text=True, env=probe_env2, timeout=30)
assert done.returncode == 0 and float(done.stdout.strip()) == 4999.5, \
    repr(done.stdout)
print("ok probe honors REVIEW_GATEWAY_LEDGER and fractional rows")

# Fail closed: no module beside the script, no usable budget, unusable row.
nomodule = Path(tmp, "nomodule")
nomodule.mkdir()
shutil.copy(ENTRY, nomodule / "entry.py")
plain_home = Path(tmp, "plain-home")
plain_home.mkdir()
keyed = {"PATH": os.environ["PATH"], "HOME": str(plain_home),
         "REVIEW_GATEWAY_KEY": KEY}
done = subprocess.run(
    ["/usr/bin/python3", "-I", str(nomodule / "entry.py"), "probe"],
    input="", capture_output=True, text=True, env=keyed, timeout=30)
assert done.returncode == 1, (done.returncode, done.stdout)
(lonely / "review.py").write_text("BUDGET_USD = None\n")
done = subprocess.run(
    ["/usr/bin/python3", "-I", str(lonely / "entry.py"), "probe"],
    input="", capture_output=True, text=True, env=keyed, timeout=30)
assert done.returncode == 1, (done.returncode, done.stdout)
Path(ledger2, "reserved.jsonl").write_text(
    json.dumps({"utc": 1, "job": "j1"}) + "\n")
done = subprocess.run(
    ["/usr/bin/python3", "-I", str(home / "entry.py"), "probe"],
    input="", capture_output=True, text=True, env=probe_env2, timeout=30)
assert done.returncode == 1, (done.returncode, done.stdout)
print("ok probe fails closed on a missing module, budget or usable row")

# ------------------------------------------- single verdict, three projects

print("stage single verdict across three project names")

for label, key_file in (("mainworks", False), ("opensdr", False),
                        ("ohuck", True)):
    tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-" + label + "-"))
    home, ledger = deploy(tmp)
    install_key_file(tmp)
    provider = FakeProvider([response(VERDICT)])
    try:
        env = launcher_env(tmp, home, ledger, label, key_file=key_file,
                           extra={"REVIEW_MOCK_HOST": provider.host})
        tree = fresh_tree()
        done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                              env=env, capture_output=True, text=True,
                              timeout=120)
        expect("single verdict " + label, done, 0, calls=1, ledger=ledger,
               spent=1.0)
        rows = jsonl(Path(ledger, "usage.jsonl"))
        job = label + "-review-7-" + REVISION
        assert rows[0]["job"] == job, rows
        assert set(rows[0]) == {"job", "usage"}, rows
        assert rows[0]["usage"]["prompt_tokens"] == 5100, rows
        jobs = jsonl(Path(ledger, "reserved.jsonl"))
        assert len(jobs) == 1 and set(jobs[0]) == {"utc", "job", "usd"}, jobs
        assert jobs[0]["job"] == job and float(jobs[0]["usd"]) == 1.0, jobs
        # The verdict settles the job: a settled marker exists beside the
        # ledger, so no later invocation of it can ever be served again.
        assert any(r.get("job") == job
                   for r in jsonl(Path(ledger, "settled.jsonl"))), "settled"
        # The outbound provider request carries the briefing (system) and
        # the reviewed revision (user message), never a placeholder.
        request = provider.requests[0]
        assert request["model"] == MODEL and request["max_tokens"] == 4096
        assert "independent Code Reviewer" in request["messages"][0]["content"]
        user = json.loads(request["messages"][1]["content"])
        assert user == {"revision": REVISION, "number": "7"}, user
        assert not (home / "__pycache__").exists(), "no __pycache__"
    finally:
        provider.stop()

# The gateway-protocol drop-in shape (`entry.py <project>`), driven through
# the REAL CALLER CONTRACT: subprocess environment built from scratch with
# HOME and PATH only, cwd set to a gateway-like directory, and the payload
# in the observed real caller shape (task instructions only; the candidate
# diff and test report live ONLY in the ctx). THE OUTBOUND PROVIDER
# REQUEST MUST CARRY THE REAL CANDIDATE CONTEXT: the ctx sentinels
# serialized verbatim as the user message on the FIRST request and on the
# LENGTH-RETRY request alike (the in-invocation retry exists for gateway
# callers, which have no spent channel for the launcher to recover
# through).
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gw-"))
home, ledger = deploy(tmp)
gw_dir = Path(tmp, "gateway-run")
gw_dir.mkdir()
(gw_dir / "v3").mkdir()
(gw_dir / "v3" / "README.md").write_text("GATEWAY-MARKER-NOT-CANDIDATE\n")
DIFF_SENTINEL = "SENTINEL-DIFF-a3f19c"
REPORT_SENTINEL = "SENTINEL-REPORT-77be04"
provider = FakeProvider([response("cut off", finish_reason="length"),
                         response(LEGACY_VERDICT)])
try:
    payload = gateway_payload("the candidate diff " + DIFF_SENTINEL,
                              "the accepted test report " + REPORT_SENTINEL)
    base_env = gateway_env(tmp, home, ledger, provider)
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=payload, capture_output=True, text=True, timeout=30,
        env=base_env, cwd=gw_dir)
    assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
    assert json.loads(done.stdout)["revision"] == REVISION, done.stdout
    assert len(provider.requests) == 2, provider.requests
    first, second = provider.requests
    for tag, request in (("first", first), ("retry", second)):
        system = request["messages"][0]["content"]
        user = request["messages"][1]["content"]
        assert "Independently review" in system and \
            "The board lists entries" in system, (tag, system[:300])
        assert DIFF_SENTINEL in user, (tag, user[:400])
        assert REPORT_SENTINEL in user, (tag, user[:400])
        assert REVISION in user, (tag, user[:400])
        assert "travels inside" not in user, (tag, "placeholder found")
    # The retry carries the same original context plus the partial answer.
    assert second["messages"][2]["role"] == "assistant"
    assert second["messages"][3]["role"] == "user"
    job = "mainworks-review-7-" + REVISION
    rows = jsonl(Path(ledger, "usage.jsonl"))
    assert len(rows) == 2 and all(r["job"] == job for r in rows), rows
    jobs = jsonl(Path(ledger, "reserved.jsonl"))
    assert len(jobs) == 1 and float(jobs[0]["usd"]) == 1.0, jobs
    assert not (home / "__pycache__").exists(), "no __pycache__"
    # Replay: the identical request again, a fresh process, no token.
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
        input=payload, capture_output=True, text=True, timeout=30,
        env=base_env, cwd=gw_dir)
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", done.stdout
    assert len(provider.requests) == 2, "a replay must make no provider call"
    assert len(jsonl(Path(ledger, "usage.jsonl"))) == 2, "no second usage row"
    assert len(jsonl(Path(ledger, "reserved.jsonl"))) == 1, \
        "no second reservation"
    print("ok real caller contract: ctx sentinels reach the provider on"
          " first call and retry, one verdict, replay refused")
finally:
    provider.stop()

# GATEWAY-PROTOCOL VERDICT VALIDATION: exit 0 with output means a complete,
# well-shaped, revision-bound verdict and NOTHING else. The counterexamples
# each exit 1 with EMPTY stdout, exactly like the installed adapter's
# strict contract, and none of them settles the job. (A read request is
# the ONE authorized non-verdict reply, tested below.)
print("stage gateway verdict validation")
for tag, bad in (
        ("wrong-revision verdict",
         json.dumps({"revision": OTHER, "verdict": "approve",
                     "reason": "criteria hold"})),
        ("whitespace-only reason",
         json.dumps({"revision": REVISION, "verdict": "approve",
                     "reason": "   \n\t "})),
        ("non-JSON prose", "Looks fine to me, ship it.")):
    tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-badverdict-"))
    home, ledger = deploy(tmp)
    provider = FakeProvider([response(bad)])
    try:
        done = subprocess.run(
            [sys.executable, str(home / "entry.py"), "mainworks"],
            input=gateway_payload(), capture_output=True, text=True,
            timeout=30, env=gateway_env(tmp, home, ledger, provider))
        assert done.returncode == 1, \
            (tag, done.returncode, done.stdout, done.stderr)
        assert done.stdout == "", (tag, repr(done.stdout))
        assert len(provider.requests) == 1, (tag, "one call only")
        assert len(jsonl(Path(ledger, "usage.jsonl"))) == 1, tag
        assert not (ledger / "settled.jsonl").exists(), \
            (tag, "an invalid verdict must not settle the job")
    finally:
        provider.stop()
    print("ok gateway contract refuses " + tag + " (exit 1, empty stdout)")

# A well-shaped REJECT verdict also settles the job: no rework through a
# second invocation, no second provider call, no second verdict.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-reject-"))
home, ledger = deploy(tmp)
provider = FakeProvider([response(LEGACY_REJECT)])
try:
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(), capture_output=True, text=True, timeout=30,
        env=gateway_env(tmp, home, ledger, provider))
    assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
    assert json.loads(done.stdout)["verdict"] == "reject", done.stdout
    job = "mainworks-review-7-" + REVISION
    assert any(r.get("job") == job
               for r in jsonl(Path(ledger, "settled.jsonl"))), "settled"
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(), capture_output=True, text=True, timeout=30,
        env=gateway_env(tmp, home, ledger, provider))
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert len(provider.requests) == 1, "a settled reject is never reworked"
    assert len(jsonl(Path(ledger, "usage.jsonl"))) == 1
    print("ok a settled reject is final: replay refused with no second call")
finally:
    provider.stop()

# --------------------------------------- gateway-protocol read turns
#
# The REAL paid_gateway launches the adapter with cwd set to the GATEWAY's
# own directory, NOT the candidate checkout, and builds the subprocess
# environment from scratch (HOME and PATH only) — an outer export of
# REVIEW_CANDIDATE_ROOT is stripped before the adapter runs. The tests
# below therefore run the adapter from a gateway-like directory seeded
# with marker files and, where the binding is needed, with an environment
# the real caller could forward: HOME and PATH only, so the binding can
# ONLY come from the account's private HOME configuration file — the
# PER-INVOCATION file candidate-root/<job>, written by the operator's
# trusted review wrapper for exactly this review.

print("stage gateway read turns with distinct gateway cwd and candidate root")


def gateway_like_dir(tmp):
    """A fake gateway working directory: cwd of the real paid_gateway
    launch, holding marker files that must NEVER reach the provider."""
    gw = Path(tmp, "gateway-run")
    (gw / "v3").mkdir(parents=True, exist_ok=True)
    (gw / "v3" / "README.md").write_text("GATEWAY-MARKER-NOT-CANDIDATE\n")
    (gw / "notes.txt").write_text("GATEWAY-NOTES-MARKER\n")
    return gw


# 1. Verified PER-INVOCATION binding through the private HOME configuration
#    file (the binding channel that SURVIVES the real caller): the
#    requested tracked candidate file reaches the provider; nothing else
#    does.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwread-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
tree = fresh_tree()
head = tree_head(tree)
job = "mainworks-review-7-" + head
provider = FakeProvider([response(sread(head, ["src/secret.txt"])),
                         response(legverdict(head))])
try:
    write_binding(tmp, job, tree)
    # Environment EXACTLY as the real paid_gateway builds it for the
    # adapter: HOME and PATH forwarded, nothing else — no
    # REVIEW_CANDIDATE_ROOT export survives this caller.
    stripped_env = {
        "PATH": os.environ["PATH"], "HOME": str(tmp),
        "REVIEW_GATEWAY_LEDGER": str(ledger),
        "REVIEW_MOCK_MODEL": MODEL,
        "REVIEW_MOCK_HOST": provider.host,
    }
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(revision=head),
        capture_output=True, text=True, timeout=60,
        env=stripped_env, cwd=gateway_like_dir(tmp))
    assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
    assert json.loads(done.stdout)["verdict"] == "approve", done.stdout
    assert len(provider.requests) == 2, provider.requests
    second = provider.requests[1]["messages"][-1]["content"]
    assert provider.requests[1]["messages"][-1]["role"] == "user"
    assert "MARKER-ONLY-IN-FILE" in second, second[:400]
    assert "GATEWAY-MARKER-NOT-CANDIDATE" not in second, "gateway leak"
    assert "(not available)" not in second, "partial evidence served"
    rows = jsonl(Path(ledger, "usage.jsonl"))
    assert len(rows) == 2 and all(r["job"] == job for r in rows), rows
    jobs = jsonl(Path(ledger, "reserved.jsonl"))
    assert len(jobs) == 1 and float(jobs[0]["usd"]) == 1.0, jobs
    assert any(r.get("job") == job
               for r in jsonl(Path(ledger, "settled.jsonl"))), "settled"
    print("ok gateway read turn served from the VERIFIED per-invocation"
          " candidate root bound through the private HOME file under the"
          " stripped real caller environment: candidate content reached the"
          " provider, gateway cwd content never did, inside ONE reservation")
finally:
    provider.stop()

# 1b. Only COMMITTED bytes are ever served: a DIRTY tracked file yields its
#     committed content, and requests for an untracked file and for
#     `.git/config` fail closed — no working-tree or metadata bytes ever
#     reach the provider.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwdirty-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
tree = fresh_tree()
(tree / "src" / "secret.txt").write_text("WORKING-TREE-DIRTY-BYTES\n")
(tree / "src" / "untracked.txt").write_text("UNTRACKED-BYTES\n")
head = tree_head(tree)  # HEAD still holds MARKER-ONLY-IN-FILE
provider = FakeProvider([
    response(sread(head, ["src/secret.txt"])),
    response(sread(head, [".git/config", "src/untracked.txt"])),
    response(legverdict(head))])
try:
    write_binding(tmp, "mainworks-review-7-" + head, tree)
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(revision=head),
        capture_output=True, text=True, timeout=60,
        env={"PATH": os.environ["PATH"], "HOME": str(tmp),
             "REVIEW_GATEWAY_LEDGER": str(ledger),
             "REVIEW_MOCK_MODEL": MODEL,
             "REVIEW_MOCK_HOST": provider.host},
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    assert len(provider.requests) == 2, provider.requests
    served = provider.requests[1]["messages"][-1]["content"]
    # The committed blob, not the dirty working-tree bytes.
    assert "MARKER-ONLY-IN-FILE" in served, served[:400]
    assert "WORKING-TREE-DIRTY-BYTES" not in served, "working-tree leak"
    assert "UNTRACKED-BYTES" not in json.dumps(provider.requests), \
        "untracked file leak"
    for request in provider.requests:
        for message in request["messages"]:
            assert "UNTRACKED-BYTES" not in message.get("content", "")
            assert "WORKING-TREE-DIRTY-BYTES" not in message.get("content", "")
    assert not (ledger / "settled.jsonl").exists(), "never settled"
    print("ok only committed blobs are served: dirty tracked file yields"
          " committed content, untracked and .git requests fail closed")
finally:
    provider.stop()

# 1c. The environment-forwarded override still works where a caller
#     provably forwards it, and takes precedence over the HOME file.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwenvread-"))
home, ledger = deploy(tmp)
tree = fresh_tree()
other_tree = fresh_tree()
head = tree_head(tree)
provider = FakeProvider([
    response(sread(head, ["src/secret.txt"])),
    response(legverdict(head))])
try:
    write_binding(tmp, "mainworks-review-7-" + head, other_tree)
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(revision=head),
        capture_output=True, text=True, timeout=60,
        env=gateway_env(tmp, home, ledger, provider,
                        extra={"REVIEW_CANDIDATE_ROOT": str(tree)}),
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
    second = provider.requests[1]["messages"][-1]["content"]
    assert "MARKER-ONLY-IN-FILE" in second, second[:400]
    assert len(jsonl(Path(ledger, "reserved.jsonl"))) == 1
    print("ok a forwarded REVIEW_CANDIDATE_ROOT overrides the HOME binding"
          " and serves the verified tree")
finally:
    provider.stop()

# 1d. PER-INVOCATION BINDING CONCURRENCY: two jobs for different projects,
#     numbers and revisions, each with its own per-job binding file alive
#     under the SAME HOME at the same time, are each served exactly their
#     own verified tree — one global shared file could not do this.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwconc-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
tree_a = fresh_tree()
(tree_a / "src" / "secret.txt").write_text("MARKER-TREE-A\n")
commit_tree(tree_a, "tree a marker")
head_a = tree_head(tree_a)
tree_b = fresh_tree()
(tree_b / "src" / "secret.txt").write_text("MARKER-TREE-B\n")
commit_tree(tree_b, "tree b marker")
head_b = tree_head(tree_b)
job_a = "mainworks-review-7-" + head_a
job_b = "opensdr-review-8-" + head_b
write_binding(tmp, job_a, tree_a)
write_binding(tmp, job_b, tree_b)
stripped_env = {
    "PATH": os.environ["PATH"], "HOME": str(tmp),
    "REVIEW_GATEWAY_LEDGER": str(ledger),
    "REVIEW_MOCK_MODEL": MODEL,
    "REVIEW_MOCK_HOST": "SET-PER-RUN",
}
for project, number, head, marker in (
        ("mainworks", "7", head_a, "MARKER-TREE-A"),
        ("opensdr", "8", head_b, "MARKER-TREE-B")):
    provider = FakeProvider([
        response(sread(head, ["src/secret.txt"])),
        response(legverdict(head))])
    try:
        stripped_env["REVIEW_MOCK_HOST"] = provider.host
        payload = json.loads(gateway_payload())
        payload[2] = int(number)
        payload[1]["revision"] = head
        done = subprocess.run(
            [sys.executable, str(home / "entry.py"), project],
            input=json.dumps(payload), capture_output=True, text=True,
            timeout=60, env=stripped_env, cwd=gateway_like_dir(tmp))
        assert done.returncode == 0, \
            (done.returncode, done.stdout, done.stderr)
        second = provider.requests[1]["messages"][-1]["content"]
        assert marker in second, (marker, second[:400])
        other = "MARKER-TREE-B" if marker == "MARKER-TREE-A" \
            else "MARKER-TREE-A"
        assert other not in json.dumps(provider.requests), \
            "one job was served the other job's tree"
    finally:
        provider.stop()
jobs = jsonl(Path(ledger, "reserved.jsonl"))
assert len(jobs) == 2 and {j["job"] for j in jobs} == {job_a, job_b}, jobs
print("ok two concurrent-style jobs with different revisions are each"
      " served their own verified per-invocation binding under one HOME")

# 2. The caller's snapshot inside the validated ctx (`files`) is served
#    without any binding; gateway cwd files stay unreachable.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwsnap-"))
home, ledger = deploy(tmp)
provider = FakeProvider([response(READ_REQUEST), response(LEGACY_VERDICT)])
try:
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(files={"src/secret.txt": "SNAPSHOT-MARKER\n"}),
        capture_output=True, text=True, timeout=60,
        env=gateway_env(tmp, home, ledger, provider),
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
    second = provider.requests[1]["messages"][-1]["content"]
    assert "SNAPSHOT-MARKER" in second, second[:400]
    assert "GATEWAY-MARKER-NOT-CANDIDATE" not in second, "gateway leak"
    assert len(jsonl(Path(ledger, "reserved.jsonl"))) == 1
    print("ok gateway read turn served from the caller's snapshot in the"
          " validated ctx, never from the gateway cwd")
finally:
    provider.stop()

# 3. FAIL CLOSED (no source bound at all): a read request with NEITHER a
#    `files` snapshot in the ctx NOR any configured binding must fail the
#    launch before any second provider call — never answer
#    "(not available)" and keep reviewing to a verdict.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwnosrc-"))
home, ledger = deploy(tmp)
provider = FakeProvider([response(READ_REQUEST), response(LEGACY_VERDICT)])
try:
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(), capture_output=True, text=True, timeout=60,
        env=gateway_env(tmp, home, ledger, provider),
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    assert "no candidate source is bound" in done.stderr, done.stderr
    assert len(provider.requests) == 1, \
        "a read with no bound source must fail before a second call"
    all_bodies = json.dumps(provider.requests)
    assert "GATEWAY-MARKER-NOT-CANDIDATE" not in all_bodies, "gateway leak"
    assert "GATEWAY-NOTES-MARKER" not in all_bodies, "gateway leak"
    assert "(not available)" not in all_bodies, \
        "a read must not be answered with not-available and continue"
    assert not (ledger / "settled.jsonl").exists(), "never settled"
    print("ok a gateway read with neither snapshot nor binding fails"
          " closed: no evidence, no continuation, no verdict")
finally:
    provider.stop()

# 3b. FAIL CLOSED (path missing from the bound sources): a snapshot exists
#     but does not carry the requested path and no binding is configured —
#     the launch must close without a verdict instead of serving a partial
#     answer.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwmiss-"))
home, ledger = deploy(tmp)
missing_read = sread(REVISION, ["v3/README.md"])
provider = FakeProvider([response(missing_read), response(LEGACY_VERDICT)])
try:
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(files={"src/secret.txt": "SNAPSHOT-MARKER\n"}),
        capture_output=True, text=True, timeout=60,
        env=gateway_env(tmp, home, ledger, provider),
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    assert "no candidate source bound to this job can provide it" \
        in done.stderr, done.stderr
    assert len(provider.requests) == 1, \
        "a missing declared path must fail before a second call"
    all_bodies = json.dumps(provider.requests)
    assert "GATEWAY-MARKER-NOT-CANDIDATE" not in all_bodies, "gateway leak"
    assert "(not available)" not in all_bodies, \
        "a missing declared path must never read as not-available"
    assert not (ledger / "settled.jsonl").exists(), "never settled"
    print("ok a declared path missing from the only bound source fails"
          " closed with no verdict and no second call")
finally:
    provider.stop()

# 3c. FAIL CLOSED (path missing from the verified binding): a binding IS
#     configured and verifies, but the requested path is not tracked in
#     that checkout — no verdict, no second call, no gateway content.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwmissroot-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
tree = fresh_tree()
head = tree_head(tree)
write_binding(tmp, "mainworks-review-7-" + head, tree)
missing_read = sread(head, ["v3/README.md"])
provider = FakeProvider([response(missing_read),
                         response(legverdict(head))])
try:
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(revision=head),
        capture_output=True, text=True, timeout=60,
        env={"PATH": os.environ["PATH"], "HOME": str(tmp),
             "REVIEW_GATEWAY_LEDGER": str(ledger),
             "REVIEW_MOCK_MODEL": MODEL,
             "REVIEW_MOCK_HOST": provider.host},
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    assert "no candidate source bound to this job can provide it" \
        in done.stderr, done.stderr
    assert len(provider.requests) == 1, \
        "a path missing from the verified root must fail before a second call"
    all_bodies = json.dumps(provider.requests)
    assert "GATEWAY-MARKER-NOT-CANDIDATE" not in all_bodies, "gateway leak"
    assert not (ledger / "settled.jsonl").exists(), "never settled"
    print("ok a declared path missing from the VERIFIED binding fails"
          " closed with no verdict and no second call")
finally:
    provider.stop()

# 4. A binding that does NOT verify against the assigned revision fails
#    closed before anything is read or sent.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwbadbind-"))
home, ledger = deploy(tmp)
wrong_tree = fresh_tree()
provider = FakeProvider([response(READ_REQUEST), response(LEGACY_VERDICT)])
try:
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(), capture_output=True, text=True, timeout=60,
        env=gateway_env(tmp, home, ledger, provider,
                        extra={"REVIEW_CANDIDATE_ROOT": str(wrong_tree)}),
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    assert "does not verify" in done.stderr, done.stderr
    assert len(provider.requests) == 1, \
        "no read may be served from an unverified root"
    all_bodies = json.dumps(provider.requests)
    assert "MARKER-ONLY-IN-FILE" not in all_bodies, "wrong tree leaked"
    assert "GATEWAY-MARKER-NOT-CANDIDATE" not in all_bodies, "gateway leak"
    assert not (ledger / "settled.jsonl").exists()
    print("ok a candidate-root binding that fails revision verification"
          " fails closed before any read")
finally:
    provider.stop()

# 5. FAIL CLOSED (symlink outside the verified root): a declared path the
#    verified checkout cannot provide (a symlink pointing out) closes the
#    launch with no verdict, no second call and no leak of the outside
#    secret — the adapter never substitutes "(not available)".
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwsym-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
outside = Path(tmp, "outside.txt")
outside.write_text("SECRET-OUTSIDE-THE-CHECKOUT\n")
tree = fresh_tree()
os.symlink(str(outside), str(tree / "src" / "link.txt"))
commit_tree(tree, "symlink link")
head = tree_head(tree)
write_binding(tmp, "mainworks-review-7-" + head, tree)
sym_read = sread(head, ["src/link.txt", "src/secret.txt"])
provider = FakeProvider([response(sym_read),
                         response(legverdict(head))])
try:
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(revision=head),
        capture_output=True, text=True, timeout=60,
        env={"PATH": os.environ["PATH"], "HOME": str(tmp),
             "REVIEW_GATEWAY_LEDGER": str(ledger),
             "REVIEW_MOCK_MODEL": MODEL,
             "REVIEW_MOCK_HOST": provider.host},
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    assert "no candidate source bound to this job can provide it" \
        in done.stderr, done.stderr
    assert len(provider.requests) == 1, \
        "an unservable declared path must fail before a second call"
    all_bodies = json.dumps(provider.requests)
    assert "SECRET-OUTSIDE-THE-CHECKOUT" not in all_bodies, "outside leak"
    assert "GATEWAY-MARKER-NOT-CANDIDATE" not in all_bodies, "gateway leak"
    assert "(not available)" not in all_bodies, \
        "a symlinked declared path must never read as not-available"
    assert not (ledger / "settled.jsonl").exists(), "never settled"
    print("ok a declared path the verified root cannot provide (symlink"
          " outside) fails closed: no leak, no partial answer, no verdict")
finally:
    provider.stop()

# 6. The trusted LAUNCHER's forwarded candidate_root: under the launcher
#    contract the adapter can serve a verified read from the launcher's
#    own checkout, independent of any working directory or HOME binding.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwlauncherroot-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
tree = fresh_tree()
head = tree_head(tree)
provider = FakeProvider([
    response(sread(head, ["src/secret.txt"])),
    response(legverdict(head))])
try:
    request = json.dumps({
        "prompt": "Independently review the candidate.",
        "schema": {}, "revision": head, "token": secrets.token_hex(12),
        "candidate_root": str(tree),
    })
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
        input=request, capture_output=True, text=True, timeout=60,
        env={"PATH": os.environ["PATH"], "HOME": str(tmp), "MW_ID": "7",
             "REVIEW_GATEWAY_LEDGER": str(ledger),
             "REVIEW_MOCK_MODEL": MODEL,
             "REVIEW_MOCK_HOST": provider.host},
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
    second = provider.requests[1]["messages"][-1]["content"]
    assert "MARKER-ONLY-IN-FILE" in second, second[:400]
    assert "GATEWAY-MARKER-NOT-CANDIDATE" not in second, "gateway leak"
    assert "(not available)" not in second
    assert len(jsonl(Path(ledger, "reserved.jsonl"))) == 1
    print("ok the launcher's forwarded candidate_root serves a verified"
          " read independent of the gateway cwd and any HOME binding")
finally:
    provider.stop()

# 6b. A forwarded candidate_root whose HEAD is ANOTHER revision fails
#     closed before anything is read.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwbadfw-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
wrong_tree = fresh_tree()
provider = FakeProvider([response(READ_REQUEST), response(LEGACY_VERDICT)])
try:
    request = json.dumps({
        "prompt": "Independently review the candidate.",
        "schema": {}, "revision": REVISION, "token": secrets.token_hex(12),
        "candidate_root": str(wrong_tree),
    })
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
        input=request, capture_output=True, text=True, timeout=60,
        env={"PATH": os.environ["PATH"], "HOME": str(tmp), "MW_ID": "7",
             "REVIEW_GATEWAY_LEDGER": str(ledger),
             "REVIEW_MOCK_MODEL": MODEL,
             "REVIEW_MOCK_HOST": provider.host},
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    assert "does not verify" in done.stderr, done.stderr
    assert len(provider.requests) == 1, \
        "a forwarded root that fails verification must never be read"
    all_bodies = json.dumps(provider.requests)
    assert "MARKER-ONLY-IN-FILE" not in all_bodies, "wrong tree leaked"
    print("ok a forwarded candidate_root of another revision fails closed"
          " before any read")
finally:
    provider.stop()

# 7. Gateway READ-TURN TRUNCATION RECOVERY: a length finish after a read
#    turn gets the SAME single in-invocation retry for gateway callers —
#    it never raises a bare failure that loses the typed channel. Three
#    paid calls (first, read turn, shorter-complete retry) end in the
#    verdict, inside ONE reservation.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwreadtrunc-"))
home, ledger = deploy(tmp)
tree = fresh_tree()
head = tree_head(tree)
provider = FakeProvider([
    response(sread(head, ["src/secret.txt"])),
    response("partial verdict", finish_reason="length"),
    response(legverdict(head))])
try:
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(revision=head),
        capture_output=True, text=True, timeout=60,
        env=gateway_env(tmp, home, ledger, provider,
                        extra={"REVIEW_CANDIDATE_ROOT": str(tree)}),
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
    assert json.loads(done.stdout)["verdict"] == "approve", done.stdout
    assert len(provider.requests) == 3, len(provider.requests)
    third = provider.requests[2]
    # The retry carries the read content, the partial answer and the
    # original candidate context.
    assert "MARKER-ONLY-IN-FILE" in json.dumps(third["messages"])
    assert third["messages"][-2]["role"] == "assistant"
    assert "candidate diff" in third["messages"][1]["content"]
    job = "mainworks-review-7-" + head
    rows = jsonl(Path(ledger, "usage.jsonl"))
    assert len(rows) == 3 and all(r["job"] == job for r in rows), rows
    assert len(jsonl(Path(ledger, "reserved.jsonl"))) == 1
    print("ok a truncated reply AFTER a read turn recovers in-invocation"
          " for gateway callers: verdict reached, one reservation, three"
          " priced calls")
finally:
    provider.stop()

# 7b. LAUNCHER-contract read-turn truncation: with MW_SPENT_FILE set the
#     adapter reports the typed truncation immediately after the read turn
#     (proven cost of BOTH calls, finish "length"), exit 0 with EMPTY
#     stdout — one mechanism, never a bare exit 1.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwreadtrunc2-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
tree = fresh_tree()
head = tree_head(tree)
provider = FakeProvider([
    response(sread(head, ["src/secret.txt"])),
    response("cut off", finish_reason="length")])
try:
    spent_file = Path(tmp, "spent.json")
    request = json.dumps({
        "prompt": "Independently review the candidate.",
        "schema": {}, "revision": head, "token": secrets.token_hex(12),
        "candidate_root": str(tree),
    })
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
        input=request, capture_output=True, text=True, timeout=60,
        env={"PATH": os.environ["PATH"], "HOME": str(tmp), "MW_ID": "7",
             "REVIEW_GATEWAY_LEDGER": str(ledger),
             "MW_SPENT_FILE": str(spent_file),
             "MW_REQUEST_MAX_CENTS": "0",
             "MW_REQUEST_SECONDS": "30",
             "REVIEW_MOCK_MODEL": MODEL,
             "REVIEW_MOCK_HOST": provider.host},
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    report = json.loads(spent_file.read_text())
    assert report["finish_reason"] == "length", report
    assert report["cents"] == 2, report  # proven delta of BOTH paid calls
    assert len(jsonl(Path(ledger, "usage.jsonl"))) == 2
    assert len(jsonl(Path(ledger, "reserved.jsonl"))) == 1
    assert not (ledger / "settled.jsonl").exists()
    print("ok a truncated reply after a read turn under the launcher"
          " contract reports the typed truncation with the proven delta")
finally:
    provider.stop()

# 7c. FAILURE AFTER A PAID READ (unproven turn): the read turn succeeded,
#     the next request's usage cannot be proven — the adapter reports
#     NOTHING (no stale cents, no "stop" finish from a prior turn) and
#     exits 75, so the launcher retains the reserved worst case.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwunproven-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
tree = fresh_tree()
head = tree_head(tree)
provider = FakeProvider([
    response(sread(head, ["src/secret.txt"])),
    {"model": MODEL,
     "choices": [{"index": 0,
                  "message": {"role": "assistant", "content": VERDICT},
                  "finish_reason": None}],
     "usage": {"prompt_tokens": 5100, "completion_tokens": 180,
               "total_tokens": 5280}}])
try:
    spent_file = Path(tmp, "spent.json")
    request = json.dumps({
        "prompt": "Independently review the candidate.",
        "schema": {}, "revision": head, "token": secrets.token_hex(12),
        "candidate_root": str(tree),
    })
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
        input=request, capture_output=True, text=True, timeout=60,
        env={"PATH": os.environ["PATH"], "HOME": str(tmp), "MW_ID": "7",
             "REVIEW_GATEWAY_LEDGER": str(ledger),
             "MW_SPENT_FILE": str(spent_file),
             "MW_REQUEST_MAX_CENTS": "0",
             "MW_REQUEST_SECONDS": "30",
             "REVIEW_MOCK_MODEL": MODEL,
             "REVIEW_MOCK_HOST": provider.host},
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 75, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    assert not spent_file.exists(), \
        "an unproven turn must not report a prior turn's cents as final"
    assert len(jsonl(Path(ledger, "usage.jsonl"))) == 2  # both rows logged
    assert len(jsonl(Path(ledger, "reserved.jsonl"))) == 1
    assert not (ledger / "settled.jsonl").exists()
    print("ok failure after a paid read reports nothing: the launcher"
          " retains the worst-case reservation, no stale verdict shape")
finally:
    provider.stop()

# 7d. CUMULATIVE single-invocation allowance: MW_REQUEST_MAX_CENTS bounds
#     the SUM of one invocation's requests, not each request alone. Each
#     call proves ~1 cent; a 1-cent allowance admits the first call and
#     refuses the read-turn continuation before it is sent.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-cumallow-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
tree = fresh_tree()
head = tree_head(tree)
provider = FakeProvider([
    response(sread(head, ["src/secret.txt"])),
    response(legverdict(head))])
try:
    spent_file = Path(tmp, "spent.json")
    request = json.dumps({
        "prompt": "Independently review the candidate.",
        "schema": {}, "revision": head, "token": secrets.token_hex(12),
        "candidate_root": str(tree),
    })
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
        input=request, capture_output=True, text=True, timeout=60,
        env={"PATH": os.environ["PATH"], "HOME": str(tmp), "MW_ID": "7",
             "REVIEW_GATEWAY_LEDGER": str(ledger),
             "MW_SPENT_FILE": str(spent_file),
             "MW_REQUEST_MAX_CENTS": "1",
             "MW_REQUEST_SECONDS": "30",
             "REVIEW_MOCK_MODEL": MODEL,
             "REVIEW_MOCK_HOST": provider.host},
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 75, (done.returncode, done.stdout, done.stderr)
    assert "single-request allowance" in done.stderr, done.stderr
    assert len(provider.requests) == 1, \
        "the read turn must be refused before it is sent"
    assert len(jsonl(Path(ledger, "usage.jsonl"))) == 1
    print("ok the cumulative invocation allowance refuses a second turn"
          " before it is sent")
finally:
    provider.stop()

# 8. Cached prompt tokens are charged at the catalog's cache_read_tokens
#    rate, never at zero: nonzero cached usage prices, records and
#    completes normally.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-cache-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
cache_pricing = {"input_tokens": 0.2, "output_tokens": 0.6,
                 "cache_read_tokens": 0.2}
provider = FakeProvider(
    [response(VERDICT,
              usage={"prompt_tokens": 500000, "completion_tokens": 180,
                     "total_tokens": 500180, "cache_read_tokens": 499000})],
    pricing=cache_pricing)
try:
    env = launcher_env(tmp, home, ledger, "mainworks", key_file=True,
                       extra={"REVIEW_MOCK_HOST": provider.host})
    tree = fresh_tree()
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True,
                          timeout=120)
    expect("cached usage priced at the cache rate", done, 0, calls=1,
           ledger=ledger, spent=1.0)
    rows = jsonl(Path(ledger, "usage.jsonl"))
    assert rows[0]["usage"]["cache_read_tokens"] == 499000, rows
    # 1000 billable input at 0.2 + 499000 cached at 0.2 + 180 output at
    # 0.6 => 11 proven cents; a second identical verdict must still fit
    # the per-job dollar (11 + 11 << 100), proving cache cents counted.
    print("ok nonzero cached usage is priced at the catalog cache rate and"
          " completes")
finally:
    provider.stop()

# 9. Reads past the bound: exit 1, empty stdout, nothing approved, and the
#    whole bounded multi-turn review stayed inside ONE reservation.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwbound-"))
home, ledger = deploy(tmp)
tree = fresh_tree()
head = tree_head(tree)
provider = FakeProvider([response(sread(head, ["src/secret.txt"]))])
try:
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(revision=head),
        capture_output=True, text=True, timeout=60,
        env=gateway_env(tmp, home, ledger, provider,
                        extra={"REVIEW_CANDIDATE_ROOT": str(tree)}),
        cwd=gateway_like_dir(tmp))
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    # 4 read turns + the first call = 5 paid calls, then the bound.
    assert len(provider.requests) == 5, len(provider.requests)
    rows = jsonl(Path(ledger, "usage.jsonl"))
    assert len(rows) == 5, rows
    jobs = jsonl(Path(ledger, "reserved.jsonl"))
    assert len(jobs) == 1 and float(jobs[0]["usd"]) == 1.0, jobs
    assert not (ledger / "settled.jsonl").exists(), "never settled"
    print("ok gateway reads past the bound end with exit 1 and nothing"
          " approved, inside ONE reservation")
finally:
    provider.stop()

# The credential bridge: no REVIEW_GATEWAY_KEY in the environment at all —
# only the private HOME key file, as with the real paid_gateway (HOME and
# PATH only). The key never leaks into any channel.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-keyfile-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
provider = FakeProvider([response(VERDICT)])
try:
    env = launcher_env(tmp, home, ledger, "mainworks", key_file=True,
                       extra={"REVIEW_MOCK_HOST": provider.host})
    assert "REVIEW_GATEWAY_KEY" not in env
    tree = fresh_tree()
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("credential bridge via the private HOME key file", done, 0,
           calls=1, ledger=ledger, spent=1.0)
    for channel in (done.stdout, done.stderr,
                    Path(ledger, "usage.jsonl").read_text(),
                    Path(ledger, "reserved.jsonl").read_text(),
                    Path(ledger, "settled.jsonl").read_text()):
        assert KEY not in channel, "the operator key leaked into a channel"
    # With no key anywhere the adapter fails closed before any call.
    lone = Path(tempfile.mkdtemp(prefix="mw-bridge-nokey-"))
    lhome, lledger = deploy(lone)
    penv = dict(launcher_env(lone, lhome, lledger, "mainworks",
                             key_file=True,
                             extra={"REVIEW_MOCK_HOST": provider.host}))
    done = subprocess.run(
        [sys.executable, str(lhome / "entry.py"), "adapter", "mainworks"],
        input=json.dumps({"prompt": "Independently review.",
                          "schema": {}, "revision": REVISION}),
        capture_output=True, text=True, timeout=30, env=penv)
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert not (lledger / "usage.jsonl").exists()
    assert not (lledger / "reserved.jsonl").exists()
finally:
    provider.stop()
print("ok key file bridge works with HOME and PATH only and never leaks")

# The launcher briefing embeds the accepted test report INLINE (bounded):
# the report sentinel reaches the provider through the launcher path on the
# first request, and no absolute-path read instruction is offered that the
# bounded read-request schema could never honor.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-inline-"))
home, ledger = deploy(tmp)
report_path = Path(tmp, "test-report")
report_path.write_text("SENTINEL-REPORT-LAUNCHER-9c41\nall checks passed\n")
provider = FakeProvider([response(VERDICT)])
try:
    env = launcher_env(tmp, home, ledger, "mainworks",
                       extra={"REVIEW_MOCK_HOST": provider.host,
                              "MW_TEST_REPORT": str(report_path)})
    tree = fresh_tree()
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("inline report briefing", done, 0, calls=1, ledger=ledger,
           spent=1.0)
    system = provider.requests[0]["messages"][0]["content"]
    assert "SENTINEL-REPORT-LAUNCHER-9c41" in system, system[:400]
    assert "all checks passed" in system, system[:400]
    assert "is at " not in system, \
        "no absolute-path read instruction may be offered"
    assert "Read it as evidence" not in system
finally:
    provider.stop()
print("ok the accepted test report travels inline in the launcher briefing")

# ------------------------------------------------------- read turn then verdict

print("stage launcher read turns")

tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-read-"))
home, ledger = deploy(tmp)
tree = fresh_tree()
head = tree_head(tree)
provider = FakeProvider([
    response(sread(head, ["src/secret.txt"])),
    response(sverdict(head))])
try:
    env = launcher_env(tmp, home, ledger, "mainworks", revision=head,
                       extra={"REVIEW_MOCK_HOST": provider.host})
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("read turn then verdict", done, 0, calls=2, ledger=ledger,
           spent=1.0)
    rows = jsonl(Path(ledger, "usage.jsonl"))
    assert len({r["job"] for r in rows}) == 1, rows
    first, second = provider.requests
    assert "may request candidate files" in first["messages"][0]["content"]
    # The read turn is served by the trusted adapter from the launcher's
    # forwarded candidate checkout, as a user message of the SAME job.
    assert "--- src/secret.txt ---" in second["messages"][-1]["content"], \
        second["messages"][-1]["content"][:400]
    assert second["messages"][-1]["role"] == "user"
    assert "MARKER-ONLY-IN-FILE" in second["messages"][-1]["content"]
    assert second["messages"][0]["content"] == first["messages"][0]["content"]
finally:
    provider.stop()
print("ok requested file content reached the provider in the same job")

# A symlink to a path OUTSIDE the checkout cannot be provided: the launch
# closes with NO verdict instead of forwarding partial evidence, and the
# outside secret never leaks.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-symlink-"))
home, ledger = deploy(tmp)
outside = Path(tmp, "outside.txt")
outside.write_text("SECRET-OUTSIDE-THE-CHECKOUT\n")
tree = fresh_tree()
os.symlink(str(outside), str(tree / "src" / "link.txt"))
commit_tree(tree, "symlink")
head = tree_head(tree)
provider = FakeProvider([
    response(sread(head, ["src/link.txt", "src/secret.txt"])),
    response(legverdict(head))])
try:
    env = launcher_env(tmp, home, ledger, "mainworks", revision=head,
                       extra={"REVIEW_MOCK_HOST": provider.host})
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("symlink outside the checkout closes the launch", done, 75,
           calls=1, ledger=ledger, spent=1.0)
    assert "failed without a reply" in done.stdout
    assert "SECRET-OUTSIDE-THE-CHECKOUT" not in \
        json.dumps(provider.requests), "outside leak"
    assert "(not available)" not in json.dumps(provider.requests), \
        "no partial evidence may be forwarded"
    assert not (ledger / "settled.jsonl").exists(), "never settled"
finally:
    provider.stop()
print("ok a requested file the checkout cannot provide closes the launch"
      " with no verdict and no leak")

# A COMPLETE multi-read-turn review of a realistically sized candidate:
# four read turns of 60 KiB files each must all fit the SAME per-job USD 1
# reservation and end in a verdict, because the prospective bound is taken
# from the actual request size, not from the full catalog context length.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-multiread-"))
home, ledger = deploy(tmp)
tree = fresh_tree()
for name in ("one", "two", "three", "four", "five", "six", "seven",
             "eight"):
    (tree / "src" / (name + ".txt")).write_text(
        "CONTENT-MARKER-" + name + "\n" + "x" * 61440)
commit_tree(tree, "candidate files")
head = tree_head(tree)
provider = FakeProvider([
    response(sread(head, ["src/one.txt", "src/two.txt"])),
    response(sread(head, ["src/three.txt", "src/four.txt"])),
    response(sread(head, ["src/five.txt", "src/six.txt"])),
    response(sread(head, ["src/seven.txt", "src/eight.txt"])),
    response(sverdict(head)),
])
try:
    env = launcher_env(tmp, home, ledger, "opensdr", revision=head,
                       extra={"REVIEW_MOCK_HOST": provider.host})
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("complete four-read-turn review inside one dollar", done, 0,
           calls=5, ledger=ledger, spent=1.0)
    jobs = jsonl(Path(ledger, "reserved.jsonl"))
    assert len(jobs) == 1 and float(jobs[0]["usd"]) == 1.0, jobs
    assert len(provider.requests) == 5
    for index, name in enumerate(("one", "two", "three", "four", "five",
                                  "six", "seven", "eight")):
        turn = 1 + index // 2
        assert "CONTENT-MARKER-" + name \
            in provider.requests[turn]["messages"][-1]["content"], name
    fifth = provider.requests[4]["messages"][-1]["content"]
    assert "You requested candidate files" in fifth, fifth[:300]
    assert "The board lists entries" in provider.requests[4]["messages"][0]["content"]
    assert "CONTENT-MARKER-seven" in fifth and "CONTENT-MARKER-eight" in fifth
finally:
    provider.stop()
print("ok four read turns of a 480 KiB candidate fit the SAME USD 1"
      " reservation and end in a verdict")

# Per-invocation cost delta: two adapter invocations of ONE job report
# their OWN proven cost to MW_SPENT_FILE, never the cumulative job spend.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-delta-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
provider = FakeProvider([response(READ_REQUEST),
                         response(LEGACY_VERDICT, prompt=500000)])
try:
    spent_file = Path(tmp, "spent.json")
    adapter_env = {
        "PATH": os.environ["PATH"], "HOME": str(tmp),
        "MW_ID": "7",
        "REVIEW_GATEWAY_LEDGER": str(ledger),
        "MW_SPENT_FILE": str(spent_file),
        "MW_REQUEST_MAX_CENTS": "0",
        "MW_REQUEST_SECONDS": "30",
        "REVIEW_MOCK_MODEL": MODEL,
        "REVIEW_MOCK_HOST": provider.host,
    }
    request = json.dumps({"prompt": "Independently review the candidate.",
                          "schema": {}, "revision": REVISION,
                          "token": secrets.token_hex(12)})
    for expected in (1, 11):
        done = subprocess.run(
            [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
            input=request, capture_output=True, text=True, timeout=60,
            env=adapter_env)
        assert done.returncode == 0, (done.returncode, done.stdout,
                                      done.stderr)
        report = json.loads(spent_file.read_text())
        assert report["cents"] == expected, report
        assert report["finish_reason"] == "stop", report
    jobs = jsonl(Path(ledger, "reserved.jsonl"))
    assert len(jobs) == 1, jobs  # ONE reservation across both invocations
    assert len(jsonl(Path(ledger, "usage.jsonl"))) == 2
finally:
    provider.stop()
print("ok MW_SPENT_FILE reports each invocation's own cost delta")

# Exactly ONE truncation recovery mechanism: with MW_SPENT_FILE set the
# trusted launcher owns the recovery, so the adapter does NOT also retry
# in-invocation. A length finish is reported immediately — the proven
# first-call delta (one cent) IS reported, exit 0 with EMPTY stdout — and
# the launcher retries within the same reservation; two retry loops are
# never compounded against one reservation and deadline.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-singlemech-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
provider = FakeProvider([
    response("cut off", finish_reason="length"),
    response(VERDICT, usage={"prompt_tokens": 100, "completion_tokens": 10,
                             "total_tokens": 110,
                             "cache_write_tokens": 5})])
try:
    spent_file = Path(tmp, "spent.json")
    adapter_env = {
        "PATH": os.environ["PATH"], "HOME": str(tmp),
        "MW_ID": "7",
        "REVIEW_GATEWAY_LEDGER": str(ledger),
        "MW_SPENT_FILE": str(spent_file),
        "MW_REQUEST_MAX_CENTS": "0",
        "MW_REQUEST_SECONDS": "30",
        "REVIEW_MOCK_MODEL": MODEL,
        "REVIEW_MOCK_HOST": provider.host,
    }
    request = json.dumps({"prompt": "Independently review the candidate.",
                          "schema": {}, "revision": REVISION,
                          "token": secrets.token_hex(12)})
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
        input=request, capture_output=True, text=True, timeout=60,
        env=adapter_env)
    # The adapter reports the truncation immediately: no in-invocation
    # retry, so the second scripted response was never requested.
    assert done.returncode == 0, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    report = json.loads(spent_file.read_text())
    assert report["cents"] == 1, report
    assert report["finish_reason"] == "length", report
    assert len(jsonl(Path(ledger, "usage.jsonl"))) == 1
    assert len(jsonl(Path(ledger, "reserved.jsonl"))) == 1
    print("ok exactly one truncation mechanism: the adapter reports the"
          " typed truncation with its proven cost and no second retry loop")
finally:
    provider.stop()

# The per-job dollar bound — computed from the EXACT serialized request
# body (model, max_tokens, stream and messages) — refuses a request BEFORE
# it is sent, driven directly through the adapter: each proven call costs
# 20 cents of the one-dollar job reservation; the sixth request is refused
# before any provider traffic.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-dollar-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
provider = FakeProvider([response(READ_REQUEST, prompt=1000000,
                                  completion=0)])
try:
    spent_file = Path(tmp, "spent.json")
    adapter_env = {
        "PATH": os.environ["PATH"], "HOME": str(tmp),
        "MW_ID": "7",
        "REVIEW_GATEWAY_LEDGER": str(ledger),
        "MW_SPENT_FILE": str(spent_file),
        "MW_REQUEST_MAX_CENTS": "0",
        "MW_REQUEST_SECONDS": "30",
        "REVIEW_MOCK_MODEL": MODEL,
        "REVIEW_MOCK_HOST": provider.host,
    }
    request = json.dumps({"prompt": "Independently review the candidate.",
                          "schema": {}, "revision": REVISION,
                          "token": secrets.token_hex(12)})
    for turn in range(5):
        done = subprocess.run(
            [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
            input=request, capture_output=True, text=True, timeout=60,
            env=adapter_env)
        assert done.returncode == 0, (turn, done.returncode, done.stderr)
        report = json.loads(spent_file.read_text())
        assert report["cents"] == 20, report
    spent_before = len(jsonl(Path(ledger, "usage.jsonl")))
    assert spent_before == 5, spent_before
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
        input=request, capture_output=True, text=True, timeout=60,
        env=adapter_env)
    assert done.returncode == 75, (done.returncode, done.stdout, done.stderr)
    assert "exceeds the reserved per-job budget" in done.stderr, done.stderr
    assert len(provider.requests) == 5, \
        "the refused request must never reach the provider"
    assert len(jsonl(Path(ledger, "usage.jsonl"))) == 5
    jobs = jsonl(Path(ledger, "reserved.jsonl"))
    assert len(jobs) == 1 and float(jobs[0]["usd"]) == 1.0, jobs
finally:
    provider.stop()
print("ok per-job dollar bound refuses before send: five 20-cent calls"
      " exhaust the reservation, the sixth is refused")

# THE ATOMIC PER-JOB DOLLAR: the bound check and the usage-row record share
# ONE exclusive ledger-directory critical section, so a CONCURRENT WRITER
# of the same job whose row lands between this invocation's check and its
# record cannot push the job past the dollar — the record re-reads the
# job's proven rows under the same lock, sees the concurrent row, and the
# launch fails closed with no verdict instead of exceeding the bound.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-dollarconc-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
job = "mainworks-review-7-" + REVISION
provider = FakeProvider([response(READ_REQUEST, prompt=1000000,
                                  completion=0)])
try:
    # Simulate the concurrent writer: five 22-cent rows (110 cents in
    # total) land inside the provider handler, i.e. after the adapter's
    # pre-send bound check has already read the ledger (the invocation
    # then proves 11 more cents — 110 + 11 > 100, so only the locked
    # record can catch this).
    def concurrent_writer():
        with open(Path(ledger, "usage.jsonl"), "a") as f:
            for _ in range(5):
                f.write(json.dumps({"job": job, "usage": {
                    "prompt_tokens": 1048576, "completion_tokens": 4096,
                    "total_tokens": 1052672}}) + "\n")

    provider.hook = concurrent_writer
    spent_file = Path(tmp, "spent.json")
    adapter_env = {
        "PATH": os.environ["PATH"], "HOME": str(tmp),
        "MW_ID": "7",
        "REVIEW_GATEWAY_LEDGER": str(ledger),
        "MW_SPENT_FILE": str(spent_file),
        "MW_REQUEST_MAX_CENTS": "0",
        "MW_REQUEST_SECONDS": "30",
        "REVIEW_MOCK_MODEL": MODEL,
        "REVIEW_MOCK_HOST": provider.host,
    }
    request = json.dumps({"prompt": "Independently review the candidate.",
                          "schema": {}, "revision": REVISION,
                          "token": secrets.token_hex(12)})
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
        input=request, capture_output=True, text=True, timeout=60,
        env=adapter_env)
    provider.hook = None
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert "exceeded the reserved per-job budget" in done.stderr, done.stderr
    assert done.stdout == "", repr(done.stdout)
    # The paid row was recorded verbatim (both writers' rows), but nothing
    # was approved and the job was never settled.
    rows = [r for r in jsonl(Path(ledger, "usage.jsonl"))
            if r.get("job") == job]
    assert len(rows) == 5, rows
    assert not spent_file.exists(), "no proven delta is reported on a Fail"
    assert not (ledger / "settled.jsonl").exists(), "never settled"
    assert len(jsonl(Path(ledger, "reserved.jsonl"))) == 1
    print("ok the atomic per-job dollar: a concurrent same-job writer"
          " between check and record is caught under the same lock — no"
          " verdict, bound never exceeded")
finally:
    provider.hook = None
    provider.stop()

# SAME-JOB INVOCATION EXCLUSION ACROSS PROCESSES: two overlapping
# same-token invocations of ONE job — the exact release blocker — race
# for a per-job lease held across the WHOLE invocation (check -> catalog
# -> provider call -> record -> settle). With 99 preloaded one-cent rows
# the surviving invocation is allowed exactly one more one-cent call; the
# loser must fail closed BEFORE any provider call. A barrier inside the
# fake chat handler waits up to 2 s for TWO simultaneous in-flight
# requests and counts ACTUAL chat calls — not stored usage rows and not
# approval counts.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-samelock-"))
home, ledger = deploy(tmp)
install_key_file(tmp)
job = "mainworks-review-7-" + REVISION
# A generated synthetic hex token: the continuation token is a random
# per-launch secret, never a fixed fixture value.
token = secrets.token_hex(12)
# Seed the shared ledger exactly as a prior launcher launch left it: one
# USD 1 reservation, its continuation token, 99 proven one-cent rows
# (prompt 1000 at 0.2 + completion 50 at 0.6 => ceil(0.023*100) = 1 cent).
with open(Path(ledger, "reserved.jsonl"), "a") as f:
    f.write(json.dumps({"utc": 1, "job": job, "usd": 1}) + "\n")
with open(Path(ledger, "continuation.jsonl"), "a") as f:
    f.write(json.dumps({"job": job, "token": token}) + "\n")
with open(Path(ledger, "usage.jsonl"), "a") as f:
    for _ in range(99):
        f.write(json.dumps({"job": job, "usage": {
            "prompt_tokens": 1000, "completion_tokens": 50,
            "total_tokens": 1050}}) + "\n")
provider = FakeProvider([response(legverdict(REVISION))])
provider.barrier = 2  # wait up to 2 s for TWO simultaneous chat requests
try:
    request = json.dumps({"prompt": "Independently review the candidate.",
                          "schema": {}, "revision": REVISION,
                          "token": token})
    common_env = {
        "PATH": os.environ["PATH"], "HOME": str(tmp),
        "MW_ID": "7",
        "REVIEW_GATEWAY_LEDGER": str(ledger),
        "MW_REQUEST_MAX_CENTS": "0",
        "MW_REQUEST_SECONDS": "30",
        "REVIEW_MOCK_MODEL": MODEL,
        "REVIEW_MOCK_HOST": provider.host,
    }
    procs = []
    for index in range(2):
        env = dict(common_env)
        env["MW_SPENT_FILE"] = str(Path(tmp, "spent-%d.json" % index))
        procs.append(subprocess.Popen(
            [sys.executable, str(home / "entry.py"), "adapter", "mainworks"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, env=env))
    outs = [p.communicate(request) for p in procs]
    codes = [p.returncode for p in procs]
    provider.barrier = None
    # The barrier never saw two simultaneous chat requests: exactly ONE
    # chat call was made across both processes.
    assert len(provider.requests) == 1, \
        ("two same-job invocations produced %d chat calls"
         % len(provider.requests), codes, outs)
    # Exactly one invocation succeeded with the verdict; the other failed
    # closed on the per-job lease before any provider call.
    assert sorted(codes) == [0, 1], (codes, outs)
    winner = outs[codes.index(0)]
    loser = outs[codes.index(1)]
    assert json.loads(winner[0])["verdict"] == "approve", winner
    assert winner[0].count("approve") >= 1
    assert ("already in progress" in loser[1]
            or "already completed and settled" in loser[1]
            or "already attempted and reserved" in loser[1]), loser
    assert loser[0] == "", loser
    # One verdict, one settled row, ONE reservation, at most 100
    # accounted cents for the job (99 preloaded + the one new call).
    rows = [r for r in jsonl(Path(ledger, "usage.jsonl"))
            if r.get("job") == job]
    assert len(rows) == 100, len(rows)
    settled = [r for r in jsonl(Path(ledger, "settled.jsonl"))
               if r.get("job") == job]
    assert len(settled) == 1, settled
    jobs = jsonl(Path(ledger, "reserved.jsonl"))
    assert len([j for j in jobs if j.get("job") == job]) == 1, jobs
    print("ok same-job exclusion across processes: two overlapping"
          " same-token invocations make ONE chat call, return ONE verdict,")
    print("   settle ONE row and never exceed 100 accounted cents; the"
          " loser fails closed before any provider call")
finally:
    provider.barrier = None
    provider.stop()

# Reads past the bound: still no verdict, one reservation, exit 75.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-readbound-"))
home, ledger = deploy(tmp)
tree = fresh_tree()
head = tree_head(tree)
provider = FakeProvider([response(sread(head, ["src/secret.txt"]))])
try:
    env = launcher_env(tmp, home, ledger, "opensdr", revision=head,
                       extra={"REVIEW_MOCK_HOST": provider.host})
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("read turns past the bound", done, 75, calls=5,
           ledger=ledger, spent=1.0)
    assert done.stdout.startswith("No review verdict: ")
finally:
    provider.stop()

# A read request naming another revision is not a read request and not a
# verdict: it faces the strict shape check and its one format repair.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-wrongread-"))
home, ledger = deploy(tmp)
provider = FakeProvider([
    response(sread(OTHER, ["src/secret.txt"])),
    response(VERDICT)])
try:
    env = launcher_env(tmp, home, ledger, "ohuck",
                       extra={"REVIEW_MOCK_HOST": provider.host})
    tree = fresh_tree()
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("wrong-revision read request takes the repair path", done, 0,
           calls=2, ledger=ledger, spent=1.0)
finally:
    provider.stop()

# ----------------------------------------------------- truncation and failure

print("stage truncation, bounds and failure")

# Length under the launcher contract: the adapter reports the typed
# truncation immediately (one mechanism), the LAUNCHER recovers within the
# same reservation, and the complete reply ends the launch.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-trunc-"))
home, ledger = deploy(tmp)
provider = FakeProvider([response("cut off", finish_reason="length"),
                         response(VERDICT)])
try:
    env = launcher_env(tmp, home, ledger, "mainworks",
                       extra={"REVIEW_MOCK_HOST": provider.host})
    tree = fresh_tree()
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("length then launcher recovery inside one reservation", done, 0,
           calls=2, ledger=ledger, spent=1.0)
finally:
    provider.stop()

# Repeated length past the launcher's retry bound: empty stdout, typed
# truncation, no verdict. Each launcher attempt is ONE adapter request (no
# compounded in-invocation retry): three attempts, three calls.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-trunc2-"))
home, ledger = deploy(tmp)
provider = FakeProvider([response("cut off", finish_reason="length")])
try:
    env = launcher_env(tmp, home, ledger, "opensdr",
                       extra={"REVIEW_MOCK_HOST": provider.host})
    tree = fresh_tree()
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("repeated truncation ends with no verdict", done, 75,
           reason="stayed truncated", calls=3, ledger=ledger, spent=1.0)
finally:
    provider.stop()

# The WHOLE gateway-protocol invocation — catalog, first call and the
# in-invocation length retry TOGETHER — stays inside the caller's overall
# time budget: with four seconds of caller budget and a provider whose
# retry never answers in time, the adapter stops inside the bound instead
# of spending up to two fresh 300 s request timeouts.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-gwtime-"))
home, ledger = deploy(tmp)
provider = FakeProvider([response("cut off", finish_reason="length"),
                         response(LEGACY_VERDICT)], delay=60)
try:
    started = time.monotonic()
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "mainworks"],
        input=gateway_payload(), capture_output=True, text=True, timeout=60,
        env=gateway_env(tmp, home, ledger, provider,
                        extra={"MW_REQUEST_SECONDS": "4"}))
    elapsed = time.monotonic() - started
    assert done.returncode == 1, (done.returncode, done.stdout, done.stderr)
    assert done.stdout == "", repr(done.stdout)
    assert elapsed < 30, elapsed
finally:
    provider.stop()
print("ok the gateway invocation (call and retry together) stays inside"
      " the caller's overall time budget")

# An unknown usage term fails closed: the paid row is recorded verbatim,
# nothing is priced by assumption, no verdict.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-term-"))
home, ledger = deploy(tmp)
provider = FakeProvider([response(VERDICT,
                                  usage={"prompt_tokens": 5100,
                                         "completion_tokens": 180,
                                         "total_tokens": 5280,
                                         "cache_write_tokens": 9})])
try:
    env = launcher_env(tmp, home, ledger, "mainworks",
                       extra={"REVIEW_MOCK_HOST": provider.host})
    tree = fresh_tree()
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("unknown usage term fails closed", done, 75,
           reason="temporarily unavailable", calls=1, ledger=ledger)
    # A corrupt line in the shared usage log — from any writer — must not
    # fail an unrelated job: the next job prices only its own rows.
    with open(Path(ledger, "usage.jsonl"), "a") as f:
        f.write("{corrupt line from another writer\n")
    provider2 = FakeProvider([response(VERDICT)])
    try:
        env = launcher_env(tmp, home, ledger, "opensdr",
                           extra={"REVIEW_MOCK_HOST": provider2.host})
        done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                              env=env, capture_output=True, text=True,
                              timeout=120)
        expect("a corrupt usage line never fails an unrelated job", done, 0,
               calls=2, ledger=ledger)
        jobs = jsonl(Path(ledger, "reserved.jsonl"))
        assert len(jobs) == 2, jobs
        assert any(j["job"].startswith("opensdr-review-7-") for j in jobs)
    finally:
        provider2.stop()
finally:
    provider.stop()

# A provider that never answers is bounded by the remaining caller time.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-slow-"))
home, ledger = deploy(tmp)
provider = FakeProvider([response(VERDICT)], delay=60)
try:
    env = launcher_env(tmp, home, ledger, "ohuck",
                       extra={"REVIEW_MOCK_HOST": provider.host,
                              "MW_TIME_BUDGET_SECONDS": "4"})
    tree = fresh_tree()
    started = time.monotonic()
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    elapsed = time.monotonic() - started
    expect("provider timeout inside the caller bound", done, 75,
           reason="exceeded its request time", ledger=ledger)
    assert elapsed < 60, elapsed
finally:
    provider.stop()

# -------------------------------------------------------------- isolation

tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-iso-"))
home, ledger = deploy(tmp)
provider = FakeProvider([response(VERDICT)])
try:
    env = launcher_env(tmp, home, ledger, "mainworks",
                       extra={"REVIEW_MOCK_HOST": provider.host})
    tree = fresh_tree()
    done = subprocess.run([sys.executable, str(LAUNCHER)], cwd=tree,
                          env=env, capture_output=True, text=True, timeout=120)
    expect("isolation run", done, 0, calls=1, ledger=ledger, spent=1.0)
    for channel in (Path(ledger, "usage.jsonl").read_text(),
                    Path(ledger, "reserved.jsonl").read_text(),
                    done.stdout, done.stderr):
        assert KEY not in channel, "the operator key leaked into a channel"
        assert "MW_SHARED_LEDGER" not in channel
    # The usage and reservation rows keep their existing exact shapes.
    rows = jsonl(Path(ledger, "usage.jsonl"))
    assert set(rows[0]) == {"job", "usage"}, rows
    assert set(rows[0]["usage"]) == {"prompt_tokens", "completion_tokens",
                                     "total_tokens"}, rows
    assert not (home / "__pycache__").exists(), \
        "no __pycache__ may be written into the deploy directory"
finally:
    provider.stop()

# Missing project argv never silently serves opensdr.
tmp = Path(tempfile.mkdtemp(prefix="mw-bridge-noproj-"))
home, ledger = deploy(tmp)
provider = FakeProvider([response(VERDICT)])
try:
    request = json.dumps({"prompt": "Independently review this candidate.",
                          "schema": {}, "revision": REVISION})
    done = subprocess.run(
        [sys.executable, str(home / "entry.py"), "adapter"],
        input=request, capture_output=True, text=True, timeout=30,
        env={"PATH": os.environ["PATH"], "HOME": str(tmp), "MW_ID": "7",
             "REVIEW_GATEWAY_KEY": KEY,
             "REVIEW_GATEWAY_LEDGER": str(ledger),
             "REVIEW_MOCK_MODEL": MODEL,
             "REVIEW_MOCK_HOST": provider.host})
    assert done.returncode == 2, (done.returncode, done.stdout, done.stderr)
    assert not (ledger / "usage.jsonl").exists()
    assert not (ledger / "reserved.jsonl").exists()
finally:
    provider.stop()

print("All review bridge tests passed")
