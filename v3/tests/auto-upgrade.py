"""Disposable regression checks for scripts/auto-upgrade using fake commands.

Run with python3 tests/auto-upgrade.py from v3/. Everything happens in a temporary
directory with fake mw and mw-upgrade commands and a local HTTP stub. The fake
mw-upgrade enforces the real CLI contract: a bare --project name, the exact flag
set, a manifest inside the bundle and the inherited MW_PROJECT and MW_DATABASE_URL.
"""
import fcntl
import hashlib
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from types import SimpleNamespace

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "auto-upgrade"
PY = sys.executable
OLD, NEW = "a" * 40, "b" * 40
NAME = "opensdr"
DATABASE = "postgres://mw@127.0.0.1/mainworks"
ABSENT = "absent"

FAKE_MW = """
import json, os, sys
root = os.environ["FAKE_ROOT"]
def load(name):
    with open(os.path.join(root, name)) as f:
        return json.load(f)
def save(name, value):
    with open(os.path.join(root, name), "w") as f:
        json.dump(value, f)
with open(os.path.join(root, "log"), "a") as f:
    print("mw", *sys.argv[1:], file=f)
if (os.environ.get("MW_PROJECT"), os.environ.get("MW_DATABASE_URL")) != (os.environ["FAKE_MW_PROJECT"], os.environ["FAKE_MW_DATABASE_URL"]):
    print("mw: MW_PROJECT or MW_DATABASE_URL was not inherited", file=sys.stderr)
    sys.exit(3)
command = sys.argv[1:]
if command == ["version", "--json"]:
    print(json.dumps(load("installed.json")))
elif command == ["state"]:
    print(json.dumps(load("state.json")))
elif command in (["pause"], ["resume"]):
    state = load("state.json")
    state["paused"] = command == ["pause"]
    if state["paused"] and os.environ.get("FAKE_CLAIM_DURING_PAUSE"):
        state["work"] = (state.get("work") or []) + [{"id": 9, "stage": "building", "owner": "Builder"}]
    save("state.json", state)
else:
    sys.exit(2)
"""

FAKE_UPGRADE = """
import hashlib, json, os, re, subprocess, sys
root = os.environ["FAKE_ROOT"]
def log(*words):
    with open(os.path.join(root, "log"), "a") as f:
        print(*words, file=f)
def reject(why):
    log("contract", why)
    print("mw-upgrade:", why, file=sys.stderr)
    sys.exit(64)
args = sys.argv[1:]
log("upgrade", *args)
flags = ["--project", "--port", "--bundle", "--manifest", "--manifest-sha256", "--revision"]
if len(args) != 13 or args[0] != "apply" or args[1::2] != flags:
    reject("usage: apply --project NAME --port PORT --bundle DIR --manifest FILE --manifest-sha256 HASH --revision SHA")
project, port, bundle, manifest, digest, revision = args[2::2]
if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", project) or project != os.environ["FAKE_NAME"]:
    reject("--project must be the bare installation name, not " + project)
if not port.isdigit() or not os.path.isabs(bundle) or manifest != os.path.join(bundle, "SHA256SUMS"):
    reject("--port, --bundle or --manifest is invalid")
with open(manifest, "rb") as f:
    if hashlib.sha256(f.read()).hexdigest() != digest or not re.fullmatch("[0-9a-f]{40}", revision):
        reject("--manifest-sha256 or --revision is invalid")
if (os.environ.get("MW_PROJECT"), os.environ.get("MW_DATABASE_URL")) != (os.environ["FAKE_MW_PROJECT"], os.environ["FAKE_MW_DATABASE_URL"]):
    reject("MW_PROJECT and MW_DATABASE_URL must be inherited")
mode = os.environ["FAKE_UPGRADE"]
if mode == "ok":
    out = subprocess.run([os.path.join(bundle, "mw"), "version", "--json"], capture_output=True, check=True).stdout
    with open(os.path.join(root, "installed.json"), "wb") as f:
        f.write(out)
    with open(os.path.join(root, "served"), "w") as f:
        f.write(json.loads(out)["revision"])
    sys.exit(0)
if mode == "broken":
    with open(os.path.join(root, "served"), "w") as f:
        f.write("")
sys.exit(1)
"""

current = {}


class Served(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        revision = (current["root"] / "served").read_text()
        if self.path != "/api/version" or not revision:
            self.send_error(503)
            return
        body = json.dumps({"revision": revision}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def executable(path, body):
    path.write_text(f"#!{PY}\n{body}")
    path.chmod(0o755)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def attempt(port, local="3.0.0", target="3.1.0", paused=False, work=(), upgrade="ok", tamper=False,
            reported=None, pin=None, hold_lock=False, claim=False, name=NAME, unset=(), mw_project=None):
    base = Path(tempfile.mkdtemp(prefix="mw-auto-upgrade-"))
    try:
        root, transfer, tools, feed = (base / name for name in ("root", "transfer", "bin", "feed"))
        for directory in (root, transfer, tools, feed):
            directory.mkdir(mode=0o700)
        shutil.copy(SCRIPT, tools / "auto-upgrade")
        executable(tools / "mw-upgrade", FAKE_UPGRADE)
        executable(transfer / "mw", FAKE_MW)
        installed = dict(version=local, revision=OLD, go="go1.25.0", os="linux", arch="amd64")
        (root / "installed.json").write_text(json.dumps(installed))
        (root / "served").write_text(OLD)
        state = {"paused": paused} if work == ABSENT else {"paused": paused, "work": None if work is None else list(work)}
        (root / "state.json").write_text(json.dumps(state))
        bundle = feed / NEW
        (bundle / "help-deck").mkdir(parents=True)
        (bundle / "help-deck" / "index.html").write_text("<h1>Help</h1>")
        info = dict(version=target, revision=NEW, go="go1.25.0", os="linux", arch="amd64") | (reported or {})
        executable(bundle / "mw", f"import json\nprint(json.dumps({info!r}))\n")
        names = ("help-deck/index.html", "mw")
        manifest = "".join(f"{sha((bundle / name).read_bytes())}  {name}\n" for name in names).encode()
        (bundle / "SHA256SUMS").write_bytes(manifest)
        latest = dict(version=target, revision=NEW, os="linux", arch="amd64", sha256=pin or sha(manifest))
        (feed / "latest.json").write_text(json.dumps(latest))
        if tamper:
            with open(bundle / "mw", "a") as f:
                f.write("# tampered\n")
        current["root"] = root
        config = str(base / "project.json")
        env = dict(os.environ, FAKE_ROOT=str(root), FAKE_UPGRADE=upgrade, FAKE_NAME=NAME,
                   FAKE_MW_PROJECT=config, FAKE_MW_DATABASE_URL=DATABASE,
                   MW_PROJECT=mw_project or config, MW_DATABASE_URL=DATABASE)
        env.pop("FAKE_CLAIM_DURING_PAUSE", None)
        if claim:
            env["FAKE_CLAIM_DURING_PAUSE"] = "1"
        for key in unset:
            env.pop(key)
        lock = os.open(transfer / ".mw-auto-upgrade.lock", os.O_RDWR | os.O_CREAT, 0o600)
        if hold_lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
        command = [PY, str(tools / "auto-upgrade"), name, str(port), str(feed)]
        done = subprocess.run(command, cwd=transfer, env=env, capture_output=True, text=True, timeout=60)
        os.close(lock)
        log = (root / "log").read_text().splitlines() if (root / "log").exists() else []
        return SimpleNamespace(code=done.returncode, out=done.stdout, err=done.stderr, log=log,
                               state=json.loads((root / "state.json").read_text()),
                               installed=json.loads((root / "installed.json").read_text()),
                               manifest=sha(manifest))
    finally:
        shutil.rmtree(base)


def upgrades(r):
    return [line for line in r.log if line.startswith("upgrade ")]


def expect(condition, label, r):
    if not condition:
        raise AssertionError(f"{label}: {r}")


def cases(port):
    for local, target in (("3.0.0", "3.1.0"), ("3.1.0", "3.1.1"), ("3.0.0-dev", "3.0.1-dev"), ("3.1.2-dev", "3.1.3-dev"), ("3.1.7-dev", "3.1.8-dev"), ("3.1.8-dev", "3.1.9-dev"), ("3.1.9-dev", "3.1.10-dev"), ("3.1.10-dev", "3.1.11-dev"), ("3.1.11-dev", "3.1.12-dev"), ("3.1.12-dev", "3.1.13-dev"), ("3.1.13-dev", "3.1.14-dev"), ("3.1.14-dev", "3.1.15-dev"), ("3.1.15-dev", "3.1.16-dev"), ("3.1.16-dev", "3.1.17-dev"), ("3.1.17-dev", "3.1.18-dev"), ("3.1.18-dev", "3.1.19-dev"), ("3.1.19-dev", "3.1.20-dev"), ("3.1.20-dev", "3.1.21-dev"), ("3.1.21-dev", "3.1.22-dev"), ("3.1.22-dev", "3.1.23-dev"), ("3.1.23-dev", "3.1.24-dev"), ("3.1.24-dev", "3.1.25-dev"), ("3.1.25-dev", "3.1.26-dev")):
        r = attempt(port, local, target)
        calls = upgrades(r)
        expect(r.code == 0 and f"upgraded {local}" in r.out and len(calls) == 1, target, r)
        expect(calls[0].startswith(f"upgrade apply --project {NAME} --port {port} --bundle /"), "arguments", r)
        expect(f"--manifest-sha256 {r.manifest} --revision {NEW}" in calls[0] and "/SHA256SUMS " in calls[0], "pins", r)
        expect(not any(line.startswith("contract ") for line in r.log), "contract", r)
        expect(r.log.index("mw pause") < r.log.index(calls[0]) < r.log.index("mw resume"), "pause", r)
        expect(not r.state["paused"] and r.installed["version"] == target, "installed " + target, r)

    for work in (None, ABSENT):
        for paused in (False, True):
            r = attempt(port, paused=paused, work=work)
            pauses = ["mw pause", "mw resume"] if not paused else []
            expect(r.code == 0 and "upgraded" in r.out and len(upgrades(r)) == 1, f"work {work} paused {paused}", r)
            expect([line for line in r.log if line in ("mw pause", "mw resume")] == pauses, "null work pause", r)
            expect(r.state["paused"] == paused, "null work state", r)

    contract = ({"name": "/srv/mainworks/project.json"}, {"name": "../opensdr"}, {"name": "opensdr-"}, {"unset": ("MW_PROJECT",)},
                {"unset": ("MW_DATABASE_URL",)}, {"mw_project": "project.json"})
    for options in contract:
        r = attempt(port, **options)
        expect(r.code == 2 and r.err and not r.log, f"contract {options}", r)

    refusals = (("3.1.26-dev", "3.1.26-dev", "up to date"), ("3.1.26-dev", "3.1.25-dev", "older"), ("3.1.26-dev", "3.1.26", "channels"), ("3.1.26-dev", "4.0.0-dev", "major"), ("3.1.25-dev", "3.1.25-dev", "up to date"), ("3.1.25-dev", "3.1.24-dev", "older"), ("3.1.25-dev", "3.1.25", "channels"), ("3.1.25-dev", "4.0.0-dev", "major"), ("3.1.24-dev", "3.1.24-dev", "up to date"), ("3.1.24-dev", "3.1.23-dev", "older"), ("3.1.24-dev", "3.1.24", "channels"), ("3.1.24-dev", "4.0.0-dev", "major"), ("3.1.23-dev", "3.1.23-dev", "up to date"), ("3.1.23-dev", "3.1.22-dev", "older"), ("3.1.23-dev", "3.1.23", "channels"), ("3.1.23-dev", "4.0.0-dev", "major"), ("3.1.22-dev", "3.1.22-dev", "up to date"), ("3.1.22-dev", "3.1.21-dev", "older"), ("3.1.22-dev", "3.1.22", "channels"), ("3.1.22-dev", "4.0.0-dev", "major"), ("3.1.21-dev", "3.1.21-dev", "up to date"), ("3.1.21-dev", "3.1.20-dev", "older"), ("3.1.21-dev", "3.1.21", "channels"), ("3.1.21-dev", "4.0.0-dev", "major"), ("3.1.20-dev", "3.1.20-dev", "up to date"), ("3.1.20-dev", "3.1.19-dev", "older"), ("3.1.19-dev", "3.1.19-dev", "up to date"), ("3.1.19-dev", "3.1.18-dev", "older"), ("3.1.18-dev", "3.1.19", "channels"), ("3.1.18-dev", "4.0.0-dev", "major"),
                ("3.1.18-dev", "3.1.18-dev", "up to date"), ("3.1.18-dev", "3.1.17-dev", "older"), ("3.1.0", "4.0.0", "major"), ("3.1.0", "3.0.9", "older"), ("3.0.0", "3.1.0-dev", "channels"), ("3.1.17-dev", "3.1.17-dev", "up to date"), ("3.1.17-dev", "3.1.16-dev", "older"),
                ("3.0.0-dev", "3.1.0", "channels"), ("3.1.0", "3.1.0", "up to date"), ("3.1.9-dev", "3.1.9-dev", "up to date"), ("3.1.10-dev", "3.1.10-dev", "up to date"), ("3.1.11-dev", "3.1.11-dev", "up to date"), ("3.1.12-dev", "3.1.12-dev", "up to date"), ("3.1.13-dev", "3.1.13-dev", "up to date"), ("3.1.14-dev", "3.1.14-dev", "up to date"), ("3.1.15-dev", "3.1.15-dev", "up to date"), ("3.1.16-dev", "3.1.16-dev", "up to date"), ("3.1.16-dev", "3.1.15-dev", "older"), ("3.1.15-dev", "3.1.14-dev", "older"), ("3.1.14-dev", "3.1.13-dev", "older"), ("3.1.13-dev", "3.1.12-dev", "older"), ("3.1.12-dev", "3.1.13", "channels"))
    for local, target, reason in refusals:
        r = attempt(port, local, target)
        expect(r.code == 0 and reason in r.out and not upgrades(r) and "mw pause" not in r.log, reason, r)

    busy = (
        [{"id": 4, "stage": "building", "owner": "Builder", "expires": "2026-12-17T12:00:00Z"}],
        [{"id": 5, "stage": "review", "owner": "Code Reviewer"}],
        [{"id": 6, "stage": "merged", "owner": ""}],
        [{"id": 7, "stage": "released", "owner": ""}],
    )
    for work in busy:
        for paused in (False, True):
            r = attempt(port, paused=paused, work=work)
            untouched = "mw pause" not in r.log and "mw resume" not in r.log and r.state["paused"] == paused
            expect(r.code == 0 and "deferred" in r.out and not upgrades(r) and untouched, "busy", r)

    r = attempt(port, claim=True)
    expect(r.code == 0 and "deferred" in r.out and not upgrades(r) and not r.state["paused"], "claim", r)
    expect(r.log.index("mw pause") < r.log.index("mw resume"), "claim resumes", r)

    r = attempt(port, paused=True)
    untouched = "mw pause" not in r.log and "mw resume" not in r.log and r.state["paused"]
    expect(r.code == 0 and "upgraded" in r.out and len(upgrades(r)) == 1 and untouched, "paused", r)

    corrupt = ({"tamper": True}, {"pin": "0" * 64}, {"reported": {"revision": OLD}}, {"reported": {"arch": "arm64"}})
    for options in corrupt:
        r = attempt(port, **options)
        expect(r.code == 1 and "corrupt" in r.err and not upgrades(r) and "mw pause" not in r.log, str(options), r)

    r = attempt(port, upgrade="restored")
    expect(r.code == 1 and "restored and healthy" in r.err and "mw resume" in r.log and not r.state["paused"], "rollback", r)

    r = attempt(port, upgrade="broken")
    expect(r.code == 1 and "stays paused" in r.err and "mw resume" not in r.log and r.state["paused"], "broken", r)

    r = attempt(port, hold_lock=True)
    expect(r.code == 0 and "deferred" in r.out and not r.log, "lock", r)


def main():
    os.umask(0o077)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Served)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        cases(server.server_address[1])
    finally:
        server.shutdown()
    print("auto-upgrade checks passed")


if __name__ == "__main__":
    main()
