package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
	"mainworks.local/v3/internal/runner"
)

// Run with MW_REQUIRE_DATABASE_TESTS=1 go test ./cmd/mw -run TestLoopScansConflictsWhileTesting -v
// Regression for the real dispatch loop: while worker one runs a slow Test
// Runner, the conflict scanner beside it must already return a genuine
// conflict on a queued item. The scanner observes only: it never dispatches,
// so no second scheduler runs, and the item ahead keeps validating.
//
// The assignment is held open by a rendezvous: the Test Runner waits for a
// release file and only then finishes. The test releases it once the queued
// conflict has been returned, so the pass does not depend on any sleep
// length, and every wait is bounded by a deadline.
func TestLoopScansConflictsWhileTesting(t *testing.T) {
	url := pgtest.URL(t)
	root := filepath.Join(t.TempDir(), "pilot")
	if out, err := exec.Command("python3", "../../demo/setup.py", root).CombinedOutput(); err != nil {
		t.Fatalf("%s: %v", out, err)
	}
	p, key, err := runner.Load(filepath.Join(root, "project.json"))
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	preview := func(id int64) ledger.Work {
		t.Helper()
		w, err := s.Preview(ctx, id)
		must(err)
		return w
	}
	p.Builder = `printf '%s\n' "$MW_TITLE" > "$MW_CRITERIA"
git add "$MW_CRITERIA"
git -c user.email=builder@localhost -c user.name=Builder commit -qm "$MW_TITLE"`

	p.TestRunner, p.Review, p.Validate = "true", "true", "true"
	// Produce one queued submission per item, like a Builder would, so the
	// early conflict check can inspect them while they wait.
	create := func(title, file string) int64 {
		t.Helper()
		w, err := s.Create(ctx, title, file, 1, 1)
		must(err)
		if r, err := p.Step(ctx, s, w.ID); err != nil || r.Outcome != "passed" {
			t.Fatalf("%v %+v", err, r)
		}
		return w.ID
	}
	first := create("first", "first.txt")
	conflicting := create("conflicting", "shared.txt")
	clean := create("clean", "clean.txt")

	// A competing change to shared.txt lands on main while the items wait.
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	must(os.WriteFile(filepath.Join(seed, "shared.txt"), []byte("main version\n"), 0600))
	git := func(args ...string) {
		t.Helper()
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s %v", args, out, err)
		}
	}
	git("-C", seed, "add", "shared.txt")
	git("-C", seed, "-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "-qm", "Main moved")
	git("-C", seed, "push", "-q", p.Repo, "main")

	// One slow worker: its Test Runner touches the start marker and then
	// waits, bounded, for the release file before finishing. The scanner
	// beside it inspects the whole queue during that assignment.
	dir := t.TempDir()
	started, release, done := filepath.Join(dir, "started"), filepath.Join(dir, "release"), filepath.Join(dir, "done")
	p.TestRunner = `touch ` + started + `
for i in $(seq 1 300); do
	[ -f ` + release + ` ] && break
	sleep 0.2
done
touch ` + done
	loopCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	deadline := time.Now().Add(60 * time.Second)
	returned := make(chan error, 1)
	go func() { returned <- dispatch(loopCtx, s, p, []string{"loop", "-workers", "1"}) }()

	// The first assignment starts, then the scanner beside it returns the
	// queued conflict to its Builder while that assignment still runs.
	for {
		if _, err := os.Stat(started); err == nil {
			if w := preview(conflicting); w.Stage == "rework" {
				if w.Failures != 0 || w.Conflicts != 1 || !strings.Contains(w.Reason, "\n- shared.txt") {
					t.Fatal("wrong conflict record", w)
				}
				if _, err := os.Stat(done); err == nil {
					t.Fatal("the scanner only ran after the workers finished")
				}
				if w := preview(first); w.Stage == "live" || w.Stage == "archived" {
					t.Fatal("the first assignment finished before the scan", w)
				}
				if w := preview(clean); w.Stage != "queued" || w.Conflicts != 0 || w.Candidate != "" {
					t.Fatal("the clean branch was disturbed", w)
				}
				break
			}
		}
		if time.Now().After(deadline) {
			if _, err := os.Stat(started); err != nil {
				t.Fatal("the worker never started the first assignment")
			}
			t.Fatal("the running loop never returned the conflict", preview(conflicting))
		}
		time.Sleep(200 * time.Millisecond)
	}

	// The assignment still completes normally and the loop keeps running
	// until shutdown. Releasing the rendezvous lets the Test Runner finish.
	must(os.WriteFile(release, []byte("go\n"), 0600))
	for {
		if _, err := os.Stat(done); err == nil {
			break
		}
		select {
		case err := <-returned:
			t.Fatal("the loop exited early", err)
		case <-time.After(250 * time.Millisecond):
		}
		if time.Now().After(deadline) {
			t.Fatal("the first assignment never finished")
		}
	}
	if w := preview(first); w.Stage == "queued" || w.Candidate == "" {
		t.Fatal("the first assignment produced no candidate", w)
	}
	cancel()
	select {
	case err := <-returned:
		// A signal can land while a worker sits in s.Next, which reports
		// context.Canceled. That is a clean shutdown, not a loop failure.
		if err != nil && !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the loop did not stop")
	}
}
