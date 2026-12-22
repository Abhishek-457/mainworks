"""Exercise the shipped wrappers on an idle disposable Linux host.

Reproducible measurement for the per-host slot capacity documented in
docs/compute.md: builds the real mw-gate binary, then runs three disposable
independent checkouts through the real shipped wrapper scripts in the mixed
profiles (isolated, isolated, nested), (isolated, nested, isolated) and
(nested, nested, nested). In every profile two jobs hold two different
slots at once, the third is refused with the slot-unavailable exit code
while both slots are held, and it passes after release. Nested profiles
need Bubblewrap with nested-unprivileged-user support.
"""
from pathlib import Path
import json
import select
import subprocess
import tempfile


def exercise(root, profiles):
    wrappers = [Path(__file__).resolve().parents[1] / "scripts" / ("mw-gate-" + name) for name in profiles]
    gate = root / "mw-gate"
    subprocess.run(["go", "build", "-o", gate, "./cmd/mw-gate"], check=True)
    def checkout(name):
        repo = root / name
        repo.mkdir()
        (repo / "sync").mkdir()
        def git(*args):
            return subprocess.check_output(["git", "-c", "user.name=Trial", "-c",
                "user.email=trial@localhost", *args], cwd=repo, text=True).strip()
        git("init", "-q")
        checks = [dict(check="overlap", command="python3 check.py")]
        (repo / "mainworks.json").write_text(json.dumps({"delivery":{"mergeGate":{"preMerge":checks}}}))
        git("add", ".")
        git("commit", "-qm", "policy")
        base = git("rev-parse", "HEAD")
        (repo / "check.py").write_text("""from pathlib import Path
import time
assert not list(Path('/run').glob('user/*/mw-test*.lock'))
end = time.monotonic() + 15
while not Path('sync/release').exists():
    assert time.monotonic() < end
    time.sleep(.02)
""")
        git("add", ".")
        git("commit", "-qm", name)
        return dict(cwd=repo, env=dict(PATH="/usr/bin:/bin", MW_BASE=base,
            MW_REVISION=git("rev-parse", "HEAD"), MW_PROOFS='["check:overlap"]'),
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    jobs = [checkout(name) for name in ("one", "two", "three")]
    active = []
    try:
        for wrapper, job in zip(wrappers, jobs[:2]):
            active.append(subprocess.Popen([wrapper, gate], **job))
        for p in active:
            assert select.select([p.stdout], [], [], 8)[0], "gate failed to start"
            line = p.stdout.readline()
            while line.startswith(("nested worker namespace ", "preMerge base=")):
                line = p.stdout.readline()
            assert "RUN overlap" in line, line
        assert all(p.poll() is None for p in active)
        third = subprocess.run([wrappers[2], gate], **jobs[2], timeout=5)
        assert third.returncode == 76 and "slot unavailable" in third.stdout, third
    finally:
        for job in jobs:
            (job["cwd"] / "sync/release").touch()
        for p in active:
            output = p.communicate(timeout=20)[0]
            assert p.returncode == 0 and "PASS overlap" in output, output
    third = subprocess.run([wrappers[2], gate], **jobs[2], timeout=20)
    assert third.returncode == 0 and "PASS overlap" in third.stdout, third
    print(profiles, "Two independent checkouts ran concurrently. Third waited and passed after release.")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run without Python optimization")
    for profiles in (("isolated", "isolated", "nested"), ("isolated", "nested", "isolated"),
                     ("nested", "nested", "nested")):
        with tempfile.TemporaryDirectory() as tmp:
            exercise(Path(tmp), profiles)
