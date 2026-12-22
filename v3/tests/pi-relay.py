"""Offline checks for scripts/pi-relay, the reusable V3 Pi relay integration.

Run from v3/ with python3 tests/pi-relay.py. Everything is a fake provider and a
local loopback relay: no live provider call, credential, service or project file
is touched. GY-429x.
"""
import json
import os
import socket
import subprocess
import sys
import threading
import time
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import tempfile
import runpy
import urllib.request

relay_module = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" / "pi-relay"))
parse_retry_after = relay_module["parse_retry_after"]
backoff_delay = relay_module["backoff_delay"]
alias_key = relay_module["alias_key"]
build_relay_server = relay_module["build_relay_server"]
ThrottleBook = relay_module["ThrottleBook"]
FakeClock = relay_module["FakeClock"]
Relay = relay_module["Relay"]
parse_upstream = relay_module["parse_upstream"]

LOCAL_PATH = "/v1/chat/completions"
UPSTREAM_PATH = "/api/coding/paas/v4/chat/completions"


def post(connection, path, body=b"{}", alias=None, extra=None):
    headers = {"Content-Type": "application/json"}
    if alias:
        headers["X-Pi-Relay-Alias"] = alias
    headers.update(extra or {})
    connection.request("POST", path, body=body, headers=headers)
    response = connection.getresponse()
    payload = response.read()
    return response.status, dict(response.getheaders()), payload


class FakeProviderHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def do_POST(self):
        # The relay must hit the fixed provider endpoint, never a doubled path.
        assert self.path == UPSTREAM_PATH, f"provider saw wrong path {self.path!r}"
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        script = type(self)
        step = script.steps.pop(0) if script.steps else script.default
        type(self).forward_times.append(time.time())
        if step == "close":  # ambiguous: accepted the request, then died with no answer
            self.request.shutdown(socket.SHUT_RDWR)
            self.request.close()
            return
        status, headers, body = step
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def fake_provider(steps, default):
    """A scripted loopback provider; `steps` answers in order, then `default` forever."""
    attributes = {"steps": list(steps), "default": default, "forward_times": []}
    server = ThreadingHTTPServer(("127.0.0.1", 0), type("Scripted", (FakeProviderHandler,), attributes))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


def shutdown(server):
    server.shutdown()
    server.server_close()


def start_relay(tmp, provider, **kwargs):
    kwargs.setdefault("upstream_host", "127.0.0.1")
    kwargs.setdefault("upstream_port", provider.server_address[1])
    kwargs.setdefault("upstream_path", UPSTREAM_PATH)
    kwargs.setdefault("tls", False)
    kwargs.setdefault("log", lambda line: None)
    relay = build_relay_server(("127.0.0.1", 0), tmp.name, **kwargs)
    threading.Thread(target=relay.serve_forever, daemon=True).start()
    return relay


def recording_rng(values):
    """A nonconstant rng: it draws from `values` in order and records every draw."""
    draws = []

    def rng():
        value = values[min(len(draws), len(values) - 1)]
        draws.append(value)
        return value

    return rng, draws


# --- unit: Retry-After parsing ----------------------------------------------------

now = 1_700_000_000.0
assert parse_retry_after("2", now) == 2
assert parse_retry_after("0", now) == 0
assert parse_retry_after("180", now) == 180
assert parse_retry_after("  30  ", now) == 30
assert parse_retry_after("Thu, 16 Nov 2023 00:00:02 GMT", 1_700_092_800.0) == 2
assert parse_retry_after("Thu, 16 Nov 2023 00:00:00 GMT", 1_700_092_800.0) == 0, "past date waits nothing"
assert parse_retry_after("soon", now) is None
assert parse_retry_after("-5", now) is None
assert parse_retry_after("--5", now) is None, "multi-dash junk falls back, never ValueError"
assert parse_retry_after("---", now) is None
assert parse_retry_after("²", now) is None, "superscript digits are not ASCII decimal"
assert parse_retry_after("５", now) is None, "fullwidth digits are not ASCII decimal"
assert parse_retry_after("1.5", now) is None
assert parse_retry_after("1e3", now) is None
assert parse_retry_after("9" * 5000, now) is None, "oversize digits fall back safely, never crash"
assert parse_retry_after("2147483647", now) == 2147483647, "long but realistic cooldowns parse in full"
assert parse_retry_after("", now) is None
assert parse_retry_after("   ", now) is None
assert parse_retry_after(None, now) is None

# --- unit: bounded jittered backoff ------------------------------------------------

always = lambda value: (lambda *a: value)
assert backoff_delay(0, always(0.5), jitter=0.0) == 0.5
assert backoff_delay(3, always(0.5), base_seconds=1.0, max_seconds=3.0, jitter=0.0) == 3.0, "capped"
assert backoff_delay(2, always(0.0), base_seconds=1.0, jitter=0.25) == 3.0, "lower jitter edge"
assert backoff_delay(2, always(1.0), base_seconds=1.0, jitter=0.25) == 5.0, "upper jitter edge"
assert backoff_delay(0, always(0.0), base_seconds=1.0, jitter=0.25) >= 0.0

# --- unit: alias keys --------------------------------------------------------------

assert alias_key("pi-a") == "pi-a"
assert alias_key("Pi A/../etc") == "pi-a-..-etc"
assert alias_key("///") == "default"

# --- unit: upstream/listen parsing (bare host without a port must not crash) -------

assert parse_upstream("api.z.ai") == ("api.z.ai", None)
assert parse_upstream("127.0.0.1:8443") == ("127.0.0.1", 8443)
assert parse_upstream("host:port") == ("host:port", None), "non-numeric port stays a host"

print("ok: unit parsing of Retry-After (incl. malformed values), backoff, aliases and upstream addresses")

# --- scripted 429 then success: the valid Retry-After is honoured in full ----------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
provider, _thread = fake_provider(
    [(429, {"Retry-After": "2"}, b"throttled"), (200, {}, b"session continues")],
    (200, {}, b"session continues"))
relay = start_relay(tmp, provider, clock=clock, rng=lambda: 0.5)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    status, headers, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 200, status
    assert body == b"session continues", body
    assert relay.relay.stats.aliases["pi-a"]["requests"] == 1
    assert relay.relay.stats.aliases["pi-a"]["throttled"] == 1
    assert relay.relay.stats.aliases["pi-a"]["forwards"] == 1
    assert relay.relay.stats.aliases["pi-a"]["last_wait_ms"] == 2000, "the full asked delay is recorded"
    assert sum(clock.sleeps) == 2.0 and clock.sleeps, (clock.sleeps, "the full asked delay is waited")
    # The refusal was shared: the alias state carries the full throttle end for other processes.
    assert relay.relay.book.throttled_until("pi-a") == clock.now(), "full shared cooldown kept"
    status_payload = json.loads(relay.relay.stats.status())
    assert status_payload["aliases"]["pi-a"]["throttled"] == 1
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: scripted 429 then success honours the valid Retry-After in full and shares it")

# --- a lowercase retry-after header is honoured too ---------------------------------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
provider, _thread = fake_provider(
    [(429, {"retry-after": "2"}, b"throttled"), (200, {}, b"ok")], (200, {}, b"ok"))
relay = start_relay(tmp, provider, clock=clock, rng=lambda: 0.5)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    status, _, _ = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 200, status
    assert sum(clock.sleeps) == 2.0, (clock.sleeps, "the lowercase header window is waited in full")
    assert relay.relay.book.throttled_until("pi-a") == clock.now(), "shared from the lowercase header"
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: a lowercase retry-after header is honoured and shared like any other")

# --- headerless 429: one draw, and book window == logged delay == actual wait -------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
rng, draws = recording_rng([1.0])  # nonconstant on purpose: any second draw would diverge
provider, _thread = fake_provider([(429, {}, b"throttled"), (200, {}, b"ok")], (200, {}, b"ok"))
log_lines = []
relay = start_relay(tmp, provider, clock=clock, rng=rng, log=log_lines.append)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    requested_at = clock.now()
    status, _, _ = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 200, status
    delay = 0.375 + 0.25 * 1.0  # base 0.5, jitter 0.25, draw 1.0
    assert len(draws) == 1, (draws, "exactly one RNG invocation per 429 — no redraw in ride_out")
    assert sum(clock.sleeps) == delay, (clock.sleeps, "the logged delay is exactly the waited delay")
    assert relay.relay.book.throttled_until("pi-a") == requested_at + delay, \
        "the shared book window is the same single delay"
    assert any(f"delay_ms={int(delay * 1000)}" in line for line in log_lines), \
        (log_lines, "the throttled log records the same single delay")
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: a headerless 429 draws one fallback window shared by book, log and actual wait")

# --- junk Retry-After: bounded jittered fallback ------------------------------------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
rng, draws = recording_rng([0.0])
provider, _thread = fake_provider(
    [(429, {"Retry-After": "soon"}, b""), (200, {}, b"ok")], (200, {}, b"ok"))
relay = start_relay(tmp, provider, clock=clock, rng=rng)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    status, _, _ = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 200, status
    assert len(draws) == 1, (draws, "one bounded backoff draw replaces the junk header")
    assert sum(clock.sleeps) == 0.375, (clock.sleeps, "one bounded backoff step")
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: a junk Retry-After falls back to bounded jittered backoff")

# --- malformed Retry-After (--5, superscript) never crashes the handler -------------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
provider, _thread = fake_provider(
    [(429, {"Retry-After": "--5"}, b""), (200, {}, b"ok")], (200, {}, b"ok"))
relay = start_relay(tmp, provider, clock=clock, rng=lambda: 0.5)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    status, _, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 200 and body == b"ok", (status, body)
    assert sum(clock.sleeps) == 0.5, (clock.sleeps, "malformed header fell back to bounded backoff")
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: a malformed multi-dash Retry-After falls back safely instead of crashing")

# --- Retry-After longer than the allowance: stop without replay, keep the cooldown --

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
provider, _thread = fake_provider([(429, {"Retry-After": "180"}, b"throttled")], (200, {}, b"unreached"))
relay = start_relay(tmp, provider, max_wait_seconds=120.0, clock=clock, rng=lambda: 0.5)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    requested_at = clock.now()
    status, headers, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 503, status
    payload = json.loads(body)
    assert payload["error"] == "infrastructure_retry", payload
    assert payload["retryable"] is True
    assert payload["alias"] == "pi-a"
    assert headers.get("Retry-After") == "180", (headers, "the real shared cooldown is advertised")
    assert clock.sleeps == [], (clock.sleeps, "no replay wait started for a window beyond the budget")
    assert relay.relay.stats.aliases["pi-a"]["throttled"] == 1
    assert relay.relay.stats.aliases["pi-a"]["forwards"] == 0, "no second forward inside a forbidden window"
    assert relay.relay.stats.aliases["pi-a"]["exhausted"] == 1
    assert relay.relay.book.throttled_until("pi-a") == requested_at + 180, "the full 180 s cooldown is shared"
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: Retry-After beyond the allowance stops without replay and keeps the shared cooldown")

# --- a valid Retry-After is never shortened by the delay cap ------------------------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
provider, _thread = fake_provider(
    [(429, {"Retry-After": "45"}, b""), (200, {}, b"ok")], (200, {}, b"ok"))
relay = start_relay(tmp, provider, max_delay_seconds=30.0, clock=clock, rng=lambda: 0.5)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    status, _, _ = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 200, status
    assert sum(clock.sleeps) == 45.0, (clock.sleeps, "the asked window is waited whole, not capped")
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: a valid Retry-After is never shortened by the delay cap")

# --- sustained throttle: exhaustion cooldown equals the one drawn window ------------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
rng, draws = recording_rng([0.0, 1.0])  # nonconstant: a redraw would change the cooldown
provider, _thread = fake_provider([], (429, {}, b"throttled"))
log_lines = []
relay = start_relay(tmp, provider, max_wait_seconds=0.8, max_delay_seconds=30.0,
                    clock=clock, rng=rng, log=log_lines.append)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    requested_at = clock.now()
    status, headers, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 503, status
    payload = json.loads(body)
    assert payload["error"] == "infrastructure_retry" and payload["retryable"] is True, payload
    assert payload["attempts"] == 2, (payload, "the budget bounds the attempts")
    assert payload["waited_ms"] == 375, (payload, "only the first window was actually waited")
    first = 0.375 + 0.25 * 0.0    # 0.375, waited in full
    second = 0.5 * 2 - 0.25 + 0.5 * 1.0  # attempt 2: raw 1.0, jitter draw 1.0 -> 1.25 s
    assert len(draws) == 2, (draws, "one draw per 429, none redrawn at exhaustion")
    assert sum(clock.sleeps) == first, (clock.sleeps, "no second wait started past the budget")
    assert any(f"delay_ms={int(first * 1000)}" in line for line in log_lines), log_lines
    assert any(f"delay_ms={int(second * 1000)}" in line for line in log_lines), \
        (log_lines, "the exhausted window is the same single drawn delay")
    assert headers.get("Retry-After") == "1", (headers, "the full remaining cooldown is advertised")
    assert relay.relay.book.throttled_until("pi-a") == requested_at + first + second, \
        "the shared cooldown is the full drawn window that exhausted the budget"
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: a sustained throttle exhausts into a typed infrastructure retry, one drawn window throughout")

# --- sustained valid Retry-After throttle: typed exhaustion, bounded attempts -------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
provider, _thread = fake_provider([], (429, {"Retry-After": "1"}, b"throttled"))
relay = start_relay(tmp, provider, max_wait_seconds=2.3, max_delay_seconds=30.0,
                    clock=clock, rng=lambda: 0.5)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    status, headers, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 503, status
    assert headers.get("Retry-After") == "1", headers
    payload = json.loads(body)
    assert payload["error"] == "infrastructure_retry" and payload["retryable"] is True, payload
    assert payload["attempts"] == 3, (payload, "the budget bounds the attempts")
    assert payload["waited_ms"] == 2000, payload
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: a sustained valid-header throttle exhausts into a typed infrastructure retry with bounded attempts")

# --- independent aliases never block each other -------------------------------------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
book = ThrottleBook(tmp.name, clock)
book.mark("pi-b", clock.now() + 60)
provider, _thread = fake_provider([], (200, {}, b"ok"))
relay = start_relay(tmp, provider, clock=clock, rng=lambda: 0.5)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    status, _, _ = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 200 and clock.sleeps == [], "alias a forwards immediately"
    status, _, _ = post(connection, LOCAL_PATH, alias="pi-b")
    assert status == 200, status
    assert sum(clock.sleeps) == 60.0, (clock.sleeps, "alias b waited only its own window")
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: independent aliases keep independent state and never wait on each other")

# --- concurrent workers of one alias share the throttle across processes ------------

tmp = tempfile.TemporaryDirectory()
# A genuinely separate relay process learns the window first and records it in the shared state.
marked = subprocess.run([sys.executable, "-c", """
import runpy, sys, time
module = runpy.run_path(sys.argv[1])
module['ThrottleBook'](sys.argv[2]).mark('pi-a', time.time() + 1.0)
""", str(Path(__file__).resolve().parents[1] / "scripts" / "pi-relay"), tmp.name],
    capture_output=True, timeout=30)
assert marked.returncode == 0, marked.stderr
provider, _thread = fake_provider([], (200, {}, b"ok"))
relay = start_relay(tmp, provider)
try:
    answers = {}

    def worker(name):
        connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=15)
        answers[name] = post(connection, LOCAL_PATH, alias="pi-a")
        connection.close()

    threads = [threading.Thread(target=worker, args=(name,)) for name in ("w1", "w2")]
    for t in threads:
        t.start()
    for t in threads:
        t.join(20)
    assert len(answers) == 2 and all(a[0] == 200 for a in answers.values()), answers
    assert relay.relay.stats.aliases["pi-a"]["requests"] == 2
    assert relay.relay.stats.aliases["pi-a"]["waits"] >= 2, "each worker honoured the shared window"
    assert relay.relay.stats.aliases["pi-a"]["forwards"] == 2, "exactly one paid request per worker"
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: concurrent workers of one alias coordinate through the shared state and never spend into the limit")

# --- concurrent shared-window extension, within budget: wait the EXTENDED window ----

tmp = tempfile.TemporaryDirectory()
book = ThrottleBook(tmp.name)
start = time.time()
book.mark("pi-a", start + 1.0)  # this relay learns a 1 s window
provider, _thread = fake_provider([], (200, {}, b"ok"))
relay = start_relay(tmp, provider, max_wait_seconds=10.0)


def extender():
    # Another relay process extends the alias window while the first one is sleeping.
    time.sleep(0.25)
    ThrottleBook(tmp.name).mark("pi-a", start + 4.0)


extender_thread = threading.Thread(target=extender)
try:
    extender_thread.start()
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=15)
    status, _, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 200 and body == b"ok", (status, body)
    assert provider.RequestHandlerClass.forward_times, "the provider saw exactly one forward"
    assert provider.RequestHandlerClass.forward_times[0] >= start + 4.0 - 0.2, \
        (provider.RequestHandlerClass.forward_times, start, "the relay re-read the extended window and waited it, not the stale 1 s")
    assert relay.relay.stats.aliases["pi-a"]["waits"] >= 2, \
        (relay.relay.stats.aliases["pi-a"], "the shared window was re-checked after the first wait")
    assert relay.relay.stats.aliases["pi-a"]["forwards"] == 1, "exactly one paid request"
    connection.close()
finally:
    extender_thread.join(5)
    shutdown(relay)
    shutdown(provider)

print("ok: an extended shared window inside the budget is re-read after the wait and honoured before forwarding")

# --- concurrent shared-window extension beyond budget: typed 503, zero forwards -----

tmp = tempfile.TemporaryDirectory()
book = ThrottleBook(tmp.name)
start = time.time()
book.mark("pi-a", start + 1.0)
provider, _thread = fake_provider([], (200, {}, b"unreached for pi-a"))
relay = start_relay(tmp, provider, max_wait_seconds=10.0)


def far_extender():
    # The second relay pushes the window far past the first relay's remaining allowance.
    time.sleep(0.25)
    ThrottleBook(tmp.name).mark("pi-a", start + 30.0)


extender_thread = threading.Thread(target=far_extender)
try:
    extender_thread.start()
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=15)
    status, headers, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 503, status
    payload = json.loads(body)
    assert payload["error"] == "infrastructure_retry" and payload["retryable"] is True, payload
    assert payload["attempts"] == 0, (payload, "a shared-cooldown exhaustion never counts as a forward attempt")
    assert int(headers.get("Retry-After", "0")) >= 19, (headers, "the remaining shared cooldown is advertised")
    assert provider.RequestHandlerClass.forward_times == [], (provider.RequestHandlerClass.forward_times, "zero upstream forwards past the deadline")
    assert relay.relay.stats.aliases["pi-a"]["forwards"] == 0
    assert relay.relay.stats.aliases["pi-a"]["exhausted"] == 1
    assert ThrottleBook(tmp.name).throttled_until("pi-a") >= start + 30.0 - 0.2, "the full shared window is kept"
    connection.close()

    # An independent alias keeps working while pi-a is stopped at its extended window.
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    status, _, body = post(connection, LOCAL_PATH, alias="pi-b")
    assert status == 200 and body == b"unreached for pi-a", (status, body, "alias b never waited on alias a")
    connection.close()
    assert relay.relay.stats.aliases["pi-b"]["forwards"] == 1, "the independent alias forwarded unblocked"
finally:
    extender_thread.join(5)
    shutdown(relay)
    shutdown(provider)

print("ok: an extended shared window beyond the budget exhausts typed with zero forwards while other aliases continue")

# --- cancellation: a cancelled wait makes no further upstream attempt ---------------

tmp = tempfile.TemporaryDirectory()
provider, _thread = fake_provider([], (200, {}, b"unreached"))
relay = start_relay(tmp, provider)
relay.relay.book.mark("pi-a", time.time() + 30)
try:
    sock = socket.create_connection(("127.0.0.1", relay.server_address[1]), timeout=5)
    sock.sendall(f"POST {LOCAL_PATH} HTTP/1.1\r\nHost: relay\r\nX-Pi-Relay-Alias: pi-a\r\n"
                 "Content-Type: application/json\r\nContent-Length: 2\r\n\r\n{}".encode())
    time.sleep(0.3)  # the relay is now holding the request open inside the shared window
    sock.shutdown(socket.SHUT_RDWR)
    sock.close()
    time.sleep(1.0)  # let the relay notice the peer is gone
    assert relay.relay.stats.aliases["pi-a"]["cancelled"] == 1, relay.relay.stats.aliases["pi-a"]
    assert relay.relay.stats.aliases["pi-a"]["forwards"] == 0, "no paid request after cancellation"
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: a cancelled wait releases the session without spending a request")

# --- non-429 failures pass through exactly once --------------------------------------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
provider, _thread = fake_provider([], (500, {"Retry-After": "7"}, b"provider error"))
relay = start_relay(tmp, provider, clock=clock, rng=lambda: 0.5)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    status, headers, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 500, status
    assert body == b"provider error", (body, "the body streams through untouched")
    assert headers.get("Retry-After") == "7", (headers, "response headers pass through")
    assert clock.sleeps == [], (clock.sleeps, "a server error is never retried blind")
    assert relay.relay.stats.aliases["pi-a"]["forwards"] == 1
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: non-429 failures pass through exactly once with headers and body intact")

# --- ambiguous transport failure: typed, never replayed ------------------------------

tmp = tempfile.TemporaryDirectory()
clock = FakeClock()
provider, _thread = fake_provider([], "close")
relay = start_relay(tmp, provider, clock=clock, rng=lambda: 0.5)
try:
    connection = HTTPConnection("127.0.0.1", relay.server_address[1], timeout=10)
    status, _, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 502, status
    payload = json.loads(body)
    assert payload["error"] == "relay_upstream_unreachable" and payload["retryable"] is True, payload
    assert relay.relay.stats.aliases["pi-a"]["forwards"] == 0
    assert clock.sleeps == [], "an ambiguous attempt is never replayed"
    connection.close()
finally:
    shutdown(relay)
    shutdown(provider)

print("ok: an ambiguous transport failure answers typed and is never replayed")

# --- a plain BaseHTTPRequestHandler adapter mounts the engine (no peer_gone) ---------

tmp = tempfile.TemporaryDirectory()


class MountedAdapterHandler(BaseHTTPRequestHandler):
    """Deliberately offers no peer_gone: the generic trusted-native mounting shape."""
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        alias = self.headers.get("X-Pi-Relay-Alias") or "default"
        retry_after = parse_retry_after(self.server.headers_429.get("Retry-After"), self.server.relay.clock.now())
        if retry_after is None:  # the documented mounting snippet: guard the None before marking
            retry_after = backoff_delay(0, lambda: 0.5)
        self.server.relay.book.mark(alias, self.server.relay.clock.now() + retry_after)
        started = self.server.relay.clock.now()
        self.server.relay.ride_out(self, alias, retry_after, None, 1, started)
        body = json.dumps({"mounted": True}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


# The mounted adapter answered 429 with Retry-After: 1; ride_out must wait it out in full.
adapter_relay = Relay(tmp.name, clock=FakeClock())
server = ThreadingHTTPServer(("127.0.0.1", 0), MountedAdapterHandler)
server.relay = adapter_relay
server.headers_429 = {"Retry-After": "1"}
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
try:
    connection = HTTPConnection("127.0.0.1", server.server_address[1], timeout=10)
    status, _, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 200, status
    assert json.loads(body) == {"mounted": True}, body
    assert adapter_relay.clock.sleeps and sum(adapter_relay.clock.sleeps) == 1.0, \
        (adapter_relay.clock.sleeps, "the mounted adapter rode out the full window without peer_gone")
    assert adapter_relay.book.throttled_until("pi-a") > 0, "the adapter shared the window"
    connection.close()
finally:
    shutdown(server)

print("ok: a plain BaseHTTPRequestHandler adapter mounts ride_out and wait_until without peer_gone")

# --- CLI entrypoint: the standalone relay serves status and exits on SIGTERM --------

tmp = tempfile.TemporaryDirectory()
provider, _thread = fake_provider([], (200, {}, b"ok"))
probe = socket.socket()
probe.bind(("127.0.0.1", 0))
cli_port = probe.getsockname()[1]
probe.close()
env = dict(os.environ)
env.update({
    "PI_RELAY_LISTEN": f"127.0.0.1:{cli_port}",
    "PI_RELAY_STATE_DIR": tmp.name,
    "PI_RELAY_INSECURE": "1",
    "PI_RELAY_UPSTREAM": f"127.0.0.1:{provider.server_address[1]}",
})
script = str(Path(__file__).resolve().parents[1] / "scripts" / "pi-relay")
process = subprocess.Popen([sys.executable, script], env=env,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
try:
    deadline = time.time() + 15
    status_payload = None
    while time.time() < deadline:
        if process.poll() is not None:
            break
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{cli_port}/_relay/status", timeout=2) as answer:
                status_payload = json.loads(answer.read())
                break
        except OSError:
            time.sleep(0.1)
    assert status_payload is not None, (
        "the standalone relay never answered /_relay/status",
        process.poll(), process.stderr.read(2000) if process.poll() is not None else "")
    assert "aliases" in status_payload, status_payload

    # one real forwarded request through the CLI service
    connection = HTTPConnection("127.0.0.1", cli_port, timeout=10)
    status, _, body = post(connection, LOCAL_PATH, alias="pi-a")
    assert status == 200 and body == b"ok", (status, body)
    connection.close()

    process.terminate()
    process.wait(timeout=10)
    assert process.returncode == 0, (process.returncode, process.stderr.read(2000))
finally:
    if process.poll() is None:
        process.kill()
        process.wait(timeout=10)
    shutdown(provider)

print("ok: the CLI entrypoint serves the relay contract and exits cleanly on SIGTERM")

print("pi-relay: all offline checks passed")
