#!/usr/bin/python3
"""Disposable checks for scripts/mw-candidate-worker with a fake node.

Run from v3/ with python3 tests/mw-candidate-worker.py. Everything happens in a
new temporary directory. No service, credential, network, real worker or
candidate run is used.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "mw-candidate-worker"
OLD, NEW, NEWER = "a" * 40, "b" * 40, "c" * 40
NODE = r"""#!/bin/sh
[ "$#" -eq 3 ] && [ "$1" = --import ] && [ "$2" = tsx ] && [ "$3" = scripts/v3-candidate-gate.ts ] || exit 9
[ -f node_modules/tsx/package.json ] || exit 8
if [ -e BROKEN ]; then echo 'SyntaxError: the worker cannot load' >&2; exit 1; fi
echo 'Expected a V3 candidate checkout and exact candidate and verified commit IDs' >&2
exit 75
"""
ROOT = Path(tempfile.mkdtemp()).resolve()
BIN, INSTALL = ROOT / "bin", ROOT / "install"
BIN.mkdir()
INSTALL.mkdir()
INSTALL.chmod(0o700)
(BIN / "node").write_text(NODE)
(BIN / "node").chmod(0o755)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def bundle(revision, label=None, broken=False, extra=None):
    """A verified-release bundle: worker.tar with REVISION and a SHA256SUMS naming it."""
    source, tree = Path(tempfile.mkdtemp(dir=ROOT)), Path(tempfile.mkdtemp(dir=ROOT))
    files = {
        "REVISION": f"{label or revision}\n",
        "package.json": "{}\n",
        "scripts/v3-candidate-gate.ts": f"// gate {revision}\n",
        "src/daemon/v3-candidate-gate.ts": f"// diagnostics {revision}\n",
        "node_modules/tsx/package.json": "{}\n",
    }
    if broken:
        files["BROKEN"] = ""
    for name, text in files.items():
        (tree / name).parent.mkdir(parents=True, exist_ok=True)
        (tree / name).write_text(text)
    (tree / "node_modules" / ".bin").mkdir()
    (tree / "node_modules" / ".bin" / "tsx").symlink_to("../tsx/package.json")
    with tarfile.open(source / "worker.tar", "w") as tar:
        for child in sorted(tree.iterdir()):
            tar.add(child, arcname=child.name)
        if extra:
            extra(tar)
    manifest = f"{sha((source / 'worker.tar').read_bytes())}  worker.tar\n"
    (source / "SHA256SUMS").write_text(manifest)
    return source, sha(manifest.encode())


def escape(tar):
    data = b"outside\n"
    info = tarfile.TarInfo("../outside.txt")
    info.size = len(data)
    tar.addfile(info, io.BytesIO(data))


def host_link(tar):
    info = tarfile.TarInfo("node_modules/host")
    info.type, info.linkname = tarfile.SYMTYPE, "/etc"
    tar.addfile(info)


def run(mode, source=None, digest=None, revision=None, *extra):
    command = [sys.executable, str(SCRIPT), mode, "--root", str(INSTALL), "--node", str(BIN / "node"), *extra]
    if source:
        command += ["--bundle", str(source), "--manifest", str(source / "SHA256SUMS"), "--manifest-sha256", digest, "--revision", revision]
    return subprocess.run(command, env={"PATH": "/usr/bin:/bin"}, capture_output=True, text=True)


def preflight(expect, *extra):
    return run("preflight", None, None, None, "--expect", expect, *extra)


def expect(result, code):
    assert result.returncode == code, (result.returncode, result.stdout, result.stderr)
    return result


def active():
    current = INSTALL / "current"
    return os.readlink(current) if os.path.lexists(current) else None


def state():
    return json.loads((INSTALL / "state.json").read_text())


def tamper(path, text):
    path.chmod(0o644)
    path.write_text(text)
    path.chmod(0o444)


def refused(source, digest, revision=NEW):
    """Apply must refuse before any change and leave OLD active and intact."""
    before = (INSTALL / "state.json").read_bytes()
    result = expect(run("apply", source, digest, revision), 1)
    assert active() == f"releases/{OLD}"
    assert (INSTALL / "state.json").read_bytes() == before
    assert not (INSTALL / "releases" / revision).exists()
    assert not list(INSTALL.glob("stage-*")) and not (INSTALL / "outside.txt").exists()
    expect(preflight(OLD), 0)
    return result.stderr


def checks():
    source, digest = bundle(OLD)
    result = expect(run("plan", source, digest, OLD), 0)
    assert "Nothing changed" in result.stdout
    assert active() is None and not (INSTALL / "releases").exists()
    assert "missing" in expect(preflight(OLD), 1).stderr

    expect(run("apply", source, digest, OLD), 0)
    assert active() == f"releases/{OLD}"
    assert state()["active"]["revision"] == OLD and state()["previous"] is None
    gate = INSTALL / "releases" / OLD / "tree" / "scripts" / "v3-candidate-gate.ts"
    assert gate.stat().st_mode & 0o222 == 0
    expect(preflight(OLD), 0)
    assert "stale: the active worker is " + OLD in expect(preflight(NEW), 1).stderr

    source, _ = bundle(NEW)
    assert "trusted digest" in refused(source, "0" * 64)
    source, digest = bundle(NEW)
    archive = (source / "worker.tar").read_bytes()
    (source / "worker.tar").write_bytes(archive[:-1] + b"\1")
    assert "does not match the manifest" in refused(source, digest)
    source, digest = bundle(NEW)
    (source / "notes.txt").write_text("extra")
    assert "differ from the manifest" in refused(source, digest)
    assert "REVISION" in refused(*bundle(NEW, label=NEWER))
    assert "unsafe" in refused(*bundle(NEW, extra=escape))
    assert "unsafe" in refused(*bundle(NEW, extra=host_link))
    source, digest = bundle(NEW)
    assert "full revision" in refused(source, digest, "not-a-revision")

    source, digest = bundle(NEWER, broken=True)
    assert "active again" in expect(run("apply", source, digest, NEWER), 1).stderr
    assert active() == f"releases/{OLD}"
    assert state()["active"]["revision"] == OLD and state()["pending"] is None
    expect(preflight(OLD), 0)

    source, digest = bundle(NEW)
    expect(run("apply", source, digest, NEW), 0)
    assert active() == f"releases/{NEW}"
    assert state()["active"]["revision"] == NEW and state()["previous"]["revision"] == OLD
    expect(preflight(NEW), 0)
    assert "already active" in expect(run("apply", source, digest, NEW), 0).stdout

    producer = ROOT / "producer"
    producer.write_text('(cd /opt/mainworks-worker-e79ea8 && node --import tsx scripts/v3-candidate-gate.ts "$verified_sha")\n')
    result = expect(preflight(NEW, "--producer", str(producer)), 1)
    assert "worker-e79ea8" in result.stderr and "does not run" in result.stderr, result.stderr
    producer.write_text(f'(cd {INSTALL}/current/tree && node --import tsx scripts/v3-candidate-gate.ts "$verified_sha")\n')
    expect(preflight(NEW, "--producer", str(producer)), 0)

    gate = INSTALL / "releases" / NEW / "tree" / "scripts" / "v3-candidate-gate.ts"
    original = gate.read_text()
    tamper(gate, original + "// changed after install\n")
    assert "mismatch" in expect(preflight(NEW), 1).stderr
    assert "does not match its record" in expect(run("apply", *bundle(NEWER), NEWER), 1).stderr
    assert active() == f"releases/{NEW}"
    tamper(gate, original)
    expect(preflight(NEW), 0)
    current = INSTALL / "current"
    current.unlink()
    current.symlink_to(f"releases/{OLD}")
    assert "mismatch: current points to" in expect(preflight(NEW), 1).stderr
    current.unlink()
    current.symlink_to(f"releases/{NEW}")
    expect(preflight(NEW), 0)

    old_gate = INSTALL / "releases" / OLD / "tree" / "scripts" / "v3-candidate-gate.ts"
    old_text = old_gate.read_text()
    tamper(old_gate, "// replaced\n")
    assert "cannot be restored" in expect(run("rollback"), 1).stderr
    assert active() == f"releases/{NEW}"
    tamper(old_gate, old_text)
    expect(run("rollback"), 0)
    assert active() == f"releases/{OLD}"
    assert state()["active"]["revision"] == OLD and state()["previous"] is None
    expect(preflight(OLD), 0)
    assert "no previous worker" in expect(run("rollback"), 1).stderr

    s = state()
    record = json.loads((INSTALL / "releases" / NEW / "worker.json").read_text())
    s["pending"] = {"from": s["active"], "to": {"revision": NEW, "digest": record["digest"]}}
    (INSTALL / "state.json").write_text(json.dumps(s))
    current.unlink()
    current.symlink_to(f"releases/{NEW}")
    assert "interrupted" in expect(preflight(OLD), 1).stderr
    assert "recover" in expect(run("apply", *bundle(NEWER), NEWER), 1).stderr
    expect(run("recover"), 0)
    assert active() == f"releases/{OLD}" and state()["pending"] is None
    expect(preflight(OLD), 0)
    assert not list(INSTALL.glob("stage-*"))


try:
    checks()
finally:
    shutil.rmtree(ROOT)
print("mw-candidate-worker checks passed")
