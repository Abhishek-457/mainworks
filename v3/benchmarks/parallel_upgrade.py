"""Run on a disposable PostgreSQL database with two real mw binaries."""
import json
import os
from pathlib import Path
import shlex
import socket
import subprocess
import sys
import tempfile
import time


def trial(label, initial, current, lanes=2, batch_size=0, fail=False, drain=False, retry=False, backlog=False, growth=False, workers=0, machines=False):
    # Two full batches and a final item exercise both lanes and the tail.
    count = 2 * batch_size + 1 if batch_size else (63 if backlog else 5)
    with tempfile.TemporaryDirectory(prefix="mw-upgrade-") as tmp:
        root = Path(tmp)
        config = root / "project.json"
        events = root / "tests"
        log = shlex.quote(str(events))
        served = shlex.quote(str(root / "served"))
        env = dict(PATH=os.environ["PATH"], HOME=tmp, MW_PROJECT=str(config),
                   MW_DATABASE_URL=os.environ["MW_TEST_DATABASE_URL"],
                   GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="Test",
                   GIT_COMMITTER_NAME="Test", GIT_AUTHOR_EMAIL="test@localhost",
                   GIT_COMMITTER_EMAIL="test@localhost")

        def run(*args):
            return subprocess.check_output(args, cwd=root, env=env, text=True, timeout=30).strip()

        run("git", "init", "-q", "-b", "main", "seed")
        run("git", "-C", "seed", "commit", "-qm", "base", "--allow-empty")
        run("git", "clone", "-q", "--bare", "seed", "origin.git")
        project = dict(
            Repo=str(root / "origin.git"), Seconds=30,
            BuilderAccounts=["one", "two", "three"], ReviewAccounts=["one", "two", "three"],
            Builder='echo "$MW_ACCOUNT" > change-$MW_ID && git add . && '
                    'git -c user.name=Test -c user.email=test@localhost commit -qm "$MW_TITLE"',
            TestRunner=f'echo start $MW_ID >> {log}; sleep 1; echo end $MW_ID >> {log}; '
                       'test -s change-$MW_ID && test "$(git rev-parse HEAD)" = "$MW_REVISION"',
            Review='test -n "$MW_ACCOUNT" && test "$MW_ACCOUNT" != "$(cat change-$MW_ID)" '
                   '&& test "$(git rev-parse HEAD)" = "$MW_REVISION"',
            Validate='test -s change-$MW_ID && test "$(git rev-parse HEAD)" = "$MW_REVISION"',
            Deploy=f'echo "$MW_REVISION" > {served} && echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"',
            Live=f'test "$(cat {served})" = "$MW_REVISION" && echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"')
        if growth:
            # Make arrivals deterministic even when the host is under load.
            project["TestRunner"] = project["TestRunner"].replace(
                "sleep 1;", f"while ! test -f {log}.added; do sleep .05; done; sleep 1;")
        if backlog:
            # Same synthetic service times and work across all lane settings.
            project["TestRunner"] = project["TestRunner"].replace("sleep 1;", "sleep 0.4;")
            for stage in ("Review", "Validate", "Live"):
                delay = 0.1 if stage == "Live" else 0.3
                project[stage] = f"sleep {delay}; " + project[stage]
        if batch_size:
            project.update(ReleaseStrategy="adaptive", MaxBatchSize=batch_size, BuilderAccounts=["one"])
        if fail:
            project["TestRunner"] += f' && (test "$MW_ID" != "$(cat {log}.first)" || ! mkdir {log}.failed 2>/dev/null)'
        if retry:
            # Delay only the first reviewer. A later approval must retain its
            # candidate until the predecessor can be published.
            project["Review"] = (
                f'if test "$MW_ID" = "$(cat {log}.first)" && mkdir {log}.once 2>/dev/null; '
                'then exit 2; fi; ' + project["Review"]
            )
        if lanes != 2:
            project["TestLanes"] = 1
        if machines:
            # A constrained host: the shared Machines contract admits one
            # slot per stage on this host, so the parallel-by-default loop
            # with its ten workers and two lanes still tests one at a time.
            machines_file = root / "machines.json"
            machines_file.write_text(json.dumps(
                {socket.gethostname(): {"Stages": ["building", "verifying", "review",
                 "validation", "approved", "merged", "released"], "Slots": 1}}))
            project["Machines"] = str(machines_file)
        config.write_text(json.dumps(project))
        for i in range(count):
            work = run(initial, "add", "-title", f"Change {i}", "-criteria", "Add a unique file")
            run(initial, "step", work)
        before = json.loads(run(initial, "state"))["work"]
        assert len(before) == count and all(w["stage"] == "queued" for w in before), before
        assert (len({tuple(w["builders"]) for w in before}) == 1) == bool(batch_size)
        heads = {w["id"]: w["head"] for w in before}
        if lanes > 2:
            # Prove the real restart reads the new binding while retaining queued heads.
            run(initial, "pause")
            replacement = root / "expanded.json"
            replacement.write_text(json.dumps(dict(project, TestLanes=lanes)))
            run(current, "extend-testlanes", str(replacement))
            env["MW_PROJECT"] = str(replacement)
            assert json.loads(run(current, "state"))["paused"]
            run(current, "resume")
        if fail or retry:
            Path(f"{log}.first").write_text(str(min(heads)))
        assert not events.exists()
        start = time.monotonic()
        loop_args = [current, "drain" if drain else "loop"]
        if workers:
            loop_args += ["-workers", str(workers)]
        proc = subprocess.Popen(loop_args, env=env, cwd=root, stdout=subprocess.DEVNULL)
        incoming = set()
        held = False
        try:
            if drain:
                assert proc.wait(timeout=90) == 0
            while True:
                state = json.loads(run(current, "state"))
                jobs = state["work"]
                assert {w["id"] for w in jobs} == heads.keys() | incoming
                for w in jobs:
                    if w["id"] in incoming and w.get("head"):
                        heads[w["id"]] = w["head"]
                        incoming.remove(w["id"])
                    if w["id"] in heads:
                        assert w["head"] == heads[w["id"]]
                if growth and len(jobs) == count and events.exists() and events.stat().st_size:
                    assert any(w["stage"] == "verifying" for w in jobs)
                    for i in range(count, count + 3):
                        incoming.add(int(run(current, "add", "-title", f"Change {i}",
                                             "-criteria", "Add a unique file")))
                    assert len(incoming) == 3 and proc.poll() is None
                    assert "end " not in events.read_text()
                    Path(f"{log}.added").touch()
                    continue
                if retry:
                    ordered = sorted(jobs, key=lambda w: w["id"])
                    if ordered[0].get("retry_at") and ordered[1]["stage"] == "approved":
                        held = True
                        assert ordered[1]["queue_base"] == ordered[0]["candidate"]
                        assert not (root / "served").exists()
                if all(w["stage"] == "live" for w in jobs):
                    break
                if proc.poll() is not None or time.monotonic() - start > (300 if backlog else 90):
                    raise RuntimeError([(w["id"], w["stage"], w.get("reason")) for w in jobs])
                time.sleep(.2)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=35)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise
        if growth:
            assert not incoming and len(heads) == count + 3
            assert not any(e["action"] in ("base-moved", "requeued") for e in state["events"])
            count = len(heads)
        active, tested = set(), set()
        peak = attempts = 0
        for line in events.read_text().splitlines():
            event, value = line.split()
            key = int(value)
            if event == "start":
                assert key not in active
                active.add(key)
                attempts += 1
                peak = max(peak, len(active))
            else:
                assert event == "end"
                active.remove(key)
                tested.add(key)
        if fail:
            isolated = [e["work_id"] for e in state["events"] if e["action"] == "isolate"]
            requeued = [e["work_id"] for e in state["events"] if e["action"] == "requeued"]
            print("Injected failure", isolated, requeued, attempts, flush=True)
            assert sorted(isolated) == sorted(heads)[:batch_size]
            assert set(sorted(heads)[batch_size:2 * batch_size]) <= set(requeued)
            assert all(not w.get("failures") for w in jobs)
        if retry:
            assert held, "did not observe an approval waiting for the first reviewer"
            assert not any(e["action"] in ("base-moved", "requeued") for e in state["events"])
        assert not active
        assert run("git", "--git-dir", "origin.git", "ls-tree", "--name-only", "main").splitlines() == sorted(f"change-{i}" for i in heads)
        assert run("git", "--git-dir", "origin.git", "rev-parse", "main") == (root / "served").read_text().strip()
        if fail:
            return
        if batch_size:
            # Adaptive batches share one Builder history (a single account),
            # so the runs are per group: two groups test once each at peak
            # two, and the tail item tests once on its own — exactly three
            # attempts in total. Only the injected-failure trials below need
            # more attempts, and they return before this assertion. Count
            # the actual batch membership, not just the peak: the two groups
            # must cover the queued heads the two batches admit, and the
            # released revision must be the merged main.
            assert peak == 2, peak
            assert len(tested) == attempts == 3, (tested, attempts)
            groups = [e["detail"] for e in state["events"] if e["action"] == "grouped"]
            grouped = sorted(int(part) for d in groups for part in d.rsplit("work ", 1)[1].split(", "))
            expected = set(sorted(heads)[:2 * batch_size])
            assert len(groups) == 2 and len(grouped) == len(set(grouped)) == 2 * batch_size, (groups, grouped)
            assert set(grouped) == expected, (grouped, expected)
            assert run("git", "--git-dir", "origin.git", "rev-parse", "main") == (root / "served").read_text().strip()
            print(f"{label}: {count} live, peak {peak}, {attempts} attempts", flush=True)
            return
        assert tested == heads.keys()
        # A one-slot host or an explicit -workers 1 serializes the tests;
        # otherwise the peak equals the configured lane width. Short gates
        # can finish before all lanes start, especially on a busy host.
        expected = 1 if (workers == 1 or machines) else lanes
        if backlog and lanes > 1:
            assert 2 <= peak <= lanes, peak
        else:
            assert peak == expected, (peak, expected)
        assert attempts == len(heads), attempts
        print(f"{label}: {count} live, peak {peak}, {attempts} attempts, {time.monotonic()-start:.1f}s", flush=True)


if __name__ == "__main__":
    backlog = sys.argv[3:] == ["--backlog"]
    growth = sys.argv[3:] == ["--growth"]
    if (len(sys.argv) != 3 and not backlog and not growth) or not os.getenv("MW_TEST_DATABASE_URL") or not __debug__:
        sys.exit("Set MW_TEST_DATABASE_URL and run python3 parallel_upgrade.py OLD_MW NEW_MW [--backlog|--growth]")
    old, new = (Path(p).resolve(strict=True) for p in sys.argv[1:3])
    if old.read_bytes() == new.read_bytes():
        sys.exit("Use two different builds for the upgrade trial")
    if backlog:
        for lanes in (1, 2, 4, 8):
            trial(f"63 queued, {lanes} lanes", old if lanes == 2 else new, new,
                  lanes=lanes, backlog=True)
        sys.exit(0)
    trial("add work during verification", old, new, growth=True)
    if growth:
        sys.exit(0)
    trial("upgrade", old, new)
    trial("fresh", new, new)
    trial("serial override", new, new, workers=1)
    trial("constrained host", new, new, machines=True)
    trial("drain", old, new, drain=True)
    trial("serial", new, new, lanes=1)
    trial("expand queued project from one lane to four", new, new, lanes=4)
    for size in (2, 4):
        trial(f"adaptive upgrade (batch {size})", old, new, batch_size=size)
        trial(f"adaptive failure (batch {size})", old, new, batch_size=size, fail=True)
    trial("head reviewer retries once", old, new, retry=True)
