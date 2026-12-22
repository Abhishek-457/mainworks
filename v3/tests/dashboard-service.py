"""Offline checks for scripts/dashboard-service with a loopback stub and a fake systemctl.

Run with python3 tests/dashboard-service.py from v3/ on Linux. No systemd unit,
real dashboard or provider is touched. Missing or unreadable observations must
exit 75 without a receipt. Only valid negative observations may exit 1.
"""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "dashboard-service"
REV, OTHER = "a" * 40, "b" * 40
routes = {}
FAKE_SYSTEMCTL = """#!/bin/sh
echo "$*" >> "$FAKE_LOG"
case "$*" in
    *show*) test -z "$FAKE_FAIL" || exit 1; sleep "${FAKE_SLEEP:-0}"; echo "$FAKE_PID" ;;
esac
"""


class Stub(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        queue = routes.get(self.path)
        if not queue:
            self.send_error(404)
            return
        reply = queue.pop(0) if len(queue) > 1 else queue[0]
        time.sleep(reply.get("delay", 0))
        if reply.get("raw_drip"):
            # The status line and headers arrive a byte at a time. Only a
            # deadline enforced across the whole exchange bounds this.
            for byte in reply["raw_drip"]:
                self.wfile.write(bytes([byte]))
                self.wfile.flush()
                time.sleep(.02)
            return
        body = reply.get("body", b"")
        self.send_response(reply.get("status", 200))
        for key, value in reply.get("headers", {}).items():
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(body) + reply.get("truncate", 0)))
        self.end_headers()
        if reply.get("drip"):
            # One byte at a time: each individual recv finishes quickly, so
            # only a deadline checked across the whole read bounds it.
            for byte in body:
                self.wfile.write(bytes([byte]))
                self.wfile.flush()
                time.sleep(.02)
            return
        if reply.get("slow"):
            for i in range(0, len(body), 8):
                self.wfile.write(body[i:i + 8])
                self.wfile.flush()
                time.sleep(.1)
            return
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class Server(http.server.ThreadingHTTPServer):
    def handle_error(self, *args):
        pass  # A deliberately slow reply may find its client gone.


def version(revision=REV, **extra):
    return {"body": json.dumps({"revision": revision}).encode(), "headers": {"Cache-Control": "no-store"}} | extra


def raw(body, **extra):
    return {"body": body, "headers": {"Cache-Control": "no-store"}} | extra


def slow_headers(revision=REV, interval=.02):
    payload = json.dumps({"revision": revision}).encode()
    head = (f"HTTP/1.0 200 OK\r\nCache-Control: no-store\r\n"
            f"Content-Length: {len(payload)}\r\n\r\n").encode()
    return {"raw_drip": head + payload, "interval": interval}


UNREADABLE = {
    "timeout": version(delay=1.5),
    "truncated": version(truncate=20),
    "malformed": raw(b'{"revision": "' + REV.encode()),
    "missing field": raw(b"{}"),
    "wrong type": raw(b'{"revision": 7}'),
    "short revision": version("abc123"),
    "not an object": raw(b"[]"),
    "oversized": raw(json.dumps({"revision": REV, "pad": "x" * 5000}).encode()),
    "deeply nested": raw(b"[" * 4000),
    "server error": {"status": 503},
    "unexpected status": {"status": 404},
    "uncached error page": {"status": 500, "body": b"<html>"},
}


def attempt(port, versions, pid=None, fail="", sleep="", seconds=1):
    with tempfile.TemporaryDirectory(prefix="mw-dashboard-service-") as base:
        base = Path(base)
        tools, install = base / "bin", base / "install"
        tools.mkdir()
        install.mkdir()
        (tools / "systemctl").write_text(FAKE_SYSTEMCTL)
        (tools / "systemctl").chmod(0o700)
        # The fake unit runs this interpreter, so the release link resolves to its executable.
        (install / REV).symlink_to(os.readlink(f"/proc/{os.getpid()}/exe"))
        (install / "current").symlink_to(REV)
        receipt, log = base / "observed", base / "log"
        routes.clear()
        routes["/api/version"] = list(versions)
        env = {"PATH": f"{tools}:/usr/bin:/bin", "HOME": str(base), "MW_ACTIVE_BINARY": str(install / "current"),
               "MW_OBSERVED_REVISION": str(receipt), "MW_PROBE_SECONDS": str(seconds), "FAKE_LOG": str(log),
               "FAKE_PID": str(os.getpid() if pid is None else pid), "FAKE_FAIL": fail, "FAKE_SLEEP": str(sleep)}
        started = time.monotonic()
        done = subprocess.run([sys.executable, "-I", str(SCRIPT), "mw-test.service", str(port)], env=env,
                              capture_output=True, text=True, timeout=60)
        elapsed = time.monotonic() - started
        calls = log.read_text().splitlines() if log.exists() else []
        return done.returncode, done.stderr, receipt.read_text() if receipt.exists() else None, calls, elapsed


def check(port, want, label, versions, **options):
    code, err, receipt, calls, elapsed = attempt(port, versions, **options)
    if code != want or receipt != (REV + "\n" if want == 0 else None):
        raise AssertionError(f"{label}: exit {code}, receipt {receipt!r}, expected exit {want}\n{err}")
    return calls, elapsed


def bounded(port, label, versions, budget, **options):
    """Exit 75 without a receipt, within the probe budget, not bytes x interval."""
    _, elapsed = check(port, 75, label, versions, seconds=budget, **options)
    if elapsed > budget + 5:
        raise AssertionError(f"{label}: took {elapsed:.2f}s, not bounded by the {budget}s probe budget")


def cases(port):
    calls, _ = check(port, 0, "running release", [version()], seconds=5)
    if any(" restart " in f" {call} " for call in calls):
        raise AssertionError(f"restarted a running release: {calls}")
    check(port, 0, "transient 503 before a valid version", [{"status": 503}, version()], seconds=5)
    for label, reply in UNREADABLE.items():
        check(port, 75, label, [reply])
    # Slow reads must not outlive the absolute probe budget. The byte-at-a-time
    # drip finishes every individual recv quickly; the prior reproduction used
    # a multi-KB body at 20 ms per byte, which per-recv timeouts do not bound.
    bounded(port, "slow read", [version(slow=True)], .35)
    bounded(port, "byte drip read", [version(drip=True)], .35)
    bounded(port, "large byte drip read", [raw(json.dumps({"revision": REV, "pad": "x" * 4097}).encode(), drip=True)], .35)
    bounded(port, "slow headers", [slow_headers()], .35)
    check(port, 1, "wrong revision", [version(OTHER)], seconds=5)
    check(port, 1, "cache policy", [version(headers={})], seconds=5)
    check(port, 75, "systemctl failure", [version()], fail="1")
    check(port, 75, "slow systemctl show", [version()], sleep=5)
    check(port, 75, "unreadable MainPID", [version()], pid="")
    calls, _ = check(port, 1, "stopped unit", [version()], pid=0, seconds=5)
    if "--user restart mw-test.service" not in calls:
        raise AssertionError(f"did not restart a stopped unit: {calls}")
    # A service that is down must be an unreadable observation, not a failure:
    # a refused connection on the version read retries to the deadline.
    closed = closeable_port()
    check(closed, 75, "connection refused", [version()])


def closeable_port():
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def main():
    server = Server(("127.0.0.1", 0), Stub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        cases(server.server_address[1])
    finally:
        server.shutdown()
    print("dashboard-service checks passed")


if __name__ == "__main__":
    main()
