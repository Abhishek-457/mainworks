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

// End-to-end proof that a plain mw loop — no flags, the parallel-by-default
// configuration shipped on fresh and upgraded installations — is bounded by
// a constrained host and by an explicit serial override, while the default
// configuration really does test in parallel.
//
// Each scenario queues two submissions with distinct Builder histories and
// a Test Runner that records its start and end on a shared log, then reads
// the log back and asserts the actual overlap. The store is configured
// exactly like the deployed entry point in main.go, including SetLanes, so
// the lane width inside the harness matches production. A serial outcome
// fails the parallel control, and a parallel outcome fails the constrained
// and -workers 1 cases, so each test fails on exactly the regression it
// guards.
func runTwoQueuedThroughLoop(t *testing.T, loopArgs []string, constrained bool) (peak int) {
	t.Helper()
	url := pgtest.URL(t)
	root := filepath.Join(t.TempDir(), "pilot")
	if out, err := exec.Command("python3", "../../demo/setup.py", root).CombinedOutput(); err != nil {
		t.Fatalf("%s: %v", out, err)
	}
	p, key, err := runner.Load(filepath.Join(root, "project.json"))
	if err != nil {
		t.Fatal(err)
	}
	// Mirror the deployed entry point: main.go calls SetLanes after the
	// project load and ledger.Open, so omitting it here would leave the
	// harness on the single-lane store default and prove nothing.
	s, err := ledger.Open(context.Background(), url, key)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	s.SetLanes(p.LaneLimit())
	ctx := t.Context()
	dir := t.TempDir()
	log := filepath.Join(dir, "events")
	// Distinct Builder histories: each item commits its own uniquely named file.
	p.Builder = `printf '%s\n' "$MW_TITLE" > "$MW_CRITERIA"
git add "$MW_CRITERIA"
git -c user.email=builder@localhost -c user.name=Builder commit -qm "$MW_TITLE"`

	q := func(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }
	p.TestRunner = `echo "start $MW_ID" >> ` + q(log) + `
sleep 1.5
echo "end $MW_ID" >> ` + q(log)

	p.Review, p.Validate = "true", "true"
	if constrained {
		// Host pressure stands in for the weakest configured host: one slot
		// for the testing stage, enforced by the shared Machines contract.
		// The project keeps its two default lanes and ten default workers.
		host, err := os.Hostname()
		if err != nil {
			t.Fatal(err)
		}
		machines := filepath.Join(dir, "machines.json")
		if err := os.WriteFile(machines, []byte(
			`{"`+host+`": {"Stages": ["building", "verifying", "review", "validation", "approved", "merged", "released"], "Slots": 1}}`), 0600); err != nil {
			t.Fatal(err)
		}
		p.Machines = machines
	}
	deployed := filepath.Join(dir, "served")
	p.Deploy = `printf '%s' "$MW_REVISION" > ` + q(deployed) + ` && printf '%s' "$MW_REVISION" > "$MW_OBSERVED_REVISION"`
	p.Live = `test "$(cat ` + q(deployed) + `)" = "$MW_REVISION" && printf '%s' "$MW_REVISION" > "$MW_OBSERVED_REVISION"`
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	queued := func(title string) int64 {
		t.Helper()
		w, err := s.Create(ctx, title, title+".txt", 1, 1)
		must(err)
		if r, err := p.Step(ctx, s, w.ID); err != nil || r.Outcome != "passed" {
			t.Fatalf("%v %+v", err, r)
		}
		w, err = s.Preview(ctx, w.ID)
		must(err)
		if w.Stage != "queued" {
			t.Fatalf("stage %q, want queued", w.Stage)
		}
		return w.ID
	}
	first := queued("first")
	second := queued("second")

	loopCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- dispatch(loopCtx, s, p, append([]string{"loop"}, loopArgs...)) }()
	deadline := time.Now().Add(90 * time.Second)
	for {
		a, err := s.Preview(ctx, first)
		must(err)
		b, err := s.Preview(ctx, second)
		must(err)
		if a.Stage == "live" && b.Stage == "live" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("items did not reach live: first %q second %q", a.Stage, b.Stage)
		}
		time.Sleep(200 * time.Millisecond)
	}
	// The deliberate shutdown cancellation races with idle workers sitting
	// inside s.Next, which returns context.Canceled when the context closes
	// under them. That is the clean stop this harness itself initiated, so
	// only it is accepted here; every unrelated dispatch error still fails.
	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	b, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	// Replay the event log to measure the actual test concurrency.
	var active int
	sawStart := 0
	for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		switch {
		case strings.HasPrefix(line, "start "):
			active++
			sawStart++
			peak = max(peak, active)
		case strings.HasPrefix(line, "end "):
			active--
		default:
			t.Fatalf("unexpected event %q", line)
		}
	}
	if sawStart != 2 || active != 0 {
		t.Fatalf("log %q: %d starts, %d still active", b, sawStart, active)
	}
	return peak
}

// Positive control: the parallel-by-default loop — ten workers, two default
// lanes, no flags — really tests the two queued items at once. The harness
// is the same one the constrained and serial cases use, so a harness bug
// that masks parallelism fails here first.
func TestLoopDefaultRunsTestsInParallel(t *testing.T) {
	if peak := runTwoQueuedThroughLoop(t, nil, false); peak < 2 {
		t.Fatalf("plain loop tested serially: peak %d, want 2", peak)
	}
}

// A constrained host holds the parallel-by-default loop to one test at a
// time: ten workers and two lanes still admit only what the one Machines
// slot allows, and both queued items reach verified Live without skipped
// work and without any flag.
func TestConstrainedHostLoopRunsTestsOneAtATime(t *testing.T) {
	if peak := runTwoQueuedThroughLoop(t, nil, true); peak != 1 {
		t.Fatalf("one-slot host admitted parallel tests: peak %d, want 1", peak)
	}
}

// The explicit serial override stays: mw loop -workers 1 with two default
// lanes and no Machines limit still runs the two tests one at a time.
func TestLoopWorkersOneRunsTestsSerially(t *testing.T) {
	if peak := runTwoQueuedThroughLoop(t, []string{"-workers", "1"}, false); peak != 1 {
		t.Fatalf("-workers 1 admitted parallel tests: peak %d, want 1", peak)
	}
}
