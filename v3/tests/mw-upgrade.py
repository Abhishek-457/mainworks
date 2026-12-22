#!/usr/bin/python3
"""Disposable checks for scripts/mw-upgrade with a fake systemctl and dashboard.

Run from v3/ with python3 tests/mw-upgrade.py. Nothing outside a new temporary
directory is read or changed and no real unit is touched.
"""
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "mw-upgrade"
OLD, NEW = "a" * 40, "b" * 40
DECK = ["index.html", "manual.jpg", "poster.jpg", "story.mp4", "story.vtt", "story.txt", "Mainworks.pptx"]
FILM = ["architecture.mp4", "architecture.vtt", "architecture.txt"]
ENV = "MW_DATABASE_URL=postgres://mw:secret@127.0.0.1/mw\nMW_PROJECT=/srv/project.json\nMW_HELP_DECK=/old/deck\n"
UNITS = ["mw3-prod-demo.service", "mw3-coordinator-demo.service"]
SYSTEMCTL = r"""#!/bin/bash
set -eu
[[ $1 == --user ]] || exit 9
cmd=$2 unit=$3
case $unit in mw3-prod-demo.service|mw3-coordinator-demo.service) ;; *) exit 1;; esac
echo "$cmd $unit" >> "$FAKE/log"
case $cmd in
show)
    state=inactive exe=$FAKE_HERE/mw args=loop
    [[ -e $FAKE/$unit ]] && state=active
    [[ -n ${FAKE_OTHER:-} ]] && exe=/elsewhere/mw
    [[ $unit == mw3-prod-* ]] && args="serve -port $FAKE_PORT"
    echo LoadState=loaded
    echo "ActiveState=$state"
    echo "ExecStart={ path=$exe ; argv[]=$exe $args ; ignore_errors=no ; pid=0 }"
    echo "EnvironmentFiles=$FAKE_HERE/dashboard.env (ignore_errors=no)";;
stop) rm -f "$FAKE/$unit";;
start)
    if grep -q broken "$FAKE_HERE/mw"; then exit 1; fi
    touch "$FAKE/$unit"
    if [[ $unit == mw3-prod-* ]]; then cp "$FAKE_HERE/mw" "$FAKE/served"; cp "$FAKE_HERE/dashboard.env" "$FAKE/env"; fi;;
*) exit 9;;
esac
"""


class Dashboard(http.server.BaseHTTPRequestHandler):
    """Serves version, state and deck files like the unit started from FAKE."""

    def log_message(self, *args):
        pass

    def do_GET(self):
        status, body = 503, b""
        if (FAKE / UNITS[0]).exists():
            status = 404
            if self.path == "/api/version":
                revision = re.search(r'"revision":"(\w+)"', (FAKE / "served").read_text())[1]
                status, body = 200, json.dumps({"revision": revision}).encode()
            elif self.path == "/api/state":
                status, body = 200, (FAKE / "state.json").read_bytes()
            elif self.path.startswith("/help/deck/"):
                deck = re.search(r"^MW_HELP_DECK=(.*)$", (FAKE / "env").read_text(), re.M)
                path = Path(deck[1], self.path.removeprefix("/help/deck/")) if deck else None
                if path and path.is_file():
                    status, body = 200, path.read_bytes()
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


ROOT = Path(tempfile.mkdtemp()).resolve()
FAKE, BIN, HERE = ROOT / "fake", ROOT / "bin", ROOT / "transfer"
for directory in (FAKE, BIN, HERE):
    directory.mkdir(mode=0o700)
(BIN / "systemctl").write_text(SYSTEMCTL)
(BIN / "systemctl").chmod(0o755)
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Dashboard)
threading.Thread(target=server.serve_forever, daemon=True).start()
PORT = server.server_address[1]


def binary(revision, note=""):
    return f"#!/bin/sh\necho '{{\"revision\":\"{revision}\"}}'{note}\n"


def state(paused=True, busy=False):
    work = [{"id": 1, "stage": "live", "owner": ""}]
    if busy:
        work.append({"id": 2, "stage": "building", "owner": "Builder", "expires": "2026-12-17T12:00:00Z"})
    (FAKE / "state.json").write_text(json.dumps({"paused": paused, "work": work, "events": []}))


def reset():
    for path in [*HERE.iterdir(), *FAKE.iterdir()]:
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink()
    (HERE / "mw").write_text(binary(OLD))
    (HERE / "mw").chmod(0o755)
    (HERE / "dashboard.env").write_text(ENV)
    (HERE / "dashboard.env").chmod(0o600)
    for unit in UNITS:
        (FAKE / unit).touch()
    shutil.copy(HERE / "mw", FAKE / "served")
    shutil.copy(HERE / "dashboard.env", FAKE / "env")
    state()


def bundle(revision=NEW, deck=DECK + FILM, note=""):
    source = Path(tempfile.mkdtemp(dir=ROOT))
    (source / "mw").write_text(binary(revision, note))
    names = ["mw"]
    if deck:
        (source / "help-deck").mkdir()
    for name in deck:
        (source / "help-deck" / name).write_text(f"{name} for {revision}\n")
        names.append(f"help-deck/{name}")
    manifest = "".join(f"{hashlib.sha256((source / n).read_bytes()).hexdigest()}  {n}\n" for n in names)
    (source / "SHA256SUMS").write_text(manifest)
    return source, hashlib.sha256(manifest.encode()).hexdigest()


def run(mode, source=None, digest=None, revision=NEW, port=None, project="demo", **env):
    command = [sys.executable, str(SCRIPT), mode, "--project", project, "--port", str(port or PORT), "--timeout", "3"]
    if source:
        command += ["--bundle", str(source), "--manifest", str(source / "SHA256SUMS"), "--manifest-sha256", digest, "--revision", revision]
    environment = dict(os.environ, PATH=f"{BIN}:/usr/bin:/bin", FAKE=str(FAKE), FAKE_HERE=str(HERE), FAKE_PORT=str(PORT), **env)
    return subprocess.run(command, cwd=HERE, env=environment, capture_output=True, text=True)


def expect(result, code):
    assert result.returncode == code, (result.returncode, result.stdout, result.stderr)


def untouched(units=True):
    assert (HERE / "mw").read_text() == binary(OLD)
    assert (HERE / "dashboard.env").read_text() == ENV
    log = (FAKE / "log").read_text() if (FAKE / "log").exists() else ""
    assert not re.search(r"^(stop|start) ", log, re.M), log
    assert not units or all((FAKE / unit).exists() for unit in UNITS)


def refused(setup=None, units=True, **options):
    reset()
    source, digest = bundle(**{key: options.pop(key) for key in ("deck", "note") if key in options})
    if setup:
        setup(source)
    options.setdefault("digest", digest)
    expect(run("apply", source, **options), 1)
    untouched(units)


def symlinked(source):
    poster = source / "help-deck" / "poster.jpg"
    outside = ROOT / "poster.jpg"
    outside.write_bytes(poster.read_bytes())
    poster.unlink()
    poster.symlink_to(outside)


def checks():
    reset()
    source, digest = bundle()
    result = run("plan", source, digest)
    expect(result, 0)
    assert "Nothing changed" in result.stdout
    untouched()

    refused(digest="0" * 64)
    refused(lambda source: (source / "notes.txt").write_text("extra"))
    refused(lambda source: (source / "mw").write_text(binary(NEW, " # changed")))
    refused(symlinked)
    refused(deck=[name for name in DECK if name != "story.vtt"])
    refused(deck=DECK + FILM[:2])
    refused(revision="c" * 40)
    refused(lambda source: state(paused=False))
    refused(lambda source: state(busy=True))
    refused(lambda source: (FAKE / UNITS[1]).unlink(), units=False)
    refused(FAKE_OTHER="1")
    refused(port=PORT + 1)
    refused(project="../demo")

    reset()
    source, digest = bundle()
    expect(run("apply", source, digest), 0)
    deck = HERE / "help-decks" / NEW
    assert (HERE / "mw").read_text() == binary(NEW)
    assert (HERE / "mw").stat().st_mode & 0o777 == 0o755
    env = (HERE / "dashboard.env").read_text()
    assert env == ENV.replace("MW_HELP_DECK=/old/deck\n", "") + f"MW_HELP_DECK={deck}\n", env
    assert (HERE / "dashboard.env").stat().st_mode & 0o777 == 0o600
    assert deck.is_dir() and not deck.is_symlink() and deck.stat().st_mode & 0o077 == 0
    assert sorted(os.listdir(deck)) == sorted(DECK + FILM)
    backup, = (HERE / ".mw-upgrade").glob("backup-*")
    assert (backup / "mw").read_text() == binary(OLD)
    assert (backup / "dashboard.env").read_text() == ENV
    assert (backup / "dashboard.env").stat().st_mode & 0o777 == 0o600
    assert all((FAKE / unit).exists() for unit in UNITS)
    assert json.loads((FAKE / "state.json").read_text())["paused"] is True

    state(paused=False)
    expect(run("rollback"), 1)
    assert (HERE / "mw").read_text() == binary(NEW)
    state()
    expect(run("rollback"), 0)
    assert (HERE / "mw").read_text() == binary(OLD)
    assert (HERE / "dashboard.env").read_text() == ENV
    assert not (HERE / ".mw-upgrade" / "last.json").exists()
    expect(run("rollback"), 1)

    reset()
    source, digest = bundle(deck=[])
    expect(run("apply", source, digest), 0)
    assert (HERE / "mw").read_text() == binary(NEW)
    assert (HERE / "dashboard.env").read_text() == ENV
    assert not (HERE / "help-decks").exists()

    reset()
    source, digest = bundle(note=" # broken")
    result = run("apply", source, digest)
    expect(result, 1)
    assert "restored" in result.stderr, result.stderr
    assert (HERE / "mw").read_text() == binary(OLD)
    assert (HERE / "dashboard.env").read_text() == ENV
    assert all((FAKE / unit).exists() for unit in UNITS)
    assert not (HERE / ".mw-upgrade" / "last.json").exists()


try:
    checks()
finally:
    server.shutdown()
    shutil.rmtree(ROOT)
print("mw-upgrade checks passed")
