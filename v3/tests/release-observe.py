"""Offline checks for scripts/release-observe with a loopback HTTP/HTTPS stub and a fake CLI.

Run with python3 tests/release-observe.py from v3/ on Linux. No real service,
provider or account is contacted. Missing or unreadable observations must exit
75 without a receipt. Only valid negative observations may exit 1.
"""
import http.server
import json
import os
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "release-observe"
REV, OTHER = "a" * 40, "b" * 40
routes = {}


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


class TLSServer(Server):
    """The same stub behind a TLS certificate."""

    def __init__(self, address, handler, context):
        super().__init__(address, handler)
        self.context = context
    def get_request(self):
        sock, addr = self.socket.accept()
        return self.context.wrap_socket(sock, server_side=True), addr


def version(revision=REV, **extra):
    return {"body": json.dumps({"revision": revision}).encode(), "headers": {"Cache-Control": "no-store"}} | extra


def raw(body, **extra):
    return {"body": body, "headers": {"Cache-Control": "no-store"}} | extra


def slow_headers(revision=REV):
    payload = json.dumps({"revision": revision}).encode()
    head = (f"HTTP/1.0 200 OK\r\nCache-Control: no-store\r\n"
            f"Content-Length: {len(payload)}\r\n\r\n").encode()
    return {"raw_drip": head + payload}


HEALTHY = {"body": b'{"ok": true}'}
VENDORS = {"stripe": {"test_mode": False}, "mail": {"test_mode": False}}
TARGET = {"service": {"name": "web"}, "environment": {"name": "production"}}
FAKE_CLI = """#!/bin/sh
sleep "$FAKE_SLEEP"
cat "$FAKE_OUT"
exit "$FAKE_CODE"
"""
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
    "server error": {"status": 500},
    "unexpected status": {"status": 404},
}


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def attempt(port, versions=None, health=HEALTHY, vendors=VENDORS, target=TARGET, marker=None,
            vlist=None, vunsafe=None, code=0, sleep=0, seconds=5, scheme="http", cert=None,
            vp="/api/version", vf="revision", hp="/api/health", hf="ok", trust=True,
            routes_only=None):
    with tempfile.TemporaryDirectory(prefix="mw-release-observe-") as base:
        base = Path(base)
        cli, out, receipt = base / "railway", base / "status.json", base / "observed"
        cli.write_text(FAKE_CLI)
        cli.chmod(0o700)
        out.write_bytes(target if isinstance(target, bytes) else json.dumps(target).encode())
        body = vendors if isinstance(vendors, bytes) else json.dumps(vendors).encode()
        routes.clear()
        routes.update({vp: list(versions or [version()]), hp: [health],
                       "/api/vendors": [{"body": body}]})
        config = {"base_url": f"{scheme}://127.0.0.1:{port}", "seconds": seconds, "limit": 4096,
                  "version": {"path": vp, "field": vf, "cache_control": "no-store"},
                  "health": {"path": hp, "field": hf},
                  "vendors": {"path": "/api/vendors", "names": ["stripe", "mail"], "unsafe": ["test_mode"]},
                  "target": {"command": [str(cli), "status", "--json"],
                             "expect": {"service.name": "web", "environment.name": "production"}}}
        if vlist:
            config["vendors"]["list"] = vlist
        if vunsafe:
            config["vendors"]["unsafe"] = vunsafe
        if marker is not None:
            path, text = marker
            routes[path] = [marker_route(text)]
            config["marker"] = {"path": path, "contains": text}
        if routes_only:
            routes.update(routes_only)
        (base / "config.json").write_text(json.dumps(config))
        env = {"PATH": "/usr/bin:/bin", "HOME": str(base), "MW_REVISION": REV, "MW_OBSERVED_REVISION": str(receipt),
               "FAKE_OUT": str(out), "FAKE_CODE": str(code), "FAKE_SLEEP": str(sleep)}
        if cert and trust:
            env["SSL_CERT_FILE"] = str(cert)
        started = time.monotonic()
        done = subprocess.run([sys.executable, "-I", str(SCRIPT), str(base / "config.json")], env=env,
                              capture_output=True, text=True, timeout=60)
        elapsed = time.monotonic() - started
        return done.returncode, done.stderr, receipt.read_text() if receipt.exists() else None, elapsed


def marker_route(text):
    return {"body": f"Welcome to {text} release 7".encode()}


def check(port, want, label, hidden=(), **options):
    if want == 75:
        options.setdefault("seconds", 1)
    code, err, receipt, elapsed = attempt(port, **options)
    if code != want or receipt != (REV + "\n" if want == 0 else None):
        raise AssertionError(f"{label}: exit {code}, receipt {receipt!r}, expected exit {want}\n{err}")
    leaked = [text for text in hidden if text in err]
    if leaked:
        raise AssertionError(f"{label}: stderr repeats an untrusted vendor name")
    return elapsed


def bounded(port, label, budget, **options):
    """Exit 75 without a receipt, within the probe budget, not bytes x interval."""
    elapsed = check(port, 75, label, seconds=budget, **options)
    if elapsed > budget + 5:
        raise AssertionError(f"{label}: took {elapsed:.2f}s, not bounded by the {budget}s probe budget")


def cases(port):
    check(port, 0, "healthy release")
    check(port, 0, "transient 503 before a valid version", versions=[{"status": 503}, version()])
    for label, reply in UNREADABLE.items():
        check(port, 75, "version " + label, versions=[reply])
        check(port, 75, "final version " + label, versions=[version(), reply])
    # Slow reads must not outlive the absolute probe budget. The byte drip and
    # the dripping headers finish every individual recv quickly; only a
    # deadline enforced across the whole read bounds them.
    slow = version(slow=True)
    bounded(port, "version slow read", .35, versions=[slow])
    bounded(port, "final version slow read", .35, versions=[version(), slow])
    bounded(port, "version byte drip", .35, versions=[raw(json.dumps({"revision": REV, "pad": "x" * 600}).encode(), drip=True)])
    bounded(port, "final version byte drip", .35, versions=[version(), raw(json.dumps({"revision": REV, "pad": "x" * 600}).encode(), drip=True)])
    bounded(port, "version slow headers", .35, versions=[slow_headers()])
    inconclusive = {
        "health 503 without a body": {"health": {"status": 503}},
        "health missing field": {"health": {"body": b"{}"}},
        "health wrong type": {"health": {"body": b'{"ok": "false"}'}},
        "healthy body with 503": {"health": {"status": 503, "body": b'{"ok": true}'}},
        "health timeout": {"health": {"delay": 1.5, "body": b'{"ok": true}'}},
        "health truncated": {"health": {"body": b'{"ok": false}', "truncate": 10}},
        "vendor missing": {"vendors": {"stripe": {"test_mode": False}}},
        "vendor flag wrong type": {"vendors": {"stripe": {"test_mode": "no"}, "mail": {"test_mode": False}}},
        "vendors malformed": {"vendors": b'{"stripe":'},
        "target CLI error": {"code": 1},
        "target CLI timeout": {"sleep": 3},
        "target malformed": {"target": b'{"service": '},
        "target empty output": {"target": b""},
        "target missing field": {"target": {"service": {"name": "web"}}},
        "target wrong type": {"target": {"service": {"name": "web"}, "environment": {"name": 3}}},
    }
    for label, options in inconclusive.items():
        check(port, 75, label, **options)
    failures = {
        "wrong revision": {"versions": [version(OTHER)]},
        "revision changed before the final read": {"versions": [version(), version(OTHER)]},
        "cache policy": {"versions": [version(headers={})]},
        "explicit unhealthy": {"health": {"body": b'{"ok": false}'}},
        "unhealthy with 503": {"health": {"status": 503, "body": b'{"ok": false}'}},
        "unsafe vendor flag": {"vendors": {"stripe": {"test_mode": True}, "mail": {"test_mode": False}}},
        "unsafe flag beside a missing vendor": {"vendors": {"stripe": {"test_mode": True}}},
        "target service": {"target": {"service": {"name": "worker"}, "environment": {"name": "production"}}},
    }
    for label, options in failures.items():
        check(port, 1, label, **options)


def contract_cases(port):
    """The actual OpenSDR and Cortex endpoint shapes from the read-only audit."""
    # OpenSDR vendors: {"vendors":[{name, live, keySet}...]} in list mode.
    array = {"vendors": [{"name": "mail", "live": False, "keySet": False}]}
    check(port, 0, "OpenSDR vendors array healthy", vendors=array, vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 1, "OpenSDR vendors array live", vendors={"vendors": [{"name": "mail", "live": True, "keySet": False}]}, vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 1, "OpenSDR vendors array keySet", vendors={"vendors": [{"name": "mail", "live": False, "keySet": True}]}, vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 75, "OpenSDR vendors array empty", vendors={"vendors": []}, vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 75, "OpenSDR vendors array missing key", vendors={"stripe": {"test_mode": False}}, vlist="vendors", vunsafe=["live", "keySet"])
    # An unlisted or unnamed entry proves nothing on its own (75 when its
    # unsafe flags are all false), but a true unsafe flag on it is still a
    # valid negative observation and must exit 1, never 75. Untrusted vendor
    # names from the response never reach stderr.
    check(port, 75, "OpenSDR vendors unlisted entry, flags false", hidden=("mail.test",),
          vendors={"vendors": [{"name": "mail", "live": False, "keySet": False},
                               {"name": "mail.test", "live": False, "keySet": False}]},
          vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 75, "OpenSDR vendors entry missing flag",
          vendors={"vendors": [{"name": "mail", "live": False}]}, vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 1, "OpenSDR vendors unlisted entry live flag", hidden=("mail.test",),
          vendors={"vendors": [{"name": "mail", "live": False, "keySet": False},
                               {"name": "mail.test", "live": True, "keySet": False}]},
          vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 1, "OpenSDR vendors unlisted entry keySet flag", hidden=("mail.test",),
          vendors={"vendors": [{"name": "mail.test", "live": False, "keySet": True}]},
          vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 1, "OpenSDR vendors unusual unlisted name with unsafe flag", hidden=("zz-untrusted-vendor",),
          vendors={"vendors": [{"name": "zz-untrusted-vendor", "live": True, "keySet": False}]},
          vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 75, "OpenSDR vendors unusual unlisted name with non-boolean flag", hidden=("zz-untrusted-vendor",),
          vendors={"vendors": [{"name": "zz-untrusted-vendor", "live": "yes", "keySet": False}]},
          vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 1, "OpenSDR vendors entry missing name with unsafe flag",
          vendors={"vendors": [{"name": "mail", "live": False, "keySet": False},
                               {"live": True, "keySet": False}]},
          vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 75, "OpenSDR vendors entry missing name, flags false",
          vendors={"vendors": [{"name": "mail", "live": False, "keySet": False},
                               {"live": False, "keySet": False}]},
          vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 75, "OpenSDR vendors non-object entry", hidden=("mail.test",),
          vendors={"vendors": [{"name": "mail", "live": False, "keySet": False}, "mail.test"]},
          vlist="vendors", vunsafe=["live", "keySet"])
    check(port, 75, "OpenSDR vendors non-object entry only",
          vendors={"vendors": ["mail.test"]}, vlist="vendors", vunsafe=["live", "keySet"])
    # OpenSDR root marker: GET / 200 and the service marker in the body.
    check(port, 0, "OpenSDR marker present", marker=("/", "OpenSDR"))
    check(port, 75, "OpenSDR marker wrong status", marker=("/", "OpenSDR"),
          routes_only={"/": [{"status": 503}]})
    check(port, 75, "OpenSDR marker absent", marker=("/", "OpenSDR"),
          routes_only={"/": [{"body": b"<html>dashboard</html>"}]})
    check(port, 75, "OpenSDR marker oversized", marker=("/", "OpenSDR"),
          routes_only={"/": [{"body": b"Welcome to OpenSDR " + b"x" * 5000}]})
    # Cortex: one /health endpoint carrying ok and commit; negative health must
    # win even when the commit field is missing.
    check(port, 1, "Cortex unhealthy with missing commit", vp="/health", vf="commit",
          hp="/health", hf="ok", health={"status": 503, "body": b'{"ok": false}'})
    check(port, 1, "Cortex unhealthy with commit", vp="/health", vf="commit",
          hp="/health", hf="ok", versions=[version(revision=OTHER)],
          health={"status": 200, "body": json.dumps({"ok": False, "commit": REV}).encode()})
    check(port, 75, "Cortex healthy commit with unhealthy-shaped status", vp="/health", vf="commit",
          hp="/health", hf="ok", health={"status": 503, "body": json.dumps({"ok": True, "commit": REV}).encode()})


def transport_cases(port, tls_port, cert):
    """Connection-level failures are inconclusive, never a failed check."""
    closed = free_port()
    check(closed, 75, "http connection refused")
    check(closed, 75, "https connection refused", scheme="https", cert=cert)
    # https against a port that speaks plain http: TLS handshake failure.
    check(port, 75, "https against a plain-http port", scheme="https", cert=cert)
    # Untrusted self-signed certificate: the operator has not trusted it yet.
    check(tls_port, 75, "untrusted https certificate", scheme="https", cert=cert, trust=False)


def https_case(cert):
    """The documented configuration is https; the same probe must pass over TLS."""
    cert, key = cert
    server = TLSServer(("127.0.0.1", 0), Stub, ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER))
    server.context.load_cert_chain(cert, key)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        check(server.server_address[1], 0, "https healthy release", scheme="https", cert=cert)
        bounded(server.server_address[1], "https byte drip", .35,
                versions=[raw(json.dumps({"revision": REV, "pad": "x" * 600}).encode(), drip=True)], scheme="https", cert=cert)
    finally:
        server.shutdown()
    return server.server_address[1]


def certificate(base):
    """A self-signed loopback certificate trusted through SSL_CERT_FILE."""
    key, out = base / "key.pem", base / "cert.pem"
    env = dict(os.environ, OPENSSL_CONF="/dev/null")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-keyout", str(key), "-out", str(out),
                    "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1",
                    "-addext", "subjectAltName = IP:127.0.0.1"],
                   env=env, check=True, capture_output=True, timeout=30)
    return out, key


def main():
    server = Server(("127.0.0.1", 0), Stub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        cases(server.server_address[1])
        contract_cases(server.server_address[1])
    finally:
        server.shutdown()
    with tempfile.TemporaryDirectory(prefix="mw-release-observe-tls-") as base:
        cert = certificate(Path(base))
        tls_port = https_case(cert)
        plain = Server(("127.0.0.1", 0), Stub)
        threading.Thread(target=plain.serve_forever, daemon=True).start()
        try:
            transport_cases(plain.server_address[1], tls_port, cert[0])
        finally:
            plain.shutdown()
    print("release-observe checks passed")


if __name__ == "__main__":
    main()
