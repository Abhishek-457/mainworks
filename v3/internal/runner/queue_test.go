package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

// The ordered merge queue runs independent candidates through the Test
// Runner, independent code review and isolated candidate validation at the
// same time, builds each follower on the exact expected predecessor commit,
// and publishes one ordered chain with no redundant work.

type queueLogs struct {
	dir string
}

func (l queueLogs) write() string { return filepath.Join(l.dir, "runs.log") }

func line(t *testing.T, l queueLogs, prefix string) ([]string, []int64) {
	t.Helper()
	data, err := os.ReadFile(l.write())
	if err != nil {
		t.Fatal(err)
	}
	var fields []string
	var ids []int64
	for _, ln := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(ln, prefix+" ") {
			parts := strings.Fields(ln)
			fields = append(fields, ln)
			var id int64
			fmt.Sscanf(parts[1], "%d", &id)
			ids = append(ids, id)
		}
	}
	return fields, ids
}

func countLines(t *testing.T, l queueLogs, prefix string, id int64) int {
	t.Helper()
	fields, _ := line(t, l, prefix)
	n := 0
	for _, f := range fields {
		parts := strings.Fields(f)
		if parts[1] != fmt.Sprint(id) {
			continue
		}
		if len(parts) < 4 || parts[len(parts)-2] == "start" {
			n++
		}
	}
	return n
}

func stageInterval(t *testing.T, l queueLogs, stage string, id int64) (time.Time, time.Time) {
	t.Helper()
	fields, _ := line(t, l, stage)
	var start, end time.Time
	for _, f := range fields {
		parts := strings.Fields(f)
		if parts[1] != fmt.Sprint(id) {
			continue
		}
		n := len(parts)
		stamp := parts[n-1]
		var ns int64
		fmt.Sscanf(stamp, "%d", &ns)
		ts := time.Unix(0, ns)
		if parts[n-2] == "start" {
			start = ts
		} else {
			end = ts
		}
	}
	if start.IsZero() || end.IsZero() {
		t.Fatalf("missing %s interval for %d: %v", stage, id, fields)
	}
	return start, end
}

func laneProject(t *testing.T, root string, lanes int, validate string) (Project, string) {
	t.Helper()
	repo := filepath.Join(root, "origin.git")
	seed := filepath.Join(root, "seed")
	if err := os.MkdirAll(seed, 0o700); err != nil {
		t.Fatal(err)
	}
	git := func(args ...string) {
		t.Helper()
		argv := append([]string{"-C", seed}, args...)
		out, err := exec.Command("git", argv...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %s", args, out)
		}
	}
	git("init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(seed, "README"), []byte("queue fixture\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	git("add", "README")
	git("-c", "user.email=d@l", "-c", "user.name=D", "commit", "-qm", "seed")
	git("clone", "-q", "--bare", seed, repo)
	logs := queueLogs{root}
	log := func(stage string) string {
		return fmt.Sprintf(`echo "%s $MW_ID start $(date +%%s%%N)" >> %s
sleep %s
echo "%s $MW_ID end $(date +%%s%%N)" >> %s
`, stage, logs.write(), stageSleep(stage), stage, logs.write())
	}
	config := map[string]any{
		"Repo":      repo,
		"TestLanes": lanes,
		"Seconds":   30,
		"Builder": `echo "build $MW_ID" >> ` + logs.write() + `
echo "change $MW_ID" > "change-$MW_ID.txt"
git add -A
git -c user.email=b@l -c user.name=B commit -qm "work $MW_ID"`,
		"TestRunner": log("test"),
		"Review":     log("review"),
		"Validate":   log("validate") + validate,
		"Deploy": `echo "deploy $MW_ID $MW_REVISION" >> ` + logs.write() + `
mkdir -p "` + filepath.Join(root, "deployed") + `/$MW_REVISION"
git rev-parse HEAD > "` + filepath.Join(root, "deployed") + `/$MW_REVISION/rev"
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"`,
		"Live": log("live") + `
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"`,
	}
	path := filepath.Join(root, "project.json")
	data, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	p, key, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	return p, key
}

func stageSleep(stage string) string {
	switch stage {
	case "test":
		return "0.4"
	case "validate":
		return "0.3"
	case "review":
		return "0.3"
	}
	return "0.1"
}

// runToLive drains until every item is live and reports the elapsed time.
func runToLive(t *testing.T, ctx context.Context, s *ledger.Store, p Project) time.Duration {
	t.Helper()
	ctx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	for i := 0; i < p.LaneLimit(); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ctx.Err() == nil {
				id, err := s.Next(ctx)
				if err != nil || id == 0 {
					select {
					case <-ctx.Done():
					case <-time.After(50 * time.Millisecond):
					}
					continue
				}
				if _, err := p.Automatic(ctx, s, id); err != nil && ctx.Err() == nil &&
					!errors.Is(err, ledger.ErrBusy) && !errors.Is(err, ledger.ErrStale) && !errors.Is(err, syscall.EWOULDBLOCK) {
					t.Errorf("worker: %v", err)
					return
				}
			}
		}()
	}
	defer func() { cancel(); wg.Wait() }()
	deadline := time.Now().Add(180 * time.Second)
	start := time.Now()
	for {
		st, err := s.State(ctx)
		if err != nil {
			t.Fatal(err)
		}
		done := len(st.Work) > 0
		for _, w := range st.Work {
			if w.Stage != "live" {
				done = false
			}
		}
		if done {
			return time.Since(start)
		}
		if time.Now().After(deadline) {
			for _, w := range st.Work {
				t.Logf("work %d stage %s: %s", w.ID, w.Stage, w.Reason)
			}
			t.Fatal("queue did not drain")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func laneItems(t *testing.T, s *ledger.Store, n int, titles ...string) []int64 {
	t.Helper()
	var ids []int64
	for i := 0; i < n; i++ {
		title := fmt.Sprintf("queue item %d", i)
		if i < len(titles) {
			title = titles[i]
		}
		w, err := s.CreateBrief(t.Context(), ledger.Brief{Title: title, Criteria: "independent"})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, w.ID)
	}
	return ids
}

func TestOrderedQueueOverlap(t *testing.T) {
	url := pgtest.URL(t)
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "lanes")
	p, key := laneProject(t, root, 3, "")
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(p.LaneLimit())
	ids := laneItems(t, s, 3)
	elapsed := runToLive(t, ctx, s, p)
	t.Logf("three candidates drained in %s", elapsed.Round(time.Millisecond))

	// Every stage ran exactly once per item: the chain proved each candidate
	// once and retained the approvals to the ordered publication.
	for _, id := range ids {
		for _, stage := range []string{"test", "review", "validate", "deploy", "live"} {
			if n := countLines(t, queueLogs{root}, stage, id); n != 1 {
				priv, _, e := s.Dashboard(ctx, false, "")
				if e == nil {
					for _, ev := range priv.Events {
						if ev.WorkID == id {
							t.Logf("event %s %s: %s", ev.Actor, ev.Action, firstLine(ev.Detail))
						}
					}
				}
				t.Fatalf("stage %s ran %d times for work %d, want 1", stage, n, id)
			}
		}
	}
	// Overlap by timestamps: two candidates were inside the pipeline (test,
	// review or validation) at the same time.
	interval := map[int64][][2]time.Time{}
	for _, id := range ids {
		for _, stage := range []string{"test", "review", "validate"} {
			s1, e1 := stageInterval(t, queueLogs{root}, stage, id)
			interval[id] = append(interval[id], [2]time.Time{s1, e1})
		}
	}
	overlapped := false
	for i, a := range ids {
		for _, b := range ids[i+1:] {
			for _, x := range interval[a] {
				for _, y := range interval[b] {
					if x[0].Before(y[1]) && y[0].Before(x[1]) {
						overlapped = true
					}
				}
			}
		}
	}
	if !overlapped {
		t.Fatal("no concurrent test, review or validation")
	}
	// One ordered publication: deployment order follows the lane entry order
	// and every deployed revision is exactly the proven candidate.
	order := append([]int64{}, ids...)
	laneOf := map[int64]int64{}
	for _, id := range ids {
		w, err := s.Preview(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		laneOf[id] = w.Lane
	}
	for i := range order {
		for j := i + 1; j < len(order); j++ {
			if laneOf[order[j]] < laneOf[order[i]] {
				order[i], order[j] = order[j], order[i]
			}
		}
	}
	_, deployed := line(t, queueLogs{root}, "deploy")
	if len(deployed) != len(ids) {
		t.Fatalf("deployed %v", deployed)
	}
	var last string
	for i, id := range order {
		if deployed[i] != id {
			t.Fatalf("publication order %v, want lane order %v", deployed, order)
		}
		w, err := s.Preview(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		rev, err := os.ReadFile(filepath.Join(root, "deployed", w.Candidate, "rev"))
		if err != nil || strings.TrimSpace(string(rev)) != w.Candidate {
			t.Fatalf("work %d deployed %s, proven candidate %s", id, strings.TrimSpace(string(rev)), w.Candidate)
		}
		last = w.Candidate
	}
	tip, err := gitops.Base(ctx, p.Repo)
	if err != nil || tip != last {
		t.Fatalf("main is %s (%v), want last published %s", tip, err, last)
	}

	// A restart continues the same ordered queue with a fresh store.
	s2, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	s2.SetLanes(p.LaneLimit())
	p2, _, err := Load(filepath.Join(root, "project.json"))
	if err != nil {
		t.Fatal(err)
	}
	more := laneItems(t, s2, 2)
	runToLive(t, ctx, s2, p2)
	for _, id := range more {
		if n := countLines(t, queueLogs{root}, "test", id); n != 1 {
			t.Fatalf("restarted queue retested work %d %d times", id, n)
		}
	}
}

func TestOrderedQueuePredecessorFailure(t *testing.T) {
	url := pgtest.URL(t)
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "lanefail")
	flake := `if [ "$MW_TITLE" = "flake" ] && [ ! -e ` + filepath.Join(root, "flake-done") + ` ]; then
  touch ` + filepath.Join(root, "flake-done") + `
  exit 1
fi
exit 0`

	p, key := laneProject(t, root, 3, flake)
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(p.LaneLimit())
	ids := laneItems(t, s, 3, "flake", "follower one", "follower two")
	// Builders can finish in any order. Establish the chain this test
	// invalidates before letting workers race through review and validation.
	for i, id := range ids {
		for _, step := range []string{"build", "test"} {
			if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "passed" {
				t.Fatal(id, step, err, r)
			}
		}
		w, err := s.Preview(ctx, id)
		if err != nil || w.Stage != "review" || (i > 0 && w.QueueAfter != ids[i-1]) {
			t.Fatalf("work %d did not join the expected chain: stage %s after %d, error %v", id, w.Stage, w.QueueAfter, err)
		}
	}
	runToLive(t, ctx, s, p)
	for _, id := range ids {
		w, err := s.Preview(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		// The flaky predecessor was charged for its real defect. Its
		// descendants were requeued without any defect charge.
		if id == ids[0] && (w.Stage != "live" || w.Failures != 1 || w.Retries != 0 || w.Recoveries != 0) {
			t.Fatalf("flake work %d stage %s failures %d retries %d recoveries %d", id, w.Stage, w.Failures, w.Retries, w.Recoveries)
		}
		if id != ids[0] {
			if w.Failures != 0 || w.Retries != 0 || w.Recoveries != 0 {
				t.Fatalf("descendant %d charged: failures %d retries %d recoveries %d", id, w.Failures, w.Retries, w.Recoveries)
			}
			// A descendant was invalidated once without defect charge and its
			// rebuilt candidate was rechecked from verification.
			found := false
			st, err := s.State(ctx)
			if err != nil {
				t.Fatal(err)
			}
			for _, e := range st.Events {
				if e.WorkID == id && strings.Contains(e.Detail, "not a defect") {
					found = true
				}
			}
			if !found {
				for _, ev := range st.Events {
					if ev.WorkID == id {
						t.Logf("ev %s %s: %s", ev.Actor, ev.Action, firstLine(ev.Detail))
					}
				}
				t.Fatalf("work %d has no invalidation record", id)
			}
		}
	}
}

// TestOrderedQueueSixtyThreeWaiting is the measured before/after benchmark
// for the 63-waiting scenario. It runs real disposable PostgreSQL and Git
// with slow scripted stages and takes minutes, so it stays outside the
// default hot path: set MW_QUEUE_BENCH=1 to run it explicitly.
func TestOrderedQueueSixtyThreeWaiting(t *testing.T) {
	if testing.Short() {
		t.Skip("benchmark in -short")
	}
	if os.Getenv("MW_QUEUE_BENCH") != "1" {
		t.Skip("set MW_QUEUE_BENCH=1 to run the explicit 63-waiting benchmark")
	}
	url := pgtest.URL(t)
	ctx := context.Background()
	measure := func(lanes int) (time.Duration, string) {
		root := filepath.Join(t.TempDir(), fmt.Sprintf("bench-%d", lanes))
		p, key := laneProject(t, root, lanes, "")
		s, err := ledger.Open(ctx, url, key)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		s.SetLanes(p.LaneLimit())
		laneItems(t, s, 63)
		return runToLive(t, ctx, s, p), root
	}
	serial, serialRoot := measure(1)
	parallel, parallelRoot := measure(8)
	t.Logf("63 waiting items: one lane %s, eight lanes %s (%.1fx)", serial.Round(time.Millisecond), parallel.Round(time.Millisecond), float64(serial)/float64(parallel))
	_ = serialRoot
	_ = parallelRoot
	if parallel > serial/2 {
		t.Fatalf("ordered lanes did not help: %s vs %s", parallel, serial)
	}
}

func firstLine(s string) string {
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' {
			return s[:i]
		}
	}
	return s
}

func TestOrderedHostSlotWait(t *testing.T) {
	ctx := t.Context()
	p, key := laneProject(t, filepath.Join(t.TempDir(), "lanes"), 2, "")
	s, err := ledger.Open(ctx, pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(p.LaneLimit())
	ids := laneItems(t, s, 2)
	for _, id := range ids {
		if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "passed" {
			t.Fatal("build", err, r)
		}
	}
	t.Setenv("MW_TEST_SLOTS", "3")
	p.TestRunner = `test "$MW_TEST_SLOTS" = 3 || exit 1; exit 76`
	r, err := p.Automatic(ctx, s, ids[0])
	if err != nil || r.Outcome != "slot" {
		t.Fatal("slot admission", err, r)
	}
	w, err := s.Preview(ctx, ids[0])
	if err != nil || !w.Slot || w.RetryAt == nil || w.Stage != "queued" || w.Candidate != "" || w.Failures != 0 || w.Retries != 0 {
		t.Fatal("lost capacity wait", err, w)
	}
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range st.Queue {
		if q.WorkID == w.ID && q.Reason != "slot" {
			t.Fatal("incorrect queue reason", q)
		}
	}
	next, err := s.Next(ctx)
	if err != nil || next != ids[1] {
		t.Fatal("wait blocked unrelated job", err, next)
	}
	p.TestRunner = "exit 75"
	r, err = p.Automatic(ctx, s, next)
	if err != nil || r.Outcome != "retry" {
		t.Fatal("unexpected infrastructure verdict", err, r)
	}
	// Manual steps let us exercise repeated admission without sleeping.
	p.TestRunner = "exit 76"
	for attempt := 1; attempt <= 3; attempt++ {
		r, err = p.Step(ctx, s, ids[0])
		if err != nil || r.Outcome != "retry" {
			t.Fatal("repeated refusal did not retry", err, r)
		}
		w, err = s.Preview(ctx, ids[0])
		if err != nil || w.Retries != attempt || w.Parked() != (attempt == 3) {
			t.Fatal("refusal limit", err, w)
		}
	}
}

func TestSpeculativeConflict(t *testing.T) {
	t.Run("rejected", func(t *testing.T) { speculativeConflict(t, false) })
	t.Run("merged", func(t *testing.T) { speculativeConflict(t, true) })
	// A conflict that persists on main must reach rework even while another
	// candidate is in flight: re-admission rebinds queue_base to the latest
	// in-flight candidate, so deferring without a main check starves the item
	// until every other candidate leaves the pipeline.
	t.Run("persist", func(t *testing.T) {
		ctx := t.Context()
		root := filepath.Join(t.TempDir(), "persist")
		p, key := laneProject(t, root, 2, "")
		s, err := ledger.Open(ctx, pgtest.URL(t), key)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		s.SetLanes(2)
		ids := laneItems(t, s, 3)
		build := p.Builder
		p.Builder = strings.Replace(build, "change-$MW_ID.txt", "README", 1)
		step := func(id int64, want string) {
			t.Helper()
			r, e := p.Automatic(ctx, s, id)
			if e != nil || r.Outcome != want {
				t.Fatalf("work %d: got %s, %v, want %s: %s", id, r.Outcome, e, want, r.Detail)
			}
		}
		step(ids[0], "passed") // build (edits README)
		step(ids[1], "passed") // build (edits README)
		p.Builder = build
		step(ids[2], "passed") // build (unrelated)
		step(ids[0], "passed") // verify proves the predecessor, unlanded
		step(ids[1], "deferred")
		// While the conflict excludes the follower from the ordered readiness
		// test, the unrelated third candidate enters and proves its candidate
		// on the predecessor commit, so it stays in flight after the landing.
		step(ids[2], "passed")
		// Land the predecessor. Main advances to its candidate; the third
		// candidate's commit descends from the new main.
		for range 3 { // review, validate, merge
			step(ids[0], "passed")
		}
		// The conflict persists on main: return to the Builder.
		step(ids[1], "conflict")
		w, err := s.Preview(ctx, ids[1])
		if err != nil || w.Stage != "rework" || w.Failures != 0 || w.Conflicts != 1 {
			t.Fatalf("persisted conflict reached stage %s failures %d (err %v)", w.Stage, w.Failures, err)
		}
	})
}

func speculativeConflict(t *testing.T, lands bool) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "conflict")
	p, key := laneProject(t, root, 2, "")
	s, err := ledger.Open(ctx, pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(2)
	ids := laneItems(t, s, 3)
	// Two submissions independently edit the same file. The third is unrelated.
	build := p.Builder
	p.Builder = strings.Replace(build, "change-$MW_ID.txt", "README", 1)
	step := func(id int64, want string) {
		t.Helper()
		r, e := p.Automatic(ctx, s, id)
		if e != nil || r.Outcome != want {
			t.Fatalf("work %d: got %s, %v, want %s: %s", id, r.Outcome, e, want, r.Detail)
		}
	}
	step(ids[0], "passed")
	step(ids[1], "passed")
	p.Builder = build
	step(ids[2], "passed")
	step(ids[0], "passed")
	step(ids[1], "deferred")
	if _, err := p.Automatic(ctx, s, ids[1]); !errors.Is(err, ledger.ErrBusy) {
		t.Fatalf("conflict retry before predecessor resolution: %v", err)
	}
	if lands {
		for range 3 { // review, validate, merge
			step(ids[0], "passed")
		}
		// The conflict is now real. The builder must update its branch.
		step(ids[1], "conflict")
		st, err := s.State(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, w := range st.Work {
			if w.ID == ids[1] && w.Stage != "rework" {
				t.Fatalf("conflict left work in %s", w.Stage)
			}
		}
		return
	}
	step(ids[2], "passed")
	waiting, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(waiting.Queue) != 1 || waiting.Queue[0].WorkID != ids[1] || waiting.Queue[0].Blocker != ids[0] {
		t.Fatalf("expected conflict with first submission, got %+v", waiting.Queue)
	}
	p.Review = "exit 1"
	step(ids[0], "failed")
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, w := range st.Work {
		if w.ID == ids[1] || w.ID == ids[2] {
			if w.Stage != "queued" || w.Failures+w.Retries+w.Recoveries != 0 || w.QueueBase != "" {
				t.Fatalf("unexpected successor state %d: %s, failures %d, base %s", w.ID, w.Stage, w.Failures, w.QueueBase)
			}
		}
	}
	step(ids[1], "passed")
	if countLines(t, queueLogs{root}, "build", ids[1]) != 1 {
		t.Fatal("unnecessary builder restart")
	}
}

// The main check inside the speculative-conflict branch must never charge a
// defect. After a merge-tree conflict with the unlanded predecessor, the
// runner checks the branch against actual main. A clean result defers; a
// main that moved during the check requeues without blame (base-moved); a
// transient Git failure keeps the infrastructure retry. Charging a builder
// failure or treating stale main as a verified conflict starved the item.
func TestSpeculativeMainCheckNeverChargesDefect(t *testing.T) {
	for _, tc := range []struct{ name, mode, outcome string }{
		{"clean against main defers for the predecessor", "clean", "deferred"},
		{"stale main during the check requeues without blame", "stale", "base-moved"},
		{"transient git failure retries without defect", "fail", "retry"},
	} {
		t.Run(tc.name, func(t *testing.T) { speculativeMainCheck(t, tc.mode, tc.outcome) })
	}
}

func speculativeMainCheck(t *testing.T, mode, outcome string) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "maincheck")
	p, key := laneProject(t, root, 3, "")
	s, err := ledger.Open(ctx, pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(3)
	ids := laneItems(t, s, 3)
	// ids[0] edits a.txt and proves the unlanded predecessor. ids[2] edits
	// b.txt and verifies on the predecessor candidate, so it stays in flight
	// with a proven commit ahead of main. ids[1] also edits b.txt: it
	// conflicts with the in-flight second candidate yet integrates cleanly
	// with actual main, which is exactly the conflict-branch main check.
	p.Builder = fmt.Sprintf(`case "$MW_ID" in
%d) echo one > a.txt;;
%d) echo two > b.txt;;
%d) echo three > b.txt;;
esac
git add -A
git -c user.email=b@l -c user.name=B commit -qm "work $MW_ID"`, ids[0], ids[1], ids[2])
	step := func(id int64, want string) {
		t.Helper()
		r, e := p.Automatic(ctx, s, id)
		if e != nil || r.Outcome != want {
			t.Fatalf("work %d: got %s, %v, want %s: %s", id, r.Outcome, e, want, r.Detail)
		}
	}
	step(ids[0], "passed") // build
	step(ids[0], "passed") // verify proves the predecessor candidate, unlanded
	first, err := s.Preview(ctx, ids[0])
	if err != nil || first.Candidate == "" {
		t.Fatal("missing proven predecessor", err, first.Stage)
	}
	step(ids[2], "passed") // build
	step(ids[2], "passed") // verify on the predecessor candidate, still unlanded
	second, err := s.Preview(ctx, ids[2])
	if err != nil || second.Candidate == "" || second.QueueBase != first.Candidate {
		t.Fatal("missing proven second candidate", err, second.Stage, second.QueueBase)
	}
	// The follower's verifying claim (after its build) binds it to the
	// latest in-flight proven candidate, the second one.
	step(ids[1], "passed")

	// Shim git so that the second rev-parse of main during the follower's
	// verification (the conflict-branch main check, after the first one at
	// the top of verifying) diverges main or fails transiently.
	shim := filepath.Join(root, "shim")
	if err := os.MkdirAll(shim, 0o700); err != nil {
		t.Fatal(err)
	}
	repo, count := shquote(p.Repo), shquote(filepath.Join(shim, "count"))
	script := fmt.Sprintf(`#!/bin/sh
if [ "$(pwd)" = %s ]; then
  case "$*" in
  *rev-parse*refs/heads/main*)
    n=$(cat %s 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > %s
    if [ "$n" = 2 ]; then
      case %q in
      stale)
        old=$(/usr/bin/git --git-dir=%s rev-parse refs/heads/main)
        tree=$(/usr/bin/git --git-dir=%s mktree </dev/null)
        new=$(/usr/bin/git --git-dir=%s -c user.name=T -c user.email=t@l commit-tree "$tree" -p "$old" -m outside)
        /usr/bin/git --git-dir=%s update-ref refs/heads/main "$new"
        ;;
      fail)
        echo "shim: git is temporarily unavailable" >&2
        exit 128
        ;;
      esac
    fi
    ;;
  esac
fi
exec /usr/bin/git "$@"
`, repo, count, count, mode, repo, repo, repo, repo)
	if err := os.WriteFile(filepath.Join(shim, "git"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", shim+string(os.PathListSeparator)+os.Getenv("PATH"))

	r, err := p.Automatic(ctx, s, ids[1])
	if err != nil {
		t.Fatalf("speculative verification returned an error: %v (%s)", err, r.Outcome)
	}
	if r.Outcome != outcome {
		t.Fatalf("outcome %s, want %s: %s", r.Outcome, outcome, r.Detail)
	}
	w, err := s.Preview(ctx, ids[1])
	if err != nil {
		t.Fatal(err)
	}
	if w.Stage != "queued" || w.Failures != 0 || w.Recoveries != 0 {
		t.Fatalf("main check charged a defect: stage %s failures %d recoveries %d", w.Stage, w.Failures, w.Recoveries)
	}
	if mode == "stale" {
		if w.Retries != 0 || w.QueueBase != "" || w.QueueAfter != 0 {
			t.Fatalf("stale main kept a binding or charged a retry: retries %d base %q after %d", w.Retries, w.QueueBase, w.QueueAfter)
		}
	}
	if mode == "fail" && w.Retries != 1 {
		t.Fatalf("transient failure did not retry once: retries %d", w.Retries)
	}
	// The proven candidates were never disturbed.
	for _, c := range []struct {
		id   int64
		cand string
	}{
		{ids[0], first.Candidate},
		{ids[2], second.Candidate},
	} {
		after, err := s.Preview(ctx, c.id)
		if err != nil || after.Candidate != c.cand {
			t.Fatalf("lost the proven candidate of %d: %v %s", c.id, err, after.Stage)
		}
	}
}

func shquote(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }

func TestOutsidePushStopsStaleAdmissions(t *testing.T) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "external")
	p, key := laneProject(t, root, 2, "")
	s, err := ledger.Open(ctx, pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(2)
	ids := laneItems(t, s, 3)
	step := func(id int64, want string) {
		t.Helper()
		r, e := p.Automatic(ctx, s, id)
		if e != nil || r.Outcome != want {
			t.Fatalf("work %d: %s %v, want %s: %s", id, r.Outcome, e, want, r.Detail)
		}
	}
	for _, id := range ids {
		step(id, "passed")
	}
	step(ids[0], "passed")
	// A different writer advances main before a second test starts.
	for _, args := range [][]string{{"-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "-qm", "outside", "--allow-empty"}, {"push", "-q", p.Repo, "main"}} {
		if out, e := exec.Command("git", append([]string{"-C", filepath.Join(root, "seed")}, args...)...).CombinedOutput(); e != nil {
			t.Fatal(e, string(out))
		}
	}
	step(ids[1], "base-moved")
	// Leave the predecessor in flight while another worker looks for a job.
	next, e := s.Next(ctx, ids[0])
	if e != nil || next != 0 {
		t.Fatalf("would bind work %d to a known stale candidate again: %v", next, e)
	}
	step(ids[0], "base-moved")
	step(ids[0], "passed")
	step(ids[1], "passed")
	for _, id := range ids {
		if countLines(t, queueLogs{root}, "build", id) != 1 {
			t.Fatal("restarted builder", id)
		}
	}
}

func TestOrderedQueueDifferentBuilders(t *testing.T) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "mixed")
	p, key := laneProject(t, root, 2, "")
	s, err := ledger.Open(ctx, pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(p.LaneLimit())
	p.Registry = filepath.Join(root, "accounts.json")
	host, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	a := Account{Host: host, Roles: []string{"worker", "reviewer"}, State: "available", Slots: 1, ValidUntil: time.Now().Add(time.Hour)}
	data, err := json.Marshal(map[string]Account{"first": a, "second": a})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p.Registry, data, 0600); err != nil {
		t.Fatal(err)
	}
	p.ReviewAccounts = []string{"first", "second"}
	ids := laneItems(t, s, 2)
	p.Review = fmt.Sprintf(`case "$MW_ID:$MW_ACCOUNT" in %d:second|%d:first) ;; *) exit 1;; esac
`, ids[0], ids[1]) + p.Review
	for i, id := range ids {
		name := p.ReviewAccounts[i]
		p.BuilderAccounts = []string{name}
		if _, err := p.Step(ctx, s, id); err != nil {
			t.Fatal(err)
		}
		w, err := s.Preview(ctx, id)
		if err != nil || w.Stage != "queued" || len(w.Builders) != 1 || w.Builders[0] != name {
			t.Fatalf("builder %s: %s %v %v", name, w.Stage, w.Builders, err)
		}
	}
	runToLive(t, ctx, s, p)
	logs := queueLogs{root}
	aStart, aEnd := stageInterval(t, logs, "test", ids[0])
	bStart, bEnd := stageInterval(t, logs, "test", ids[1])
	if !aStart.Before(bEnd) || !bStart.Before(aEnd) {
		t.Fatal("different builders serialized testing")
	}
	for _, id := range ids {
		for _, stage := range []string{"test", "review", "validate", "deploy", "live"} {
			if n := countLines(t, logs, stage, id); n != 1 {
				t.Fatalf("work %d %s ran %d times", id, stage, n)
			}
		}
	}
}

// The second change can merge during deployment of the first, but cannot
// deploy past an unverified snapshot. A rollback never rewinds main.
func TestMergeDuringDeploymentAndRepair(t *testing.T) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "lanes")
	p, key := laneProject(t, root, 3, "")
	s, err := ledger.Open(ctx, pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(3)
	s.RepairLive = true
	active := filepath.Join(root, "active")
	p.Deploy = "echo $MW_REVISION >" + active + "; cp " + active + " $MW_OBSERVED_REVISION"
	p.Live = "cp " + active + " $MW_OBSERVED_REVISION"
	p.Rollback = filepath.Join(root, "rollback")
	if err = os.WriteFile(p.Rollback, []byte("#!/bin/sh -e\ngrep -qx \"$MW_FAILED_REVISION\" "+active+"\n"+p.Deploy+"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	step := func(id int64, n int) {
		t.Helper()
		for range n {
			r, e := p.Automatic(ctx, s, id)
			if e != nil || r.Outcome != "passed" {
				t.Fatalf("work %d: %v %s", id, e, r.Detail)
			}
		}
	}
	blocked := func(id int64) {
		t.Helper()
		if _, e := s.ClaimAutomatic(ctx, id, time.Minute); !errors.Is(e, ledger.ErrBusy) {
			t.Fatalf("work %d overtook a release: %v", id, e)
		}
	}
	tip := func() string {
		rev, e := p.Base(ctx)
		if e != nil {
			t.Fatal(e)
		}
		return rev
	}
	ids := laneItems(t, s, 3)
	step(ids[0], 7)
	baseline := tip()
	a, b := ids[1], ids[2]
	step(a, 4)
	step(b, 4)
	step(a, 1)
	failed := tip()
	deploy := p.Deploy
	p.Deploy = "touch " + root + "/entered; while [ ! -e " + root + "/continue ]; do sleep .02; done; " + deploy
	done := make(chan error, 1)
	go func() {
		r, e := p.Automatic(ctx, s, a)
		if e == nil && r.Outcome != "passed" {
			e = errors.New(r.Detail)
		}
		done <- e
	}()
	defer os.WriteFile(root+"/continue", nil, 0600)
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, e := os.Stat(root + "/entered"); e == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("deploy did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	step(b, 1)
	newer := tip()
	if failed == newer {
		t.Fatal("main did not progress during deploy")
	}
	blocked(b)
	if e := os.WriteFile(root+"/continue", nil, 0600); e != nil {
		t.Fatal(e)
	}
	if e := <-done; e != nil {
		t.Fatal(e)
	}
	blocked(b)
	p.Deploy = deploy
	live := p.Live
	p.Live = "exit 1"
	r, e := p.Automatic(ctx, s, a)
	data, readErr := os.ReadFile(active)
	if e != nil || !r.RolledBack || readErr != nil || strings.TrimSpace(string(data)) != baseline || tip() != newer {
		t.Fatal("rollback changed main or restored wrong snapshot", r, e)
	}
	blocked(b)
	p.Live = live
	p.Builder = "echo repaired > fix; git add fix; git -c user.email=b@l -c user.name=B commit -qm repair"
	step(a, 5)
	repair := tip()
	if ok, e := gitops.Ancestor(ctx, p.Repo, newer, repair); e != nil || !ok || repair == newer {
		t.Fatal("repair lost newer merge", e)
	}
	step(a, 2)
	step(b, 1)
	for _, id := range ids[1:] {
		w, e := s.Preview(ctx, id)
		if e != nil || w.Stage != "live" || w.Candidate != repair {
			t.Fatal("missing live verification on repair", w, e)
		}
	}
}

func TestScanReleasesDivergedQueue(t *testing.T) {
	ctx := t.Context()
	root := t.TempDir()
	p, key := laneProject(t, root, 3, "")
	s, err := ledger.Open(ctx, pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(3)
	ids := laneItems(t, s, 3)
	pass := func(id int64) {
		t.Helper()
		r, err := p.Automatic(ctx, s, id)
		if err != nil || r.Outcome != "passed" {
			t.Fatal(id, err, r)
		}
	}
	for _, id := range ids {
		pass(id)
	}
	for _, id := range ids {
		pass(id)
	}
	review, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	defer func(d time.Duration) { leaseCheck = d }(leaseCheck)
	leaseCheck = 50 * time.Millisecond
	job, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := monitorAssignment(job, s, p, review, cancel, nil)
	defer stop()
	pass(ids[1])
	scan := func() {
		t.Helper()
		if err := p.ScanConflicts(ctx, s); err != nil {
			t.Fatal(err)
		}
	}
	scan()
	for _, args := range [][]string{{"-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "-qm", "outside", "--allow-empty"}, {"push", "-q", p.Repo, "main"}} {
		if out, e := exec.Command("git", append([]string{"-C", filepath.Join(root, "seed")}, args...)...).CombinedOutput(); e != nil {
			t.Fatal(e, string(out))
		}
	}
	if err := s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	scan()
	if w, e := s.Preview(ctx, ids[0]); e != nil || w.Candidate != review.Candidate || w.Stage != "review" {
		t.Fatal("valid or paused candidate discarded", w.Stage, e)
	}
	if err := s.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	scan()
	select {
	case <-job.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("first reviewer kept running after the scan released its lease")
	}
	for _, id := range ids {
		w, e := s.Preview(ctx, id)
		if e != nil || w.Stage != "queued" || w.Failures != 0 || w.Candidate != "" || w.Owner != "" || w.QueueBase != "" {
			t.Fatal("stale candidate retained", id, w.Stage, e)
		}
	}
	if err := s.Finish(ctx, review, ledger.Result{Outcome: "passed"}); !errors.Is(err, ledger.ErrStale) {
		t.Fatal("late verdict accepted", err)
	}
	pass(ids[1])
	w, e := s.Preview(ctx, ids[1])
	if e != nil || w.Stage != "review" || w.Base != mustBase(t, p) || countLines(t, queueLogs{root}, "build", ids[1]) != 1 {
		t.Fatal("expected retest without rebuilding", w.Stage, e)
	}
}

func TestHybridPipeline(t *testing.T) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "hybrid")
	p, key := laneProject(t, root, 3, "")
	s, err := ledger.Open(ctx, pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(3)
	s.RepairLive = true
	ids := laneItems(t, s, 3)
	run := func(id int64, want string, n int) {
		t.Helper()
		for range n {
			r, e := p.Automatic(ctx, s, id)
			if e != nil || r.Outcome != want {
				t.Fatalf("%d expected %s got %s %v %s", id, want, r.Outcome, e, r.Detail)
			}
		}
	}
	s.PostMerge = true
	p.Preflight = "exit 1"
	run(ids[0], "failed", 1)
	if w, e := s.Preview(ctx, ids[0]); e != nil || w.Stage != "rework" || w.Candidate != "" || w.Failures != 1 {
		t.Fatal(w, e)
	}
	p.Preflight = `test "$(git rev-parse HEAD)" = "$MW_REVISION"; test -f "change-$MW_ID.txt"; touch scratch`
	p.TestRunner = "test ! -e scratch"
	a, b := ids[1], ids[2]
	run(a, "passed", 4)
	run(b, "passed", 4)
	run(a, "passed", 1)
	first, _ := p.Base(ctx)
	run(b, "passed", 1)
	newer, _ := p.Base(ctx)
	if first == newer {
		t.Fatal("no second merge")
	}
	p.Deploy = "test ! -e scratch; " + p.Deploy
	p.PostMerge = `test "$(git rev-parse HEAD)" = "$MW_REVISION" || exit 75; test "$MW_REVISION" = ` + first + ` || exit 75; exit 1`
	run(a, "failed", 1)
	if w, e := s.Preview(ctx, a); e != nil || w.Stage != "rework" || w.FailedRelease != first || w.Repairs != 1 {
		t.Fatal(w, e)
	}
	if _, e := os.Stat(root + "/deployed"); !os.IsNotExist(e) {
		t.Fatal("deployed failed snapshot")
	}
	if _, e := s.ClaimAutomatic(ctx, b, time.Minute); !errors.Is(e, ledger.ErrBusy) {
		t.Fatal("overtook failed snapshot", e)
	}
	p.Builder = "echo fixed > fix; git add fix; git -c user.email=b@l -c user.name=B commit -qm repair"
	run(a, "passed", 5)
	repair, _ := p.Base(ctx)
	if ok, e := gitops.Ancestor(ctx, p.Repo, newer, repair); e != nil || !ok || repair == newer {
		t.Fatal("lost newer change", e)
	}
	p.PostMerge = `test "$(git rev-parse HEAD)" = "$MW_REVISION"; test -f fix; touch scratch`
	run(a, "checked", 1)
	if _, e := os.Stat(root + "/deployed"); !os.IsNotExist(e) {
		t.Fatal("check changed deployment")
	}
	p.PostMerge = "exit 1"
	run(a, "passed", 2)
	run(b, "passed", 1)
	for _, id := range ids[1:] {
		if w, e := s.Preview(ctx, id); e != nil || w.Stage != "live" || w.Candidate != repair {
			t.Fatal(w, e)
		}
	}
}

func TestHybridPolicy(t *testing.T) {
	var p Project
	original := p.policyKey()
	p.Preflight = "check"
	first := p.policyKey()
	p.PostMerge = "suite"
	if original == first || p.policyKey() == first {
		t.Fatal("check missing from policy")
	}
	path := testLanesProject(t, t.TempDir(), "unsafe", nil, map[string]any{"PostMerge": "check", "TestLanes": 3})
	if _, _, err := Load(path); err == nil || !strings.Contains(err.Error(), "RepairLive") {
		t.Fatal(err)
	}
}

func TestHybridUpgradeAndInconclusive(t *testing.T) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "checks")
	p, key := laneProject(t, root, 3, "")
	p.RepairLive = true
	original := p
	p.PostMerge = "exit 75"
	if !original.AddsChecks(p) || p.AddsChecks(original) {
		t.Fatal("only additions allowed")
	}
	changed := p
	changed.TestRunner = "true"
	if original.AddsChecks(changed) {
		t.Fatal("silently replaced the existing suite")
	}
	s, err := ledger.Open(ctx, pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(3)
	s.RepairLive, s.PostMerge = true, true
	id := laneItems(t, s, 1)[0]
	for range 5 {
		if r, e := p.Automatic(ctx, s, id); e != nil || r.Outcome != "passed" {
			t.Fatal(r, e)
		}
	}
	a, err := s.ClaimAutomatic(ctx, id, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Finish(ctx, a, ledger.Result{Outcome: "passed", Candidate: a.Candidate}); err == nil {
		t.Fatal("unverified deployment accepted")
	}
	if err = s.Finish(ctx, a, ledger.Result{Outcome: "checked", Candidate: a.Base}); err == nil {
		t.Fatal("stale receipt accepted")
	}
	if err = s.Finish(ctx, a, ledger.Result{Outcome: "retry", Candidate: a.Candidate}); err != nil {
		t.Fatal(err)
	}
	if r, e := p.Step(ctx, s, id); e != nil || r.Outcome != "retry" {
		t.Fatal(r, e)
	}
	if w, e := s.Preview(ctx, id); e != nil || w.Stage != "merged" || w.Failures != 0 || w.CheckedRevision != "" || w.FailedRelease != "" {
		t.Fatal(w, e)
	}
	if _, e := os.Stat(root + "/deployed"); !os.IsNotExist(e) {
		t.Fatal("deployed without a verdict")
	}
}
