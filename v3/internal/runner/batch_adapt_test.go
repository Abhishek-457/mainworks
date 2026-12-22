package runner

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
)

// addWave adds built items that are ready to test, like batchProject does.
func addWave(t *testing.T, p Project, s *ledger.Store, titles ...string) {
	t.Helper()
	for _, title := range titles {
		w, err := s.Create(t.Context(), title, "Adds its own file", 1, 1)
		if err != nil {
			t.Fatal(err)
		}
		if r, err := p.Step(t.Context(), s, w.ID); err != nil || r.Outcome != "passed" {
			t.Fatalf("%v %+v", err, r)
		}
	}
}

func batchSize(t *testing.T, s *ledger.Store) (int, string) {
	t.Helper()
	size, reason, err := s.BatchLimit(t.Context(), 4)
	if err != nil {
		t.Fatal(err)
	}
	return size, reason
}

// Repeated failed groups shrink the effective size down to individual runs
// in the real dispatch loop. Clean deliveries then restore sharing up to the
// configured maximum.
func TestAdaptiveBatchesShrinkAndRecover(t *testing.T) {
	p, s, dir, _ := batchProject(t, "adaptive")
	count := 0
	titles := func(prefix string, n int) []string {
		out := make([]string, n)
		for i := range out {
			count++
			out[i] = fmt.Sprintf("%s %d", prefix, count)
		}
		return out
	}
	starts := func() int { return len(batchLines(dir, "tests")) }
	for range 8 {
		if size, _ := batchSize(t, s); size == 1 {
			break
		}
		addWave(t, p, s, titles("broken change", 4)...)
		batchDrain(t, p, s)
	}
	state, err := s.State(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	grouped := 0
	for _, e := range state.Events {
		if e.Action == "grouped" {
			grouped++
		}
	}
	if size, reason := batchSize(t, s); size != 1 || reason != ledger.BatchSplitReason || grouped < 2 {
		t.Fatal("repeated failed groups did not reach individual runs", size, reason, grouped)
	}
	// At size one every run carries exactly one item, however often the
	// broken items retry.
	solo := filepath.Join(dir, "solo")
	p.TestRunner = fmt.Sprintf(`echo "$MW_REVISION $(ls item-* | wc -l)" >> '%s'
echo "$MW_REVISION" >> '%s'
if grep -q broken item-* 2>/dev/null; then exit 1; fi`, solo, filepath.Join(dir, "tests"))
	before := starts()
	addWave(t, p, s, titles("broken change", 2)...)
	batchDrain(t, p, s)
	data, err := os.ReadFile(solo)
	if err != nil {
		t.Fatal(err)
	}
	runs := strings.Split(strings.TrimSpace(string(data)), "\n")
	if len(runs) < 2 || starts()-before != len(runs) {
		t.Fatal("expected the broken items tested individually", runs)
	}
	for _, run := range runs {
		if fields := strings.Fields(run); len(fields) != 2 || fields[1] != "1" {
			t.Fatal("a run at size one carried more than one item", run)
		}
	}
	// Clean deliveries restore sharing step by step, up to the maximum.
	addWave(t, p, s, titles("clean change", 2)...)
	batchDrain(t, p, s)
	if size, reason := batchSize(t, s); size != 2 || reason != ledger.BatchRecoveryReason {
		t.Fatal("clean deliveries did not cautiously restore sharing", size, reason)
	}
	before = starts()
	addWave(t, p, s, titles("clean change", 2)...)
	batchDrain(t, p, s)
	if got := starts() - before; got != 1 {
		t.Fatal("sharing did not resume at two", got)
	}
	for range 8 {
		if size, _ := batchSize(t, s); size == 4 {
			break
		}
		addWave(t, p, s, titles("clean change", 2)...)
		batchDrain(t, p, s)
	}
	if size, _ := batchSize(t, s); size != 4 {
		t.Fatal("deliveries did not climb back to the configured maximum", size)
	}
}

// The same deterministic healthy workload with and without adaptive
// batching: shared runs cut test starts and deployments, and the healthy
// path must not be much slower.
func TestBatchAdaptationCost(t *testing.T) {
	workload := func(strategy string) (int, int, time.Duration) {
		p, s, dir, _ := batchProject(t, strategy, "first", "second", "third", "fourth", "fifth", "sixth")
		begin := time.Now()
		batchDrain(t, p, s)
		return len(batchLines(dir, "tests")), len(batchLines(dir, "deploys")), time.Since(begin)
	}
	individualTests, individualDeploys, individualElapsed := workload("")
	adaptiveTests, adaptiveDeploys, adaptiveElapsed := workload("adaptive")
	t.Logf("individual: %d test starts, %d deployments, %s", individualTests, individualDeploys, individualElapsed)
	t.Logf("adaptive: %d test starts, %d deployments, %s", adaptiveTests, adaptiveDeploys, adaptiveElapsed)
	if individualTests != 6 || individualDeploys != 6 {
		t.Fatal("individual workload did not run per item", individualTests, individualDeploys)
	}
	if adaptiveTests >= individualTests || adaptiveDeploys >= individualDeploys {
		t.Fatal("adaptive batching did not reduce test starts and deployments", adaptiveTests, adaptiveDeploys)
	}
	if adaptiveElapsed > 3*individualElapsed {
		t.Fatal("adaptive workload was much slower", adaptiveElapsed, individualElapsed)
	}
}
